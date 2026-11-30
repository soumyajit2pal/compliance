"""Resolve the approved wording reused by an edition's clause occurrence."""
import sqlalchemy as sa

from . import models as m


def hydrate_wording(db, rows):
    mapped = [row for row in rows if row.get('wording_revision_id') and 'clause_text' in row]
    ids = sorted({row['wording_revision_id'] for row in mapped})
    if not ids:
        return
    clause = m.regulatory_clause.c
    wording = {}
    for start in range(0, len(ids), 900):
        for identifier, text in db.execute(sa.select(clause.id, clause.clause_text).where(
                clause.id.in_(ids[start:start + 900]))):
            wording[identifier] = text
    for row in mapped:
        row['clause_text'] = wording[row['wording_revision_id']]
