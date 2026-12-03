"""Read-side reassessment of obligations that cite an approved superseded clause."""
from collections import defaultdict
from urllib.parse import urlencode

import sqlalchemy as sa
from fastapi import HTTPException

from . import models as m, repository as repo
from .bank_time import today


FINDING = 'CLAUSE_SUPERSESSION_REASSESSMENT'
LABEL = 'Source change — reassessment required'


def _live_citation(mapping, day):
    return sa.and_(mapping.link_type.in_(('PRIMARY', 'SUPPORTING')),
                   mapping.effective_from <= day,
                   sa.or_(mapping.effective_to.is_(None), mapping.effective_to > day))


def _effective_active(row, day):
    return (row['record_status'] == 'ACTIVE' and row['approval_status'] == 'APPROVED'
            and row['effective_from'] <= day
            and (row['effective_to'] is None or row['effective_to'] > day))


def affected_obligations(db, target_clause_id):
    """Return candidate records for the Author notification after clause approval."""
    day = today()
    table, mapping = m.compliance_obligation, m.obligation_clause_map.c
    obligation = table.c
    exact_citation = sa.exists().where(mapping.obligation_id == obligation.id,
                                       mapping.clause_id == target_clause_id,
                                       _live_citation(mapping, day))
    query = sa.select(table).where(
        obligation.record_status == 'ACTIVE', obligation.approval_status == 'APPROVED',
        obligation.effective_from <= day,
        sa.or_(obligation.effective_to.is_(None), obligation.effective_to > day),
        sa.or_(obligation.primary_clause_id == target_clause_id, exact_citation),
    ).order_by(obligation.code, obligation.id)
    return [dict(row) for row in db.execute(query).mappings()]


def reference(db, actor, clause_id):
    """Return the exact citation display only after checking its source access."""
    clause = repo.one(db, m.regulatory_clause, clause_id)
    edition, instrument = repo.read_version(db, actor, clause['instrument_version_id'])
    path = 'clauses?' + urlencode({'instrument': instrument['id'], 'edition': edition['id'], 'clause': clause_id})
    return {'id': clause_id, 'reference': clause['source_clause_reference'] or clause['code'],
            'heading': clause['heading'], 'path': path}


def project(db, actor, records):
    """Group live approved relationships for the exact citations of effective records."""
    day = today()
    identifiers = [record['id'] for record in records if _effective_active(record, day)]
    obligation, mapping, relationship = m.compliance_obligation, m.obligation_clause_map, m.clause_relationship
    link = relationship.c
    approved_link = sa.and_(link.approval_status == 'APPROVED', link.relationship_type == 'SUPERSEDES',
                            sa.or_(link.effective_to.is_(None), link.effective_to > day))
    fields = (link.id.label('relationship_id'), link.effective_from, link.source_clause_id, link.target_clause_id)
    matches = []
    for start in range(0, len(identifiers), 900):
        batch = identifiers[start:start + 900]
        primary = sa.select(obligation.c.id.label('obligation_id'), *fields).select_from(
            obligation.join(relationship, obligation.c.primary_clause_id == link.target_clause_id)
        ).where(obligation.c.id.in_(batch), approved_link)
        cited = sa.select(mapping.c.obligation_id, *fields).select_from(
            mapping.join(relationship, mapping.c.clause_id == link.target_clause_id)
        ).where(mapping.c.obligation_id.in_(batch), _live_citation(mapping.c, day), approved_link)
        matches.extend(db.execute(primary.union(cited)).mappings())

    references, result = {}, defaultdict(list)

    def visible_reference(identifier):
        if identifier not in references:
            try:
                references[identifier] = reference(db, actor, identifier)
            except HTTPException as error:
                if error.status_code not in {403, 404}:
                    raise
                references[identifier] = None
        return references[identifier]

    for match in sorted(matches, key=lambda row: (row['effective_from'], row['relationship_id'])):
        earlier = visible_reference(match['target_clause_id'])
        replacement = visible_reference(match['source_clause_id'])
        notices = result[match['obligation_id']]
        if earlier and replacement:
            notices.append({'relationship_id': match['relationship_id'], 'effective_from': match['effective_from'],
                            'overdue': match['effective_from'] <= day,
                            'earlier_clause': earlier, 'replacement_clause': replacement})
        elif not any(notice.get('restricted') for notice in notices):
            notices.append({'restricted': True})
    return result
