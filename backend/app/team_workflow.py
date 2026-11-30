"""Department draft contributors and reassignment of named decisions."""
import sqlalchemy as sa

from . import models as m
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


def can_reassign(actor, unit, stage, excluded):
    role = decision_role(stage)
    return bool(role and not actor.delegation and not (actor.parties & set(excluded)) and actor.covers(unit, {role}))


def other_assignees(db, task):
    actions = m.workflow_action.c
    return set(db.execute(sa.select(actions.assignee_user_id).where(actions.instance_id == task['instance_id'],
        actions.stage != task['stage'], actions.decision.is_(None))).scalars())


def reassign(db, actor, entity, identifier, task, recipient, reason, *, notification=None):
    db.execute(m.workflow_action.update().where(m.workflow_action.c.id == task['id']).values(
        decision='DELEGATED', comments=reason, acted_by=actor.actual_id, acted_at=now()))
    replacement = new_id()
    db.execute(m.workflow_action.insert().values(id=replacement, instance_id=task['instance_id'],
        stage=task['stage'], assignee_user_id=recipient, due_at=task['due_at']))
    audit(db, actor, entity, identifier, 'TASK_DELEGATED', old={'recipient':task['assignee_user_id'], 'task_id':task['id']},
          new={'recipient':recipient, 'task_id':replacement, 'stage':task['stage']}, reason=reason)
    target, target_id, event = notification or (entity, identifier, 'TASK_DELEGATED')
    notify(db, target, target_id, recipient, event, task['instance_id']+':DELEGATE:'+replacement)
