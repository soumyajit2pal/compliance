"""Correction assignments retained with the review cycle that returned a Draft."""

import sqlalchemy as sa
from fastapi import HTTPException

from . import models as m, team_workflow
from .events import audit, new_id, notify, now


STAGE = 'DRAFT_CORRECTION'
ASSIGNED_EVENT = 'OBLIGATION_CORRECTION_ASSIGNED'
RETURN_DECISIONS = ('RETURN', 'OBJECT')


def regulatory_owner(db, row):
    owner = m.obligation_owner.c
    return db.execute(sa.select(owner.user_id).where(
        owner.obligation_id == row['id'], owner.org_unit_id == row['regulatory_owner_unit_id'],
        owner.owner_role == 'REGULATORY', owner.primary_owner_flag == 1,
        owner.approval_status != 'WITHDRAWN', owner.ended_by_change_id.is_(None),
    ).order_by(owner.created_at.desc(), owner.id.desc()).limit(1)).scalar_one_or_none()


def latest_returned(db, identifiers):
    """Choose the latest review before checking its outcome or serving a stored correction."""
    workflows = {}
    workflow = m.workflow_instance.c
    for start in range(0, len(identifiers), 900):
        latest = sa.select(workflow.id, workflow.entity_id, workflow.record_status, workflow.started_by,
            sa.func.row_number().over(partition_by=workflow.entity_id,
                order_by=(workflow.started_at.desc(), workflow.created_at.desc(), workflow.id.desc())).label('position'),
        ).where(workflow.entity_type == 'obligation', workflow.entity_id.in_(identifiers[start:start + 900])).subquery()
        workflows.update((row['entity_id'], row) for row in db.execute(sa.select(latest).where(
            latest.c.position == 1, latest.c.record_status == 'RETURNED')).mappings())
    return workflows


def open_assignment(db, workflow_id):
    task = m.workflow_action.c
    return db.execute(sa.select(task.id, task.assignee_user_id, m.user.c.full_name)
        .join(m.user, m.user.c.id == task.assignee_user_id)
        .where(task.instance_id == workflow_id, task.stage == STAGE, task.decision.is_(None))).mappings().one_or_none()


def require_sources(db, row, actor):
    from . import obligations

    obligations.source(db, actor, row['primary_clause_id'])
    obligations.require_citations(db, actor, row['id'])


def get_eligible(db, row, identifier):
    if not identifier:
        return None
    from . import obligations

    try:
        candidate = obligations.eligible(db, identifier, 'AUTHOR', row['regulatory_owner_unit_id'])
        require_sources(db, row, candidate)
    except HTTPException as error:
        if error.status_code in {401, 403, 404, 422}:
            return None
        raise
    return candidate


def default_author(db, row, submitter, owner):
    return get_eligible(db, row, submitter) or (get_eligible(db, row, owner) if owner != submitter else None)


def add_assignment(db, workflow_id, assignee, reason=None):
    assignment_id = new_id()
    # This stage has no deadline. due_at is required for retained workflow actions and is not shown for corrections.
    db.execute(m.workflow_action.insert().values(id=assignment_id, instance_id=workflow_id, stage=STAGE,
        assignee_user_id=assignee, due_at=now(), comments=reason))
    return assignment_id


def assign_after_return(db, row, workflow, owner):
    candidate = default_author(db, row, workflow['started_by'], owner)
    if candidate:
        add_assignment(db, workflow['id'], candidate.id)
        return candidate.id
    return None


def can_reassign(db, row, actor, assignee, assignee_eligible, owner):
    if actor.delegation or not actor.covers(row['regulatory_owner_unit_id'], {'AUTHOR'}):
        return False
    try:
        require_sources(db, row, actor)
    except HTTPException as error:
        if error.status_code in {401, 403, 404, 422}:
            return False
        raise
    if actor.id in {assignee, owner}:
        return True
    return not assignee_eligible and not get_eligible(db, row, owner)


def project(db, row, workflow, actor=None):
    task = m.workflow_action.c
    returned = db.execute(sa.select(task.decision, task.comments).where(task.instance_id == workflow['id'],
        task.decision.in_(RETURN_DECISIONS)).order_by(task.acted_at.desc(), task.id.desc()).limit(1)).mappings().one_or_none()
    if not returned:
        return None
    assigned = open_assignment(db, workflow['id'])
    owner = regulatory_owner(db, row)
    candidate = get_eligible(db, row, assigned['assignee_user_id']) if assigned else default_author(db, row, workflow['started_by'], owner)
    assignee_id = assigned['assignee_user_id'] if assigned else candidate.id if candidate else None
    assignee_name = assigned['full_name'] if assigned else candidate.user['full_name'] if candidate else None
    return {'workflow_id': workflow['id'], 'assignment_id': assigned['id'] if assigned else None,
        'assignee_user_id': assignee_id, 'assignee_name': assignee_name, 'assignee_eligible': bool(candidate),
        'reason': returned['comments'], 'outcome': returned['decision'],
        'can_reassign': bool(actor and can_reassign(db, row, actor, assignee_id, bool(candidate), owner))}


def current(db, row, actor=None):
    if row['approval_status'] != 'DRAFT' or row['record_status'] != 'DRAFT':
        return None
    workflow = latest_returned(db, [row['id']]).get(row['id'])
    return project(db, row, workflow, actor) if workflow else None


def resolve_for_handoff(db, row, actor):
    value = current(db, row, actor)
    if not value:
        raise HTTPException(409, 'This obligation no longer has a returned Draft to correct.')
    if not value['can_reassign']:
        raise HTTPException(403, 'Only the correction assignee or the Regulatory owner can hand off this correction while they have access.')
    return value


def candidates(db, row, actor):
    resolve_for_handoff(db, row, actor)
    people = team_workflow.role_candidates(db, row['regulatory_owner_unit_id'], 'AUTHOR', set(),
        lambda candidate: require_sources(db, row, candidate))
    return [{'id': person.id, 'full_name': person.user['full_name'], 'username': person.user['username']}
        for person in sorted(people, key=lambda person: (person.user['full_name'].casefold(), person.user['username']))]


def finish_assignment(db, assignment_id, actor, decision):
    if assignment_id:
        db.execute(m.workflow_action.update().where(m.workflow_action.c.id == assignment_id,
            m.workflow_action.c.decision.is_(None)).values(decision=decision, acted_by=actor.actual_id, acted_at=now()))


def finish_current(db, row, actor, decision):
    workflow = latest_returned(db, [row['id']]).get(row['id'])
    if workflow and (assignment := open_assignment(db, workflow['id'])):
        finish_assignment(db, assignment['id'], actor, decision)


def reassign(db, row, actor, payload):
    before = resolve_for_handoff(db, row, actor)
    if (payload.workflow_id, payload.expected_assignment_id) != (before['workflow_id'], before['assignment_id']):
        raise HTTPException(409, 'This correction assignment changed. Refresh before handing it off.')
    candidate = get_eligible(db, row, payload.assignee_user_id)
    if not candidate:
        raise HTTPException(422, 'Choose an eligible Author with access to every cited source.')
    if before['assignee_user_id'] == candidate.id:
        raise HTTPException(422, 'Choose a different Author for this correction.')
    workflow_id = before['workflow_id']
    finish_assignment(db, before['assignment_id'], actor, 'REASSIGNED')
    assignment_id = add_assignment(db, workflow_id, candidate.id, payload.reason)
    audit(db, actor, 'obligation', row['id'], 'CORRECTION_REASSIGNED',
        old={'assignment_id': before['assignment_id'], 'assignee_user_id': before['assignee_user_id']},
        new={'assignment_id': assignment_id, 'assignee_user_id': candidate.id, 'workflow_id': workflow_id}, reason=payload.reason)
    notify(db, 'obligation', row['id'], candidate.id, ASSIGNED_EVENT, f'{workflow_id}:CORRECTION:{assignment_id}')
    return current(db, row, actor)
