"""Week 4: clause-sourced obligations, temporal ownership and independent decisions.

All mutations use the continuing obligation's row lock and the caller transaction.
Approved wording is revised into a new version, never edited in place.
"""
from collections import Counter
from datetime import timedelta
import json
import sqlalchemy as sa
from fastapi import HTTPException
from .bank_time import today
from . import approval_templates, models as m,repository as repo,business_ids,team_workflow
from . import clause_reassessment,obligation_corrections
from .access import actor_for,READ_ROLES,REGULATORY_ROLES,RoleScopeDenied
from .events import audit,history,notify,new_id,now,record_audit
from .obligation_schemas import (
    Applicability, MAX_OBLIGATION_OWNERS, ObligationInput, Owner, PRIMARY_OWNER_ROLES, REQUIRED_OWNER_ROLES,
)
from .department_ownership import COVERED, business_departments, missing_department_owners

ROLE={'REGULATORY':'AUTHOR','BUSINESS':'BUSINESS_OWNER','CONTROL':'CONTROL_OWNER',
      'EVIDENCE':'EVIDENCE_OWNER','DATA':'BUSINESS_OWNER','COMPLIANCE_REVIEWER':'REVIEWER'}
CHILDREN=(m.obligation_owner,m.obligation_applicability)
PENDING=('DRAFT','IN_REVIEW','REVIEWED')
REVIEW_STATUS_LABELS={'UPCOMING':'Upcoming review','PENDING':'Pending review','OVERDUE':'Review overdue'}


def rows(db,table,identifier,current=True):
    query=sa.select(table).where(table.c.obligation_id==identifier)
    if current and 'approval_status' in table.c:query=query.where(table.c.approval_status!='WITHDRAWN')
    if current and table is m.obligation_owner:query=query.where(table.c.ended_by_change_id.is_(None))
    return [dict(r) for r in db.execute(query.order_by(table.c.created_at,table.c.id)).mappings()]


def written_assessments(db, assessments, *, editable=False):
    """Present any historical structured limit as written scope without changing its retained row."""
    assessments=list(assessments)
    identifiers=sorted({row['process_id'] for row in assessments if row.get('process_id')})
    references=[]
    for start in range(0,len(identifiers),900):
        references.extend(db.execute(sa.select(m.process.c.id,m.process.c.name,m.process.c.code)
            .where(m.process.c.id.in_(identifiers[start:start+900]))))
    counts=Counter(name.casefold() for _,name,_ in references)
    names={identifier:f'{name} ({code})' if counts[name.casefold()]>1 else name for identifier,name,code in references}
    result=[]
    for raw in assessments:
        row=dict(raw)
        legacy_id=row.pop('process_id',None)
        if legacy_id:
            if editable and legacy_id not in names:
                raise HTTPException(422,'An earlier activity reference is unavailable. Describe the covered activities directly.')
            name=names.get(legacy_id,'Previously recorded activity')
            sentence=(f'This exclusion is limited to {name}.' if row['applicability_status']=='NOT_APPLICABLE' else f'Coverage is limited to {name}.')
            row['conditions']='\n'.join(filter(None,(sentence,row.get('conditions'))))
            if editable and row['applicability_status']=='APPLICABLE':
                row['applicability_status']='PARTIALLY_APPLICABLE'
        result.append(row)
    return result


def use_written_scope(db,payload):
    """Accept earlier request shapes while writing only the current department scope."""
    if any(row.process_id for row in payload.applicability):
        try:
            payload.applicability=[Applicability(**row) for row in written_assessments(
                db,[a.model_dump() for a in payload.applicability],editable=True)]
            payload.validate_assessment_scopes()
        except ValueError as exc:
            raise HTTPException(422,str(exc)) from exc
    payload.processes=[]


def source(db,actor,clause_id,*,assigned_work=False):
    from .clause_interpretations import apply_approved
    clause=repo.one(db,m.regulatory_clause,clause_id)
    if assigned_work:
        # Pass access to this exact citation while retaining the source's confidentiality check.
        from dataclasses import replace
        version=repo.one(db,m.instrument_version,clause['instrument_version_id'])
        actor=replace(actor,notification_instruments=actor.notification_instruments | {version['instrument_id']})
        instrument=repo.read_instrument(db,actor,version['instrument_id'])
    else:
        version,instrument=repo.read_version(db,actor,clause['instrument_version_id'])
    if clause.get('heading_only_flag'):
        raise HTTPException(422,'Choose a source provision. Document headings only group clauses.')
    apply_approved(db, [clause])
    return clause,version,instrument


def visible(db,actor,row):
    if row['id'] in actor.ownership_obligations:return True
    if actor.covers(row['regulatory_owner_unit_id'],REGULATORY_ROLES) or actor.covers(row['business_owner_unit_id'],READ_ROLES):return True
    return any(actor.covers(r['org_unit_id'],READ_ROLES) for table in CHILDREN for r in rows(db,table,row['id']))


INSTRUMENT_LINK_FIELDS=('id','code','title','version_number','business_owner_unit_id','approval_status','record_status')


def instrument_links_by_source(db,actor,instrument_ids,clause_ids=None):
    """Group visible exact revisions by cited instrument, with bounded Oracle queries."""
    instrument_ids=list(instrument_ids)
    source_ids=None if clause_ids is None else set(clause_ids)
    obligation=m.compliance_obligation
    mapping=m.obligation_clause_map
    result,authorised={},{}
    fields=(*INSTRUMENT_LINK_FIELDS,'regulatory_owner_unit_id','effective_from','effective_to','created_by')
    for start in range(0,len(instrument_ids),900):
        clauses=sa.select(m.regulatory_clause.c.id.label('clause_id'),m.instrument_version.c.instrument_id).join(
            m.instrument_version,m.instrument_version.c.id==m.regulatory_clause.c.instrument_version_id
        ).where(m.instrument_version.c.instrument_id.in_(instrument_ids[start:start+900])).cte()
        # The primary pointer also covers retained records without a primary map row.
        citations=sa.union(
            sa.select(obligation.c.id.label('obligation_id'),obligation.c.primary_clause_id.label('clause_id'))
                .join(clauses,clauses.c.clause_id==obligation.c.primary_clause_id),
            sa.select(mapping.c.obligation_id,mapping.c.clause_id).join(clauses,clauses.c.clause_id==mapping.c.clause_id)
                .where(mapping.c.link_type=='SUPPORTING'),
        ).subquery()
        query=sa.select(*(obligation.c[key] for key in fields),obligation.c.primary_clause_id,
            citations.c.clause_id,clauses.c.instrument_id).select_from(obligation).join(
            citations,citations.c.obligation_id==obligation.c.id).join(clauses,clauses.c.clause_id==citations.c.clause_id
            ).order_by(obligation.c.created_at.desc(),obligation.c.id,citations.c.clause_id)
        for row in db.execute(query).mappings():
            identifier=row['id']
            if source_ids is not None and row['clause_id'] not in source_ids:continue
            if identifier not in authorised:
                authorised[identifier]=visible(db,actor,row)
                if authorised[identifier] and (source_ids is None or row['primary_clause_id'] not in source_ids):
                    try:source(db,actor,row['primary_clause_id'])
                    except HTTPException:authorised[identifier]=False
            if not authorised[identifier]:continue
            group=result.setdefault(row['instrument_id'],{})
            if identifier not in group:
                group[identifier]={**{key:row[key] for key in fields},'citations':[],
                    'business_department_ids':business_departments(row,rows(db,m.obligation_applicability,identifier))}
            record=group[identifier]
            record['citations'].append({'clause_id':row['clause_id'],
                'role':'PRIMARY' if row['clause_id']==row['primary_clause_id'] else 'SUPPORTING'})
    return {instrument:list(records.values()) for instrument,records in result.items()}


def instrument_links(db,actor,instrument_id,clause_ids):
    """List exact revisions citing an instrument already authorised by repository.detail."""
    if not clause_ids:return []
    rows=instrument_links_by_source(db,actor,[instrument_id],clause_ids).get(instrument_id,[])
    return [{key:row[key] for key in (*INSTRUMENT_LINK_FIELDS,'business_department_ids','citations')} for row in rows]


def record(db,identifier,lock=False):
    row=repo.one(db,m.compliance_obligation,identifier)
    if lock:
        root=db.execute(sa.select(m.compliance_obligation.c.id).where(m.compliance_obligation.c.code==row['code']).order_by(m.compliance_obligation.c.version_number).limit(1)).scalar_one()
        repo.one(db,m.compliance_obligation,root,True)
        row=repo.one(db,m.compliance_obligation,identifier,True)
    return row


def require_visible(db,actor,row):
    if not visible(db,actor,row):raise HTTPException(404,'Obligation not found in your authorised area.')
    source(db,actor,row['primary_clause_id'])


def read(db,actor,identifier,lock=False):
    row=record(db,identifier,lock)
    require_visible(db,actor,row)
    return row


def pending_review_revisions(db, actor, records):
    """Find the accessible successor with Compliance for each requested active revision."""
    active = {row['id']: row['code'] for row in records
              if row['record_status'] == 'ACTIVE' and row['approval_status'] == 'APPROVED'}
    codes = sorted(set(active.values()))
    obligation = m.compliance_obligation.c
    workflow = m.workflow_instance.c
    with_compliance = sa.exists().where(
        workflow.entity_id == obligation.id, workflow.entity_type == 'obligation',
        workflow.record_status == 'OPEN', workflow.current_stage == 'COMPLIANCE_REVIEW')
    result = {}
    for start in range(0, len(codes), 900):
        revisions = list(db.execute(sa.select(
            obligation.id, obligation.code, obligation.version_number, obligation.supersedes_obligation_id,
            obligation.approval_status, obligation.primary_clause_id, obligation.regulatory_owner_unit_id,
            obligation.business_owner_unit_id,
        ).where(
            obligation.code.in_(codes[start:start + 900]), obligation.record_status == 'DRAFT',
            obligation.supersedes_obligation_id.is_not(None),
            sa.or_(obligation.approval_status == 'APPROVED',
                   sa.and_(obligation.approval_status == 'IN_REVIEW', with_compliance)),
        ).order_by(obligation.version_number.desc())).mappings())
        approved = {revision['id']: revision for revision in revisions if revision['approval_status'] == 'APPROVED'}
        for revision in revisions:
            if revision['approval_status'] != 'IN_REVIEW':
                continue
            predecessor_id = revision['supersedes_obligation_id']
            version = revision['version_number']
            # An approved future revision can sit between the operative record and this submission.
            while predecessor_id in approved:
                predecessor = approved[predecessor_id]
                if predecessor['code'] != revision['code'] or predecessor['version_number'] >= version:
                    break
                version = predecessor['version_number']
                predecessor_id = predecessor['supersedes_obligation_id']
            if active.get(predecessor_id) != revision['code'] or predecessor_id in result:
                continue
            try:
                require_visible(db, actor, revision)
            except HTTPException:
                continue
            result[predecessor_id] = revision['id']
    return result


def filter_register_review_status(db, actor, records, status):
    if status not in REVIEW_STATUS_LABELS:
        raise HTTPException(422, 'Choose Upcoming review, Pending review or Review overdue.')
    day = today()
    effective = [row for row in records if row['record_status'] == 'ACTIVE' and row['approval_status'] == 'APPROVED'
                 and row['effective_from'] <= day and (not row['effective_to'] or day < row['effective_to'])]
    if status == 'OVERDUE':
        return [row for row in effective if row['next_review_date'] and row['next_review_date'] < day]
    if status == 'UPCOMING':
        through = day + timedelta(days=7)
        effective = [row for row in effective if row['next_review_date'] and day <= row['next_review_date'] <= through]
    pending = pending_review_revisions(db, actor, effective)
    return [{**row, 'pending_review_revision_id': pending.get(row['id'])} for row in effective
            if (row['id'] in pending) == (status == 'PENDING')]


def eligible(db,user_id,role,unit,exclude=()):
    repo.active(db,m.organisational_unit,unit)
    candidate=repo.eligible(db,user_id,role,unit,exclude)
    if candidate.user['must_change_password_flag']:raise HTTPException(422,'The assigned user must first change their temporary password.')
    return candidate


class AssignmentEligibilityError(HTTPException):
    """Keep the original response while carrying the failed assignment for import diagnostics."""
    def __init__(self,error,user_id,role,unit,owner_index):
        super().__init__(error.status_code,error.detail,error.headers)
        self.user_id=user_id
        self.role=role
        self.unit=unit
        self.owner_index=owner_index
        self.scope_denied=isinstance(error,RoleScopeDenied)


def _validate_assignee(db,user_id,role,unit,exclude=(),*,owner_index=None):
    try:
        return eligible(db,user_id,role,unit,exclude)
    except HTTPException as error:
        raise AssignmentEligibilityError(error,user_id,role,unit,owner_index) from error


def owner_signature(owner):
    return (owner['owner_role'],owner['org_unit_id'],owner['user_id'],bool(owner['primary_owner_flag']))


def default_lead(db,domain_id):
    from .master_data import default_domain_owner
    domain=repo.active(db,m.regulatory_domain,domain_id)
    unit=m.organisational_unit.c
    day=today()
    owner=db.execute(sa.select(unit.id).where(
        unit.id==domain['domain_owner_unit_id'],unit.unit_type=='DEPARTMENT',unit.active_flag==1,
        unit.effective_from<=day,sa.or_(unit.effective_to.is_(None),unit.effective_to>day),
    )).scalar_one_or_none()
    if owner:return {'unit_id':owner,'basis':'DOMAIN_OWNER'}
    compliance=default_domain_owner(db)
    if not compliance:
        raise HTTPException(422,'Set an effective domain owner or configure the active Compliance department.')
    return {'unit_id':compliance,'basis':'COMPLIANCE'}


def assign_default_regulatory_owner(db, actor, payload):
    """Assign the direct Author after validation resolves the regulatory department."""
    if actor.delegation or any(owner.owner_role == 'REGULATORY' for owner in payload.owners):
        return
    unit = payload.regulatory_owner_unit_id
    try:
        eligible(db, actor.id, ROLE['REGULATORY'], unit)
    except HTTPException as error:
        if error.status_code not in {403, 422}:
            raise
        return
    reviewer_slot = not any(owner.owner_role == 'COMPLIANCE_REVIEWER' for owner in payload.owners)
    if len(payload.owners) + 1 + reviewer_slot > MAX_OBLIGATION_OWNERS:
        raise HTTPException(422, 'Remove an optional owner assignment to make room for the Regulatory owner and Compliance reviewer.')
    payload.owners.append(Owner(org_unit_id=unit, user_id=actor.id, owner_role='REGULATORY', primary_owner_flag=True))


def require_valid_task_due_date(task_due_date,effective_from):
    if task_due_date and task_due_date<effective_from:
        raise HTTPException(422,'Due date must be on or after Effective from.')


def validate(db,actor,payload,retained=None,*,draft=False,reviewing=False,lead_transfer=False):
    use_written_scope(db,payload)
    clause,version,instrument=source(db,actor,payload.primary_clause_id)
    retained = retained or {}
    previous_lead=retained.get('regulatory_owner_unit_id')
    payload.regulatory_owner_unit_id=payload.regulatory_owner_unit_id or previous_lead or default_lead(db,payload.primary_domain_id)['unit_id']
    if previous_lead and payload.regulatory_owner_unit_id!=previous_lead:
        if not lead_transfer:
            raise HTTPException(422,'Change the lead regulatory department through the ownership action.')
        actor.require({'AUTHOR'},previous_lead)
    lead=repo.active(db,m.organisational_unit,payload.regulatory_owner_unit_id)
    if lead['id']!=previous_lead and lead['unit_type']!='DEPARTMENT':
        raise HTTPException(422,'Choose a Department for the regulatory lead.')
    if not reviewing:
        actor.require({'AUTHOR'},payload.regulatory_owner_unit_id)
    frequency = repo.active(db,m.frequency,payload.frequency_id)
    if draft:
        nature = {'ONGOING':'ONGOING','EVENT':'EVENT_DRIVEN','ONE_TIME':'ONE_TIME'}.get(frequency['code'],'PERIODIC')
        same_frequency = payload.frequency_id == retained.get('frequency_id')
        provided = payload.model_fields_set.copy()
        trigger = payload.task_trigger if 'task_trigger' in provided or not same_frequency else retained.get('task_trigger')
        due_date = payload.task_due_date if 'task_due_date' in provided or not same_frequency else retained.get('task_due_date')
        payload.obligation_nature = nature
        payload.task_trigger = ((trigger or '').strip() or None) if nature == 'EVENT_DRIVEN' else None
        payload.task_due_date = due_date if nature == 'ONE_TIME' else None
    if frequency['code']=='ONE_TIME' and not lead_transfer:
        require_valid_task_due_date(payload.task_due_date,payload.effective_from)
    if payload.category_id != retained.get('category_id'):
        repo.active(db,m.obligation_category,payload.category_id)
    repo.active(db,m.regulatory_domain,payload.primary_domain_id)
    if payload.business_owner_unit_id:
        if retained.get('id') and not retained.get('business_owner_unit_id'):
            raise HTTPException(422,'Use department Business owners for this obligation.')
        accountable=repo.active(db,m.organisational_unit,payload.business_owner_unit_id)
        if accountable['unit_type']=='SUB_DEPARTMENT' and accountable['id']!=retained.get('business_owner_unit_id'):
            raise HTTPException(422,'Choose the parent Department for business accountability and record the Sub-department in Applicability.')
    domains={instrument['primary_domain_id'],*db.execute(sa.select(m.instrument_domain_map.c.domain_id).where(
        m.instrument_domain_map.c.instrument_id==instrument['id'],m.instrument_domain_map.c.effective_to.is_(None))).scalars()}
    if payload.primary_domain_id not in domains:raise HTTPException(422,'Choose an affected regulatory domain from the primary instrument.')
    _validate_assignee(db,payload.compliance_reviewer_user_id,'REVIEWER',payload.regulatory_owner_unit_id,() if reviewing else actor.parties)
    for identifier in [payload.primary_clause_id,*payload.supporting_clause_ids]:
        c,v,_=source(db,actor,identifier)
        if c['clause_status'] == 'DELETED':
            raise HTTPException(422, 'A cited clause has been removed. Choose an available approved clause.')
        if c['approval_status']!='APPROVED' or v['approval_status']!='APPROVED':
            raise HTTPException(422,'Every cited clause and its source edition must be approved.')
        if not draft and c['interpretation_status']!='APPROVED':
            raise HTTPException(422,'Approve the bank interpretation on every cited clause before sending this obligation for review.')
        # Draft revisions may retain a historical citation while the maker maps
        # the replacement source. Submission/activation enforce source periods.
    covered_units={scope.org_unit_id for scope in payload.applicability if scope.applicability_status in COVERED}
    if not payload.business_owner_unit_id:
        outside=[owner for owner in payload.owners if owner.owner_role=='BUSINESS' and owner.org_unit_id not in covered_units]
        if outside:
            saved={(owner['org_unit_id'],owner['user_id']) for owner in rows(db,m.obligation_owner,retained['id'])
                   if owner['owner_role']=='BUSINESS'} if retained.get('id') else set()
            if any((owner.org_unit_id,owner.user_id) not in saved for owner in outside):
                raise HTTPException(422,'Assign Business owners only to departments covered by the obligation.')
    for index,owner in enumerate(payload.owners):
        repo.active(db,m.organisational_unit,owner.org_unit_id)
        _validate_assignee(db,owner.user_id,ROLE[owner.owner_role],owner.org_unit_id,owner_index=index)
        if owner.owner_role=='REGULATORY' and owner.primary_owner_flag and owner.org_unit_id!=payload.regulatory_owner_unit_id:
            raise HTTPException(422,'The primary regulatory owner must belong to the lead regulatory department scope.')
        if owner.owner_role=='BUSINESS':
            if not payload.business_owner_unit_id:
                owner.primary_owner_flag=False
            elif owner.primary_owner_flag and owner.org_unit_id!=payload.business_owner_unit_id:
                raise HTTPException(422,'The primary business owner must match the accountable business department.')
        if owner.owner_role=='COMPLIANCE_REVIEWER' and (owner.user_id!=payload.compliance_reviewer_user_id or owner.org_unit_id!=payload.regulatory_owner_unit_id):
            raise HTTPException(422,'The reviewer ownership row must match the named Compliance reviewer and lead department.')
    for role in ['REGULATORY','BUSINESS']:
        if sum(o.owner_role==role and o.primary_owner_flag for o in payload.owners)>1:
            raise HTTPException(422,'Choose at most one primary '+role.lower()+' owner.')
    for assessment in payload.applicability:
        repo.active(db,m.legal_entity,assessment.legal_entity_id);repo.active(db,m.organisational_unit,assessment.org_unit_id)
        for field in ['product_id','channel_id','customer_segment_id','geography_id']:
            identifier=getattr(assessment,field)
            if identifier:
                reference=repo.active(db,getattr(m,field[:-3]),identifier)
                if field=='product_id' and (reference['launch_date']>payload.effective_from or reference['retirement_date'] and reference['retirement_date']<=payload.effective_from):
                    raise HTTPException(422,'The product must be available during the obligation period.')
    if not draft and not payload.business_owner_unit_id:
        require_department_owners(db,payload.applicability,payload.owners)
    return instrument


def require_department_owners(db,assessments,owners):
    missing=missing_department_owners(
        [row.model_dump() if isinstance(row,Applicability) else row for row in assessments],
        [row.model_dump() if not isinstance(row,dict) else row for row in owners],
    )
    if missing:
        names=[repo.one(db,m.organisational_unit,unit)['name'] for unit in missing]
        raise HTTPException(422,'Choose exactly one Business owner for each covered department. Check '+', '.join(names)+'.')


def scalar_values(payload):
    return payload.model_dump(exclude={'custom_fields','owners','applicability','processes','supporting_clause_ids','expected_revision','change_reason'})


def save_owners(db,actor,row,payload):
    identifier=row['id'];period={'effective_from':payload.effective_from,'effective_to':payload.effective_to}
    db.execute(m.obligation_owner.update().where(m.obligation_owner.c.obligation_id==identifier,
        m.obligation_owner.c.approval_status.in_(PENDING)).values(approval_status='WITHDRAWN'))
    owners=list(payload.owners)
    if not any(o.owner_role=='COMPLIANCE_REVIEWER' for o in owners):
        owners.append(Owner(org_unit_id=payload.regulatory_owner_unit_id,user_id=payload.compliance_reviewer_user_id,owner_role='COMPLIANCE_REVIEWER'))
    for owner in owners:
        db.execute(m.obligation_owner.insert().values(id=new_id(),obligation_id=identifier,
            **owner.model_dump(),**period,created_by=actor.id))


def save_children(db,actor,row,payload):
    identifier=row['id'];period={'effective_from':payload.effective_from,'effective_to':payload.effective_to}
    save_owners(db,actor,row,payload)
    db.execute(m.obligation_applicability.update().where(m.obligation_applicability.c.obligation_id==identifier,m.obligation_applicability.c.approval_status.in_(PENDING)).values(approval_status='WITHDRAWN'))
    db.execute(m.obligation_clause_map.delete().where(m.obligation_clause_map.c.obligation_id==identifier))
    for assessment in payload.applicability:
        db.execute(m.obligation_applicability.insert().values(id=new_id(),obligation_id=identifier,**assessment.model_dump(),**period,
            assessed_by=actor.id,assessed_date=today(),created_by=actor.id))
    for clause_id in [payload.primary_clause_id,*payload.supporting_clause_ids]:
        db.execute(m.obligation_clause_map.insert().values(id=new_id(),obligation_id=identifier,clause_id=clause_id,
            link_type='PRIMARY' if clause_id==payload.primary_clause_id else 'SUPPORTING',**period))


def create(db,actor,payload,*,imported=False,code=None,version=1,supersedes=None,copy_fields_from=None):
    retained = repo.one(db,m.compliance_obligation,copy_fields_from) if copy_fields_from else None
    validate(db,actor,payload,retained,draft=True)
    if not imported and not copy_fields_from:
        assign_default_regulatory_owner(db, actor, payload)
    identifier=new_id()
    primary=repo.one(db,m.regulatory_clause,payload.primary_clause_id)
    values=dict(id=identifier,code=code or business_ids.obligation(db,primary['code']),version_number=version,
        supersedes_obligation_id=supersedes,created_by=actor.id,**scalar_values(payload),
        content_validation_status='PENDING',edit_revision=1)
    db.execute(m.compliance_obligation.insert().values(**values))
    if code:
        previous=db.execute(sa.select(m.business_code_alias.c.legacy_code).where(m.business_code_alias.c.obligation_id.is_not(None),m.business_code_alias.c.canonical_code==code).distinct()).scalars().all()
        for old in previous:business_ids.retain_alias(db,'obligation',identifier,old,code)
    from .dropdowns import save_answers
    save_answers(db,actor,'obligation',identifier,payload.custom_fields,payload.change_reason,copy_fields_from,
                 require_complete=not (imported or copy_fields_from))
    save_children(db,actor,values,payload)
    history(db,actor,'obligation',identifier,None,'DRAFT',payload.change_reason)
    audit(db,actor,'obligation',identifier,'IMPORTED_DRAFT' if imported else 'CREATED',new=payload.model_dump(),reason=payload.change_reason)
    return {'id':identifier,'code':values['code'],'version_number':version,'edit_revision':1,
            'regulatory_owner_unit_id':values['regulatory_owner_unit_id']}


def edit(db,actor,identifier,payload):
    row=read(db,actor,identifier,True);actor.require({'AUTHOR'},row['regulatory_owner_unit_id'])
    if row['approval_status']!='DRAFT':raise HTTPException(409,'Only a Draft can be edited. Approved content requires a new revision.')
    if payload.expected_revision!=row['edit_revision']:raise HTTPException(409,'This Draft changed. Refresh before saving your edits.')
    validate(db,actor,payload,row,draft=True)
    from .dropdowns import save_answers
    save_answers(db,actor,'obligation',identifier,payload.custom_fields,payload.change_reason)
    save_children(db,actor,row,payload)
    db.execute(m.compliance_obligation.update().where(m.compliance_obligation.c.id==identifier).values(
        **scalar_values(payload),edit_revision=row['edit_revision']+1,content_validation_status='PENDING'))
    audit(db,actor,'obligation',identifier,'DRAFT_EDITED',old=row,new=payload.model_dump(),reason=payload.change_reason)
    return {'id':identifier,'edit_revision':row['edit_revision']+1}


def input_for(db,row):
    names=set(ObligationInput.model_fields)
    payload={k:v for k,v in row.items() if k in names}
    payload['owners']=[{k:r[k] for k in ['org_unit_id','user_id','owner_role','primary_owner_flag']} for r in rows(db,m.obligation_owner,row['id']) if r['user_id']]
    payload['applicability']=[{k:r[k] for k in ['legal_entity_id','org_unit_id','product_id','channel_id','customer_segment_id','geography_id','applicability_status','basis','conditions','next_review_date']} for r in written_assessments(db,rows(db,m.obligation_applicability,row['id']),editable=True)]
    payload['supporting_clause_ids']=[r['clause_id'] for r in rows(db,m.obligation_clause_map,row['id']) if r['link_type']!='PRIMARY']
    payload['expected_revision']=row['edit_revision']
    return payload


def issues(db,actor,row,eligibility=None,stage=None,*,assigned_work=False):
    result=[];owners=rows(db,m.obligation_owner,row['id']);apps=rows(db,m.obligation_applicability,row['id'])
    for role in REQUIRED_OWNER_ROLES:
        if role=='BUSINESS' and not row['business_owner_unit_id']:
            if missing_department_owners(apps,owners):result.append('MISSING_BUSINESS_OWNER')
            continue
        selected=[o for o in owners if o['owner_role']==role and (role not in PRIMARY_OWNER_ROLES or o['primary_owner_flag'])]
        if not selected or any(not o['user_id'] for o in selected):result.append('MISSING_'+role+'_OWNER')
    for owner in owners:
        if not owner['user_id']:continue
        key=(owner['user_id'],ROLE[owner['owner_role']],owner['org_unit_id'])
        if eligibility is None:eligibility={}
        if key not in eligibility:
            try:eligible(db,*key);eligibility[key]=True
            except HTTPException:eligibility[key]=False
        if not eligibility[key]:result.append('INVALID_OWNER_ACCESS');break
    if not apps:result.append('MISSING_APPLICABILITY')
    if row['content_validation_status']!='VALIDATED':result.append('CONTENT_VALIDATION_PENDING')
    if not row['evidence_standard'] or not row['evidence_standard'].strip():result.append('MISSING_EVIDENCE_STANDARD')
    try:
        for mapping in rows(db,m.obligation_clause_map,row['id']):
            clause,edition,instrument=source(db,actor,mapping['clause_id'],assigned_work=assigned_work)
            if clause['approval_status']!='APPROVED' or clause['interpretation_status']!='APPROVED' or edition['approval_status']!='APPROVED':result.append('UNAPPROVED_SOURCE')
            if edition['effective_from']>row['effective_from'] or edition['effective_to'] and edition['effective_to']<=row['effective_from']:result.append('SOURCE_PERIOD_MISMATCH')
            if edition['effective_to'] and edition['effective_to']<=today():result.append('SOURCE_REASSESSMENT_REQUIRED')
    except HTTPException:result.append('MISSING_OR_UNAVAILABLE_CLAUSE')
    if any(a['applicability_status']=='PARTIALLY_APPLICABLE' for a in apps):result.append('PARTIAL_APPLICABILITY')
    if any(a['applicability_status']=='NOT_APPLICABLE' and a['approval_status']!='APPROVED' for a in apps):result.append('UNAPPROVED_NON_APPLICABILITY')
    if any(a['next_review_date']<today() for a in apps) or row['next_review_date']<today():result.append('REVIEW_OVERDUE')
    if row['criticality'] in {'CRITICAL','HIGH'}:result.append('HIGH_CRITICAL')
    if stage is None:stage=db.execute(sa.select(m.workflow_instance.c.current_stage).where(m.workflow_instance.c.entity_type=='obligation',m.workflow_instance.c.entity_id==row['id'],m.workflow_instance.c.record_status=='OPEN')).scalar()
    if stage=='BUSINESS_VALIDATION':result.append('PENDING_BUSINESS_VALIDATION')
    anchor=row['approved_at'] or row['reviewed_at']
    if anchor:
        products={a['product_id'] for a in apps if a['product_id']}
        if products and db.execute(sa.select(m.audit_log.c.id).where(m.audit_log.c.entity_type=='product',m.audit_log.c.entity_id.in_(products),m.audit_log.c.event_at>anchor)).first():
            result.append('PRODUCT_REASSESSMENT_REQUIRED')
    return list(dict.fromkeys(result))


def needs_owner_validation(owner,preparers):
    return bool(owner['user_id']) and owner['owner_role']!='COMPLIANCE_REVIEWER' and not(owner['owner_role']=='REGULATORY' and owner['user_id'] in preparers)


def validation_owners(owners,preparers):
    return {o['user_id'] for o in owners if needs_owner_validation(o,preparers)}


def require_citations(db,actor,identifier,*,assigned_work=False):
    try:
        for mapping in rows(db,m.obligation_clause_map,identifier):
            source(db,actor,mapping['clause_id'],assigned_work=assigned_work)
    except HTTPException as exc:
        raise HTTPException(403,'Every named participant must have authorised access to all cited sources, including confidentiality restrictions.') from exc


def submit(db,actor,identifier,payload):
    row=read(db,actor,identifier,True);actor.require({'AUTHOR'},row['regulatory_owner_unit_id'])
    if row['approval_status']!='DRAFT':raise HTTPException(409,'Only an editable Draft can be submitted.')
    if payload.expected_revision!=row['edit_revision']:raise HTTPException(409,'This Draft changed. Refresh before submitting.')
    blocking=set(issues(db,actor,row))-{'CONTENT_VALIDATION_PENDING','PARTIAL_APPLICABILITY','UNAPPROVED_NON_APPLICABILITY','HIGH_CRITICAL'}
    if 'UNAPPROVED_SOURCE' in blocking:
        raise HTTPException(422,'Approve every cited clause, its source edition and the bank interpretation before sending for review.')
    if 'MISSING_BUSINESS_OWNER' in blocking and not row['business_owner_unit_id']:
        require_department_owners(db,rows(db,m.obligation_applicability,identifier),rows(db,m.obligation_owner,identifier))
    if blocking:raise HTTPException(422,'Resolve before submission: '+', '.join(sorted(blocking)).replace('_',' ').lower()+'.')
    from .dropdowns import save_answers
    save_answers(db,actor,'obligation',identifier,{})
    validate(db,actor,ObligationInput(**input_for(db,row)),row)
    owners=rows(db,m.obligation_owner,identifier)
    preparers=team_workflow.contributors(db,'obligation',row) | actor.parties
    operational=validation_owners(owners,preparers)
    if operational & (preparers | {row['compliance_reviewer_user_id']}):
        raise HTTPException(422,'Owner validation must be independent of draft preparation and Compliance review.')
    unit=row['regulatory_owner_unit_id']
    reviewer=row['compliance_reviewer_user_id']
    eligible(db,reviewer,'REVIEWER',unit,preparers)
    template=approval_templates.for_submission(db,'OBLIGATION',payload.approval_template_version_id,row['criticality'])
    excluded=preparers | operational | {reviewer}
    if template:
        approval_role=template['final_role']
        approver=None
        team_workflow.require_role_queue(db,unit,approval_role,excluded,
            lambda candidate: require_citations(db,candidate,identifier))
    else:
        if not payload.approver_id:raise HTTPException(422,'Choose an independent final approver.')
        approver=eligible(db,payload.approver_id,'APPROVER',unit,excluded).id
        approval_role=None
    for participant in {reviewer,approver,*[o['user_id'] for o in owners]} - {None}:
        require_citations(db,actor_for(db,participant),identifier)
    obligation_corrections.finish_current(db,row,actor,'RESUBMITTED')
    workflow=new_id();at=now()
    template_id=template['id'] if template else None
    db.execute(m.workflow_instance.insert().values(id=workflow,workflow_type='OBLIGATION',entity_type='obligation',entity_id=identifier,
        current_stage='COMPLIANCE_REVIEW',started_by=actor.id,started_at=at,approval_template_version_id=template_id))
    db.execute(m.workflow_action.insert().values(id=new_id(),instance_id=workflow,stage='COMPLIANCE_REVIEW',
        assignee_user_id=reviewer,due_at=at+timedelta(days=3)))
    db.execute(m.workflow_action.insert().values(id=new_id(),instance_id=workflow,stage='FINAL_APPROVAL',
        assignee_user_id=approver,required_role=approval_role,due_at=at+timedelta(days=9)))
    db.execute(m.compliance_obligation.update().where(m.compliance_obligation.c.id==identifier).values(approval_status='IN_REVIEW'))
    for table in CHILDREN:db.execute(table.update().where(table.c.obligation_id==identifier,table.c.approval_status=='DRAFT').values(approval_status='IN_REVIEW'))
    notify(db,'obligation',identifier,row['compliance_reviewer_user_id'],'OBLIGATION_REVIEW_ASSIGNED',workflow+':REVIEW')
    history(db,actor,'obligation',identifier,'DRAFT','COMPLIANCE_REVIEW',payload.comments)
    audit(db,actor,'obligation',identifier,'SUBMITTED',new={'workflow_id':workflow,'revision':row['edit_revision'],
        'approval_template_version_id':template_id,'final_role':approval_role or 'APPROVER'},reason=payload.comments)
    return {'id':workflow}


def make_owner_tasks(db,row,workflow,preparers):
    count=0
    for owner in rows(db,m.obligation_owner,row['id']):
        if not needs_owner_validation(owner,preparers):continue
        task=new_id()
        db.execute(m.workflow_action.insert().values(id=task,instance_id=workflow['id'],stage='BUSINESS_VALIDATION',assignee_user_id=owner['user_id'],due_at=now()+timedelta(days=3)))
        db.execute(m.obligation_validation_task.insert().values(id=new_id(),owner_id=owner['id'],task_id=task))
        notify(db,'obligation',row['id'],owner['user_id'],'OBLIGATION_OWNER_VALIDATION',workflow['id']+':OWNER:'+owner['id'])
        count+=1
    return count


def owner_for_task(db,task):
    owner_id=db.execute(sa.select(m.obligation_validation_task.c.owner_id).where(m.obligation_validation_task.c.task_id==task['id'])).scalar_one()
    return repo.one(db,m.obligation_owner,owner_id)


def decision_exclusions(db,row,preparers,instance_id=None):
    excluded=preparers | validation_owners(rows(db,m.obligation_owner,row['id']),preparers) | {row['reviewed_by']}
    if instance_id:
        excluded |= team_workflow.recorded_deciders(db,instance_id,('COMPLIANCE_REVIEW','BUSINESS_VALIDATION'))
    return excluded


def check_task(db,actor,row,task,stage,preparers):
    if stage=='BUSINESS_VALIDATION':
        if task['assignee_user_id']!=actor.id:raise HTTPException(403,'Only the named task recipient may decide.')
        if actor.parties & preparers:raise HTTPException(403,'Owner validation must be independent of draft preparation.')
        owner=owner_for_task(db,task)
        actor.require({ROLE[owner['owner_role']]},owner['org_unit_id'])
        eligible(db,actor.id,ROLE[owner['owner_role']],owner['org_unit_id'])
    else:
        role=task.get('required_role') or team_workflow.decision_role(stage)
        unit=row['regulatory_owner_unit_id']
        if not team_workflow.matches_decision(actor,unit,task,role):
            raise HTTPException(403,'This decision requires an eligible scoped recipient for the current stage.')
        if actor.parties & decision_exclusions(db,row,preparers,task['instance_id'] if task.get('required_role') else None):
            raise HTTPException(403,'Decisions must be independent of draft preparation, ownership validation and prior review.')
        eligible(db,actor.id,role,unit)
    require_citations(db,actor,row['id'])


def workflow_admin_obligation(db,actor,identifier,lock=False):
    from .access import workflow_admin_covers
    row=record(db,identifier,lock)
    if not workflow_admin_covers(actor,row['regulatory_owner_unit_id']):
        raise HTTPException(404,'Obligation not found in your workflow administration scope.')
    source(db,actor,row['primary_clause_id'],assigned_work=True)
    require_citations(db,actor,identifier,assigned_work=True)
    return row


def decide(db,actor,identifier,payload,*,administrative=False):
    if administrative and payload.decision!='DELEGATE':raise HTTPException(403,'Use the named decision workflow for this action.')
    row=(workflow_admin_obligation if administrative else read)(db,actor,identifier,True)
    workflow=db.execute(sa.select(m.workflow_instance).where(m.workflow_instance.c.entity_type=='obligation',
        m.workflow_instance.c.entity_id==identifier,m.workflow_instance.c.record_status=='OPEN').with_for_update()).mappings().first()
    if not workflow:raise HTTPException(409,'No open obligation workflow remains.')
    stage=workflow['current_stage'];decision=payload.decision;at=now()
    tasks=[dict(t) for t in db.execute(sa.select(m.workflow_action).where(m.workflow_action.c.instance_id==workflow['id'],
        m.workflow_action.c.stage==stage,m.workflow_action.c.decision.is_(None)).with_for_update()).mappings()]
    preparers=team_workflow.contributors(db,'obligation',row) | {workflow['started_by']}
    task=next((t for t in tasks if (t['assignee_user_id']==actor.id or t.get('required_role') or decision=='DELEGATE' and payload.task_id)
        and (not payload.task_id or payload.task_id==t['id'])),None)
    if decision=='WITHDRAW':
        actor.require({'AUTHOR'},row['regulatory_owner_unit_id'])
        if actor.id not in {row['created_by'],workflow['started_by']}:raise HTTPException(403,'Only the creator or submitter can withdraw this proposal.')
    elif decision!='DELEGATE':
        if not task:raise HTTPException(403,'No current decision task is assigned to you. Refresh the record.')
        if task.get('required_role') and payload.task_id!=task['id']:
            raise HTTPException(409,'Open the current approval task before deciding.')
        check_task(db,actor,row,task,stage,preparers)
    if decision=='DELEGATE':
        if stage=='BUSINESS_VALIDATION':raise HTTPException(422,'Accountable ownership changes require a returned Draft or a governed revision, not task delegation.')
        if not task:raise HTTPException(409,'Open the current assignment before reassigning it.')
        if task.get('required_role'):raise HTTPException(409,'This decision belongs to a role queue. Manage eligibility in Users & access.')
        excluded=decision_exclusions(db,row,preparers)
        unit=row['regulatory_owner_unit_id']
        if administrative:
            if not team_workflow.decision_role(stage) or actor.parties & excluded:
                raise HTTPException(403,'Decision routing must be independent of the preparation and prior decision.')
        elif not team_workflow.can_reassign(actor,unit,stage,excluded):
            raise HTTPException(403,'Use your own scoped decision role to reassign this task.')
        require_citations(db,actor,identifier,assigned_work=administrative)
        if not payload.delegate_user_id:raise HTTPException(422,'Choose an eligible replacement.')
        candidate=eligible(db,payload.delegate_user_id,team_workflow.decision_role(stage),unit,
            excluded | team_workflow.other_assignees(db,task) | {task['assignee_user_id']} | (actor.parties if administrative else set()))
        require_citations(db,candidate,identifier)
        team_workflow.reassign(db,actor,'obligation',identifier,task,candidate.id,payload.comments)
        if stage=='COMPLIANCE_REVIEW':
            old=[o for o in rows(db,m.obligation_owner,identifier) if o['owner_role']=='COMPLIANCE_REVIEWER']
            for owner in old:db.execute(m.obligation_owner.update().where(m.obligation_owner.c.id==owner['id']).values(approval_status='WITHDRAWN'))
            db.execute(m.obligation_owner.insert().values(id=new_id(),obligation_id=identifier,org_unit_id=row['regulatory_owner_unit_id'],
                user_id=payload.delegate_user_id,owner_role='COMPLIANCE_REVIEWER',primary_owner_flag=0,effective_from=row['effective_from'],
                effective_to=row['effective_to'],created_by=row['created_by'],approval_status='IN_REVIEW'))
            db.execute(m.compliance_obligation.update().where(m.compliance_obligation.c.id==identifier).values(compliance_reviewer_user_id=payload.delegate_user_id))
        return {'status':stage}
    allowed={'COMPLIANCE_REVIEW':{'REVIEW','RETURN','REJECT'},'BUSINESS_VALIDATION':{'ACCEPT','OBJECT'},'FINAL_APPROVAL':{'APPROVE','RETURN','REJECT'}}
    if decision!='WITHDRAW' and decision not in allowed.get(stage,set()):raise HTTPException(409,'This decision does not match the current stage.')
    if task and decision!='WITHDRAW':
        decider=actor.actual_id if workflow['approval_template_version_id'] else actor.id
        db.execute(m.workflow_action.update().where(m.workflow_action.c.id==task['id']).values(
            decision=decision,comments=payload.comments,acted_by=decider,acted_at=at))
    values={};next_stage=None;closed=None
    if decision in {'RETURN','OBJECT','WITHDRAW','REJECT'}:
        target='REJECTED' if decision=='REJECT' else 'DRAFT'
        values.update(approval_status=target,reviewed_by=None,reviewed_at=None,approved_by=None,approved_at=None,content_validation_status='PENDING')
        for table in CHILDREN:db.execute(table.update().where(table.c.obligation_id==identifier,table.c.approval_status.in_(PENDING)).values(
            approval_status=target,reviewed_by=None,reviewed_at=None,approved_by=None,approved_at=None))
        closed='REJECTED' if decision=='REJECT' else 'WITHDRAWN' if decision=='WITHDRAW' else 'RETURNED'
    elif decision=='REVIEW':
        # Explicit compliance review validates wording, interpretations, citations and assessments.
        validate(db,actor,ObligationInput(**input_for(db,row)),row,reviewing=True)
        values.update(approval_status='REVIEWED',reviewed_by=actor.id,reviewed_at=at,content_validation_status='VALIDATED')
        for table in CHILDREN:db.execute(table.update().where(table.c.obligation_id==identifier,table.c.approval_status=='IN_REVIEW').values(
            approval_status='REVIEWED',reviewed_by=actor.id,reviewed_at=at))
        next_stage='BUSINESS_VALIDATION' if make_owner_tasks(db,row,workflow,preparers) else 'FINAL_APPROVAL'
    elif decision=='ACCEPT':
        if len(tasks)==1:next_stage='FINAL_APPROVAL'
    elif decision=='APPROVE':
        # Recheck current identities/source validity, not just submission-time eligibility.
        validate(db,actor,ObligationInput(**input_for(db,row)),row,reviewing=True)
        blocking=set(issues(db,actor,row))-{'PARTIAL_APPLICABILITY','HIGH_CRITICAL','UNAPPROVED_NON_APPLICABILITY'}
        if blocking:raise HTTPException(422,'Activation prerequisites changed: '+', '.join(sorted(blocking)))
        owner_tasks=db.execute(sa.select(m.workflow_action).where(m.workflow_action.c.instance_id==workflow['id'],m.workflow_action.c.stage=='BUSINESS_VALIDATION')).mappings().all()
        if (not owner_tasks and validation_owners(rows(db,m.obligation_owner,identifier),preparers)) or any(t['decision']!='ACCEPT' for t in owner_tasks):
            raise HTTPException(409,'Every named owner must accept the proposed ownership and applicability.')
        values.update(approval_status='APPROVED',approved_by=actor.id,approved_at=at)
        for table in CHILDREN:db.execute(table.update().where(table.c.obligation_id==identifier,table.c.approval_status=='REVIEWED').values(
            approval_status='APPROVED',approved_by=actor.id,approved_at=at))
        closed='APPROVED'
    if values:db.execute(m.compliance_obligation.update().where(m.compliance_obligation.c.id==identifier).values(**values))
    if next_stage:
        db.execute(m.workflow_instance.update().where(m.workflow_instance.c.id==workflow['id']).values(current_stage=next_stage))
        pending=db.execute(sa.select(m.workflow_action.c.assignee_user_id,m.workflow_action.c.required_role)
            .where(m.workflow_action.c.instance_id==workflow['id'],m.workflow_action.c.stage==next_stage,
                m.workflow_action.c.decision.is_(None))).all()
        recipients={recipient for recipient,_ in pending if recipient}
        for _, role in pending:
            if role:
                excluded=decision_exclusions(db,row,preparers,workflow['id']) | actor.parties
                recipients.update(candidate.id for candidate in team_workflow.role_candidates(
                    db,row['regulatory_owner_unit_id'],role,excluded,lambda candidate: require_citations(db,candidate,identifier)))
        for recipient in recipients:notify(db,'obligation',identifier,recipient,'OBLIGATION_DECISION_ASSIGNED',workflow['id']+':'+next_stage+':'+recipient)
    correction_assignee=None
    if closed:
        db.execute(m.workflow_instance.update().where(m.workflow_instance.c.id==workflow['id']).values(current_stage='CLOSED',record_status=closed,completed_at=at))
        recipients={workflow['started_by']}
        if closed in {'APPROVED','REJECTED','RETURNED'}:
            regulatory=obligation_corrections.regulatory_owner(db,row)
            if regulatory:recipients.add(regulatory)
            if closed=='RETURNED':correction_assignee=obligation_corrections.assign_after_return(db,row,workflow,regulatory)
        for recipient in sorted(recipients):
            notify(db,'obligation',identifier,recipient,'OBLIGATION_'+decision,workflow['id']+':'+decision)
    history(db,actor,'obligation',identifier,stage,next_stage or closed or stage,payload.comments)
    audit(db,actor,'obligation',identifier,decision,new={'task_id':task['id'] if task else None,
        'workflow_id':workflow['id'],'workflow_stage':stage,'next_stage':next_stage or closed or stage,
        **({'correction_assignee_user_id':correction_assignee} if closed=='RETURNED' else {})},reason=payload.comments)
    if decision=='APPROVE' and row['effective_from']<=today():activate(db,actor,identifier)
    return {'status':next_stage or closed or stage}


def can_activate(db,actor,row):
    unit=row['regulatory_owner_unit_id']
    if actor.covers(unit,{'APPROVER'}):
        return True
    if row['approval_status']!='APPROVED' or actor.delegation or not actor.covers(unit,{'CCO'}):
        return False
    workflow=m.workflow_instance.c
    approved=db.execute(sa.select(m.workflow_instance).where(
        workflow.entity_type=='obligation',workflow.entity_id==row['id'],workflow.record_status=='APPROVED',
    ).order_by(workflow.completed_at.desc()).limit(1)).mappings().first()
    return bool(approved and approval_templates.final_role(db,approved)=='CCO')


def activate(db,actor,identifier):
    row=read(db,actor,identifier,True)
    if not can_activate(db,actor,row):
        raise HTTPException(403,'Activation requires the scoped approval authority for this obligation.')
    if row['approval_status']!='APPROVED' or row['effective_from']>today() or row['effective_to'] and row['effective_to']<=today():
        raise HTTPException(409,'Only a currently effective approved obligation can be activated.')
    if row['record_status']=='ACTIVE':return {'status':'ACTIVE'}
    if row['record_status']!='DRAFT':raise HTTPException(409,'A superseded or retired version cannot be activated again.')
    if row['obligation_nature']=='ONE_TIME':
        require_valid_task_due_date(row['task_due_date'],row['effective_from'])
    blocking=set(issues(db,actor,row))-{'PARTIAL_APPLICABILITY','HIGH_CRITICAL'}
    if blocking:raise HTTPException(422,'Activation blocked: '+', '.join(sorted(blocking)))
    for table in CHILDREN:
        if any(r['approval_status']!='APPROVED' for r in rows(db,table,identifier)):raise HTTPException(409,'All ownership and applicability decisions require independent approval.')
    predecessors=[];previous=row['supersedes_obligation_id'];seen={identifier}
    while previous:
        if previous in seen:raise HTTPException(409,'The obligation predecessor chain is inconsistent.')
        seen.add(previous);old=repo.one(db,m.compliance_obligation,previous,True)
        if old['code']!=row['code'] or old['record_status']!='ACTIVE' and not(old['record_status']=='DRAFT' and old['approval_status']=='APPROVED'):
            raise HTTPException(409,'The predecessor changed. Resolve the competing revision before activation.')
        predecessors.append(old)
        if old['record_status']=='ACTIVE':break
        previous=old['supersedes_obligation_id']
    active_ids=set(db.execute(sa.select(m.compliance_obligation.c.id).where(m.compliance_obligation.c.code==row['code'],m.compliance_obligation.c.record_status=='ACTIVE')).scalars())
    if not active_ids.issubset({old['id'] for old in predecessors}):raise HTTPException(409,'Activate a revision of the currently operative obligation.')
    for old in predecessors:
        db.execute(m.compliance_obligation.update().where(m.compliance_obligation.c.id==old['id']).values(record_status='SUPERSEDED',effective_to=row['effective_from']))
        history(db,actor,'obligation',old['id'],old['record_status'],'SUPERSEDED','Replaced by approved revision '+identifier)
    db.execute(m.compliance_obligation.update().where(m.compliance_obligation.c.id==identifier).values(record_status='ACTIVE'))
    history(db,actor,'obligation',identifier,'APPROVED','ACTIVE','Approved effective obligation activated')
    audit(db,actor,'obligation',identifier,'ACTIVATED')
    return {'status':'ACTIVE'}


def revision_input(db,row,reason):
    siblings=[dict(r) for r in db.execute(sa.select(m.compliance_obligation).where(m.compliance_obligation.c.code==row['code']).with_for_update()).mappings()]
    if db.execute(sa.select(m.obligation_owner_change.c.id).where(m.obligation_owner_change.c.obligation_id.in_([r['id'] for r in siblings]),m.obligation_owner_change.c.approval_status.in_(['IN_REVIEW','REVIEWED']))).first():
        raise HTTPException(409,'An ownership change is pending. Complete or withdraw it before creating an obligation revision.')
    if any(r['record_status']=='DRAFT' and r['approval_status'] in {'DRAFT','IN_REVIEW','REVIEWED'} for r in siblings):
        raise HTTPException(409,'An obligation revision is already pending. Open it before starting another.')
    if row['approval_status'] not in {'APPROVED','REJECTED'}:raise HTTPException(409,'Revise an approved obligation or a rejected proposal.')
    approved=[r for r in siblings if r['approval_status']=='APPROVED' and r['record_status'] in {'ACTIVE','DRAFT'}]
    latest=max(approved,key=lambda r:r['version_number'])['id'] if approved else None
    if row['approval_status']=='APPROVED' and row['id']!=latest or row['approval_status']=='REJECTED' and row['supersedes_obligation_id']!=latest:
        raise HTTPException(409,'Start the revision from the latest operative or future-approved version, or its rejected replacement.')
    data=input_for(db,row);data.update(effective_from=max(today(),row['effective_from']),effective_to=None,change_reason=reason,expected_revision=None)
    if data.get('task_due_date') and data['task_due_date']<data['effective_from']:
        data['task_due_date']=None
    data['next_review_date']=max(data['next_review_date'],data['effective_from'])
    for assessment in data['applicability']:assessment['next_review_date']=max(assessment['next_review_date'],data['effective_from'])
    predecessor=row['id'] if row['approval_status']=='APPROVED' else row['supersedes_obligation_id']
    return data,max(r['version_number'] for r in siblings)+1,predecessor


def revise(db,actor,identifier,payload):
    row=read(db,actor,identifier,True);actor.require({'AUTHOR'},row['regulatory_owner_unit_id'])
    data,version,predecessor=revision_input(db,row,payload.reason)
    data['business_owner_unit_id']=None
    covered_units={item['org_unit_id'] for item in data['applicability'] if item['applicability_status'] in COVERED}
    data['owners']=[owner for owner in data['owners'] if owner['owner_role']!='BUSINESS' or owner['org_unit_id'] in covered_units]
    return create(db,actor,ObligationInput(**data),code=row['code'],version=version,supersedes=predecessor,copy_fields_from=identifier)


def assign_owners(db,actor,identifier,payload):
    """Edit a Draft or request an independently governed change on the same approved revision."""
    row=read(db,actor,identifier,True);actor.require({'AUTHOR'},row['regulatory_owner_unit_id'])
    if payload.expected_revision!=row['edit_revision']:
        raise HTTPException(409,'This obligation changed. Close the popup and reopen it before saving.')
    draft=row['approval_status']=='DRAFT' and row['record_status']=='DRAFT'
    if draft:
        data=input_for(db,row)
    else:
        from . import ownership_changes
        ownership_changes.guard_parent(db,row)
        if ownership_changes.pending(db,identifier):raise HTTPException(409,'An ownership change is already pending for this obligation.')
    old=input_for(db,row)
    payload.regulatory_owner_unit_id=payload.regulatory_owner_unit_id or row['regulatory_owner_unit_id']
    if not payload.business_owner_unit_id:
        for owner in payload.owners:
            if owner.owner_role=='BUSINESS':owner.primary_owner_flag=False
    change={key:getattr(payload,key) for key in ['regulatory_owner_unit_id','business_owner_unit_id','compliance_reviewer_user_id']}
    change['owners']=[o.model_dump() for o in payload.owners]
    def signature(value):
        return (value['regulatory_owner_unit_id'],value['business_owner_unit_id'],value['compliance_reviewer_user_id'],sorted(
            (o['owner_role'],o['org_unit_id'],o['user_id'],bool(o['primary_owner_flag']))
            for o in value['owners'] if o['owner_role']!='COMPLIANCE_REVIEWER'))
    if signature(old)==signature(change):return {'id':identifier,'edit_revision':row['edit_revision'],'created_revision':False,'changed':False}
    if not draft:return ownership_changes.submit(db,actor,row,payload)
    data.update(change,change_reason=payload.reason)
    value=ObligationInput(**data)
    validate(db,actor,value,row,draft=True,lead_transfer=True)
    if draft:
        save_owners(db,actor,row,value)
        db.execute(m.compliance_obligation.update().where(m.compliance_obligation.c.id==identifier).values(
            **{key:change[key] for key in ['regulatory_owner_unit_id','business_owner_unit_id','compliance_reviewer_user_id']},
            edit_revision=row['edit_revision']+1,content_validation_status='PENDING'))
        result={'id':identifier,'edit_revision':row['edit_revision']+1}
    audit(db,actor,'obligation',result['id'],'OWNERS_UPDATED',old={key:old[key] for key in change},new=change,reason=payload.reason)
    return {**result,'created_revision':False,'changed':True}


def correction_assignees(db,actor,identifier):
    row=read(db,actor,identifier)
    return obligation_corrections.candidates(db,row,actor)


def reassign_correction(db,actor,identifier,payload):
    row=read(db,actor,identifier,True)
    return obligation_corrections.reassign(db,row,actor,payload)


def cancel(db,actor,identifier,payload):
    row=read(db,actor,identifier,True);actor.require({'AUTHOR'},row['regulatory_owner_unit_id'])
    if row['created_by']!=actor.id or row['approval_status']!='DRAFT':raise HTTPException(409,'Only the maker may cancel an editable, unapproved Draft.')
    obligation_corrections.finish_current(db,row,actor,'CANCELLED')
    db.execute(m.compliance_obligation.update().where(m.compliance_obligation.c.id==identifier).values(approval_status='WITHDRAWN'))
    for table in CHILDREN:db.execute(table.update().where(table.c.obligation_id==identifier,table.c.approval_status=='DRAFT').values(approval_status='WITHDRAWN'))
    history(db,actor,'obligation',identifier,'DRAFT','WITHDRAWN',payload.reason)
    audit(db,actor,'obligation',identifier,'DRAFT_CANCELLED',reason=payload.reason)
    return {'id':identifier,'status':'WITHDRAWN'}


def ownership_period(owner,parent_end):
    # Display the retained parent interval without rewriting the recorded owner dates.
    owner['recorded_effective_to']=owner['effective_to']
    ends=[end for end in [parent_end,owner.get('replacement_effective_from'),owner['effective_to']] if end]
    if ends:owner['effective_to']=min(ends)


def owner_validation(owner,tasks,preparers):
    decisions=[task for task in tasks if task.get('owner_id')==owner['id']]
    return (decisions[-1]['decision'] or 'PENDING') if decisions else (
        'PROPOSED_BY_MAKER' if owner['owner_role']=='REGULATORY' and owner['user_id'] in preparers else
        'REVIEW_ACCEPTED' if owner['owner_role']=='COMPLIANCE_REVIEWER' and owner['approval_status'] in {'REVIEWED','APPROVED'} else 'NOT_STARTED')


def detail(db,actor,identifier):
    row=read(db,actor,identifier)
    clause,edition,instrument=source(db,actor,row['primary_clause_id'])
    versions=[dict(r) for r in db.execute(sa.select(m.compliance_obligation).where(m.compliance_obligation.c.code==row['code']).order_by(m.compliance_obligation.c.version_number.desc())).mappings()]
    versions=[v for v in versions if visible(db,actor,v)]
    version_ids=[v['id'] for v in versions]
    from . import ownership_changes
    changes=ownership_changes.details(db,actor,version_ids)
    preparers={v['id']:team_workflow.contributors(db,'obligation',v) for v in versions}
    tasks=[dict(r) for r in db.execute(sa.select(m.workflow_action,m.workflow_instance.c.current_stage,m.workflow_instance.c.record_status.label('workflow_status'),
        m.workflow_instance.c.entity_id,m.workflow_instance.c.started_by,m.workflow_instance.c.approval_template_version_id)
        .join(m.workflow_instance,m.workflow_instance.c.id==m.workflow_action.c.instance_id).where(
            m.workflow_instance.c.entity_type=='obligation',m.workflow_instance.c.entity_id.in_(version_ids),
            m.workflow_action.c.stage!=obligation_corrections.STAGE).order_by(m.workflow_action.c.created_at,m.workflow_action.c.id)).mappings()]
    for task in tasks:
        if task['stage']=='BUSINESS_VALIDATION':
            owner=owner_for_task(db,task);task.update(owner_id=owner['id'],owner_role=owner['owner_role'])
        if task['entity_id']==identifier and task['workflow_status']=='OPEN' and task['stage']==task['current_stage'] and not task['decision']:
            prior=preparers[identifier] | {task['started_by']}
            try:
                check_task(db,actor,row,task,task['stage'],prior)
                task['can_decide']=True
            except HTTPException as error:
                if error.status_code not in {403,404,422}:
                    raise
                task['can_decide']=False
            if task['stage']!='BUSINESS_VALIDATION' and not task.get('required_role'):
                excluded=decision_exclusions(db,row,prior)
                task['can_reassign']=team_workflow.can_reassign(actor,row['regulatory_owner_unit_id'],task['stage'],excluded)
                task['excluded_replacements']=sorted((excluded | team_workflow.other_assignees(db,task) | {task['assignee_user_id']}) - {None})
    applied_ids={i['task_id']:i['applied_owner_id'] for change in changes for i in change['assignments'] if i['task_id'] and i['applied_owner_id'] and not i['previous_owner_id']}
    for change in changes:
        for task in change['tasks']:
            if task['id'] in applied_ids:
                owner=repo.one(db,m.obligation_owner,applied_ids[task['id']]);tasks.append({**task,'owner_id':owner['id'],'owner_role':owner['owner_role'],'entity_id':change['obligation_id'],'ownership_change_id':change['id']})
    current_owners=rows(db,m.obligation_owner,identifier)
    own=[dict(r) for r in db.execute(sa.select(m.obligation_owner).where(m.obligation_owner.c.obligation_id.in_(version_ids))).mappings()]
    periods={v['id']:v['effective_to'] for v in versions}
    # The operative ownership interval is bounded by its retained obligation
    # version. Keep the originally recorded end separately; do not rewrite it.
    for owner in [*own,*current_owners]:
        owner['validation_decision']=owner_validation(owner,tasks,preparers[owner['obligation_id']])
        if owner.get('ended_by_change_id'):
            owner['replacement_effective_from']=next(c['effective_from'] for c in changes if c['id']==owner['ended_by_change_id'])
        ownership_period(owner,periods.get(owner['obligation_id']))
    citations=[]
    for mapping in rows(db,m.obligation_clause_map,identifier):
        try:
            c,v,i=source(db,actor,mapping['clause_id'])
            citations.append({**mapping,'clause':c,'edition':v,'instrument':i})
        except HTTPException:citations.append({'id':mapping['id'],'link_type':mapping['link_type'],'restricted':True})
    from .dropdowns import read_answers
    assessments=rows(db,m.obligation_applicability,identifier)
    row={**row,'custom_answers':read_answers(db,'obligation',identifier),
        'business_department_ids':business_departments(row,assessments),
        'pending_review_revision_id':pending_review_revisions(db,actor,[row]).get(identifier)}
    reassessments=clause_reassessment.project(db,actor,[row]).get(identifier,[])
    findings=issues(db,actor,row)
    if reassessments:findings.append(clause_reassessment.FINDING)
    template=None
    if row['approval_status']=='DRAFT':
        template=approval_templates.resolve(db,'OBLIGATION',row['criticality'])
    elif active_task:=next((task for task in reversed(tasks) if task['entity_id']==identifier
            and not task.get('ownership_change_id') and task.get('workflow_status') in {'OPEN','APPROVED'}),None):
        template=approval_templates.pinned(db,active_task)
    return {'obligation':row,'instrument':instrument,'clause':clause,'edition':edition,'citations':citations,
        'approval_template':template,'correction':obligation_corrections.current(db,row,actor),
        'can_activate':can_activate(db,actor,row),
        'owners':current_owners,'ownership_history':own,'applicability':written_assessments(db,assessments),
        'applicability_history':written_assessments(db,rows(db,m.obligation_applicability,identifier,False)),
        'versions':versions,'tasks':tasks,'preparer_ids':sorted(preparers[identifier]),'owner_changes':changes,'input':input_for(db,row),'issues':findings,
        'clause_reassessments':reassessments,
        'history':[dict(r) for r in db.execute(sa.select(m.status_history).where(m.status_history.c.entity_type=='obligation',m.status_history.c.entity_id.in_(version_ids)).order_by(m.status_history.c.changed_at.desc())).mappings()],
        'audit':record_audit(db, (m.audit_log.c.entity_type=='obligation') & m.audit_log.c.entity_id.in_(version_ids), m.audit_log.c.event_at.desc())}


def listing(db,actor,filters=None):
    filters=filters or {};candidates=[];eligibility={};legacy=business_ids.aliases(db,'obligation')
    report=filters.get('tab')=='reports'
    coverage_finding='ACTIVE_WITHOUT_MAPPED_CONTROLS'
    check_coverage=report or filters.get('exception')==coverage_finding
    mapped_obligations=None
    if check_coverage:
        from . import controls
        day=controls.today()
    all_rows=db.execute(sa.select(m.compliance_obligation).order_by(m.compliance_obligation.c.created_at.desc(),m.compliance_obligation.c.id)).mappings()
    for value in all_rows:
        row=dict(value)
        row['legacy_codes']=legacy.get(row['id'],[])
        if report and not filters.get('status') and (row['record_status'] in {'SUPERSEDED','RETIRED'} or row['approval_status'] in {'REJECTED','WITHDRAWN'}):continue
        if not visible(db,actor,row):continue
        try:clause,edition,instrument=source(db,actor,row['primary_clause_id'])
        except HTTPException:continue
        workflow=db.execute(sa.select(m.workflow_instance.c.current_stage).where(m.workflow_instance.c.entity_type=='obligation',m.workflow_instance.c.entity_id==row['id'],m.workflow_instance.c.record_status=='OPEN')).scalar()
        row.update(instrument_id=instrument['id'],instrument_code=instrument['code'],instrument_title=instrument['title'],clause_code=clause['code'],
            source_clause_reference=clause.get('source_clause_reference'),source_version=edition['version_number'],stage=workflow or row['approval_status'],issues=issues(db,actor,row,eligibility,workflow or 'CLOSED'))
        if filters.get('domain') and row['primary_domain_id']!=filters['domain']:continue
        if filters.get('department') and filters['department'] not in {row['regulatory_owner_unit_id'],row['business_owner_unit_id'],
                *[r['org_unit_id'] for table in CHILDREN for r in rows(db,table,row['id'])]}:continue
        if filters.get('status') and filters['status'] not in {row['stage'],row['record_status']}:continue
        if filters.get('criticality') and row['criticality']!=filters['criticality']:continue
        if filters.get('instrument') and row['instrument_id']!=filters['instrument']:continue
        if filters.get('clause') and not any(r['clause_id']==filters['clause'] for r in rows(db,m.obligation_clause_map,row['id'])):continue
        if filters.get('owner') and not any(r['user_id']==filters['owner'] for r in rows(db,m.obligation_owner,row['id'])):continue
        if (check_coverage and row['record_status']=='ACTIVE' and row['approval_status']=='APPROVED'
                and row['effective_from']<=day and (not row['effective_to'] or row['effective_to']>day)):
            if mapped_obligations is None:
                mapped_obligations=controls.obligations_with_current_check_links(db,actor)
            if row['id'] not in mapped_obligations:
                row['issues'].append(coverage_finding)
        if filters.get('q') and filters['q'].casefold() not in json.dumps(row,default=str).casefold():continue
        candidates.append(row)
    reassessments=clause_reassessment.project(db,actor,candidates)
    supersession=filters.get('supersession')
    result=[]
    for row in candidates:
        notices=reassessments.get(row['id'],[])
        if supersession and not any(notice.get('relationship_id')==supersession for notice in notices):continue
        if notices:
            row['clause_reassessments']=notices
            row['issues'].append(clause_reassessment.FINDING)
        if report and not row['issues']:continue
        if filters.get('exception') and filters['exception'] not in row['issues']:continue
        row['business_department_ids']=business_departments(row,rows(db,m.obligation_applicability,row['id']))
        result.append(row)
    review_status=filters.get('review_status')
    return filter_register_review_status(db,actor,result,review_status) if review_status else result


def notify_reassessment(db,actor,kind,identifier):
    """Signal a retained assessment for reassessment; never overwrite its decision."""
    if kind=='source':
        affected=sa.select(m.compliance_obligation).join(m.obligation_clause_map,m.obligation_clause_map.c.obligation_id==m.compliance_obligation.c.id).join(
            m.regulatory_clause,m.regulatory_clause.c.id==m.obligation_clause_map.c.clause_id).join(
            m.instrument_version,m.instrument_version.c.id==m.regulatory_clause.c.instrument_version_id).where(m.instrument_version.c.instrument_id==identifier)
    else:
        affected=sa.select(m.compliance_obligation).where(m.compliance_obligation.c.id.in_(sa.select(m.obligation_applicability.c.obligation_id).where(m.obligation_applicability.c.product_id==identifier)))
    for row in {r['id']:dict(r) for r in db.execute(affected.where(m.compliance_obligation.c.record_status=='ACTIVE')).mappings()}.values():
        recipients={row['created_by'],row['compliance_reviewer_user_id'],*[o['user_id'] for o in rows(db,m.obligation_owner,row['id']) if o['user_id']]}
        for recipient in recipients:notify(db,'obligation',row['id'],recipient,'OBLIGATION_REASSESSMENT_REQUIRED',kind+':'+identifier+':'+new_id())
        audit(db,actor,'obligation',row['id'],'REASSESSMENT_TRIGGERED',new={'trigger':kind,'source_id':identifier})


def tasks(db,actor):
    drafts={}
    for raw in db.execute(sa.select(m.compliance_obligation).where(m.compliance_obligation.c.approval_status=='DRAFT')).mappings():
        row=dict(raw)
        if actor.covers(row['regulatory_owner_unit_id'],{'AUTHOR'}):
            try:clause,edition,instrument=source(db,actor,row['primary_clause_id'])
            except HTTPException:continue
            drafts[row['id']]=(row,instrument['id'])
    workflows=obligation_corrections.latest_returned(db,list(drafts))
    result=[]
    for identifier,(row,instrument_id) in drafts.items():
        item={'kind':'DRAFT','workflow_kind':'OBLIGATION','obligation_id':identifier,'instrument_id':instrument_id,
              'title':row['title'],'code':row['code'],'department_id':row['regulatory_owner_unit_id'],'due_at':None}
        if identifier in workflows and (correction:=obligation_corrections.project(db,row,workflows[identifier],actor)):
            item.update(correction=correction,is_correction_assignee=correction['assignee_user_id']==actor.id
                        and correction['assignee_eligible'])
        result.append(item)
    query=sa.select(m.workflow_action,m.workflow_instance.c.entity_id,m.workflow_instance.c.current_stage,m.workflow_instance.c.started_by).join(m.workflow_instance,
        m.workflow_instance.c.id==m.workflow_action.c.instance_id).where(m.workflow_instance.c.entity_type=='obligation',m.workflow_instance.c.record_status=='OPEN',
        team_workflow.candidate_decision_tasks(actor),m.workflow_action.c.decision.is_(None),m.workflow_action.c.stage==m.workflow_instance.c.current_stage)
    for item in db.execute(query).mappings():
        task=dict(item)
        try:
            row=read(db,actor,task['entity_id'])
            check_task(db,actor,row,task,task['current_stage'],team_workflow.contributors(db,'obligation',row) | {task['started_by']})
        except HTTPException:continue
        clause,version,instrument=source(db,actor,row['primary_clause_id'])
        result.append({**task,'can_decide':True,'kind':'DECISION','workflow_kind':'OBLIGATION','obligation_id':row['id'],'instrument_id':instrument['id'],
            'title':row['title'],'code':row['code'],'department_id':owner_for_task(db,task)['org_unit_id'] if task['stage']=='BUSINESS_VALIDATION' else row['regulatory_owner_unit_id']})
    from . import ownership_changes
    return result+ownership_changes.tasks(db,actor)
