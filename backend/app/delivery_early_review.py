"""Preliminary, dated snapshots for the assigned work reviewer."""
import json
from datetime import timedelta

import sqlalchemy as sa

from . import delivery as d, models as m
from .events import audit, new_id, notify, now


KIND='action_early_review'


def review_query():
    workflow,task,event=m.workflow_instance.c,m.workflow_action.c,m.audit_log.c
    return (sa.select(workflow.id,workflow.entity_id.label('action_id'),workflow.record_status,
        workflow.started_by,workflow.completed_at,task.assignee_user_id,task.id.label('task_id'),
        task.comments,task.due_at,task.acted_by,event.new_value.label('scope'),
        event.actor_user_id.label('requester_id')).select_from(m.workflow_instance)
        .join(m.workflow_action,task.instance_id==workflow.id)
        .join(m.audit_log,sa.and_(event.entity_id==workflow.id,event.entity_type==KIND,event.action=='REQUESTED'))
        .where(workflow.entity_type==KIND,sa.or_(task.decision.is_(None),task.decision!='DELEGATED')))


def reviews(db,action_id):
    return [{**row,**json.loads(row['scope'])} for row in db.execute(review_query().where(
        m.workflow_instance.c.entity_id==action_id)).mappings()]


def pending(db,action_id):
    row=db.execute(review_query().where(m.workflow_instance.c.entity_id==action_id,
        m.workflow_instance.c.record_status=='OPEN')).mappings().one_or_none()
    return {**row,**json.loads(row['scope'])} if row else None


def may_review(actor,action,obligation,review):
    return (review['assignee_user_id']==actor.id==action['reviewer_user_id']
        and not actor.parties & {action['owner_user_id'],action['created_by'],review['started_by'],review['requester_id']}
        and actor.covers(obligation['regulatory_owner_unit_id'],{'REVIEWER'}))


def readiness(db,actor,action,obligation,active):
    from . import delivery_proof_requests
    if not action['period_from'] or not action['period_to'] or not action['period_from']<=d.today()<action['period_to']:
        return None
    blockers=[]
    if active:
        blockers.append((409,'The reviewer is already reviewing an early submission.'))
    proof_requests=delivery_proof_requests.pending(db,action['id'])
    if proof_requests:
        blockers.append((409,delivery_proof_requests.waiting_message(proof_requests)))
    proof=[]
    try:
        d.current_obligation(db,actor,obligation,action['owner_unit_id'],action=action)
        proof=d.snapshot(db,action)
    except d.HTTPException as exc:
        if exc.status_code not in {403,409,422}:
            raise
        blockers.append((exc.status_code,exc.detail))
    return {'period_from':action['period_from'],'maximum_through':d.today(),
            'blockers':[message for _,message in blockers]},blockers,proof


def submit(db,actor,action_id,p):
    action,obligation=d.read(db,actor,action_id,True);d.revision(action,p);d.require_owner(actor,action)
    d.fail(action['record_status']=='IN_PROGRESS','Start work before sending an early review.',409)
    d.require_work_not_on_hold(db,action)
    eligible=readiness(db,actor,action,obligation,pending(db,action_id))
    d.fail(eligible,'Send an early review during the reporting period, before it ends.',409)
    _,blockers,proof=eligible
    if blockers:
        raise d.HTTPException(*blockers[0])
    d.fail(action['period_from']<=p.covered_through<=d.today(),'Choose a coverage date between the start of the period and today.')
    reviewer=d.obl.eligible(db,action['reviewer_user_id'],'REVIEWER',obligation['regulatory_owner_unit_id'],
        actor.parties | {action['created_by']})
    d.read(db,reviewer,action_id)
    identifier=new_id();moment=now()
    db.execute(m.workflow_instance.insert().values(id=identifier,workflow_type='ACTION_EARLY_REVIEW',
        entity_type=KIND,entity_id=action_id,current_stage='COMPLIANCE_REVIEW',started_by=actor.id,started_at=moment))
    db.execute(m.workflow_action.insert().values(id=new_id(),instance_id=identifier,stage='COMPLIANCE_REVIEW',
        assignee_user_id=reviewer.id,due_at=moment+timedelta(days=2)))
    audit(db,actor,KIND,identifier,'REQUESTED',new={'covered_through':p.covered_through,
        'action_revision':action['edit_revision']+1})
    audit(db,actor,KIND,identifier,'SNAPSHOT',new={'notes':p.notes,'proof':proof})
    d.update(db,actor,action,{'result_notes':p.notes},'EARLY_REVIEW_SUBMITTED',
        'Early review requested through '+p.covered_through.isoformat()+'.')
    notify(db,'action',action_id,reviewer.id,'ACTION_EARLY_REVIEW_REQUESTED',identifier+':requested')
    return {'id':identifier}


def finish(db,actor,review,status,reason):
    moment=now()
    db.execute(m.workflow_instance.update().where(m.workflow_instance.c.id==review['id']).values(
        record_status=status,completed_at=moment))
    db.execute(m.workflow_action.update().where(m.workflow_action.c.id==review['task_id']).values(
        decision=status,comments=reason,acted_by=actor.actual_id,acted_at=moment))
    audit(db,actor,KIND,review['id'],'EARLY_REVIEW_'+status,reason=reason)


def decide(db,actor,action_id,review_id,p):
    action,obligation=d.read(db,actor,action_id,True)
    review=pending(db,action_id)
    d.fail(review and review['id']==review_id and action['record_status']=='IN_PROGRESS',
        'This early review is no longer pending.',409)
    d.fail(may_review(actor,action,obligation,review),'Only the independent named reviewer can decide this early review.',403)
    d.require_work_not_on_hold(db,action)
    status='APPROVED' if p.decision=='REVIEWED' else 'RETURNED'
    finish(db,actor,review,status,p.reason)
    d.update(db,actor,action,{},'EARLY_REVIEW_'+status,p.reason)
    notify(db,'action',action_id,action['owner_user_id'],'ACTION_EARLY_REVIEW_'+status,review_id+':'+status)
    return {'ok':True}


def snapshot(db,identifier):
    event=m.audit_log.c
    value=db.execute(sa.select(event.new_value).where(event.entity_type==KIND,event.entity_id==identifier,
        event.action=='SNAPSHOT')).scalar_one()
    return json.loads(value)


def proof_rows(proof):
    return [{key:item[key] for key in ('evidence_id','code','title')} for item in proof]


def changes_since_early(previous,current):
    before={(item['evidence_id'],item['sha256']) for item in previous['proof']}
    after={(item['evidence_id'],item['sha256']) for item in current['proof']}
    return {'previous_notes':previous['notes'] if previous['notes']!=current['notes'] else None,
        'added_proof':proof_rows(item for item in current['proof'] if (item['evidence_id'],item['sha256']) not in before),
        'removed_proof':proof_rows(item for item in previous['proof'] if (item['evidence_id'],item['sha256']) not in after),
        'unchanged_proof':proof_rows(item for item in current['proof'] if (item['evidence_id'],item['sha256']) in before)}


def context(db,actor,action,obligation,submissions):
    history=sorted(reviews(db,action['id']),key=lambda row:row['action_revision'])
    active=next((row for row in reversed(history) if row['record_status']=='OPEN'),None)
    summary=[{key:row[key] for key in ('id','record_status','covered_through','comments','acted_by','completed_at')} for row in history]
    review_info={'history':summary,'pending':None,'final_changes':None}
    participant=actor.id in {action['owner_user_id'],action['reviewer_user_id']}
    if active and participant:
        retained=snapshot(db,active['id'])
        review_info['pending']={**summary[-1],'can_decide':may_review(actor,action,obligation,active)
            and not d.pending_cancellation(db,action['id']), 'notes':retained['notes'], 'proof':proof_rows(retained['proof'])}
    if submissions and participant and not active:
        final=submissions[-1]
        candidates=[row for row in history if row['record_status'] in {'APPROVED','RETURNED'}
                    and row['completed_at']<=final['submitted_at']]
        if not candidates:
            candidates=[row for row in history if row['record_status']=='WITHDRAWN'
                        and row['completed_at']<=final['submitted_at']]
        if candidates:
            baseline=candidates[-1]
            retained=snapshot(db,baseline['id'])
            current={'notes':final['result_notes'],'proof':json.loads(final['evidence_snapshot'])}
            review_info['final_changes']={'covered_through':baseline['covered_through'],
                'record_status':baseline['record_status'],'comments':baseline['comments'],
                **changes_since_early(retained,current)}
    return review_info


def tracker_summaries(db):
    summaries={}
    for row in db.execute(review_query().where(m.workflow_instance.c.record_status.in_(['OPEN','APPROVED']))).mappings():
        covered=json.loads(row['scope'])['covered_through']
        summary=summaries.setdefault(row['action_id'],{'early_review_pending':False,'reviewed_through':None})
        if row['record_status']=='OPEN':
            summary['early_review_pending']=True
        elif not summary['reviewed_through'] or covered>summary['reviewed_through']:
            summary['reviewed_through']=covered
    return summaries


def tasks(db,actor):
    result=[]
    if 'REVIEWER' not in actor.roles:
        return result
    for review in db.execute(review_query().where(m.workflow_instance.c.record_status=='OPEN',
        m.workflow_action.c.assignee_user_id==actor.id)).mappings():
        try:
            action,obligation=d.read(db,actor,review['action_id'])
        except d.HTTPException:
            continue
        if action['record_status']=='IN_PROGRESS' and may_review(actor,action,obligation,review) and not d.pending_cancellation(db,action['id']):
            result.append({'id':review['task_id'],'kind':'DECISION','workflow_kind':'ACTION_EARLY_REVIEW',
                'stage':'COMPLIANCE_REVIEW','title':'Early review · '+action['description'],'code':action['code'],
                'action_id':action['id'],'department_id':action['owner_unit_id'],'due_at':review['due_at'],
                'instance_id':review['id'],'action_path':'actions/'+action['id']+'?early_review='+review['id']})
    return result
