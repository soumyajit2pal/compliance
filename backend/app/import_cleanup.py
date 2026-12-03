"""Remove staged import file copies named by a committed discard manifest."""
import json
import logging

import sqlalchemy as sa

from . import models as m
from .import_template import canonical_header
from .storage import remove_staged_file

LOG = logging.getLogger('cbd.import_cleanup')
CLEANUP_KEY = 'staged_cleanup'
COMMIT_QUEUE = 'cbd_staged_import_cleanup'


def queue_for_discard(notes, batch, retained_rows):
    """Keep the original file manifest for any rows that remain in the batch."""
    notes = dict(notes)
    queued = {source['id']: source for source in notes.get(CLEANUP_KEY, ())}
    sources = notes.get('sources', ())
    if retained_rows:
        referenced = set()
        for row in retained_rows:
            for label, value in json.loads(row['source_payload']).items():
                if canonical_header(label) == 'source_file_name' and value:
                    referenced.add(str(value).strip())
        discarded_ids = set(notes.get('discarded_source_ids', ()))
        for source in sources:
            if source['file_name'] not in referenced and source['id'] not in discarded_ids:
                queued[source['id']] = {'id': source['id'], 'file_name': source['file_name']}
                discarded_ids.add(source['id'])
        if discarded_ids:
            notes['discarded_source_ids'] = sorted(discarded_ids)
    else:
        queued[batch['id']] = {'id': batch['id'], 'file_name': batch['source_file']}
        for source in sources:
            queued[source['id']] = {'id': source['id'], 'file_name': source['file_name']}
        for key in ('sources', 'workbook_sha256', 'discarded_source_ids'):
            notes.pop(key, None)
    if queued:
        notes[CLEANUP_KEY] = list(queued.values())
    return notes


def schedule_cleanup(db, storage, batch_id):
    """Queue a fast pass for request commit. The manifest remains the retry source."""
    if COMMIT_QUEUE in db.info:
        db.info[COMMIT_QUEUE][batch_id] = storage


def cleanup_pending(db, storage, batch_id=None):
    """Process committed file deletions, retrying only entries that could not be removed."""
    from .combined_import import manifest
    batch = m.migration_batch
    has_cleanup = batch.c.reconciliation_notes.contains(f'"{CLEANUP_KEY}":')
    candidates = sa.select(batch.c.id).where(has_cleanup)
    if batch_id is not None:
        candidates = candidates.where(batch.c.id == batch_id)
    removed = 0
    for identifier in db.execute(candidates).scalars().all():
        payload = db.execute(sa.select(batch.c.reconciliation_notes).where(
            batch.c.id == identifier, has_cleanup).with_for_update(skip_locked=True)).scalar_one_or_none()
        if not payload:
            continue
        notes = manifest({'reconciliation_notes': payload})
        if not notes:
            continue
        queued = notes.get(CLEANUP_KEY, [])
        failed = []
        for source in queued:
            try:
                remove_staged_file(storage, source['id'], source['file_name'])
            except (OSError, ValueError, RuntimeError):
                LOG.warning('Staged import file cleanup failed for batch %s. Cleanup will retry.', identifier)
                failed.append(source)
        if failed == queued:
            continue
        removed += len(queued) - len(failed)
        if failed:
            notes[CLEANUP_KEY] = failed
        else:
            notes.pop(CLEANUP_KEY, None)
        db.execute(batch.update().where(batch.c.id == identifier).values(reconciliation_notes=json.dumps(notes)))
    return removed
