"""Real Week 5 services. Caller owns transaction, CSRF and private-file rollback.

Definition governance remains in obligations/repository. Delivery locks the continuing
obligation first, then the action, and rechecks named, effective authority on writes.
"""
import hashlib,json
from datetime import timedelta
from urllib.parse import urlparse
import sqlalchemy as sa
from fastapi import HTTPException
from .bank_time import today
from . import approval_templates,models as m,repository as repo,obligations as obl,business_ids,team_workflow
from . import delivery_cutover,historical_coverage
from .access import actor_for,READ_ROLES,REGULATORY_ROLES,workflow_admin_covers
from .events import audit,history,notify,new_id,now,record_audit
from .source_documents import inspect_source,preserve_bytes
from .storage import stored_path
from .delivery_schemas import Decision,OUTCOME_MIN_LENGTH,OUTCOME_MAX_LENGTH
from .organisation_labels import unit_label

OWNER_ROLES={'BUSINESS_OWNER','CONTROL_OWNER','EVIDENCE_OWNER','AUTHOR'}
OPEN={'OPEN','IN_PROGRESS','PENDING_VALIDATION'}
REASSIGNABLE={'OPEN','IN_PROGRESS'}
BLOCKING={'UNAPPROVED_SOURCE','SOURCE_PERIOD_MISMATCH','SOURCE_REASSESSMENT_REQUIRED','PRODUCT_REASSESSMENT_REQUIRED','OBLIGATION_REASSESSMENT_REQUIRED','CONTENT_VALIDATION_PENDING','INVALID_OWNER_ACCESS','MISSING_OR_UNAVAILABLE_CLAUSE','MISSING_EVIDENCE_STANDARD','UNAPPROVED_NON_APPLICABILITY'}
def fail(condition,message,status=422):
    if not condition:raise HTTPException(status,message)
def allrows(db,table,condition=None):
    q=sa.select(table)
    if condition is not None:q=q.where(condition)
    return [dict(x) for x in db.execute(q).mappings()]
def read(db,actor,identifier,lock=False,*,administrative=False):
    a=repo.one(db,m.action,identifier)
    o=obl.record(db,a['obligation_id'],lock)
    # Recheck the current named owner after taking the same lock used for handovers.
    if lock:a=repo.one(db,m.action,identifier,True)
    if administrative:
        fail(workflow_admin_covers(actor,a['owner_unit_id'],o['regulatory_owner_unit_id']),
             'Work assignment not found in your workflow administration scope.',404)
    if administrative or uses_assigned_scope(actor,a):
        obl.source(db,actor,o['primary_clause_id'],assigned_work=True)
        obl.require_citations(db,actor,o['id'],assigned_work=True)
    else:
        obl.require_visible(db,actor,o)
        fail(actor.covers(a['owner_unit_id'],READ_ROLES) or actor.covers(o['regulatory_owner_unit_id'],REGULATORY_ROLES),'Action not found in your authorised area.',404)
    return a,o
def revision(a,p):fail(a['edit_revision']==p.expected_revision,'This work changed. Refresh and review the latest record before deciding.',409)
def update(db,actor,a,values,event,reason=''):
    before=dict(a);values={**values,'edit_revision':a['edit_revision']+1}
    db.execute(m.action.update().where(m.action.c.id==a['id']).values(**values))
    audit(db,actor,'action',a['id'],event,old=before,new={**before,**values},reason=reason)
    if 'record_status' in values and values['record_status']!=before['record_status']:history(db,actor,'action',a['id'],before['record_status'],values['record_status'],reason or event)
    a.update(values)
def require_owner(actor,a):
    fail(is_work_owner(actor,a),'Only the current named owner can change this work.',403)
def is_assigned_reviewer(actor,a,o):
    return (actor.id==a['reviewer_user_id'] and not actor.parties & {a['owner_user_id'],a['created_by']}
            and actor.covers(o['regulatory_owner_unit_id'],{'REVIEWER'}))
def require_reviewer(actor,a,o):
    fail(is_assigned_reviewer(actor,a,o),'Only the independent assigned Compliance reviewer can decide this work.',403)
def require_delivery_findings_resolved(issues):
    fail(not (issues&BLOCKING) and not any(i.startswith('MISSING_') or i.endswith('_REASSESSMENT_REQUIRED') for i in issues),'Source, ownership, product or content reassessment is required before delivery can complete.',409)
def require_deliverable_obligation(db,actor,o,*,assigned_work=False):
    day=today();fail(o['record_status']=='ACTIVE' and o['approval_status']=='APPROVED' and o['effective_from']<=day and (not o['effective_to'] or o['effective_to']>day),'Use an effective Active approved obligation.',409)
    require_delivery_findings_resolved(set(obl.issues(db,actor,o,assigned_work=assigned_work)))

def applicable_work_scopes(db,o,day):
    return [scope for scope in obl.rows(db,m.obligation_applicability,o['id'])
        if scope['approval_status']=='APPROVED' and scope['applicability_status']!='NOT_APPLICABLE'
        and scope['effective_from']<=day and (not scope['effective_to'] or scope['effective_to']>day)]

def current_obligation(db,actor,o,unit,*,action=None,administrative=False):
    require_deliverable_obligation(db,actor,o,assigned_work=administrative or uses_assigned_scope(actor,action))
    scope=next((scope for scope in applicable_work_scopes(db,o,today()) if scope['org_unit_id']==unit),None)
    fail(scope,'The action department needs approved applicable or partial scope.',409)
    return scope

def require_cutover_resolution(cutover):
    if cutover and cutover['status']==delivery_cutover.REPLACEMENT_NEEDED:
        raise HTTPException(409,'This reporting period needs a work assignment under the replacement obligation.')
    if cutover and cutover['status']==delivery_cutover.PERIOD_SPLIT:
        raise HTTPException(409,'This reporting period spans the clause change. Ask Compliance to review the period split before proceeding.')

def require_work_obligation(db,actor,action,obligation):
    """Use the retained source and scope for qualifying work on an earlier revision."""
    day=today()
    cutover=delivery_cutover.for_action(db,None,action,obligation,day=day)
    if not cutover:
        current_obligation(db,actor,obligation,action['owner_unit_id'],action=action)
        return None
    require_cutover_resolution(cutover)

    start,end=action['period_from'],action['period_to']
    scope=[row for row in applicable_work_scopes(db,obligation,start)
        if row['org_unit_id']==action['owner_unit_id']
        and (not action['applicability_id'] or row['id']==action['applicability_id'])
        and (not row['effective_to'] or end<row['effective_to'])]
    fail(len(scope)==1,'The original approved department scope must cover the whole reporting period.',409)

    assigned=uses_assigned_scope(actor,action)
    citations={obligation['primary_clause_id'],
        *[row['clause_id'] for row in obl.rows(db,m.obligation_clause_map,obligation['id'])]}
    for identifier in citations:
        clause,edition,_=obl.source(db,actor,identifier,assigned_work=assigned)
        fail(clause['approval_status']=='APPROVED' and clause['interpretation_status']=='APPROVED'
             and edition['approval_status']=='APPROVED' and edition['effective_from']<=start
             and (not edition['effective_to'] or end<edition['effective_to']),
             'The approved original source and interpretation must cover the whole reporting period.',409)
    issues=set(obl.issues(db,actor,obligation,assigned_work=assigned))
    issues.discard('SOURCE_REASSESSMENT_REQUIRED')  # The earlier editions were verified across the retained period above.
    require_delivery_findings_resolved(issues)
    return cutover

def source_deadline(db,actor,o,day,*,action=None,administrative=False):
    _,_,instrument=obl.source(db,actor,o['primary_clause_id'],assigned_work=administrative or uses_assigned_scope(actor,action))
    rows=allrows(db,m.regulatory_deadline,sa.and_(m.regulatory_deadline.c.instrument_id==instrument['id'],m.regulatory_deadline.c.approval_status=='APPROVED',m.regulatory_deadline.c.effective_from<=day))
    return max(rows,key=lambda x:(x['effective_from'],x['approved_at']),default=None)

def expired_period_cutoff(o,deadline,day):
    # A recurring period wholly after a passed deadline is a separate occurrence.
    if deadline and o['obligation_nature']=='PERIODIC' and deadline['due_date']<day:
        return deadline['due_date']
    return None

def deadline_applies(cutoff,period_from):
    return cutoff is None or period_from is None or period_from<=cutoff

def effective_deadline(db,actor,o,period_from,*,action=None,administrative=False):
    day=today()
    deadline=source_deadline(db,actor,o,day,action=action,administrative=administrative)
    return deadline if deadline_applies(expired_period_cutoff(o,deadline,day),period_from) else None

def require_regulatory_target(due,regulatory_due):
    fail(not regulatory_due or due<=regulatory_due,'The internal target exceeds the independently approved regulatory deadline. Use the existing source-backed regulatory-deadline workflow.')

def check_deadline(db,actor,o,period_from,due,*,action=None,administrative=False):
    record=effective_deadline(db,actor,o,period_from,action=action,administrative=administrative)
    require_regulatory_target(due,record['due_date'] if record else None)

def assignment_defaults(db,actor,o,period_from):
    day=today()
    deadline=source_deadline(db,actor,o,day)
    source_due=deadline['due_date'] if deadline else None
    cutoff=expired_period_cutoff(o,deadline,day)
    regulatory_due=source_due if deadline_applies(cutoff,period_from) else None
    task_due=o['task_due_date']
    return {'description':o['statement'],'evidence_requirement':o['evidence_standard'],
        'task_due_date':task_due,'regulatory_due_date':regulatory_due,
        'source_regulatory_due_date':source_due,'expired_period_cutoff':cutoff,
        'due_date':min((day for day in (task_due,regulatory_due) if day is not None),default=None)}

def suggested_reporting_period(frequency,day,effective_from):
    if frequency not in {'MONTHLY','QUARTERLY','ANNUAL'}:return None,None
    return historical_coverage.calendar_period(frequency,day,effective_from)

def branch_path(actor,unit,team):
    """Find an effective path from the work scope to a team within its branch."""
    path=[]
    day=today()
    while team and team not in path:
        row=actor.units.get(team)
        if not row or not row['active_flag'] or (row['effective_from'] and row['effective_from']>day) or (row['effective_to'] and row['effective_to']<=day):
            break
        path.append(team)
        if team==unit:
            return list(reversed(path))
        if row['unit_type']!='SUB_DEPARTMENT':
            break
        team=row['parent_org_unit_id']
    return []


def owner_team(actor,unit,roles=OWNER_ROLES):
    """Return the person's home team for direct coverage, or their eligible sub-department."""
    if actor.covers(unit,roles):
        home=actor.user.get('org_unit_id')
        return home if home in actor.units else unit
    teams={grant['scope_org_unit_id'] for grant in actor.grants if grant['role_code'] in roles}
    eligible=[team for team in teams if branch_path(actor,unit,team) and actor.covers(team,roles)]
    if actor.user.get('org_unit_id') in eligible:
        return actor.user['org_unit_id']
    return min(eligible,key=lambda team:(actor.units[team]['name'].casefold(),team),default=None)


def owner_scope_label(actor, unit, roles):
    grants = [grant for grant in actor.grants if grant['role_code'] in roles]
    names = {}
    for grant in grants:
        scope = grant['scope_org_unit_id']
        if grant['global_scope_flag'] or scope in names or not branch_path(actor, scope, scope):
            continue
        names[scope] = unit_label(scope, actor.units)
    ordered = sorted(names, key=lambda scope: (scope != unit, not branch_path(actor, unit, scope),
                                                names[scope].casefold(), scope))
    labels = [names[scope] for scope in ordered]
    if any(grant['global_scope_flag'] for grant in grants):
        labels.append('Global scope')
    return ', '.join(labels)


def is_work_owner(actor,action,roles=OWNER_ROLES):
    return actor.id==action['owner_user_id'] and bool(owner_team(actor,action['owner_unit_id'],roles))


def uses_assigned_scope(actor,action):
    return bool(action and actor.id==action['owner_user_id'] and
        not actor.covers(action['owner_unit_id'],OWNER_ROLES) and is_work_owner(actor,action))


def check_owner_sources(db,owner,obligation,unit):
    assigned_scope=not owner.covers(unit,OWNER_ROLES)
    if assigned_scope:
        obl.source(db,owner,obligation['primary_clause_id'],assigned_work=True)
    else:
        obl.require_visible(db,owner,obligation)
    obl.require_citations(db,owner,obligation['id'],assigned_work=assigned_scope)


def eligible_owner(db,user,unit,roles=OWNER_ROLES):
    try:candidate=actor_for(db,user)
    except HTTPException as error:
        if error.status_code!=401:raise
        raise HTTPException(422,'Choose an active work owner.') from error
    fail(owner_team(candidate,unit,roles),'Choose an eligible work owner from this department or its sub-departments.',403)
    fail(not any(candidate.user.get(k) for k in ['must_change_password_flag','needs_email_confirmation_flag','needs_department_selection_flag']),'The assigned owner must finish sign-in and onboarding.')
    return candidate

def can_assign(actor,obligation,unit):
    return actor.covers(obligation['regulatory_owner_unit_id'],{'AUTHOR'}) or actor.covers(unit,{'BUSINESS_OWNER'})

def assignment_scopes(db,actor,obligation_id):
    o=obl.read(db,actor,obligation_id)
    require_deliverable_obligation(db,actor,o)
    units={scope['org_unit_id'] for scope in applicable_work_scopes(db,o,today()) if can_assign(actor,o,scope['org_unit_id'])}
    result={'title':o['title'],'unit_ids':sorted(units)}
    if historical_coverage.one_time(o):
        covered={row['org_unit_id'] for row in historical_coverage.history_rows(db,o) if row['disposition']=='VERIFIED'}
        if units & covered:result['historically_covered_unit_ids']=sorted(units & covered)
    return result

def assignment_context(db,actor,obligation_id,unit,period_start=None):
    o=obl.read(db,actor,obligation_id)
    fail(can_assign(actor,o,unit),'Your role cannot assign this work.',403)
    scope=current_obligation(db,actor,o,unit)
    frequency=repo.one(db,m.frequency,o['frequency_id'])['code']
    period_from,period_to=suggested_reporting_period(frequency,today(),o['effective_from'])
    historical={}
    imports=historical_coverage.history_rows(db,o,unit)
    if imports:
        period_from,period_to,historical=historical_coverage.resolve_period(o,imports,historical_coverage.existing_work(db,o,unit),
            lambda day:historical_coverage.calendar_period(frequency,day,o['effective_from']))
    business_owners=[record for record in obl.rows(db,m.obligation_owner,o['id'])
        if record['owner_role']=='BUSINESS' and record['org_unit_id']==unit
        and record['user_id'] and record['approval_status']=='APPROVED'
        and record['effective_from']<=today() and (not record['effective_to'] or record['effective_to']>today())]
    owner=business_owners[0]['user_id'] if len(business_owners)==1 else next(
        (record['user_id'] for record in business_owners if o['business_owner_unit_id'] and record['primary_owner_flag']),None)
    return {**assignment_defaults(db,actor,o,period_start or period_from),'title':o['title'],
        'period_from':period_from,'period_to':period_to,**historical,'covered_activities':obl.written_assessments(db,[scope])[0]['conditions'],
        'compliance_reviewer_user_id':o['compliance_reviewer_user_id'],'work_owner_user_id':owner,'priority':o['criticality'],
        'testing_or_certification_required':bool(o['testing_required_flag'] or o['certification_required_flag'])}

def independent_canceller(actor,action):
    return not (actor.parties & {action['created_by'],action['owner_user_id']})

def may_request_cancellation(db,actor,action,obligation,*,cutover=None):
    return action['record_status'] in OPEN and (can_assign(actor,obligation,action['owner_unit_id']) or
        is_assigned_reviewer(actor,action,obligation) and bool(cutover or delivery_cutover.for_action(db,None,action,obligation,day=today())))

def cancellation_queue():
    workflow,task,request=m.workflow_instance.c,m.workflow_action.c,m.audit_log.c
    return (sa.select(workflow.id,workflow.entity_id.label('action_id'),workflow.started_by,
        workflow.approval_template_version_id,task.id.label('task_id'),task.stage,task.required_role,
        task.assignee_user_id,task.due_at,request.reason,request.actor_user_id.label('requester_id'),
        sa.case((task.required_role=='REVIEWER','Compliance Reviewer queue'),
            (task.required_role=='CCO','CCO queue'),(task.required_role=='APPROVER','Approver queue'),
            else_=m.user.c.full_name).label('approver_name'))
        .select_from(m.workflow_instance)
        .join(m.workflow_action,task.instance_id==workflow.id)
        .join(m.audit_log,sa.and_(request.entity_type=='action_cancellation',request.entity_id==workflow.id,request.action=='REQUESTED'))
        .outerjoin(m.user,m.user.c.id==task.assignee_user_id)
        .where(workflow.entity_type=='action_cancellation',workflow.record_status=='OPEN',
            task.stage==workflow.current_stage,task.decision.is_(None)))

def pending_cancellation(db,identifier):
    return db.execute(cancellation_queue().where(m.workflow_instance.c.entity_id==identifier)).mappings().one_or_none()

def require_work_not_on_hold(db,action):
    if action['record_status'] in OPEN:
        fail(not pending_cancellation(db,action['id']),
             'Work is on hold while cancellation is pending.',409)

def require_started_work(db,action):
    require_work_not_on_hold(db,action)
    fail(action['record_status']!='OPEN','Select Start work before recording an outcome or proof.',409)

def cancellation_exclusions(db,action,request):
    excluded={action['created_by'],action['owner_user_id'],request['started_by'],request['requester_id']}
    if request['approval_template_version_id'] and request['stage']=='FINAL_APPROVAL':
        excluded |= team_workflow.recorded_deciders(db,request['id'],('COMPLIANCE_REVIEW',))
    return excluded


def cancellation_visibility(db,candidate,action_id,obligation_id):
    read(db,candidate,action_id)
    obl.require_citations(db,candidate,obligation_id)


def may_decide_cancellation(db,actor,action,obligation,request):
    if not team_workflow.matches_decision(actor,obligation['regulatory_owner_unit_id'],request,'APPROVER'):
        return False
    if actor.parties & cancellation_exclusions(db,action,request):
        return False
    try:
        obl.require_citations(db,actor,obligation['id'])
    except HTTPException as error:
        if error.status_code not in {403,404}:
            raise
        return False
    return True

def assignment_people(db,actor,obligation,unit,owner_id,reviewer_id):
    owner=eligible_owner(db,owner_id,unit)
    reviewer=obl.eligible(db,reviewer_id,'REVIEWER',obligation['regulatory_owner_unit_id'],exclude={actor.id,owner_id})
    check_owner_sources(db,owner,obligation,unit)
    obl.require_visible(db,reviewer,obligation)
    obl.require_citations(db,reviewer,obligation['id'])

def untouched_assignment(db,action):
    if action['record_status']!='OPEN' or not action['reviewer_user_id'] or action['result_notes']:
        return False
    identifier=action['id']
    started=sa.or_(
        sa.exists().where(m.evidence_link.c.action_id==identifier),
        sa.exists().where(m.action_submission.c.action_id==identifier),
        sa.exists().where(m.action_validation.c.action_id==identifier),
        sa.exists().where(m.action_control_link.c.action_id==identifier,m.action_control_result.c.link_id==m.action_control_link.c.id),
    )
    return db.execute(sa.select(sa.literal(1)).where(started)).first() is None

def require_available_period(db,obligation_id,unit_id,action_type,start,end):
    action=m.action.c
    duplicate=db.execute(sa.select(action.id).where(
        action.obligation_id==obligation_id,action.owner_unit_id==unit_id,action.action_type==action_type,
        action.period_from==start,action.period_to==end,action.record_status!='CANCELLED')).first()
    fail(not duplicate,'An assignment already exists for this obligation, department, type and period.',409)

def linked_cutover_replacements(db,identifier,*,include_cancelled=False):
    event=m.audit_log.c
    replacements=db.execute(sa.select(event.new_value).where(event.entity_type=='action',
        event.entity_id==identifier,event.action=='WORK_REPLACEMENT_SELECTED').order_by(event.event_at.desc())).scalars()
    for value in replacements:
        if replacement:=json.loads(value or '{}').get('replacement_assignment_id'):
            row=repo.one(db,m.action,replacement)
            if include_cancelled or row['record_status']!='CANCELLED':
                yield row

def cutover_period_blocker(action,obligation):
    if (obligation['effective_from']>action['period_from'] or
        obligation['effective_to'] and action['period_to']>=obligation['effective_to']):
        return 'The replacement obligation does not cover this entire reporting period. Ask Compliance to resolve the effective-date gap.'
    return None

def require_cutover_replacement(db,actor,original,old_obligation,new_obligation,unit,start,end,*,existing_id=None):
    cutover=delivery_cutover.for_action(db,None,original,old_obligation,include_closed=True)
    if cutover and cutover['status']==delivery_cutover.PERIOD_SPLIT:
        from . import delivery_split
        return delivery_split.validate_replacement(db,actor,original,old_obligation,new_obligation,
            unit,start,end,change=cutover,existing_id=existing_id)
    if not cutover or cutover['status']!=delivery_cutover.REPLACEMENT_NEEDED:
        return False
    fail(new_obligation['id']==cutover['replacement_obligation_id'],
         'Choose the active replacement obligation for this reporting period.',409)
    # The successor and the original share the continuing obligation lock.
    original=repo.one(db,m.action,original['id'],True)
    fail(original['record_status'] in OPEN,'The original assignment is already closed.',409)
    require_work_not_on_hold(db,original)
    fail((start,end)==(original['period_from'],original['period_to']),
         'A full replacement must keep the original reporting dates.',409)
    if blocker:=cutover_period_blocker(original,new_obligation):
        raise HTTPException(409,blocker)
    approved_units={scope['org_unit_id'] for scope in applicable_work_scopes(db,new_obligation,today())}
    if original['owner_unit_id'] in approved_units:
        fail(unit==original['owner_unit_id'],
             'The original department still applies. Choose that department for the replacement assignment.',409)
    fail(unit in approved_units,'The replacement department needs approved applicable or partial scope.',409)
    fail(not any(row['id']!=existing_id for row in linked_cutover_replacements(db,original['id'])),
         'This work already has a linked replacement assignment.',409)
    return True

def create(db,actor,p):
    o=obl.read(db,actor,p.obligation_id,True)
    fail(can_assign(actor,o,p.owner_unit_id),'Your role cannot assign this work.',403)
    cutover_replacement=False
    if p.replaces_assignment_id:
        original,original_obligation=read(db,actor,p.replaces_assignment_id)
        fail(can_assign(actor,original_obligation,original['owner_unit_id']),'Your role cannot copy this work assignment.',403)
        cutover_replacement=require_cutover_replacement(db,actor,original,original_obligation,o,
            p.owner_unit_id,p.period_from,p.period_to)
    app=current_obligation(db,actor,o,p.owner_unit_id)
    historical_coverage.require_uncovered(db,o,p.owner_unit_id,p.period_from,p.period_to,historical_record_id=p.historical_record_id)
    assignment_people(db,actor,o,p.owner_unit_id,p.owner_user_id,p.reviewer_user_id)
    escalation=actor_for(db,p.escalation_user_id);fail(escalation.covers(p.owner_unit_id,{'BUSINESS_OWNER'}) or escalation.covers(o['regulatory_owner_unit_id'],{'APPROVER','CCO'}),'Choose an eligible escalation authority.');obl.read(db,escalation,o['id'])
    repo.active(db,m.evidence_type,p.evidence_type_id)
    defaults=assignment_defaults(db,actor,o,p.period_from)
    due=p.due_date or defaults['due_date']
    fail(due,'Enter an internal target date for this assignment.')
    fail(p.period_to<=due,'The internal target date must be on or after the period end.')
    require_regulatory_target(due,defaults['regulatory_due_date'])
    require_available_period(db,o['id'],p.owner_unit_id,p.action_type,p.period_from,p.period_to)
    from . import controls
    mappings=controls.prepare_links(db,actor,o,identifiers=p.control_mapping_ids,owner_unit_id=p.owner_unit_id,
        period_from=p.period_from,period_to=p.period_to,evidence_type_id=p.evidence_type_id)
    identifier=new_id()
    values=p.model_dump(exclude={'due_date','control_mapping_ids','custom_fields','retained_validation_required_flag',
        'replaces_assignment_id','historical_record_id'})
    values.update(id=identifier,code=business_ids.action(db,o['code']),applicability_id=app['id'],
        description=p.description if p.description is not None else defaults['description'],
        evidence_requirement=p.evidence_requirement if p.evidence_requirement is not None else defaults['evidence_requirement'],
        original_due_date=due,current_due_date=due,record_status='OPEN',created_by=actor.id,
        retained_validation_required_flag=int(bool(o['testing_required_flag'] or o['certification_required_flag'])))
    db.execute(m.action.insert().values(**values));controls.link_action(db,actor,values,mappings)
    assignment={**values,'control_mapping_ids':p.control_mapping_ids}
    if p.replaces_assignment_id:
        assignment['replaces_assignment_id']=p.replaces_assignment_id
    if p.historical_record_id:
        assignment['historical_record_id']=p.historical_record_id
    audit(db,actor,'action',identifier,'ASSIGNED',new=assignment)
    if cutover_replacement:
        audit(db,actor,'action',p.replaces_assignment_id,'WORK_REPLACEMENT_SELECTED',
              new={'replacement_assignment_id':identifier})
    history(db,actor,'action',identifier,None,'OPEN','Period-specific work assigned from an Active obligation.')
    from .dropdowns import save_answers
    save_answers(db,actor,'action',identifier,p.custom_fields)
    notify(db,'action',identifier,p.owner_user_id,'ACTION_ASSIGNED',identifier+':assigned')
    return {'id':identifier,'code':values['code']}

def edit_assignment(db,actor,identifier,p,*,administrative_reason=None):
    administrative=administrative_reason is not None
    a,o=read(db,actor,identifier,True,administrative=administrative)
    fail(administrative or (actor.id==a['created_by'] and can_assign(actor,o,a['owner_unit_id'])),
         'Only the person who assigned this work can edit the assignment.',403)
    revision(a,p)
    fail(untouched_assignment(db,a),'Edit is available before work starts and before proof or results are recorded.',409)
    changes={key:value for key,value in p.model_dump(exclude={'expected_revision'},exclude_unset=True).items() if a[key]!=value}
    if not changes:
        return {'id':identifier,'code':a['code'],'edit_revision':a['edit_revision']}
    if administrative:
        fail(changes.keys() <= {'period_from','period_to'},'Use the recovery action for the fields you need to change.',422)
    require_work_not_on_hold(db,a)
    if changes.keys() & {'owner_user_id','reviewer_user_id'}:
        fail(not pending_cancellation(db,identifier),'Resolve the cancellation request before changing the owner or reviewer.',409)
        pending=db.execute(sa.select(m.due_date_history.c.id).where(m.due_date_history.c.action_id==identifier,
            m.due_date_history.c.approval_status.in_(['DRAFT','IN_REVIEW','REVIEWED']))).first()
        fail(not pending,'Complete the pending target change before changing the owner or reviewer.',409)
    current_obligation(db,actor,o,a['owner_unit_id'],administrative=administrative)
    if administrative:
        owner=eligible_owner(db,a['owner_user_id'],a['owner_unit_id'])
        check_owner_sources(db,owner,o,a['owner_unit_id'])
    else:
        assignment_people(db,actor,o,a['owner_unit_id'],p.owner_user_id,p.reviewer_user_id)
    if changes.keys() & {'period_from','period_to'}:
        fail(not retains_cutover_period(db,identifier),
             'Linked cutover work must keep the reviewed reporting dates. Use the cancellation and replacement workflow if this assignment is wrong.',409)
        start=changes.get('period_from',a['period_from'])
        end=changes.get('period_to',a['period_to'])
        fail(start and end and start<=end,'Enter both reporting dates. The period end must be on or after the period start.')
        fail(end<=a['current_due_date'],'The period end must be on or before the current internal target date.')
        check_deadline(db,actor,o,start,a['current_due_date'],administrative=administrative)
        historical_coverage.require_uncovered(db,o,a['owner_unit_id'],start,end,exclude_id=identifier)
        require_available_period(db,o['id'],a['owner_unit_id'],a['action_type'],start,end)
        identifiers=db.execute(sa.select(m.action_control_link.c.mapping_id).where(
            m.action_control_link.c.action_id==identifier)).scalars().all()
        if identifiers:
            from . import controls
            controls.prepare_links(db,actor,o,identifiers=identifiers,owner_unit_id=a['owner_unit_id'],
                period_from=start,period_to=end,evidence_type_id=a['evidence_type_id'],retained_action=a if administrative else None)
    recipients={}
    for field in ('owner_user_id','reviewer_user_id'):
        if field in changes:
            recipients[a[field]]='ACTION_ASSIGNMENT_REMOVED'
    recipients[p.reviewer_user_id]='ACTION_ASSIGNMENT_UPDATED'
    recipients[p.owner_user_id]='ACTION_ASSIGNED' if 'owner_user_id' in changes else 'ACTION_ASSIGNMENT_UPDATED'
    update(db,actor,a,changes,'ASSIGNMENT_UPDATED',administrative_reason or 'Assignment edited before work started.')
    for recipient,event in recipients.items():
        if recipient:
            notify(db,'action',identifier,recipient,event,f"{identifier}:assignment:{a['edit_revision']}:{recipient}")
    return {'id':identifier,'code':a['code'],'edit_revision':a['edit_revision']}


def may_reassign_work(actor,action,obligation):
    return can_assign(actor,obligation,action['owner_unit_id']) and action['reviewer_user_id'] not in actor.parties


def require_reassignable(db,actor,action,obligation,*,administrative=False):
    allowed=(workflow_admin_covers(actor,action['owner_unit_id'],obligation['regulatory_owner_unit_id'])
             if administrative else may_reassign_work(actor,action,obligation))
    fail(allowed and action['reviewer_user_id'] not in actor.parties,
         'Work reassignment requires an authorised person independent of the assigned reviewer.',403)
    fail(action['record_status'] in REASSIGNABLE,'Reassign only Open or In progress work.',409)
    fail(action['reviewer_user_id'],'Set up an independent reviewer before handing over this legacy assignment.',409)
    require_work_not_on_hold(db,action)


def unavailable_reassignment_owners(db,action):
    # An existing target-date request retains its decision makers and deadline.
    extension,workflow,task=m.due_date_history.c,m.workflow_instance.c,m.workflow_action.c
    approvers=db.execute(sa.select(task.assignee_user_id).select_from(m.due_date_history)
        .join(m.workflow_instance,sa.and_(workflow.entity_type=='action_extension',workflow.entity_id==extension.id))
        .join(m.workflow_action,task.instance_id==workflow.id)
        .where(extension.action_id==action['id'],extension.approval_status.in_(['IN_REVIEW','REVIEWED']),
            workflow.record_status=='OPEN',task.decision.is_(None))).scalars()
    return {action['owner_user_id'],action['reviewer_user_id'],*approvers}


def reassignment_candidates(db,actor,identifier):
    action,obligation=read(db,actor,identifier)
    require_reassignable(db,actor,action,obligation)
    unavailable=unavailable_reassignment_owners(db,action)
    return [person for person in assignees(db,actor,obligation['id'],'OWNER',action['owner_unit_id'])
            if person['id'] not in unavailable]


def reassign_work(db,actor,identifier,p,*,administrative=False):
    from . import delivery_proof_requests as proof
    action,obligation=read(db,actor,identifier,True,administrative=administrative)
    require_reassignable(db,actor,action,obligation,administrative=administrative)
    revision(action,p)
    excluded=unavailable_reassignment_owners(db,action) | (actor.parties if administrative else set())
    fail(p.owner_user_id not in excluded,
         'Choose a different owner who is independent of the work review and any pending target-date approval.')
    owner=eligible_owner(db,p.owner_user_id,action['owner_unit_id'])
    check_owner_sources(db,owner,obligation,action['owner_unit_id'])

    # The Oracle guard uses this audit row in the same transaction. It also
    # preserves exact unsubmitted check results from the outgoing performer.
    result,link,execution=m.action_control_result.c,m.action_control_link.c,m.control_execution.c
    retained=list(db.execute(sa.select(result.id).select_from(m.action_control_result)
        .join(m.action_control_link,link.id==result.link_id)
        .join(m.control_execution,execution.id==result.execution_id)
        .where(link.action_id==identifier,result.submission_id.is_(None),
            execution.performed_by==action['owner_user_id']).order_by(result.id)).scalars())
    previous={key:action[key] for key in ('owner_user_id','edit_revision')}
    changes={'owner_user_id':owner.id,'edit_revision':action['edit_revision']+1}
    audit(db,actor,'action',identifier,'WORK_REASSIGNED',old=previous,
        new={**changes,'retained_check_result_ids':retained},reason=p.reason)
    db.execute(m.action.update().where(m.action.c.id==identifier).values(**changes))
    accepts_contributors=bool(owner_team(owner,action['owner_unit_id'],{'BUSINESS_OWNER'}))
    for request in proof.pending(db,identifier):
        if request['assignee_user_id']==owner.id or not accepts_contributors:
            proof.close_request(db,actor,request,'WITHDRAWN','The new work owner will arrange the proof.')
    notify(db,'action',identifier,owner.id,'ACTION_ASSIGNED',f"{identifier}:reassigned:{changes['edit_revision']}")
    if previous['owner_user_id']:
        notify(db,'action',identifier,previous['owner_user_id'],'ACTION_ASSIGNMENT_REMOVED',
            f"{identifier}:reassigned:{changes['edit_revision']}:previous")
    return {'id':identifier,'code':action['code'],**changes}


def evidence_read(db,actor,identifier,*,action_id=None):
    e=repo.one(db,m.evidence_item,identifier);permitted=False
    for link in allrows(db,m.evidence_link,m.evidence_link.c.evidence_id==identifier):
        if not link['action_id'] or (action_id and link['action_id']!=action_id):continue
        try:a,o=read(db,actor,link['action_id'])
        except HTTPException:continue
        rank=repo.one(db,m.confidentiality_class,e['confidentiality_class_id'])['rank_number']
        role=actor.delegation['role_code'] if actor.delegation else None
        personal=actor.id in {a['owner_user_id'],e['uploaded_by']} and (role is None or role in OWNER_ROLES) or actor.id==a['reviewer_user_id'] and (role is None or role=='REVIEWER')
        if rank<2 or personal or actor.covers(o['regulatory_owner_unit_id'],REGULATORY_ROLES):permitted=True;break
    fail(permitted,'Evidence not found in your authorised area.',404);return e

def current_links(db,a):
    links=allrows(db,m.evidence_link,m.evidence_link.c.action_id==a['id']);docs={l['evidence_id']:repo.one(db,m.evidence_item,l['evidence_id']) for l in links}
    superseded={e['supersedes_evidence_id'] for e in docs.values() if e['supersedes_evidence_id']}
    return [(l,docs[l['evidence_id']]) for l in links if l['evidence_id'] not in superseded and docs[l['evidence_id']]['evidence_status'] not in {'REJECTED','SUPERSEDED'}]
def evidence_valid(a,e):
    fail(e['evidence_type_id']==a['evidence_type_id'],'The evidence type does not match this assignment.')
    fail(e['period_from']==a['period_from'] and e['period_to']==a['period_to'],'Evidence must cover this exact reporting period.')
    fail(e['retention_end_date']>=today() and e['retention_end_date']>=a['period_to'],'Evidence is expired or its retention period is insufficient.')
    fail(e['evidence_status'] not in {'EXPIRED','REJECTED','SUPERSEDED'},'Use current evidence or create a corrected version.')
def latest(db,a):
    return db.execute(sa.select(m.action_submission).where(m.action_submission.c.action_id==a['id']).order_by(m.action_submission.c.submission_number.desc())).mappings().first()
def snapshot(db,a):
    result=[]
    for link,e in current_links(db,a):
        evidence_valid(a,e);result.append({'link_id':link['id'],'evidence_id':e['id'],'code':e['code'],'title':e['title'],'sha256':e['file_hash'],'period_from':str(e['period_from']),'period_to':str(e['period_to']),'source_system':e['source_system'],'source_record':e['source_record'],'repository_uri':e['repository_uri'],'document_id':e['document_id'],'confidentiality_class_id':e['confidentiality_class_id'],'retention_end_date':str(e['retention_end_date'])})
    fail(result,'Link suitable current evidence before submission.');return result

def submission_readiness(db,actor,action,obligation,control_context):
    from . import controls, delivery_proof_requests
    blockers=[]
    end=action['period_to']
    has_period=bool(action['period_from'] and end)
    if not has_period:
        blockers.append((422,'Set a reporting period before submitting.'))
    elif end>today():
        blockers.append((422,'Wait until the reporting period ends on '+end.strftime('%d %b %Y')+'.'))
    proof_requests=delivery_proof_requests.pending(db,action['id'])
    if proof_requests:
        blockers.append((409,delivery_proof_requests.waiting_message(proof_requests)))
    try:
        require_work_obligation(db,actor,action,obligation)
    except HTTPException as exc:
        if exc.status_code not in {403,409,422}:
            raise
        blockers.append((exc.status_code,exc.detail))
    proof=[]
    if has_period:
        try:
            proof=snapshot(db,action)
        except HTTPException as exc:
            if exc.status_code!=422:
                raise
            blockers.append((exc.status_code,exc.detail))
    checks,check_blockers=controls.submission_results(control_context)
    return blockers+check_blockers,proof,checks

def return_reason(db,a):
    if a['record_status'] not in {'OPEN','IN_PROGRESS'}:return None
    events=allrows(db,m.audit_log,sa.and_(m.audit_log.c.entity_type=='action',m.audit_log.c.entity_id==a['id'],m.audit_log.c.action.in_(['RETURN','SUBMITTED'])))
    # Oracle DATE event timestamps can tie within one second. Action revisions
    # serialise these events under the same root/action lock without ambiguity.
    event=max(events,key=lambda e:(json.loads(e['new_value'] or '{}').get('edit_revision',0),e['event_at']),default=None)
    return event['reason'] if event and event['action']=='RETURN' else None

def ordered_validations(db,identifier):
    checks=allrows(db,m.action_validation,m.action_validation.c.action_id==identifier)
    ids=[v['id'] for v in checks]
    events=allrows(db,m.audit_log,sa.and_(m.audit_log.c.entity_type=='action_validation',m.audit_log.c.entity_id.in_(ids),m.audit_log.c.action=='RECORDED')) if ids else []
    ranks={e['entity_id']:json.loads(e['new_value'] or '{}').get('expected_revision') for e in events}
    return sorted(checks,key=lambda v:(ranks.get(v['id']) or -1,v['recorded_at'])),ranks

def replacement_origin(events):
    event=next((item for item in events if item['action']=='ASSIGNMENT_REPLACEMENT_LINKED'),None)
    event=event or next((item for item in events if item['action']=='ASSIGNED'),None)
    return event,json.loads(event['new_value'] or '{}') if event else {}

def retains_cutover_period(db,identifier,events=None):
    if events is None:
        event=m.audit_log.c
        events=allrows(db,m.audit_log,sa.and_(event.entity_type=='action',event.entity_id==identifier,
            event.action.in_(['ASSIGNED','ASSIGNMENT_REPLACEMENT_LINKED'])))
    _,assigned=replacement_origin(events)
    original_id=assigned.get('replaces_assignment_id')
    if not original_id:
        return False
    original=repo.one(db,m.action,original_id)
    obligation=repo.one(db,m.compliance_obligation,original['obligation_id'])
    change=delivery_cutover.for_action(db,None,original,obligation,include_closed=True)
    return bool(change and change['status'] in (delivery_cutover.REPLACEMENT_NEEDED,delivery_cutover.PERIOD_SPLIT))

def replaced_assignment(db,actor,events):
    event,assigned=replacement_origin(events)
    original_id=assigned.get('replaces_assignment_id')
    if not original_id:
        return None
    try:
        original,obligation=read(db,actor,original_id)
    except HTTPException as exc:
        if exc.status_code not in {403,404}:
            raise
        assigned.pop('replaces_assignment_id')
        event['new_value']=json.dumps(assigned)
        return None
    request=pending_cancellation(db,original_id)
    return {**{key:original[key] for key in ('id','code','record_status','edit_revision')},
        'can_request_cancellation':not request and may_request_cancellation(db,actor,original,obligation),
        'cancellation_request':{'approver_name':request['approver_name']} if request else None}

def visible_replacement(db,actor,events):
    current=None
    for event in events:
        if event['action']!='WORK_REPLACEMENT_SELECTED':
            continue
        values=json.loads(event['new_value'] or '{}')
        identifier=values.get('replacement_assignment_id')
        if not identifier:
            continue
        try:
            record,_=read(db,actor,identifier)
        except HTTPException as error:
            if error.status_code not in {403,404}:
                raise
            values.pop('replacement_assignment_id')
            event['new_value']=json.dumps(values)
            continue
        if record['record_status']!='CANCELLED':
            current={key:record[key] for key in ('id','code','record_status')}
    return current

def replacement_assignment_blocker(db,actor,action,cutover,cancellation):
    if cancellation:
        return 'Resolve the pending cancellation request before creating replacement work.'
    if any(linked_cutover_replacements(db,action['id'])):
        return 'A replacement assignment is already linked.'
    successor=repo.one(db,m.compliance_obligation,cutover['replacement_obligation_id'])
    if blocker:=cutover_period_blocker(action,successor):
        return blocker
    scopes={scope['org_unit_id'] for scope in applicable_work_scopes(db,successor,today())}
    original=action['owner_unit_id']
    units={original} if original in scopes else scopes
    if not any(can_assign(actor,successor,unit) for unit in units):
        return 'No applicable department on the replacement obligation is available in your assignment scope.'
    return None

def detail(db,actor,identifier):
    from . import delivery_completion, delivery_early_review as early_review, delivery_proof_requests as proof_requests, delivery_split
    a,o=read(db,actor,identifier)
    cutover=delivery_cutover.for_action(db,actor,a,o,day=today())
    links=allrows(db,m.evidence_link,m.evidence_link.c.action_id==identifier);evidence=[]
    for l in links:
        try:e=evidence_read(db,actor,l['evidence_id'])
        except HTTPException:continue
        evidence.append({**e,'link_id':l['id']})
    submissions=allrows(db,m.action_submission,m.action_submission.c.action_id==identifier);submissions.sort(key=lambda x:x['submission_number'])
    subids=[s['id'] for s in submissions]
    decisions=allrows(db,m.action_evidence_decision,m.action_evidence_decision.c.submission_id.in_(subids)) if subids else []
    extensions=allrows(db,m.due_date_history,m.due_date_history.c.action_id==identifier)
    workflows=[]
    for ext in extensions:
        instance=db.execute(sa.select(m.workflow_instance).where(m.workflow_instance.c.entity_type=='action_extension',m.workflow_instance.c.entity_id==ext['id']).order_by(m.workflow_instance.c.started_at.desc())).mappings().first()
        if instance:workflows.extend(allrows(db,m.workflow_action,m.workflow_action.c.instance_id==instance['id']))
    _,edition,instrument=obl.source(db,actor,o['primary_clause_id'],assigned_work=uses_assigned_scope(actor,a))
    from . import controls
    from .dropdowns import read_answers
    events=record_audit(db,sa.and_(m.audit_log.c.entity_type=='action',m.audit_log.c.entity_id==identifier))
    request=pending_cancellation(db,identifier)
    cancellation=dict(request) if request else None
    if cancellation:
        cancellation['can_decide']=may_decide_cancellation(db,actor,a,o,request)
    control_context=controls.action_context(db,actor,a)
    early=early_review.context(db,actor,a,o,submissions)
    can_work=is_work_owner(actor,a)
    assigned_reviewer=is_assigned_reviewer(actor,a,o)
    validations,validation_ranks=ordered_validations(db,identifier)
    completion=None
    if assigned_reviewer and a['record_status']=='PENDING_VALIDATION':
        completion=delivery_completion.readiness(
            db,actor,a,o,submissions[-1] if submissions else None,evidence,decisions,
            control_context,validations,validation_ranks,on_hold=bool(request),cutover=cutover,
        )
    readiness=None
    if can_work and a['record_status']=='IN_PROGRESS' and not request:
        blockers,_,_=submission_readiness(db,actor,a,o,control_context)
        early_ready=early_review.readiness(db,actor,a,o,early['pending'])
        readiness={'blockers':[message for _,message in blockers],
                   'outcome_min_length':OUTCOME_MIN_LENGTH,'outcome_max_length':OUTCOME_MAX_LENGTH,
                   'confirm_full_period':bool(early['history']),
                   'early_review':early_ready[0] if early_ready else None}
    permissions={
        'can_copy_assignment':can_assign(actor,o,a['owner_unit_id']),
        'can_edit_assignment':not request and not cutover and actor.id==a['created_by'] and can_assign(actor,o,a['owner_unit_id']) and untouched_assignment(db,a),
        'can_edit_reporting_period':not retains_cutover_period(db,identifier,events),
        'can_reassign_work':not request and bool(a['reviewer_user_id']) and a['record_status'] in REASSIGNABLE and may_reassign_work(actor,a,o),
        'can_work':can_work,
        'work_scope_only':uses_assigned_scope(actor,a),
        'can_request_proof':not request and proof_requests.can_request(actor,a),
        'can_review':not request and assigned_reviewer,
        'can_complete':not request and a['record_status']=='PENDING_VALIDATION' and assigned_reviewer and (
            o['record_status']=='ACTIVE' or bool(cutover and cutover['status']==delivery_cutover.PRE_CUTOVER)),
        'can_validate':actor.covers(o['regulatory_owner_unit_id'],{'AUTHOR'}),
        'can_request_cancellation':not request and may_request_cancellation(db,actor,a,o,cutover=cutover),
        'can_cancel':not request and not cutover and actor.covers(o['regulatory_owner_unit_id'],{'APPROVER'})
            and independent_canceller(actor,a) and a['record_status'] in OPEN
            and not approval_templates.resolve(db,'ACTION_CANCELLATION'),
        'can_administer_workflow':workflow_admin_covers(actor,a['owner_unit_id'],o['regulatory_owner_unit_id']),
    }
    scope=m.obligation_applicability.c
    assessment=db.execute(sa.select(scope.conditions,scope.process_id,scope.applicability_status).where(
        scope.id==a['applicability_id'],scope.obligation_id==a['obligation_id'],scope.org_unit_id==a['owner_unit_id'])).mappings().one_or_none() if a['applicability_id'] else None
    covered_activities=obl.written_assessments(db,[assessment])[0]['conditions'] if assessment else None
    replacement=visible_replacement(db,actor,events)
    replacement_blocker=None
    if not replacement and permissions['can_copy_assignment'] and cutover and cutover['status']==delivery_cutover.REPLACEMENT_NEEDED and cutover['replacement_obligation_id']:
        replacement_blocker=replacement_assignment_blocker(db,actor,a,cutover,cancellation)
    split=delivery_split.context(db,actor,a,o,cutover,cancellation,replacement)
    contributors=proof_requests.summaries(db,identifier)
    legacy_request=next((item for item in contributors if item['record_status']=='OPEN'),contributors[0] if contributors else None)
    return {'action':{**a,'cutover':cutover,'custom_answers':read_answers(db,'action',identifier)},'obligation':o,'covered_activities':covered_activities,'return_reason':return_reason(db,a),'controls':control_context,'source':{'id':instrument['id'],'title':instrument['title'],'version_id':edition['id'],'version_number':edition['version_number'],'clause_id':o['primary_clause_id']},'evidence':evidence,'submissions':submissions,'evidence_decisions':decisions,'extensions':extensions,'extension_tasks':workflows,'validations':validations,'regulatory_deadline':effective_deadline(db,actor,o,a['period_from'],action=a),'history':allrows(db,m.status_history,sa.and_(m.status_history.c.entity_type=='action',m.status_history.c.entity_id==identifier)),'audit':events,'replaces_assignment':replaced_assignment(db,actor,events),'cutover_replacement':replacement,'cutover_replacement_blocker':replacement_blocker,'cutover_split':split,'cancellation_request':cancellation,'submission_readiness':readiness,'completion_readiness':completion,'early_review':early,'permissions':permissions,'proof_request':legacy_request,'proof_requests':contributors}

def listing(db,actor,filters=None):
    from . import delivery_early_review as early_review
    actor.require(READ_ROLES);filters=filters or {};result=[];records=[]
    day=today()
    workflow=m.workflow_instance.c
    cancelling=set(db.execute(sa.select(workflow.entity_id).where(
        workflow.entity_type=='action_cancellation',workflow.record_status=='OPEN')).scalars())
    early_summaries=early_review.tracker_summaries(db)
    for raw in allrows(db,m.action):
        try:a,o=read(db,actor,raw['id'])
        except HTTPException:continue
        if filters.get('mine')=='1' and actor.id not in {a['owner_user_id'],a['reviewer_user_id']}:continue
        data={**a,'obligation_code':o['code'],'obligation_title':o['title'],'domain_id':o['primary_domain_id'],'criticality':o['criticality'],'overdue':a['record_status'] in OPEN and a['current_due_date']<day,'path':'actions/'+a['id']}
        if filters.get('obligation') and o['id']!=filters['obligation']:continue
        if filters.get('department') and a['owner_unit_id']!=filters['department']:continue
        if filters.get('owner') and a['owner_user_id']!=filters['owner']:continue
        if filters.get('domain') and o['primary_domain_id']!=filters['domain']:continue
        if filters.get('criticality') and o['criticality']!=filters['criticality']:continue
        if filters.get('status') and a['record_status']!=filters['status']:continue
        if filters.get('from') and str(a['current_due_date'])<filters['from'] or filters.get('to') and str(a['current_due_date'])>filters['to']:continue
        if filters.get('q') and filters['q'].lower() not in (a['description']+' '+a['code']+' '+o['title']).lower():continue
        records.append((a,o))
        result.append({**data,**early_summaries.get(a['id'],{}),'cancellation_pending':a['id'] in cancelling and a['record_status'] in OPEN})
    cutovers=delivery_cutover.project(db,actor,records,day=day)
    for item in result:
        item['cutover']=cutovers.get(item['id'])
    return sorted(result,key=lambda x:(x['current_due_date'],x['code']))

def start(db,actor,identifier,p):
    a,o=read(db,actor,identifier,True);revision(a,p);require_owner(actor,a)
    require_work_not_on_hold(db,a)
    require_cutover_resolution(delivery_cutover.for_action(db,None,a,o))
    fail(a['record_status']=='OPEN' and a['period_from'] and a['period_from']<=today(),'Only current assigned work can start.',409)
    update(db,actor,a,{'record_status':'IN_PROGRESS'},'STARTED');return {'ok':True}

def save_result(db,actor,identifier,p,submit=False):
    a,o=read(db,actor,identifier,True);revision(a,p);require_owner(actor,a);fail(a['record_status'] in {'OPEN','IN_PROGRESS'},'Submitted or completed work cannot be overwritten.',409)
    require_started_work(db,a)
    values={'result_notes':p.notes}
    if submit:
        from . import controls,delivery_early_review as early_review
        blockers,proof,checks=submission_readiness(db,actor,a,o,controls.action_context(db,actor,a))
        if blockers:
            status,message=blockers[0]
            raise HTTPException(status,message)
        fail(p.full_period_confirmed or not early_review.reviews(db,identifier),
             'Confirm the outcome and proof cover the full reporting period.')
        active=early_review.pending(db,identifier)
        if active:
            early_review.finish(db,actor,active,'WITHDRAWN','Final submission superseded the pending early review.')
        previous=latest(db,a);sid=new_id()
        db.execute(m.action_submission.insert().values(id=sid,action_id=identifier,submission_number=previous['submission_number']+1 if previous else 1,result_notes=p.notes,evidence_snapshot=json.dumps(proof),submitted_by=actor.id,submitted_at=now()))
        controls.bind_submission(db,actor,checks,sid,proof)
        values.update(record_status='PENDING_VALIDATION',evidence_status='SUBMITTED');notify(db,'action',identifier,a['reviewer_user_id'],'ACTION_REVIEW_REQUIRED',sid+':review')
    reason='The owner confirmed full-period coverage.' if submit and p.full_period_confirmed else ''
    update(db,actor,a,values,'SUBMITTED' if submit else 'DRAFT_SAVED',reason);return {'ok':True}

def attach(db,actor,identifier,p):
    a,o=read(db,actor,identifier,True);revision(a,p);require_owner(actor,a);fail(a['record_status'] in {'OPEN','IN_PROGRESS'},'Evidence links are locked during review.',409)
    require_started_work(db,a)
    e=evidence_read(db,actor,p.evidence_id);evidence_valid(a,e)
    doc=repo.one(db,m.document,e['document_id']) if e['document_id'] else None
    fail(not doc or doc['owner_unit_id']==a['owner_unit_id'],'Evidence belongs to a different department.')
    origins=allrows(db,m.evidence_link,m.evidence_link.c.evidence_id==e['id'])
    fail(any(l['action_id'] and repo.one(db,m.action,l['action_id'])['owner_unit_id']==a['owner_unit_id'] for l in origins),'Reuse evidence only within its original authorised department.')
    fail(not db.execute(sa.select(m.evidence_link.c.id).where(m.evidence_link.c.action_id==identifier,m.evidence_link.c.evidence_id==e['id'])).first(),'This evidence is already linked.',409)
    linkid=new_id();db.execute(m.evidence_link.insert().values(id=linkid,evidence_id=e['id'],action_id=identifier,link_purpose='EXECUTION',primary_evidence_flag=0,linked_by=actor.id,linked_at=now()))
    update(db,actor,a,{},'EVIDENCE_LINKED',p.reason);return {'id':linkid}

def add_evidence(db,actor,identifier,p,storage,filename=None,data=None,*,proof_request_id=None):
    if proof_request_id:
        from . import delivery_proof_requests as proof
        _,a=proof.contributor_context(db,actor,proof_request_id,write=True)
    else:
        a,_=read(db,actor,identifier,True);require_owner(actor,a)
        fail(a['record_status'] in {'OPEN','IN_PROGRESS'},'Evidence can be submitted only with editable work.',409)
        require_started_work(db,a)
    revision(a,p)
    repo.active(db,m.evidence_type,p.evidence_type_id);repo.active(db,m.confidentiality_class,p.confidentiality_class_id)
    fail(a['period_from'] and a['period_to'],'Legacy work needs validated reporting-period migration before evidence can be submitted.')
    fail(p.retention_end_date>=max(today(),a['period_to']),'Choose a retention date covering the reporting period and current date.')
    document_id=None;digest=None
    if data is not None:
        details=inspect_source(filename,data);document_id=new_id();preserve_bytes(db,storage,document_id,details['file_name'],data);digest=details['file_hash']
        db.execute(m.document.insert().values(id=document_id,storage_uri='portal://'+document_id,owner_unit_id=a['owner_unit_id'],confidentiality_class_id=p.confidentiality_class_id,uploaded_by=actor.id,uploaded_at=now(),**details))
    else:
        uri=urlparse(p.repository_uri or '');fail(uri.scheme=='https' and uri.hostname and not uri.username and not uri.password and bool(p.file_hash),'For an existing repository, provide an HTTPS reference and the source record SHA-256. No remote content is fetched.');digest=p.file_hash.lower()
    old=None
    if p.supersedes_evidence_id:
        old=evidence_read(db,actor,p.supersedes_evidence_id);fail(old['uploaded_by']==actor.id and any(e['id']==old['id'] for _,e in current_links(db,a)) or old['uploaded_by']==actor.id and db.execute(sa.select(m.evidence_link.c.id).where(m.evidence_link.c.action_id==a['id'],m.evidence_link.c.evidence_id==old['id'])).first(),'Correct only your evidence already linked to this work.',403)
        old=repo.one(db,m.evidence_item,old['id'],True)
        fail(old['period_from']==a['period_from'] and old['period_to']==a['period_to'],'A correction must preserve the exact reporting period.')
        fail(not db.execute(sa.select(m.evidence_item.c.id).where(m.evidence_item.c.supersedes_evidence_id==old['id'])).first(),'A correction already exists for this evidence version.',409)
    identifier=new_id();values=p.model_dump(exclude={'expected_revision'});values['repository_uri']=p.repository_uri if document_id is None else None
    values.update(id=identifier,code=repo.next_code(db,'evidence'),document_id=document_id,file_hash=digest,period_from=a['period_from'],period_to=a['period_to'],uploaded_by=actor.id,uploaded_at=now(),evidence_status='SUBMITTED')
    evidence_valid(a,values);db.execute(m.evidence_item.insert().values(**values));linkid=new_id()
    db.execute(m.evidence_link.insert().values(id=linkid,evidence_id=identifier,action_id=a['id'],link_purpose='EXECUTION',primary_evidence_flag=1,linked_by=actor.id,linked_at=now(),proof_request_id=proof_request_id))
    audit(db,actor,'evidence',identifier,'SUBMITTED',new=values);update(db,actor,a,{},'EVIDENCE_SUBMITTED');return {'id':identifier,'code':values['code']}

def integrity(db,e,storage):
    if not e['document_id']:return # Source hash is independently confirmed for an external repository reference.
    doc=repo.one(db,m.document,e['document_id']);fail(doc['file_hash']==e['file_hash'],'Stored evidence/document hashes disagree.',409)
    path=stored_path(storage,doc['id'],doc['file_name']);fail(path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest()==e['file_hash'],'Evidence bytes failed integrity verification.',409)

def decide_evidence(db,actor,identifier,p,storage):
    a,o=read(db,actor,identifier,True);revision(a,p);require_reviewer(actor,a,o);fail(a['record_status']=='PENDING_VALIDATION','Only the current submitted work can be reviewed.',409)
    require_work_not_on_hold(db,a)
    sub=latest(db,a);fail(sub and sub['id']==p.submission_id,'A newer submission exists. Refresh the review.',409)
    proof=json.loads(sub['evidence_snapshot']);target=next((x for x in proof if x['link_id']==p.evidence_link_id),None);fail(target,'Choose evidence in the current submission.')
    e=repo.one(db,m.evidence_item,target['evidence_id'],True);evidence_read(db,actor,e['id']);evidence_valid(a,e);fail(e['uploaded_by']!=actor.id,'An uploader cannot verify their own evidence.',403);fail(target['sha256']==e['file_hash'],'Evidence changed since submission.',409);integrity(db,e,storage)
    fail(not db.execute(sa.select(m.action_evidence_decision.c.id).where(m.action_evidence_decision.c.submission_id==sub['id'],m.action_evidence_decision.c.evidence_link_id==p.evidence_link_id)).first(),'This evidence decision is already recorded. Return the work for a new submission.',409)
    values=dict(id=new_id(),submission_id=sub['id'],evidence_link_id=p.evidence_link_id,decision=p.decision,reason=p.reason,reviewed_by=actor.id,reviewed_at=now());db.execute(m.action_evidence_decision.insert().values(**values))
    if e['evidence_status']=='SUBMITTED':
        db.execute(m.evidence_item.update().where(m.evidence_item.c.id==e['id']).values(evidence_status='ACCEPTED' if p.decision=='ACCEPT' else 'REJECTED',verified_by=actor.id,verified_at=now(),rejection_reason=p.reason if p.decision=='REJECT' else None))
    if p.decision=='ACCEPT' and e['supersedes_evidence_id']:
        old=repo.one(db,m.evidence_item,e['supersedes_evidence_id'],True)
        if old['evidence_status']=='ACCEPTED':db.execute(m.evidence_item.update().where(m.evidence_item.c.id==old['id']).values(evidence_status='SUPERSEDED'))
    audit(db,actor,'evidence',e['id'],p.decision,new=values,reason=p.reason)
    notify(db,'action',a['id'],a['owner_user_id'],'EVIDENCE_'+p.decision,sub['id']+':'+p.evidence_link_id+':'+p.decision)
    update(db,actor,a,{},'EVIDENCE_'+p.decision,p.reason);return {'ok':True}

def decide_work(db,actor,identifier,p,storage,*,cancellation_approval_role=None):
    a,o=read(db,actor,identifier,True);revision(a,p)
    if p.decision=='CANCEL':
        actor.require({cancellation_approval_role or 'APPROVER'},o['regulatory_owner_unit_id'])
        fail(independent_canceller(actor,a),'Cancellation needs an independent authority.',403)
        fail(a['record_status'] in OPEN,'Closed work cannot be cancelled.',409)
        fail(not pending_cancellation(db,identifier),'The pending cancellation request must follow its approval route.',409)
        if not cancellation_approval_role:
            fail(not approval_templates.resolve(db,'ACTION_CANCELLATION'),
                'Request cancellation to use the published approval route.',409)
            fail(not delivery_cutover.for_action(db,None,a,o),
                'Request cancellation with the waiver or transition reason. An independent approver must decide it.',409)
        values={'record_status':'CANCELLED'}
    else:
        require_reviewer(actor,a,o);fail(a['record_status']=='PENDING_VALIDATION','Only submitted work can be decided.',409)
        require_work_not_on_hold(db,a)
        if p.decision=='RETURN':values={'record_status':'IN_PROGRESS','evidence_status':'CHANGES_REQUIRED'}
        else:
            from . import controls, delivery_completion
            cutover=require_work_obligation(db,actor,a,o)
            if cutover:
                fail(p.cutover_requirement_confirmed,'Confirm that the original requirement still applies to this reporting period.')
            fail(delivery_completion.period_ended(a,today()),'A future reporting period cannot complete.')
            sub=latest(db,a);fail(sub,'A retained submission is required.',409);proof=json.loads(sub['evidence_snapshot']);fail(proof,'Supporting evidence is required.')
            decisions={x['evidence_link_id']:x for x in allrows(db,m.action_evidence_decision,m.action_evidence_decision.c.submission_id==sub['id'])}
            for item in proof:
                e=repo.one(db,m.evidence_item,item['evidence_id'],True);evidence_valid(a,e);integrity(db,e,storage)
                fail(delivery_completion.proof_accepted(actor.id,item,e,decisions.get(item['link_id'])),
                     'Every submitted evidence link needs accepted independent review.',409)
            if a['retained_validation_required_flag']:
                checks,ranks=ordered_validations(db,a['id'])
                issue=delivery_completion.retained_validation_issue(checks,ranks,actor.id)
                if issue:
                    raise HTTPException(409,issue[2])
                test=checks[-1]
                doc=repo.one(db,m.document,test['document_id']);integrity(db,{'document_id':doc['id'],'file_hash':doc['file_hash']},storage)
            controls.closure(db,actor,a,sub)
            if cutover:
                audit(db,actor,'action',identifier,'PRE_CUTOVER_REQUIREMENT_CONFIRMED',
                      new={'obligation_id':o['id'],'period_from':a['period_from'],
                           'period_to':a['period_to']},reason=p.reason)
            values={'record_status':'COMPLETED','completed_at':now(),'completed_by':actor.id,'evidence_status':'ACCEPTED'}
    update(db,actor,a,values,p.decision,p.reason);notify(db,'action',a['id'],a['owner_user_id'],'ACTION_'+p.decision,a['id']+':'+str(a['edit_revision'])+':'+p.decision)
    if p.decision in {'COMPLETE','CANCEL'}:
        from . import delivery_early_review as early_review, delivery_proof_requests as proof
        for request in proof.pending(db,identifier):
            proof.close_request(db,actor,request,'WITHDRAWN','The work assignment closed.')
        active=early_review.pending(db,identifier)
        if active:
            early_review.finish(db,actor,active,'WITHDRAWN','The assignment closed before early review was recorded.')
        for ext in allrows(db,m.due_date_history,sa.and_(m.due_date_history.c.action_id==a['id'],m.due_date_history.c.approval_status.in_(['IN_REVIEW','REVIEWED']))):
            db.execute(m.due_date_history.update().where(m.due_date_history.c.id==ext['id']).values(approval_status='WITHDRAWN'))
            for wf in allrows(db,m.workflow_instance,sa.and_(m.workflow_instance.c.entity_type=='action_extension',m.workflow_instance.c.entity_id==ext['id'],m.workflow_instance.c.record_status=='OPEN')):db.execute(m.workflow_instance.update().where(m.workflow_instance.c.id==wf['id']).values(record_status='WITHDRAWN',completed_at=now()))
            audit(db,actor,'action_extension',ext['id'],'CLOSED_WITH_WORK',reason='Work completed/cancelled before a date-change decision; no extension applied.')
    if p.decision=='COMPLETE':
        request=pending_cancellation(db,identifier)
        if request:
            resolve_cancellation(db,actor,request,'WITHDRAWN','The work was completed before the cancellation decision.')
    return {'ok':True}

def cancellation_approvers(db,actor,identifier):
    action,obligation=read(db,actor,identifier)
    fail(may_request_cancellation(db,actor,action,obligation),'Your role cannot request cancellation of this assignment.',403)
    excluded=actor.parties | {action['owner_user_id'],action['created_by']}
    return [user for user in assignees(db,actor,obligation['id'],'APPROVER',action['owner_unit_id']) if user['id'] not in excluded]

def request_cancellation(db,actor,identifier,p,*,administrative=False,replacement_id=None):
    action,obligation=read(db,actor,identifier,True,administrative=administrative);revision(action,p)
    fail(action['record_status'] in OPEN,'Only open work can be sent for a cancellation decision.',409)
    fail(administrative or may_request_cancellation(db,actor,action,obligation),'Your role cannot request cancellation of this assignment.',403)
    fail(not pending_cancellation(db,identifier),'A cancellation request is already pending.',409)
    excluded=actor.parties | {action['owner_user_id'],action['created_by']}
    unit=obligation['regulatory_owner_unit_id']
    template=approval_templates.for_submission(db,'ACTION_CANCELLATION',p.approval_template_version_id)
    def visible(candidate):
        cancellation_visibility(db,candidate,identifier,obligation['id'])

    stage='FINAL_APPROVAL'
    if template:
        approval_role=template['final_role']
        approver=None
        final_candidates=team_workflow.require_role_queue(db,unit,approval_role,excluded,visible)
        recipients=final_candidates
        if template['review_required']:
            stage='COMPLIANCE_REVIEW'
            # The first decision must leave an independent final approver available.
            reviewers_excluded=excluded | ({final_candidates[0].id} if len(final_candidates)==1 else set())
            recipients=team_workflow.require_role_queue(db,unit,'REVIEWER',reviewers_excluded,visible)
    else:
        fail(p.approver_id,'Choose an independent approver.')
        approver=obl.eligible(db,p.approver_id,'APPROVER',unit,excluded)
        visible(approver)
        approval_role=None
        recipients=[approver]
    if not replacement_id:
        replacement=next(linked_cutover_replacements(db,identifier),None)
        if replacement:
            replacement_id=replacement['id']
    workflow=new_id();requested_at=now()
    template_id=template['id'] if template else None
    db.execute(m.workflow_instance.insert().values(id=workflow,workflow_type='ACTION_CANCELLATION',
        entity_type='action_cancellation',entity_id=identifier,current_stage=stage,
        started_by=actor.id,started_at=requested_at,approval_template_version_id=template_id))
    if stage=='COMPLIANCE_REVIEW':
        db.execute(m.workflow_action.insert().values(id=new_id(),instance_id=workflow,stage=stage,
            required_role='REVIEWER',due_at=requested_at+timedelta(days=2)))
    db.execute(m.workflow_action.insert().values(id=new_id(),instance_id=workflow,stage='FINAL_APPROVAL',
        assignee_user_id=approver.id if approver else None,required_role=approval_role,
        due_at=requested_at+timedelta(days=4 if stage=='COMPLIANCE_REVIEW' else 2)))
    request={'action_id':identifier,'approver_id':approver.id if approver else None,
        'approval_template_version_id':template_id,'final_role':approval_role or 'APPROVER','workflow_stage':stage}
    if replacement_id:request['replacement_assignment_id']=replacement_id
    audit(db,actor,'action_cancellation',workflow,'REQUESTED',new=request,reason=p.reason)
    update(db,actor,action,{},'CANCELLATION_REQUESTED',p.reason)
    event='ACTION_CANCELLATION_REVIEW' if stage=='COMPLIANCE_REVIEW' else 'ACTION_CANCELLATION_REQUESTED'
    for recipient in recipients:
        notify(db,'action',identifier,recipient.id,event,workflow+':'+stage)
    return {'id':workflow}

def resolve_cancellation(db,actor,request,status,reason):
    moment=now()
    db.execute(m.workflow_instance.update().where(m.workflow_instance.c.id==request['id']).values(
        record_status=status,completed_at=moment))
    db.execute(m.workflow_action.update().where(m.workflow_action.c.id==request['task_id']).values(
        decision=status,acted_by=actor.actual_id,acted_at=moment,comments=reason))
    audit(db,actor,'action_cancellation',request['id'],'CANCELLATION_'+status,
        new={'action_id':request['action_id'],'status':status},reason=reason)
    notify(db,'action',request['action_id'],request['started_by'],'ACTION_CANCELLATION_'+status,request['id']+':'+status)

def decide_cancellation(db,actor,identifier,request_id,p):
    action,obligation=read(db,actor,identifier,True);revision(action,p)
    request=pending_cancellation(db,identifier)
    fail(request and request['id']==request_id and action['record_status'] in OPEN,'The cancellation request is no longer pending.',409)
    if request['approval_template_version_id'] or p.task_id:
        fail(p.task_id==request['task_id'],'The cancellation stage changed. Refresh before deciding.',409)
    fail(may_decide_cancellation(db,actor,action,obligation,request),
        'Only an independent, eligible recipient for the current stage can decide this request.',403)
    reviewing=request['stage']=='COMPLIANCE_REVIEW'
    fail(p.decision in ({'REVIEW','REJECT'} if reviewing else {'APPROVE','REJECT'}),
        'This decision does not match the current cancellation stage.',409)
    if p.decision=='REVIEW':
        role=approval_templates.final_role(db,request)
        recipients=team_workflow.require_role_queue(db,obligation['regulatory_owner_unit_id'],role,
            cancellation_exclusions(db,action,request) | actor.parties,
            lambda candidate: cancellation_visibility(db,candidate,identifier,obligation['id']))
        db.execute(m.workflow_action.update().where(m.workflow_action.c.id==request['task_id']).values(
            decision='REVIEW',acted_by=actor.actual_id,acted_at=now(),comments=p.reason))
        db.execute(m.workflow_instance.update().where(m.workflow_instance.c.id==request_id).values(
            current_stage='FINAL_APPROVAL'))
        audit(db,actor,'action_cancellation',request_id,'CANCELLATION_REVIEWED',
            new={'action_id':identifier,'workflow_stage':'COMPLIANCE_REVIEW','next_stage':'FINAL_APPROVAL'},reason=p.reason)
        update(db,actor,action,{},'CANCELLATION_REVIEWED',p.reason)
        for recipient in recipients:
            notify(db,'action',identifier,recipient.id,'ACTION_CANCELLATION_REQUESTED',request_id+':FINAL_APPROVAL')
        return {'ok':True,'stage':'FINAL_APPROVAL'}
    if p.decision=='APPROVE':
        resolve_cancellation(db,actor,request,'APPROVED',p.reason)
        return decide_work(db,actor,identifier,Decision(decision='CANCEL',reason=p.reason,expected_revision=p.expected_revision),None,
            cancellation_approval_role=request['required_role'] or 'APPROVER')
    resolve_cancellation(db,actor,request,'REJECTED',p.reason)
    update(db,actor,action,{},'CANCELLATION_REJECTED',p.reason)
    recipients={action['owner_user_id'],action['reviewer_user_id'] if action['record_status']=='PENDING_VALIDATION' else None}
    for recipient in recipients-{None,request['started_by']}:
        notify(db,'action',identifier,recipient,'ACTION_CANCELLATION_REJECTED',request['id']+':REJECTED')
    return {'ok':True}

def extend(db,actor,identifier,p,*,administrative=False):
    a,o=read(db,actor,identifier,True,administrative=administrative);revision(a,p)
    if not administrative:require_owner(actor,a)
    fail(a['record_status'] in OPEN,'Closed work cannot be extended.',409)
    require_work_not_on_hold(db,a)
    if administrative:
        fail(a['record_status']!='PENDING_VALIDATION' and p.due_date!=a['current_due_date']
             and p.due_date>=max(today(),a['period_to'] or today())
             and (p.due_date>a['current_due_date'] or untouched_assignment(db,a)),
             'Choose a target on or after today and the period end. Only untouched work can move to an earlier target.')
    else:
        fail(p.due_date>a['current_due_date'] and p.due_date>=today(),'Request a later internal target on or after today.')
    check_deadline(db,actor,o,a['period_from'],p.due_date,action=a,administrative=administrative)
    fail(not db.execute(sa.select(m.due_date_history.c.id).where(m.due_date_history.c.action_id==identifier,m.due_date_history.c.approval_status.in_(['DRAFT','IN_REVIEW','REVIEWED']))).first(),'A deadline extension request is already pending.',409)
    excluded=actor.parties | ({a['owner_user_id'],a['created_by']} if administrative else set())
    reviewer=obl.eligible(db,a['reviewer_user_id'],'REVIEWER',o['regulatory_owner_unit_id'],excluded)
    approver=obl.eligible(db,p.approver_id,'APPROVER',o['regulatory_owner_unit_id'],excluded | {reviewer.id})
    for candidate in [reviewer,approver]:obl.read(db,candidate,o['id']);obl.require_citations(db,candidate,o['id'])
    identifier=new_id();db.execute(m.due_date_history.insert().values(id=identifier,action_id=a['id'],previous_due_date=a['current_due_date'],revised_due_date=p.due_date,reason=p.reason,requested_by=actor.id,requested_at=now(),created_by=actor.id,approval_status='IN_REVIEW'))
    wf=new_id();db.execute(m.workflow_instance.insert().values(id=wf,workflow_type='ACTION_EXTENSION',entity_type='action_extension',entity_id=identifier,current_stage='COMPLIANCE_REVIEW',started_by=actor.id,started_at=now()))
    for role,user in [('COMPLIANCE_REVIEW',reviewer.id),('FINAL_APPROVAL',approver.id)]:db.execute(m.workflow_action.insert().values(id=new_id(),instance_id=wf,stage=role,assignee_user_id=user,due_at=now()+timedelta(days=2)))
    notify(db,'action_extension',identifier,reviewer.id,'EXTENSION_REVIEW',identifier+':review');update(db,actor,a,{},'EXTENSION_REQUESTED',p.reason)
    audit(db,actor,'action_extension',identifier,'REQUESTED',new={'action_id':a['id'],'previous_due_date':a['current_due_date'],'revised_due_date':p.due_date},reason=p.reason);return {'id':identifier}

def may_decide_extension(actor, extension, regulatory_unit, stage):
    role = {'COMPLIANCE_REVIEW': 'REVIEWER', 'FINAL_APPROVAL': 'APPROVER'}.get(stage)
    return (role is not None and actor.covers(regulatory_unit, {role})
            and actor.id != extension['requested_by']
            and (role != 'APPROVER' or actor.id != extension['reviewed_by']))

def decide_extension(db,actor,identifier,p):
    ext=repo.one(db,m.due_date_history,identifier);fail(ext['action_id'],'This request is not an action extension.',404)
    a,o=read(db,actor,ext['action_id'],True);ext=repo.one(db,m.due_date_history,identifier,True)
    fail(a['record_status'] in OPEN and ext['approval_status'] in {'IN_REVIEW','REVIEWED'},'The request is no longer pending.',409)
    wf=db.execute(sa.select(m.workflow_instance).where(m.workflow_instance.c.entity_type=='action_extension',m.workflow_instance.c.entity_id==identifier,m.workflow_instance.c.record_status=='OPEN').with_for_update()).mappings().one()
    task=db.execute(sa.select(m.workflow_action).where(m.workflow_action.c.instance_id==wf['id'],m.workflow_action.c.stage==wf['current_stage'],m.workflow_action.c.assignee_user_id==actor.id,m.workflow_action.c.decision.is_(None)).with_for_update()).mappings().first()
    fail(task and actor.id!=ext['requested_by'],'Only the independent named recipient can decide the current stage.',403)
    require_work_not_on_hold(db,a)
    is_review=wf['current_stage']=='COMPLIANCE_REVIEW';actor.require({'REVIEWER' if is_review else 'APPROVER'},o['regulatory_owner_unit_id'])
    fail(p.decision in ({'REVIEW','RETURN','REJECT'} if is_review else {'APPROVE','RETURN','REJECT'}),'Choose a decision for the current stage.')
    if not is_review:fail(actor.id!=ext['reviewed_by'],'Final authority must differ from the reviewer.',403)
    db.execute(m.workflow_action.update().where(m.workflow_action.c.id==task['id']).values(decision=p.decision,acted_by=actor.id,acted_at=now(),comments=p.reason))
    if p.decision=='REVIEW':
        db.execute(m.due_date_history.update().where(m.due_date_history.c.id==identifier).values(approval_status='REVIEWED',reviewed_by=actor.id,reviewed_at=now()))
        db.execute(m.workflow_instance.update().where(m.workflow_instance.c.id==wf['id']).values(current_stage='FINAL_APPROVAL'))
        final=db.execute(sa.select(m.workflow_action.c.assignee_user_id).where(m.workflow_action.c.instance_id==wf['id'],m.workflow_action.c.stage=='FINAL_APPROVAL',m.workflow_action.c.decision.is_(None))).scalar_one();notify(db,'action_extension',identifier,final,'EXTENSION_APPROVAL',identifier+':approval')
    elif p.decision=='APPROVE':
        fail(a['current_due_date']==ext['previous_due_date'],'The original request is stale; raise a new request.',409)
        fail(not a['period_to'] or a['period_to']<=ext['revised_due_date'],'The reporting period now ends after the proposed target.',409)
        fail(ext['revised_due_date']>ext['previous_due_date'] or untouched_assignment(db,a),
             'Work has started. Return or reject this request to move the target earlier.',409)
        check_deadline(db,actor,o,a['period_from'],ext['revised_due_date'])
        db.execute(m.due_date_history.update().where(m.due_date_history.c.id==identifier).values(approval_status='APPROVED',approved_by=actor.id,approved_at=now()))
        update(db,actor,a,{'current_due_date':ext['revised_due_date'],'extension_count':a['extension_count']+1,'extension_reason':ext['reason']},'DUE_DATE_CHANGED',p.reason)
        # Oracle's existing date trigger consumes this exact approval atomically.
        if (db.get_bind().dialect if hasattr(db,'get_bind') else db.dialect).name!='oracle':db.execute(m.due_date_history.update().where(m.due_date_history.c.id==identifier).values(applied_at=now()))
        db.execute(m.workflow_instance.update().where(m.workflow_instance.c.id==wf['id']).values(record_status='APPROVED',completed_at=now()))
        notify(db,'action',a['id'],a['owner_user_id'],'EXTENSION_APPROVED',identifier+':approved')
    else:
        db.execute(m.due_date_history.update().where(m.due_date_history.c.id==identifier).values(approval_status='WITHDRAWN' if p.decision=='RETURN' else 'REJECTED'))
        db.execute(m.workflow_instance.update().where(m.workflow_instance.c.id==wf['id']).values(record_status='RETURNED' if p.decision=='RETURN' else 'REJECTED',completed_at=now()))
        notify(db,'action',a['id'],a['owner_user_id'],'EXTENSION_'+p.decision,identifier+':'+p.decision)
    audit(db,actor,'action_extension',identifier,p.decision,old=ext,new={'decision':p.decision},reason=p.reason);return {'ok':True}

def record_validation(db,actor,identifier,p):
    a,o=read(db,actor,identifier,True);revision(a,p);actor.require({'AUTHOR'},o['regulatory_owner_unit_id']);fail(a['record_status'] in OPEN,'Closed work cannot receive a new closure validation.',409)
    require_work_not_on_hold(db,a)
    doc=repo.one(db,m.document,p.document_id);fail(doc['uploaded_by']==actor.id,'Upload the testing or certification result as its recorder before proposing validation.',403)
    identifier=new_id();db.execute(m.action_validation.insert().values(id=identifier,action_id=a['id'],reference=p.reference,procedure_text=p.procedure_text,result=p.result,document_id=p.document_id,recorded_by=actor.id,recorded_at=now()))
    audit(db,actor,'action_validation',identifier,'RECORDED',new=p.model_dump());notify(db,'action',a['id'],a['reviewer_user_id'],'RETAINED_VALIDATION_REQUIRED',identifier+':review');update(db,actor,a,{},'VALIDATION_RECORDED',p.reason);return {'id':identifier}

def decide_validation(db,actor,identifier,p,storage):
    v=repo.one(db,m.action_validation,identifier);a,o=read(db,actor,v['action_id'],True);v=repo.one(db,m.action_validation,identifier,True);require_reviewer(actor,a,o)
    require_work_not_on_hold(db,a)
    fail(v['decision']=='PENDING' and v['recorded_by']!=actor.id,'Only independently recorded pending validation can be decided.',409)
    doc=repo.one(db,m.document,v['document_id']);integrity(db,{'document_id':doc['id'],'file_hash':doc['file_hash']},storage)
    values={'decision':p.decision,'decision_reason':p.reason,'reviewed_by':actor.id,'reviewed_at':now()};db.execute(m.action_validation.update().where(m.action_validation.c.id==identifier).values(**values))
    audit(db,actor,'action_validation',identifier,p.decision,old=v,new=values,reason=p.reason);update(db,actor,a,{},'VALIDATION_'+p.decision,p.reason);return {'ok':True}

def tasks(db,actor):
    from . import delivery_early_review as early_review, delivery_proof_requests as proof, delivery_split
    result=[]
    for a in listing(db,actor):
        upcoming=a['period_from'] and a['period_from']>today()
        cancelling=a['cancellation_pending']
        if upcoming and not cancelling and not a['cutover']:continue
        requires_replacement=a['cutover'] and a['cutover']['status']!=delivery_cutover.PRE_CUTOVER
        owner=(is_work_owner(actor,a)
            and (cancelling or requires_replacement or a['record_status'] in {'OPEN','IN_PROGRESS'}))
        split = a['cutover'] and a['cutover']['status']==delivery_cutover.PERIOD_SPLIT
        review=not upcoming and not cancelling and a['reviewer_user_id']==actor.id and (
            delivery_split.needs_review(db,a,a['cutover']) if split else a['record_status']=='PENDING_VALIDATION')
        if owner or review:
            _,o=read(db,actor,a['id'])
            if review and not (delivery_split.can_review(actor,a,o) if split else actor.covers(o['regulatory_owner_unit_id'],{'REVIEWER'})):continue
            result.append({'id':a['id'],'action_id':a['id'],'kind':'DECISION' if review else 'WORK','return_reason':return_reason(db,a),'workflow_kind':'ACTION','work_record_status':a['record_status'],'cancellation_pending':cancelling,'cutover':a['cutover'],'title':a['description'],'code':a['code'],'department_id':a['owner_unit_id'],'stage':'EVIDENCE_REVIEW' if review else 'ACTION_DELIVERY','due_at':a['current_due_date'].isoformat(),'action_path':a['path']})
    for ext in allrows(db,m.due_date_history,sa.and_(m.due_date_history.c.action_id.is_not(None),m.due_date_history.c.approval_status.in_(['IN_REVIEW','REVIEWED']))):
        try:a,o=read(db,actor,ext['action_id'])
        except HTTPException:continue
        if pending_cancellation(db,a['id']):continue
        for wf in allrows(db,m.workflow_instance,sa.and_(m.workflow_instance.c.entity_type=='action_extension',m.workflow_instance.c.entity_id==ext['id'],m.workflow_instance.c.record_status=='OPEN')):
            if not may_decide_extension(actor,ext,o['regulatory_owner_unit_id'],wf['current_stage']):continue
            for task in allrows(db,m.workflow_action,sa.and_(m.workflow_action.c.instance_id==wf['id'],m.workflow_action.c.stage==wf['current_stage'],m.workflow_action.c.assignee_user_id==actor.id,m.workflow_action.c.decision.is_(None))):
                result.append({**task,'workflow_kind':'ACTION_EXTENSION','kind':'DECISION','title':'Internal target date change · '+a['description'],'code':a['code'],'action_id':a['id'],'extension_id':ext['id'],'department_id':a['owner_unit_id'],'action_path':'actions/'+a['id']+'?extension='+ext['id']})
    if actor.roles & {'APPROVER','REVIEWER','CCO'}:
        for request in db.execute(cancellation_queue().where(team_workflow.candidate_decision_tasks(actor))).mappings():
            try:action,obligation=read(db,actor,request['action_id'])
            except HTTPException:continue
            if action['record_status'] in OPEN and may_decide_cancellation(db,actor,action,obligation,request):
                result.append({'id':request['task_id'],'kind':'DECISION','workflow_kind':'ACTION_CANCELLATION',
                    'stage':request['stage'],'required_role':request['required_role'],'title':'Cancellation request · '+action['description'],
                    'code':action['code'],'action_id':action['id'],'department_id':action['owner_unit_id'],'instance_id':request['id'],
                    'due_at':request['due_at'],'action_path':'actions/'+action['id']+'?cancellation='+request['id']})
    return result+early_review.tasks(db,actor)+proof.tasks(db,actor)

def mail_work_summary(db, action, obligation):
    """Allow email facts only when all cited sources are Public or Internal."""
    clause = m.regulatory_clause.c
    version = m.instrument_version.c
    instrument = m.regulatory_instrument.c
    classification = m.confidentiality_class.c
    citation = m.obligation_clause_map.c
    rank = db.execute(sa.select(sa.func.max(classification.rank_number)).select_from(m.regulatory_clause)
        .join(m.instrument_version, version.id == clause.instrument_version_id)
        .join(m.regulatory_instrument, instrument.id == version.instrument_id)
        .join(m.confidentiality_class, classification.id == instrument.confidentiality_class_id)
        .where(sa.or_(clause.id == obligation['primary_clause_id'],
            clause.id.in_(sa.select(citation.clause_id).where(citation.obligation_id == obligation['id']))))).scalar_one()
    if rank is None or rank > 1:
        return {}
    return {key: action[key] for key in ('code', 'period_from', 'period_to', 'current_due_date')}


def notification_context(db, actor, record, *, include_mail_details=False):
    entity, identifier = record['entity_type'], record['entity_id']
    action_id = repo.one(db, m.due_date_history, identifier)['action_id'] if entity == 'action_extension' else identifier
    action, obligation = read(db, actor, action_id)
    event = record['notification_type']
    path = 'actions/' + action_id
    context = {'source_title': action['code'] + ' · ' + action['description'],
        'action_path': path, 'action_label': 'Open assigned work'}
    if event == 'ACTION_PROOF_READY':
        context['action_label'] = 'Check uploaded proof'
    elif event == 'ACTION_EARLY_REVIEW_REQUESTED':
        context.update(action_path=path + '?early_review=' + record['trigger_key'].split(':', 1)[0],
                       action_label='Open early review')
    elif event in {'ACTION_CANCELLATION_REVIEW','ACTION_CANCELLATION_REQUESTED'}:
        context.update(action_path=path + '?cancellation=' + record['trigger_key'].split(':', 1)[0],
                       action_label='Open cancellation request')
    elif entity == 'action_extension':
        context['action_path'] = path + '?extension=' + identifier
    if include_mail_details:
        context['mail_work_summary'] = mail_work_summary(db, action, obligation)
        if event == 'ACTION_ASSIGNED':
            start = action['period_from']
            context['mail_can_start_work'] = bool(action['record_status'] == 'OPEN'
                and start and start <= today() and not pending_cancellation(db, action_id))
    return context

def assignees(db,actor,obligation_id,role,unit):
    o=obl.read(db,actor,obligation_id);fail(role in {'OWNER','BUSINESS_OWNER','REVIEWER','APPROVER','ESCALATION'},'Choose a delivery responsibility.')
    if role=='BUSINESS_OWNER':
        fail(can_assign(actor,o,unit),'Your role cannot assign this work.',403)
        current_obligation(db,actor,o,unit)
    return assignee_choices(db,o,role,unit)


def extension_approvers(db,actor,identifier):
    action,obligation=read(db,actor,identifier)
    require_owner(actor,action)
    excluded=actor.parties | {action['reviewer_user_id']}
    return [person for person in assignee_choices(db,obligation,'APPROVER',action['owner_unit_id'])
            if person['id'] not in excluded]


def assignee_choices(db,obligation,role,unit):
    # Read permission does not grant mutation. Eligible identities are rechecked at write time.
    result=[]
    owner_roles={'BUSINESS_OWNER'} if role=='BUSINESS_OWNER' else OWNER_ROLES
    if role in {'OWNER','BUSINESS_OWNER'}:
        repo.active(db,m.organisational_unit,unit)
    for u in allrows(db,m.user,m.user.c.active_flag==1):
        person={k:u[k] for k in ['id','full_name','username']}
        try:
            if role in {'OWNER','BUSINESS_OWNER'}:
                candidate=eligible_owner(db,u['id'],unit,owner_roles)
                check_owner_sources(db,candidate,obligation,unit)
                team_name=owner_scope_label(candidate,unit,owner_roles)
                person.update(team_name=team_name,option_label=f"{u['full_name']} · {team_name}")
            else:
                lead=obligation['regulatory_owner_unit_id']
                if role in {'REVIEWER','APPROVER'}:candidate=obl.eligible(db,u['id'],role,lead)
                else:
                    candidate=actor_for(db,u['id']);fail(candidate.covers(unit,{'BUSINESS_OWNER'}) or candidate.covers(lead,{'APPROVER','CCO'}),'Ineligible.')
                obl.require_visible(db,candidate,obligation)
                obl.require_citations(db,candidate,obligation['id'])
        except HTTPException:continue
        result.append(person)
    return sorted(result,key=lambda person:(person['full_name'].casefold(),person['id']))
