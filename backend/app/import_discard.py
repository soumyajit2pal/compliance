"""Discard unloaded combined-import groups and activate validated replacement uploads."""
import json
from collections import defaultdict

import sqlalchemy as sa
from fastapi import HTTPException

from . import combined_import as imports, migration_work, models as m, repository as repo
from .events import audit

UNLOADED = {*migration_work.SAVE_READY_STATUSES, 'CORRECTION_REQUIRED'}
DISCARDING = 'DISCARD_IN_PROGRESS'
DISCARD_PENDING = 'DISCARD_PENDING'


def _owned_batch(db, actor, identifier):
    batch = repo.one(db, m.migration_batch, identifier, lock=True)
    if not imports.manifest(batch):
        raise HTTPException(404, 'This action is available for combined regulatory imports.')
    if actor.id != batch['uploaded_by']:
        raise HTTPException(403, 'Only the uploading Regulatory Author can discard or replace this upload.')
    if batch['record_status'] == migration_work.DISCARDED:
        raise HTTPException(409, 'This upload has already been discarded.')
    return batch


def _unloaded(row):
    return row['validation_status'] in UNLOADED and not any(
        row[key] is not None for key in ('target_entity_type', 'target_entity_id', 'loaded_at'))


def can_discard(rows):
    groups = defaultdict(list)
    for row in rows:
        groups[row['profile'].get('group_reference', '')].append(row)
    return any(all(_unloaded(row) for row in members) for members in groups.values())


def _partition(rows, references):
    groups = defaultdict(list)
    for row in rows:
        profile = json.loads(row['validation_errors'])
        groups[profile['group_reference']].append(row)
    if references is None:
        references = set(groups)
    if not references or references - groups.keys():
        raise HTTPException(409, 'One or more selected groups are unavailable. Refresh the batch and check the remaining groups.')
    selected = [row for ref in sorted(references) for row in groups[ref]]
    if not all(_unloaded(row) for row in selected):
        raise HTTPException(409, 'A selected group already has loaded rows. Choose only groups that have not been loaded.')
    retained = [row for ref, members in groups.items() if ref not in references for row in members]
    for row in retained:
        if _unloaded(row):
            parent = imports.canonical(json.loads(row['source_payload'])).get('family_parent_reference')
            if parent in references:
                raise HTTPException(409, 'A group you are keeping refers to a selected group as its parent notification. Keep the parent or select both groups.')
    return selected, retained, references


def prepare_replacement(db, actor, identifier, rows):
    original = _owned_batch(db, actor, identifier)
    if original['record_status'] == migration_work.REPLACEMENT_PENDING:
        raise HTTPException(409, 'Open the earlier upload to start a replacement.')
    references = {imports.canonical(raw).get('import_reference') for _, _, raw in rows}
    if references & {'', None}:
        raise HTTPException(422, 'Enter the earlier Import reference on every row of the replacement workbook.')
    selected, _, _ = _partition(imports.batch_rows(db, identifier, lock=True), references)
    return {
        'original_batch_id': identifier,
        'original_batch_code': original['code'],
        'group_references': sorted(references),
    }, {row['id'] for row in selected}


def _activate_replacement(db, actor, original, candidate, candidate_rows, selected, storage):
    if not candidate_rows or any(row['validation_status'] not in migration_work.SAVE_READY_STATUSES for row in candidate_rows):
        raise HTTPException(409, 'Resolve the replacement workbook findings before confirming the replacement.')
    profiles = imports.fresh_plan(db, candidate, candidate_rows, storage,
        ignore_reservations={row['id'] for row in selected})
    if any(profile['errors'] for profile in profiles):
        raise HTTPException(409, 'The replacement no longer passes validation. Check current source and Draft details before uploading again.')
    for row, profile in zip(candidate_rows, profiles):
        db.execute(m.migration_row.update().where(m.migration_row.c.id == row['id']).values(
            validation_status=migration_work.READY, validation_errors=json.dumps(profile)))
    db.execute(m.migration_batch.update().where(m.migration_batch.c.id == candidate['id']).values(record_status='PROFILED'))
    audit(db, actor, 'migration', candidate['id'], 'IMPORT_REPLACEMENT_CONFIRMED', new={
        'original_batch_id': original['id'], 'original_batch_code': original['code']})


def discard(db, actor, identifier, payload, storage):
    from .import_cleanup import queue_for_discard, schedule_cleanup

    original = _owned_batch(db, actor, identifier)
    original_rows = imports.batch_rows(db, identifier, lock=True)
    references = set(payload.group_references) if payload.group_references is not None else None
    candidate = None
    if original['record_status'] == migration_work.REPLACEMENT_PENDING and (references is not None or payload.replacement_batch_id):
        raise HTTPException(409, 'Discard a replacement preview as a complete upload.')
    if payload.replacement_batch_id:
        if references is not None or payload.replacement_batch_id == identifier:
            raise HTTPException(422, 'A replacement uses the Import references from its validated workbook.')
        candidate = _owned_batch(db, actor, payload.replacement_batch_id)
        replacement = imports.manifest(candidate).get('replacement', {})
        if candidate['record_status'] != migration_work.REPLACEMENT_PENDING or replacement.get('original_batch_id') != identifier:
            raise HTTPException(409, 'Choose a pending replacement uploaded for this batch.')
        references = set(replacement['group_references'])
    selected, retained, references = _partition(original_rows, references)
    if candidate:
        candidate_rows = imports.batch_rows(db, candidate['id'], lock=True)
        _activate_replacement(db, actor, original, candidate, candidate_rows, selected, storage)

    batch = m.migration_batch
    db.execute(batch.update().where(batch.c.id == identifier).values(record_status=DISCARDING))
    ids = [row['id'] for row in selected]
    for offset in range(0, len(ids), 500):
        predicate = m.migration_row.c.id.in_(ids[offset:offset + 500])
        db.execute(m.migration_row.update().where(predicate).values(validation_status=DISCARD_PENDING))
        db.execute(m.migration_row.delete().where(predicate))

    notes = queue_for_discard(imports.manifest(original), original, retained)
    notes['discarded_rows'] = notes.get('discarded_rows', 0) + len(selected)
    if candidate:
        notes['replacement_batch_id'] = candidate['id']
    loaded = sum(row['validation_status'] == 'LOADED' for row in retained)
    pending = len(retained) - loaded
    status = migration_work.DISCARDED
    if retained:
        status = ('PARTIALLY_LOADED' if pending else 'LOADED') if loaded else 'PROFILED'
    db.execute(batch.update().where(batch.c.id == identifier).values(
        loaded_count=loaded, pending_count=pending, record_status=status, reconciliation_notes=json.dumps(notes)))
    result = {'discarded_rows': len(selected), 'discarded_groups': len(references), 'discarded': not retained}
    if candidate:
        result['replacement_batch_id'] = candidate['id']
    audit(db, actor, 'migration', identifier, 'IMPORT_STAGING_DISCARDED',
        new={'batch_code': original['code'], 'group_references': sorted(references), **result}, reason=payload.reason)
    schedule_cleanup(db, storage, identifier)
    return result
