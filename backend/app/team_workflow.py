"""Independent workflow decisions, named handovers, and shared role queues."""
import sqlalchemy as sa
from fastapi import HTTPException

from . import models as m
from .access import actor_for
from .bank_time import today
from .events import audit, new_id, notify, now


def contributors(db, entity, record):
    from .delegations import PREPARATION

    event = m.audit_log.c
    preparation = sa.and_(event.entity_type == entity, event.entity_id == record['id'],
                          event.action.in_(PREPARATION[entity]))
    if entity == 'version' and not record['supersedes_version_id']:
        preparation = sa.or_(preparation, sa.and_(event.entity_type == 'instrument',
            event.entity_id == record['instrument_id'], event.action.in_(['REGISTERED', 'DRAFT_UPDATED'])))
    actors = db.execute(sa.select(event.actor_user_id, event.on_behalf_of_user_id).where(preparation))
    return {record['created_by'], *(person for row in actors for person in row if person)}


def decision_role(stage):
    return {'COMPLIANCE_REVIEW': 'REVIEWER', 'FINAL_APPROVAL': 'APPROVER'}.get(stage)


def candidate_decision_tasks(actor):
    task = m.workflow_action.c
    named = task.assignee_user_id == actor.id
    if actor.delegation:
        return named
    return sa.or_(named, task.required_role.in_(actor.roles))


def matches_decision(actor, unit, task, legacy_role):
    role = task.get('required_role')
    if role:
        return not actor.delegation and actor.covers(unit, {role})
    return task['assignee_user_id'] == actor.id and actor.covers(unit, {legacy_role})


def role_candidates(db, unit, role, excluded, visible):
    day = today()
    grant = m.user_role.c
    users = db.execute(sa.select(grant.user_id).join(m.role, m.role.c.id == grant.role_id)
        .join(m.user, m.user.c.id == grant.user_id)
        .where(m.role.c.code == role, m.role.c.active_flag == 1, m.user.c.active_flag == 1,
            grant.effective_from <= day, sa.or_(grant.effective_to.is_(None), grant.effective_to > day))
        .distinct()).scalars()
    candidates = []
    for identifier in users:
        if identifier in excluded:
            continue
        try:
            candidate = actor_for(db, identifier)
            if not candidate.covers(unit, {role}) or any(candidate.user.get(flag) for flag in (
                'must_change_password_flag', 'needs_email_confirmation_flag', 'needs_department_selection_flag',
            )):
                continue
            visible(candidate)
        except HTTPException as error:
            if error.status_code not in {401, 403, 404}:
                raise
            continue
        candidates.append(candidate)
    return candidates


def role_name(role):
    return {'APPROVER': 'Approver', 'REVIEWER': 'Compliance Reviewer', 'CCO': 'CCO'}[role]


def require_role_queue(db, unit, role, excluded, visible):
    candidates = role_candidates(db, unit, role, excluded, visible)
    if not candidates:
        raise HTTPException(422, f'No independent {role_name(role)} has access to this record and its sources. Check Users & access.')
    return candidates


def recorded_deciders(db, instance_id, stages):
    task = m.workflow_action.c
    return set(db.execute(sa.select(task.acted_by).where(task.instance_id == instance_id,
        task.stage.in_(stages), task.decision.in_(['REVIEW', 'ACCEPT']), task.acted_by.is_not(None))).scalars())


def can_reassign(actor, unit, stage, excluded):
    role = decision_role(stage)
    return bool(role and not actor.delegation and not (actor.parties & set(excluded)) and actor.covers(unit, {role}))


def other_assignees(db, task):
    actions = m.workflow_action.c
    return set(db.execute(sa.select(actions.assignee_user_id).where(actions.instance_id == task['instance_id'],
        actions.stage != task['stage'], actions.decision.is_(None))).scalars())


def reassign(db, actor, entity, identifier, task, recipient, reason, *, notification=None):
    if task.get('required_role'):
        raise HTTPException(409, 'This decision belongs to a role queue. Manage eligibility in Users & access.')
    db.execute(m.workflow_action.update().where(m.workflow_action.c.id == task['id']).values(
        decision='DELEGATED', comments=reason, acted_by=actor.actual_id, acted_at=now()))
    replacement = new_id()
    db.execute(m.workflow_action.insert().values(id=replacement, instance_id=task['instance_id'],
        stage=task['stage'], assignee_user_id=recipient, due_at=task['due_at']))
    audit(db, actor, entity, identifier, 'TASK_DELEGATED', old={'recipient':task['assignee_user_id'], 'task_id':task['id']},
          new={'recipient':recipient, 'task_id':replacement, 'stage':task['stage']}, reason=reason)
    target, target_id, event = notification or (entity, identifier, 'TASK_DELEGATED')
    notify(db, target, target_id, recipient, event, task['instance_id']+':DELEGATE:'+replacement)
