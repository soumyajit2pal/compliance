"""Authorised record links for in-app notifications and outbound mail."""
from fastapi import HTTPException
import sqlalchemy as sa

from . import clause_interpretations, models as m, notification_families as families, obligation_corrections, repository as repo
from .user_access import current_access

CORRECTION_ASSIGNED = obligation_corrections.ASSIGNED_EVENT
OBLIGATION_OUTCOMES = {
    'OBLIGATION_RETURN': 'Obligation returned for correction',
    'OBLIGATION_OBJECT': 'Obligation returned after owner objection',
    'OBLIGATION_APPROVE': 'Obligation approved',
    'OBLIGATION_REJECT': 'Obligation rejected',
    CORRECTION_ASSIGNED: 'Obligation correction assigned to you',
}
OBLIGATION_RETURNS = {'OBLIGATION_RETURN', 'OBLIGATION_OBJECT'}


def obligation_outcome(db, actor, item, record):
    from . import obligations

    kind = item['notification_type']
    item['notification_title'] = OBLIGATION_OUTCOMES[kind]
    workflow_id, _, event = str(item.get('trigger_key') or '').partition(':')
    task, workflow = m.workflow_action.c, m.workflow_instance.c
    actions = sa.select(task.comments).join(m.workflow_instance, workflow.id == task.instance_id).where(
        workflow.id == workflow_id, workflow.entity_type == 'obligation', workflow.entity_id == record['id'],
    )
    if kind == CORRECTION_ASSIGNED:
        assignment_id = event.removeprefix('CORRECTION:')
        actions = actions.where(task.id == assignment_id, task.stage == obligation_corrections.STAGE, task.assignee_user_id == actor.id)
    else:
        assignment_id = None
        actions = actions.where(task.decision == kind.removeprefix('OBLIGATION_'))

    item.update(action_path='obligations/'+record['id']+'?tab=history', action_label='View decision')
    try:
        obligations.require_citations(db, actor, record['id'])
    except HTTPException:
        return
    item['outcome_reason'] = db.execute(actions.order_by(task.acted_at.desc().nulls_last(), task.id.desc()).limit(1)).scalar_one_or_none()

    if kind in OBLIGATION_RETURNS or kind == CORRECTION_ASSIGNED:
        current = obligation_corrections.current(db, record)
        if current and current['workflow_id'] == workflow_id and (assignment_id is None or current['assignment_id'] == assignment_id):
            responsible = current['assignee_eligible'] and current['assignee_user_id'] == actor.id
            item.update(correction_action_required=responsible, action_path='obligations/'+record['id'], action_label='Open returned Draft')
            if responsible:
                item['message'] = 'You are responsible for coordinating the correction.'
            elif current['assignee_eligible'] and current['assignee_name']:
                item['message'] = f"{current['assignee_name']} is responsible for coordinating the correction."
            else:
                item['message'] = 'The correction is available in Drafts to complete and needs an assigned Author.'
        elif kind == CORRECTION_ASSIGNED:
            item['action_label'] = 'View correction history'


def resolve_notification(db, actor, item, *, strict=False, include_mail_details=False):
    item = dict(item)
    if (item['notification_type']=='OBLIGATION_REASSESSMENT_REQUIRED'
            and str(item.get('trigger_key') or '').startswith('process:')):
        return None
    if item['entity_type']=='version':
        try:version,instrument=repo.read_version(db,actor,item['entity_id'])
        except HTTPException:
            if strict:return None
        else:item.update(instrument_id=instrument['id'],source_title=instrument['title'],version_number=version['version_number'])
    elif item['entity_type']==clause_interpretations.ENTITY:
        try:
            proposal=repo.one(db,m.clause_interpretation_request,item['entity_id'])
            clause,_,instrument=clause_interpretations.context(db,actor,proposal['clause_id'])
            actor.require({'AUTHOR', 'REVIEWER', 'APPROVER', 'CCO'}, instrument['regulatory_owner_unit_id'])
        except HTTPException:return None
        item.update(source_title='Bank interpretation · '+clause['code'],
            action_path=clause_interpretations.path(instrument['id'],clause,proposal['id']),action_label='Open interpretation')
    elif item['entity_type']=='metadata_correction':
        try:
            correction=repo.one(db,m.metadata_correction,item['entity_id'])
            instrument=repo.read_instrument(db,actor,correction['instrument_id'])
        except HTTPException:
            if strict:return None
        else:item.update(instrument_id=instrument['id'],source_title=instrument['title'])
    elif item['entity_type'].startswith('family_'):
        kind=item['entity_type'][7:]
        if kind not in families.KINDS:return None
        try:
            proposal=repo.one(db,families.KINDS[kind],item['entity_id'])
            instrument,_=families.proposal_context(db,actor,kind,proposal)
        except HTTPException:return None
        item.update(source_title=instrument['title'],action_path='notification-families/'+instrument['id']+'?proposal='+item['entity_id'],action_label='Open notification decision')
    elif item['entity_type']=='clause_supersession':
        from .clause_reassessment_notifications import notification_context
        return notification_context(db,actor,item,strict=strict)
    elif item['entity_type']=='obligation':
        from . import obligations
        try:record=obligations.read(db,actor,item['entity_id'])
        except HTTPException:return None
        item.update(source_title=record['code']+' · '+record['title'],action_path='obligations/'+record['id'],action_label='Open obligation')
        if item['notification_type'] in OBLIGATION_OUTCOMES:
            obligation_outcome(db, actor, item, record)
    elif item['entity_type']=='leave_delegation':
        from . import delegations
        try:record=delegations.read(db,actor,item['entity_id'])
        except HTTPException:return None
        item.update(source_title='Leave cover · '+str(record['starts_on'])+' – '+str(record['ends_on']),action_path='delegations/'+record['id'],action_label='Open delegation')
    elif item['entity_type'] in {'controls','control-mappings'}:
        from . import controls
        try:record=controls.read(db,actor,item['entity_type'],item['entity_id'])
        except HTTPException:return None
        item.update(source_title=record.get('title') or 'Obligation link review',action_path=item['entity_type']+'/'+record['id'],action_label='Open decision')
    elif item['entity_type']=='action_proof_request':
        from . import delivery_proof_requests as proof
        try:request,action=proof.contributor_context(db,actor,item['entity_id'])
        except HTTPException:return None
        item.update(source_title=action['code'],action_path=proof.task_path(request),
                    action_label='Provide proof' if request['record_status']=='OPEN' else 'View proof request')
    elif item['entity_type'] in {'action','action_extension'}:
        from . import delivery
        try:item.update(delivery.notification_context(db,actor,item,include_mail_details=include_mail_details))
        except HTTPException:return None
    elif item['entity_type']=='migration':
        return None
    elif item['entity_type']=='user':
        if 'ADMIN' not in actor.roles and item['entity_id']!=actor.id:return None
        target=repo.one(db,m.user,item['entity_id']);access=current_access(db,target['id'])
        item.update(source_title=target['full_name']+' · '+target['username'],
            message=access['access_message'],access_status_label=access['access_status_label'],
            action_path=('users?tab='+target['login_type']+'&user='+target['id']) if 'ADMIN' in actor.roles else 'home',
            action_label='Review user access' if 'ADMIN' in actor.roles else 'Open workspace')
    return item
