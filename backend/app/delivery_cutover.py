"""Determine the approved regulatory cutover for work on retained revisions."""
from collections import defaultdict

import sqlalchemy as sa
from fastapi import HTTPException

from . import clause_reassessment, models as m, obligations
from .bank_time import today


PRE_CUTOVER = 'PRE_CUTOVER'
REPLACEMENT_NEEDED = 'REPLACEMENT_NEEDED'
PERIOD_SPLIT = 'PERIOD_SPLIT'
OPEN = {'OPEN', 'IN_PROGRESS', 'PENDING_VALIDATION'}


def _in_batches(values):
    values = sorted(set(values))
    for start in range(0, len(values), 900):
        yield values[start:start + 900]


def _effective(row, day):
    return (row['effective_from'] <= day
            and (row['effective_to'] is None or day < row['effective_to']))


def _historical_work(action, obligation, day, include_closed):
    return ((include_closed or action['record_status'] in OPEN) and action['period_from'] and action['period_to']
            and action['period_from'] <= action['period_to']
            and obligation['record_status'] == 'SUPERSEDED'
            and obligation['approval_status'] == 'APPROVED' and obligation['effective_to']
            and obligation['effective_from'] < obligation['effective_to'] <= day)


def _lineages(db, codes, day):
    """Return the continuing active revision and its approved predecessor chain."""
    row = m.compliance_obligation.c
    families = defaultdict(dict)
    active = defaultdict(list)
    for batch in _in_batches(codes):
        query = sa.select(row.id, row.code, row.record_status, row.version_number, row.primary_clause_id,
                          row.supersedes_obligation_id, row.effective_from, row.effective_to,
                          row.regulatory_owner_unit_id, row.business_owner_unit_id).where(
            row.code.in_(batch), row.approval_status == 'APPROVED',
            row.record_status.in_(('ACTIVE', 'SUPERSEDED')),
        )
        for value in db.execute(query).mappings():
            families[value['code']][value['id']] = value
            if value['record_status'] == 'ACTIVE' and _effective(value, day):
                active[value['code']].append(value)
    result = {}
    for code, choices in active.items():
        if len(choices) != 1:
            continue
        current, = choices
        lineage = [current]
        while previous := families[code].get(lineage[-1]['supersedes_obligation_id']):
            if (previous['record_status'] != 'SUPERSEDED'
                    or previous['version_number'] >= lineage[-1]['version_number']):
                break
            lineage.append(previous)
        result[code] = lineage
    return result


def _citation_periods(db, identifiers):
    citations = defaultdict(list)
    row = m.obligation_clause_map.c
    for batch in _in_batches(identifiers):
        query = sa.select(row.obligation_id, row.clause_id, row.effective_from, row.effective_to).where(
            row.obligation_id.in_(batch), row.link_type.in_(('PRIMARY', 'SUPPORTING')),
        )
        for mapping in db.execute(query).mappings():
            citations[mapping['obligation_id']].append(mapping)
    return citations


def _citations(obligation, mappings, day, *, immediately_before=False):
    result = {obligation['primary_clause_id']}
    for row in mappings[obligation['id']]:
        if immediately_before:
            effective = (row['effective_from'] < day
                         and (row['effective_to'] is None or day <= row['effective_to']))
        else:
            effective = _effective(row, day)
        if effective:
            result.add(row['clause_id'])
    return result


def _effective_relationships(db, clause_ids, day):
    relationships = defaultdict(list)
    row = m.clause_relationship.c
    for batch in _in_batches(clause_ids):
        query = sa.select(row.id, row.source_clause_id, row.target_clause_id, row.relationship_type, row.effective_from).where(
            row.target_clause_id.in_(batch), row.approval_status == 'APPROVED',
            row.relationship_type.in_(('SUPERSEDES', 'REPEALS')), row.effective_from <= day,
            sa.or_(row.effective_to.is_(None), day < row.effective_to),
        )
        for relationship in db.execute(query).mappings():
            relationships[relationship['target_clause_id']].append(relationship)
    return relationships


def _transition(earlier, replacement_and_intermediate, mappings, relationships, day):
    replacement = replacement_and_intermediate[0]
    # Activation sets the earlier revision's end to the start of the revision
    # that actually replaced it, including when a future-approved draft was skipped.
    successors = [row for row in replacement_and_intermediate if row['effective_from'] == earlier['effective_to']
                  and _effective(row, row['effective_from'])]
    if len(successors) != 1:
        return None
    successor, = successors
    replacement_citations = _citations(replacement, mappings, day)
    successor_citations = _citations(successor, mappings, successor['effective_from'])
    old_candidates = {earlier['primary_clause_id'], *(row['clause_id'] for row in mappings[earlier['id']])}
    confirmed = []
    for old_clause in old_candidates - replacement_citations - successor_citations:
        for relationship in relationships[old_clause]:
            cutover = relationship['effective_from']
            if not earlier['effective_from'] < cutover <= earlier['effective_to']:
                continue
            if old_clause not in _citations(earlier, mappings, cutover, immediately_before=True):
                continue
            if relationship['relationship_type'] == 'SUPERSEDES' and relationship['source_clause_id'] not in successor_citations:
                continue
            confirmed.append(relationship)
    if not confirmed:
        return None
    first = min(confirmed, key=lambda row: (row['effective_from'], row['id']))
    return replacement, first


def _visible_context(db, actor, replacement, relationship):
    if actor is None:
        return relationship['effective_from'], replacement['id']
    try:
        for clause_id in (relationship['target_clause_id'], relationship['source_clause_id']):
            clause_reassessment.reference(db, actor, clause_id)
    except HTTPException as error:
        if error.status_code not in {403, 404}:
            raise
        return None, None
    try:
        obligations.require_visible(db, actor, replacement)
    except HTTPException as error:
        if error.status_code not in {403, 404}:
            raise
        return relationship['effective_from'], None
    return relationship['effective_from'], replacement['id']


def _status(action, earlier, cutover):
    if action['period_to'] < cutover:
        if earlier['effective_from'] <= action['period_from'] and action['period_to'] < earlier['effective_to']:
            return PRE_CUTOVER
        return None
    return REPLACEMENT_NEEDED if action['period_from'] >= cutover else PERIOD_SPLIT


def project(db, actor, records, *, day=None, include_reference=False, include_closed=False):
    """Project the cutover for eligible work; actor=None is for protected write checks."""
    day = day or today()
    candidates = [(action, earlier) for action, earlier in records if _historical_work(action, earlier, day, include_closed)]
    if not candidates:
        return {}
    lineages = _lineages(db, (earlier['code'] for _, earlier in candidates), day)
    mappings = _citation_periods(db, (row['id'] for lineage in lineages.values() for row in lineage))
    relationships = _effective_relationships(db, (
        clause for _, earlier in candidates
        for clause in (earlier['primary_clause_id'], *(row['clause_id'] for row in mappings[earlier['id']]))
    ), day)
    result, contexts = {}, {}
    for action, earlier in candidates:
        if earlier['id'] not in contexts:
            lineage = lineages.get(earlier['code'], [])
            predecessors = {row['id']: index for index, row in enumerate(lineage[1:], 1)}
            index = predecessors.get(earlier['id'])
            transition = _transition(earlier, lineage[:index], mappings, relationships, day) if index else None
            contexts[earlier['id']] = None
            if transition:
                replacement, relationship = transition
                contexts[earlier['id']] = (relationship, *_visible_context(db, actor, replacement, relationship))
        context = contexts[earlier['id']]
        if not context:
            continue
        relationship, visible_date, replacement_id = context
        status = _status(action, earlier, relationship['effective_from'])
        if status:
            result[action['id']] = {'status': status, 'effective_from': visible_date,
                                    'replacement_obligation_id': replacement_id}
            if include_reference and visible_date and replacement_id:
                result[action['id']]['clause_ids'] = [relationship['source_clause_id'], relationship['target_clause_id']]
    return result


def for_action(db, actor, action, obligation, *, day=None, include_reference=False, include_closed=False):
    return project(db, actor, [(action, obligation)], day=day,
                   include_reference=include_reference, include_closed=include_closed).get(action['id'])
