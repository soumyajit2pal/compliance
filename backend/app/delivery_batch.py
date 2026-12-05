"""Create separate governed work items from one confirmed department selection."""

import sqlalchemy as sa
from fastapi import HTTPException

from . import delivery as d, historical_coverage, models as m

WORK_TYPES = {'IMPLEMENTATION', 'PERIODIC_REVIEW', 'CORRECTIVE', 'FOLLOW_UP'}


def existing(db, actor, obligation_id, start, end, action_type):
    d.fail(start <= end and action_type in WORK_TYPES, 'Choose a valid reporting period and work type.')
    scopes = d.assignment_scopes(db, actor, obligation_id)['unit_ids']
    if not scopes:
        return []
    # Keep the existing uniqueness criteria and the same scoped authorisations as the form.
    action = m.action.c
    scope_filter = sa.or_(*(action.owner_unit_id.in_(scopes[index:index + 900])
                          for index in range(0, len(scopes), 900)))
    assigned = [dict(record) for record in db.execute(sa.select(action.id, action.code, action.owner_unit_id)
        .where(action.obligation_id == obligation_id, scope_filter, action.period_from == start,
               action.period_to == end, action.action_type == action_type,
               action.record_status != 'CANCELLED')).mappings()]
    obligation = d.obl.read(db, actor, obligation_id)
    one_time = historical_coverage.one_time(obligation)
    retained = [row for row in historical_coverage.history_rows(db, obligation) if row['org_unit_id'] in scopes]
    covered = [{'historical_record_id': row['id'], 'owner_unit_id': row['org_unit_id']}
        for row in retained if row['disposition'] == 'VERIFIED'
        and (one_time or historical_coverage.overlaps(row, start, end))]
    outstanding_units = {row['org_unit_id'] for row in retained if row['disposition'] == 'OUTSTANDING'
        and (one_time or historical_coverage.overlaps(row, start, end))}
    assigned_ids = {row['id'] for row in assigned}
    for unit in sorted(outstanding_units):
        for row in historical_coverage.existing_work(db, obligation, unit, start, end):
            if row['id'] not in assigned_ids:
                assigned.append({key: row[key] for key in ('id', 'code', 'owner_unit_id')})
    return [*assigned, *covered]


def assign(db, actor, payload):
    first = payload.assignments[0]
    d.obl.read(db, actor, first.obligation_id, True)
    results = []
    # The single-assignment service uses the same obligation lock. A row error
    # rolls back the entire selection, including code allocation and notifications.
    with db.begin_nested():
        for row in payload.assignments:
            try:
                results.append({'unit_id': row.owner_unit_id,
                                **d.create(db, actor, row)})
            except HTTPException as exc:
                if exc.status_code not in {403, 404, 409, 422}:
                    raise
                raise HTTPException(exc.status_code, {'unit_id': row.owner_unit_id, 'message': exc.detail}) from None
    return {'items': results}
