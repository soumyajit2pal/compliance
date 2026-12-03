"""Review mixed-period work and hand off the later part without changing its source record."""
import json
from datetime import timedelta

import sqlalchemy as sa
from fastapi import HTTPException

from . import clause_reassessment, delivery as d, delivery_cutover, models as m
from .events import audit, record_audit


REVIEW_ENTITY = 'action_cutover_split'
REVIEWED = 'PERIOD_SPLIT_REVIEWED'
REVISED = 'PERIOD_SPLIT_REVIEW_REVISED'


def _last_review(db, identifier):
    event = m.audit_log.c
    condition = sa.and_(event.entity_type == REVIEW_ENTITY, event.entity_id == identifier,
                        event.action.in_((REVIEWED, REVISED)))
    reviews = record_audit(db, condition)
    records = [(row, json.loads(row['new_value'])) for row in reviews]
    return max(records, key=lambda item: item[1]['edit_revision'], default=(None, None))


def _matches(review, cutover):
    return bool(review and cutover and review['later_period']['from'] == str(cutover['effective_from'])
                and review['replacement_obligation_id'] == cutover['replacement_obligation_id'])


def _visible_transition(cutover):
    return bool(cutover and cutover['status'] == delivery_cutover.PERIOD_SPLIT
                and cutover['effective_from'] and cutover['replacement_obligation_id'])


def can_review(actor, action, obligation):
    return (d.is_assigned_reviewer(actor, action, obligation)
            and not actor.parties & {action['owner_user_id'], action['created_by']})


def needs_review(db, action, cutover):
    if not _visible_transition(cutover):
        return False
    _, review = _last_review(db, action['id'])
    return not _matches(review, cutover)


def _periods(action, first_later_day):
    return {'earlier_period': {'from': action['period_from'], 'to': first_later_day - timedelta(days=1)},
            'later_period': {'from': first_later_day, 'to': action['period_to']}}


def _retained_scope(db, actor, review):
    try:
        d.obl.read(db, actor, review['replacement_obligation_id'])
        for clause_id in review['clause_ids']:
            clause_reassessment.reference(db, actor, clause_id)
    except HTTPException as error:
        if error.status_code not in {403, 404}:
            raise
        return False
    return True


def _period_links(db, original, review, *, include_cancelled=False):
    later = review['later_period']
    return [row for row in d.linked_cutover_replacements(db, original['id'], include_cancelled=include_cancelled)
            if (row['obligation_id'], row['owner_unit_id'], str(row['period_from']), str(row['period_to'])) ==
               (review['replacement_obligation_id'], original['owner_unit_id'], later['from'], later['to'])]


def _assignment_blocker(db, actor, action, obligation, change, hold):
    if hold:
        return 'The original assignment is on hold for a cancellation decision.'
    if not d.can_assign(actor, obligation, action['owner_unit_id']):
        return 'Ask someone authorised to assign work for this department.'
    successor = d.obl.read(db, actor, change['replacement_obligation_id'])
    if not d.can_assign(actor, successor, action['owner_unit_id']):
        return 'Ask someone authorised to assign work under the replacement obligation.'
    if blocker := d.cutover_period_blocker({'period_from': change['effective_from'], 'period_to': action['period_to']}, successor):
        return blocker
    try:
        d.current_obligation(db, actor, successor, action['owner_unit_id'])
    except HTTPException as error:
        if error.status_code not in {403, 409, 422}:
            raise
        return error.detail
    return None


def context(db, actor, action, obligation, cutover, cancellation, linked):
    active = _visible_transition(cutover)
    event, saved = _last_review(db, action['id']) if active or obligation['record_status'] == 'SUPERSEDED' else (None, None)
    if not active and (not saved or not _retained_scope(db, actor, saved)):
        return None
    if active and not _matches(saved, cutover):
        event = saved = None
    reviews = ('earlier_basis', 'later_basis', 'replacement_required')
    review = ({**{key: saved[key] for key in reviews}, 'reviewed_by': event['actor_user_id'],
               'reviewer_name': event['actor_name'], 'reviewed_at': event['event_at']}
              if saved else None)
    periods = (_periods(action, cutover['effective_from']) if active
               else {key: saved[key] for key in ('earlier_period', 'later_period')})
    all_links = _period_links(db, action, saved, include_cancelled=True) if saved else []
    records = [row for row in all_links if row['record_status'] != 'CANCELLED']
    assignment_pending = bool(active and review and review['replacement_required'] and not records)
    blocker = _assignment_blocker(db, actor, action, obligation, cutover, cancellation) if assignment_pending else None
    replacement = linked if linked and any(record['id'] == linked['id'] for record in records) else None
    reviewable = bool(active and not cancellation and can_review(actor, action, obligation))
    return {**periods, 'review': review, 'replacement': replacement,
            'can_review': reviewable and not review,
            'can_revise_review': reviewable and bool(review) and not all_links,
            'can_assign_replacement': assignment_pending and not blocker, 'assignment_blocker': blocker}


def record_review(db, actor, identifier, payload):
    action, obligation = d.read(db, actor, identifier, True)
    d.revision(action, payload)
    d.fail(can_review(actor, action, obligation),
           'Only the independent assigned Compliance reviewer can review this period split.', 403)
    d.require_work_not_on_hold(db, action)
    change = delivery_cutover.for_action(db, actor, action, obligation, include_reference=True)
    d.fail(_visible_transition(change), 'An approved, visible clause change and a period spanning it are required.', 409)
    _, current = _last_review(db, identifier)
    has_review = _matches(current, change)
    if payload.revise:
        d.fail(has_review, 'Record the first Compliance review for this period split before revising it.', 409)
        d.fail(not _period_links(db, action, current, include_cancelled=True),
               'The split review cannot be revised after later work is linked.', 409)
    else:
        d.fail(not has_review, 'The Compliance review for this period split is already recorded.', 409)
    event_name = REVISED if payload.revise else REVIEWED
    audit(db, actor, REVIEW_ENTITY, identifier, event_name, old=current if payload.revise else None, new={
        **_periods(action, change['effective_from']), 'replacement_obligation_id': change['replacement_obligation_id'],
        'clause_ids': change['clause_ids'], 'edit_revision': action['edit_revision'] + 1,
        'earlier_basis': payload.earlier_basis, 'later_basis': payload.later_basis,
        'replacement_required': payload.replacement_required})
    d.update(db, actor, action, {}, event_name)
    return {'ok': True}


def validate_replacement(db, actor, original, obligation, replacement, unit, start, end, *, change=None, existing_id=None):
    change = change or delivery_cutover.for_action(db, None, original, obligation, include_closed=True)
    if not change or change['status'] != delivery_cutover.PERIOD_SPLIT:
        return False
    d.fail(replacement['id'] == change['replacement_obligation_id'],
           'Choose the Active replacement obligation reviewed for the period split.', 409)
    # The successor and its retained predecessor use one obligation family lock.
    original = d.repo.one(db, m.action, original['id'], True)
    d.fail(original['record_status'] in d.OPEN, 'The original period split is already closed.', 409)
    d.require_work_not_on_hold(db, original)
    _, review = _last_review(db, original['id'])
    d.fail(_matches(review, change) and review['replacement_required'],
           'Compliance must record that the later period needs an assignment before linking replacement work.', 409)
    d.fail(_retained_scope(db, actor, review), 'The reviewed replacement and its source must be visible.', 403)
    d.fail((unit, start, end) == (original['owner_unit_id'], change['effective_from'], original['period_to']),
           'Use the original department and the exact later reporting dates reviewed by Compliance.', 409)
    if blocker := d.cutover_period_blocker({'period_from': start, 'period_to': end}, replacement):
        raise HTTPException(409, blocker)
    d.fail(not any(row['id'] != existing_id for row in _period_links(db, original, review)),
           'The later period already has linked work.', 409)
    return True
