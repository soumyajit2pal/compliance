"""Reconcile approved imports and retained assignments for a department's obligation."""

from calendar import monthrange
from datetime import date, timedelta

import sqlalchemy as sa
from fastapi import HTTPException

from . import models as m


def one_time(obligation):
    return obligation['obligation_nature'] == 'ONE_TIME'


def compatible_obligation_ids(db, obligation):
    """A different requirement must have independent coverage, even when it shares a code."""
    versions = m.compliance_obligation.c
    text_fields = ('statement', 'internal_interpretation', 'evidence_standard')
    candidates = db.execute(sa.select(versions.id, *(versions[key] for key in text_fields))
        .where(versions.code == obligation['code'], versions.primary_clause_id == obligation['primary_clause_id'],
            versions.frequency_id == obligation['frequency_id'], versions.obligation_nature == obligation['obligation_nature'],
            versions.approval_status == 'APPROVED')).mappings()
    return [row['id'] for row in candidates if all(row[key] == obligation[key] for key in text_fields)]


def history_rows(db, obligation, unit_id=None):
    table = m.historical_compliance
    query = sa.select(table).where(table.c.obligation_id.in_(compatible_obligation_ids(db, obligation)))
    if unit_id is not None:
        query = query.where(table.c.org_unit_id == unit_id)
    return [dict(row) for row in db.execute(query.order_by(table.c.period_from, table.c.period_to,
        table.c.id)).mappings()]


def overlaps(row, start, end):
    return row['period_from'] <= end and row['period_to'] >= start


def overlapping_history(db, obligation, unit_id, start, end):
    return [row for row in history_rows(db, obligation, unit_id)
            if one_time(obligation) or overlaps(row, start, end)]


def existing_work(db, obligation, unit_id, start=None, end=None, *, exact=False):
    action = m.action.c
    query = sa.select(action.id, action.code, action.obligation_id, action.owner_unit_id,
        action.period_from, action.period_to, action.action_type, action.record_status).where(
            action.obligation_id.in_(compatible_obligation_ids(db, obligation)), action.owner_unit_id == unit_id,
            action.record_status != 'CANCELLED')
    if exact:
        query = query.where(action.period_from == start, action.period_to == end)
    elif start is not None and not one_time(obligation):
        query = query.where(action.period_from <= end, action.period_to >= start)
    return [dict(row) for row in db.execute(query.order_by(action.period_from, action.period_to, action.id)).mappings()]


def require_uncovered(db, obligation, unit_id, start, end, *, historical_record_id=None, exclude_id=None):
    """Check under the continuing-obligation lock shared with import verification."""
    covered = overlapping_history(db, obligation, unit_id, start, end)
    verified = [row for row in covered if row['disposition'] == 'VERIFIED']
    if verified:
        span = f"{verified[0]['period_from']:%d %b %Y} to {verified[0]['period_to']:%d %b %Y}"
        message = ('This one-time requirement already has verified historical compliance for the department.'
                   if one_time(obligation) else f'This period overlaps verified historical compliance ({span}). Choose an uncovered period.')
        raise HTTPException(409, message)
    outstanding = [row for row in covered if row['disposition'] == 'OUTSTANDING']
    if historical_record_id and not any(row['id'] == historical_record_id
           and (row['period_from'], row['period_to']) == (start, end) for row in outstanding):
        raise HTTPException(409, 'Choose the department and reporting dates on the outstanding historical item.')
    if outstanding:
        matches = existing_work(db, obligation, unit_id, start, end)
        if any(row['id'] != exclude_id for row in matches):
            raise HTTPException(409, 'A work assignment already covers or overlaps this outstanding historical item.')


def _first_uncovered(start, occupied):
    """Return the first day on or after start outside the known coverage."""
    for first, last in occupied:
        if first > start:
            return start
        if last >= start:
            if last == date.max:
                return None
            start = last + timedelta(days=1)
    return start


def calendar_period(frequency, day, effective_from):
    if frequency == 'DAILY':
        return max(day, effective_from), day
    if frequency == 'WEEKLY':
        start = day - timedelta(days=day.weekday())
        return max(start, effective_from), start + timedelta(days=6)
    months = {'MONTHLY': 1, 'QUARTERLY': 3, 'HALF_YEARLY': 6, 'ANNUAL': 12}.get(frequency)
    if months is None:
        return None, None
    first_month = ((day.month - 1) // months) * months + 1
    last_month = first_month + months - 1
    start = day.replace(month=first_month, day=1)
    end = day.replace(month=last_month, day=monthrange(day.year, last_month)[1])
    return max(start, effective_from), end


def resolve_period(obligation, history, work, calendar_period):
    """Prefer retained outstanding work, then the earliest gap in the recorded cadence."""
    verified = [row for row in history if row['disposition'] == 'VERIFIED']
    if one_time(obligation) and verified:
        return None, None, {'historical_one_time_complete': True}
    occupied = sorted((row['period_from'], row['period_to'])
                      for row in [*verified, *work] if row['period_from'] and row['period_to'])
    for row in history:
        start, end = row['period_from'], row['period_to']
        if row['disposition'] == 'OUTSTANDING' and not (
            (one_time(obligation) and work) or any(first <= end and last >= start for first, last in occupied)
        ):
            return start, end, {'historical_period_suggestion': True, 'historical_record_id': row['id']}
    anchor = calendar_period(min(row['period_from'] for row in history))[0]
    if anchor is None:
        return None, None, {}
    start = _first_uncovered(anchor, occupied)
    effective_to = obligation.get('effective_to')
    if start is None or (effective_to is not None and start >= effective_to):
        return None, None, {}
    _, end = calendar_period(start)
    next_occupied = next((first for first, _ in occupied if first > start), None)
    if next_occupied is not None:
        end = min(end, next_occupied - timedelta(days=1))
    if effective_to is not None:
        end = min(end, effective_to - timedelta(days=1))
    return start, end, {'historical_period_suggestion': True}
