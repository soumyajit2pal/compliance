"""One authorised population per measure; export uses its exact fingerprint."""
import hashlib
import json
from collections import defaultdict
from datetime import date, timedelta

import sqlalchemy as sa

from .bank_time import TIME_ZONE, to_ist
from . import controls, delivery as d, models as m, obligations as obl, repository as repo
from .access import READ_ROLES, REGULATORY_ROLES
from .events import now
from .obligation_export import csv_bytes, label, ref, reference_values

DEFINITIONS={
 'instruments':('Current instruments','Approved, current effective instruments in your source scope.'),
 'obligations':('Active approved obligations','Effective Active obligations; this is an approval count, not a compliance conclusion.'),
 'portfolio':('Current obligation records','One authorised revision per obligation. The effective Active revision takes priority, followed by the latest matching revision.'),
 'approval':('Awaiting final approval','Obligations at final approval and instruments awaiting approval of their initial edition.'),
 'applicable':('Applicable obligations','Active obligations with effective, approved Applicable or Partially applicable assessments in the selected authorised department.'),
 'high':('Active high or critical obligations','Active obligations rated high or critical.'),
 'owners':('Pending owner validation','Obligations awaiting confirmation of ownership and applicability from the assigned owners.'),
 'content':('Content validation pending','Nonterminal records without validated regulatory content.'),
 'open':('Open work','Shows work that is open, in progress or awaiting review. Work for future periods is listed separately.'),
 'overdue':('Overdue work','Open work with a current internal target before the bank business date.'),
 'due_30':('Work due in 30 days','Shows work that is open, in progress or awaiting review, with a current target due today or within the next 30 days.'),
 'upcoming':('Upcoming reporting periods','Open assignments whose reporting period starts in the future.'),
 'work_review':('Work awaiting review','Current-period assignments submitted for independent validation. One record per assignment.'),
 'evidence':('Evidence awaiting review','Distinct evidence items with an undecided link in a current submission, including reuse.'),
 'gaps':('Record / evidence gaps','Missing source/ownership/evidence definitions or completed work with stale evidence.'),
 'reviews':('Obligation reviews due','Active obligations due for review in the next seven days or already overdue.'),
 'control_coverage':('Check coverage needs review','One record per authorised active obligation and applicable department with no current approved link to an implemented check, or with a link that has incomplete coverage or a check awaiting implementation. Coverage estimates are assessed per link.'),
 'control_reviews':('Check reviews due','Current approved checks due for review within seven days or already overdue.'),
 'control_results':('Check results needing correction','Work whose latest submission has a failed, exceptional or rejected check result. Earlier attempts remain in history.'),
 'regulatory':('Recorded regulatory delays','Audited regulatory-deadline escalations, retained after task completion.')}

CCO_DEFINITIONS={
 'portfolio_high':('Current high or critical obligations','Current obligations rated high or critical, including drafts and proposals under review. Each obligation counts once.'),
 'high_owner_validation':('High or critical obligations awaiting owner validation','High or critical obligations waiting for assigned owners to confirm ownership and applicability.'),
 'escalated':('Escalated work','Open work with a recorded CCO escalation or an audited regulatory delay. Each assignment counts once.'),
 'no_business_owner':('Obligations with a Business owner gap','Current obligations where a covered department needs a Business owner.'),
 'no_evidence_definition':('Obligations without an evidence definition','Current obligation records missing a description of the evidence required.'),
 'no_linked_checks':('Active obligations without linked checks','Active, approved and effective obligations without a current approved obligation link.'),
 'unapproved_non_applicability':('Unapproved non-applicability','Current obligation records with at least one non-applicability assessment that lacks approval.'),
 'extended_due_date':('Work with extended internal targets','Assignments whose current approved internal target is later than the original target, including retained work.'),
}

EXTENSION_DEFINITIONS = {
    'my_pending_extensions': ('My pending extensions', 'Work you own with an extension awaiting a decision.'),
    'my_extension_decisions': ('Awaiting my decision', 'Work with an extension at a stage assigned to you.'),
    'pending_extensions': ('Pending extensions', 'Work with an extension awaiting Compliance review or final approval.'),
    'approved_extensions': ('Approved extensions', 'Work with an extension approved in the selected date range. Shows the latest approval in that range for each assignment.'),
}


def report_batches(identifiers):
    """Keep IN predicates below Oracle's limit."""
    identifiers = list(identifiers)
    for start in range(0, len(identifiers), 900):
        yield identifiers[start:start + 900]


def latest_submissions(db, action_ids):
    submission = m.action_submission.c
    numbers = sa.func.row_number().over(
        partition_by=submission.action_id, order_by=submission.submission_number.desc(),
    ).label('submission_rank')
    latest = {}
    for batch in report_batches(action_ids):
        ranked = sa.select(submission.id, submission.action_id, submission.evidence_snapshot, numbers).where(
            submission.action_id.in_(batch),
        ).subquery()
        candidates = sa.select(ranked.c.id, ranked.c.action_id, ranked.c.evidence_snapshot).where(
            ranked.c.submission_rank == 1,
        )
        latest.update((row['action_id'], row) for row in db.execute(candidates).mappings())
    return latest


def extension_records(db, actor, work, filters, held):
    """Report on visible work only, with one row per assignment per measure."""
    operational = filters.get('audience') == 'operational'
    keys = ('my_pending_extensions', 'my_extension_decisions') if operational else ('pending_extensions', 'approved_extensions')
    records = {key: {} for key in keys}
    extension, workflow, task = m.due_date_history.c, m.workflow_instance.c, m.workflow_action.c
    pending = sa.and_(extension.approval_status.in_(('IN_REVIEW', 'REVIEWED')), task.id.is_not(None))
    approved = sa.and_(extension.approval_status == 'APPROVED', extension.approved_at.is_not(None))
    query = sa.select(
        extension.id, extension.action_id, extension.requested_by, extension.reviewed_by,
        extension.requested_at, extension.approved_at, extension.revised_due_date,
        workflow.current_stage, task.assignee_user_id, m.user.c.full_name,
        m.compliance_obligation.c.regulatory_owner_unit_id,
    ).select_from(m.due_date_history).join(m.action, m.action.c.id == extension.action_id).join(
        m.compliance_obligation, m.compliance_obligation.c.id == m.action.c.obligation_id,
    ).outerjoin(m.workflow_instance, sa.and_(
        workflow.entity_type == 'action_extension', workflow.entity_id == extension.id, workflow.record_status == 'OPEN',
    )).outerjoin(m.workflow_action, sa.and_(
        task.instance_id == workflow.id, task.stage == workflow.current_stage, task.decision.is_(None),
    )).outerjoin(m.user, m.user.c.id == task.assignee_user_id).where(pending if operational else sa.or_(pending, approved))

    def retain(key, base, request, timestamp, **details):
        ranking = (timestamp, request['revised_due_date'], request['id'])
        previous = records[key].get(base['id'])
        if previous and previous[0] >= ranking:
            return
        entry = {**base, **details, 'date': to_ist(timestamp).date().isoformat(),
                 'current_target': base['date'], 'proposed_target': request['revised_due_date'].isoformat(),
                 'path': f"{base['path']}?extension={request['id']}"}
        records[key][base['id']] = (ranking, entry)

    for batch in report_batches(work):
        for request in db.execute(query.where(extension.action_id.in_(batch))).mappings():
            base = work[request['action_id']]
            if request['approved_at']:
                approved_date = to_ist(request['approved_at']).date().isoformat()
                if filters.get('from', '') <= approved_date <= (filters.get('to') or '9999-12-31'):
                    retain('approved_extensions', base, request, request['approved_at'], stage='APPROVED', approved_date=approved_date)
                continue
            if base['status'] not in d.OPEN:
                continue
            stage = request['current_stage']
            paused = base['id'] in held
            details = {'stage': 'CANCELLATION_PENDING' if paused else stage,
                       'waiting_on': 'Cancellation decision' if paused else request['full_name']}
            if not operational:
                retain('pending_extensions', base, request, request['requested_at'], **details)
                continue
            if base['owner'] == actor.id:
                retain('my_pending_extensions', base, request, request['requested_at'], **details)
            if not paused and request['assignee_user_id'] == actor.id and d.may_decide_extension(
                actor, request, request['regulatory_owner_unit_id'], stage,
            ):
                retain('my_extension_decisions', base, request, request['requested_at'], **details)
    return {key: [entry for _, entry in by_work.values()] for key, by_work in records.items()}


def evidence_status_counts(db, actor, actions, filters):
    """Count each authorised proof item once across matching work links."""
    counts = dict.fromkeys(('SUBMITTED', 'ACCEPTED', 'REJECTED', 'SUPERSEDED', 'EXPIRED'), 0)
    action_fields = {'department': 'owner_unit_id', 'domain': 'domain_id', 'criticality': 'criticality'}
    action_ids = [action['id'] for action in actions
                  if all(not filters.get(key) or action[field] == filters[key] for key, field in action_fields.items())]
    evidence = m.evidence_item.c
    status_filters = {'owner': evidence.uploaded_by, 'status': evidence.evidence_status}
    conditions = [column == filters[key] for key, column in status_filters.items() if filters.get(key)]
    if filters.get('from'):
        conditions.append(evidence.period_to >= date.fromisoformat(filters['from']))
    if filters.get('to'):
        conditions.append(evidence.period_to <= date.fromisoformat(filters['to']))

    link = m.evidence_link.c
    candidates = sa.select(evidence.id, evidence.evidence_status, link.action_id).join(
        m.evidence_link, link.evidence_id == evidence.id).where(*conditions).distinct()
    seen = set()
    for batch in report_batches(action_ids):
        for identifier, status, action_id in db.execute(candidates.where(link.action_id.in_(batch))):
            if identifier in seen:
                continue
            try:
                d.evidence_read(db, actor, identifier, action_id=action_id)
            except d.HTTPException:
                continue
            seen.add(identifier)
            counts[status] += 1
    return counts


def build(db,actor,filters=None):
 actor.require(READ_ROLES);filters=filters or {};day=d.today()
 cco_view=filters.get('audience')=='cco'
 cco_measures=cco_view or filters.get('metric') in CCO_DEFINITIONS
 if cco_measures:actor.require({'CCO'})
 for key in ('from', 'to'):
  value = filters.get(key)
  if value:
   try:
    if date.fromisoformat(value).isoformat() != value:
     raise ValueError
   except ValueError:
    raise d.HTTPException(422, 'Use YYYY-MM-DD report dates.') from None
 d.fail(not filters.get('from') or not filters.get('to') or filters['from']<=filters['to'],'The date range is reversed.')
 report_fields = ('domain', 'owner', 'criticality', 'status')
 scoped_fields = (*report_fields, 'department')

 def matches_fields(record, fields):
  return all(not filters.get(key) or filters[key] in report_values(record, key) for key in fields)

 def match(record, fields):
  return (matches_fields(record, fields)
          and (not filters.get('from') or record['date'] >= filters['from'])
          and (not filters.get('to') or record['date'] <= filters['to']))

 obls=obl.listing(db,actor);actions=d.listing(db,actor);sources=repo.listing(db,actor,{})
 def row(kind,r,title,department,owner,domain,criticality,status,when,path):return dict(kind=kind,id=r['id'],code=r['code'],title=title,department=department,owner=owner,domain=domain,criticality=criticality,status=status,date=str(when or ''),path=path)
 def irow(r,status):
  return row('Instrument',r,r['title'],r['regulatory_owner_unit_id'],r['interpretation_owner_user_id'],r['primary_domain_id'],r['materiality'],status,r['effective_date'],'repository/'+r['id'])
 def ar(a):
  record=row('Action',a,a['description'],a['owner_unit_id'],a['owner_user_id'],a['domain_id'],a['criticality'],a['record_status'],a['current_due_date'],'actions/'+a['id'])
  return {**record,'original_due_date':str(a['original_due_date'] or ''),'overdue':a['overdue']}
 business_owners={}
 def orow(o):
  if o['id'] not in business_owners:
   business_owners[o['id']]=[x for x in obl.rows(db,m.obligation_owner,o['id']) if x['owner_role']=='BUSINESS' and x['user_id']]
  assignments=business_owners[o['id']]
  primary=next((x['user_id'] for x in assignments if x['primary_owner_flag']),None)
  return {**row('Obligation',o,o['title'],o['business_owner_unit_id'],primary,o['primary_domain_id'],
                o['criticality'],o['record_status'],o['next_review_date'],'obligations/'+o['id']),
          'department_ids':o['business_department_ids'],'owner_ids':list(dict.fromkeys(x['user_id'] for x in assignments)),
          'revision':o['version_number'],'stage':o['stage']}
 def active(o):return o['record_status']=='ACTIVE' and o['approval_status']=='APPROVED' and o['effective_from']<=day and (not o['effective_to'] or o['effective_to']>day)
 effective=[o for o in obls if active(o)]
 current_obligations=[o for o in obls if o['record_status'] not in {'SUPERSEDED','RETIRED'}
                      and o['approval_status'] not in {'REJECTED','WITHDRAWN'}]
 openrows=[a for a in actions if a['record_status'] in d.OPEN and (not a['period_from'] or a['period_from']<=day)]
 held={a['id'] for a in actions if a['cancellation_pending']}
 result={key:[] for key in DEFINITIONS}
 result['instruments']=[irow(r,r['regulatory_status']) for r in sources if r['approval_status']=='APPROVED' and r['regulatory_status']=='CURRENT' and r['current_version_id'] and r['effective_date']<=day]
 result['obligations']=[orow(o) for o in effective];result['high']=[orow(o) for o in effective if o['criticality'] in {'HIGH','CRITICAL'}]
 result['portfolio']=[{**orow(o),'active':active(o)}
                      for o in current_obligations]
 result['approval']=[orow(o) for o in current_obligations if o['stage']=='FINAL_APPROVAL']
 result['approval'].extend(irow(source,source['approval_status']) for source in sources
  if source['approval_status']=='REVIEWED' and not source['current_version_id'])
 mappings = defaultdict(list)
 linked = set()
 if effective:
  for mapping in controls.listing(db, actor, 'control-mappings', {'current': 'true'}):
   obligation_id = mapping['obligation_id']
   mappings[obligation_id, mapping['scope_unit_id']].append(mapping)
   linked.add(obligation_id)
 department = filters.get('department')
 for obligation in effective:
  regulatory_scope = actor.covers(obligation['regulatory_owner_unit_id'], REGULATORY_ROLES)
  eligible_units = {
   assessment['org_unit_id'] for assessment in obl.rows(db, m.obligation_applicability, obligation['id'])
   if assessment['approval_status'] == 'APPROVED'
   and assessment['applicability_status'] != 'NOT_APPLICABLE'
   and assessment['effective_from'] <= day
   and (not assessment['effective_to'] or assessment['effective_to'] > day)
   and (regulatory_scope or actor.covers(assessment['org_unit_id'], READ_ROLES))
   and (not department or assessment['org_unit_id'] == department)
  }
  if eligible_units:
   record = orow(obligation)
   if department:
    record.update(department=department, department_ids=[department])
   result['applicable'].append(record)
  for unit in eligible_units - {None}:
   links = mappings.get((obligation['id'], unit))
   if not links or any(link['coverage_type'] != 'FULL' or link['control_status'] != 'IMPLEMENTED' for link in links):
    result['control_coverage'].append({
     **orow(obligation), 'id': obligation['id'] + ':' + unit,
     'department': unit, 'department_ids': [unit], 'status': 'COVERAGE_REVIEW',
     'path': 'control-mappings?obligation=' + obligation['id'] + '&department=' + unit,
    })
 result['owners']=[orow(o) for o in obls if o['stage']=='BUSINESS_VALIDATION']
 result['content']=[orow(o) for o in current_obligations if o['content_validation_status']!='VALIDATED']
 action_records = {action['id']: ar(action) for action in actions}
 result['open']=[action_records[a['id']] for a in openrows];result['overdue']=[action_records[a['id']] for a in openrows if a['current_due_date']<day]
 due_end=day+timedelta(days=30)
 result['due_30']=[action_records[a['id']] for a in actions if a['record_status'] in d.OPEN and day<=a['current_due_date']<=due_end]
 result['upcoming']=[action_records[a['id']] for a in actions if a['record_status'] in d.OPEN and a['period_from'] and a['period_from']>day]
 result['work_review']=[action_records[a['id']] for a in openrows if a['record_status']=='PENDING_VALIDATION' and a['id'] not in held]
 result['reviews']=[orow(o) for o in effective if o['next_review_date']<=day+timedelta(days=7)]
 gapcodes={'MISSING_BUSINESS_OWNER','MISSING_EVIDENCE_STANDARD','MISSING_OR_UNAVAILABLE_CLAUSE','SOURCE_REASSESSMENT_REQUIRED','PRODUCT_REASSESSMENT_REQUIRED','UNAPPROVED_NON_APPLICABILITY'}
 result['gaps']=[orow(o) for o in current_obligations if set(o['issues'])&gapcodes or any(i.startswith('MISSING_') or i.endswith('_REASSESSMENT_REQUIRED') for i in o['issues'])]
 submissions = latest_submissions(db, action_records)
 for batch in report_batches(action_records):
  audit = m.audit_log.c
  delays = sa.select(audit.entity_id).where(
   audit.entity_type == 'action', audit.action == 'REGULATORY_DELAY', audit.entity_id.in_(batch),
  ).distinct()
  result['regulatory'].extend(action_records[action_id] for action_id in db.execute(delays).scalars())

 seen_evidence = set()
 for action in actions:
  action_id = action['id']
  work_record = action_records[action_id]
  submission = submissions.get(action_id)
  if not all((action['reviewer_user_id'], action['period_from'], action['evidence_requirement'])):
   result['gaps'].append(work_record)
  elif action['record_status'] == 'COMPLETED' and submission:
   for proof in json.loads(submission['evidence_snapshot']):
    evidence = repo.one(db, m.evidence_item, proof['evidence_id'])
    if (evidence['evidence_status'] != 'ACCEPTED' or evidence['retention_end_date'] < day
        or evidence['file_hash'] != proof['sha256']):
     result['gaps'].append(work_record)
     break
  if action['record_status'] == 'PENDING_VALIDATION' and submission and action_id not in held:
   decision = m.action_evidence_decision.c
   decided = set(db.execute(sa.select(decision.evidence_link_id).where(
    decision.submission_id == submission['id'],
   )).scalars())
   for proof in json.loads(submission['evidence_snapshot']):
    if proof['link_id'] in decided or proof['evidence_id'] in seen_evidence:
     continue
    try:
     evidence = d.evidence_read(db, actor, proof['evidence_id'], action_id=action_id)
    except d.HTTPException:
     continue
    record = row(
     'Evidence', evidence, evidence['title'], action['owner_unit_id'], evidence['uploaded_by'],
     action['domain_id'], action['criticality'], evidence['evidence_status'], evidence['period_to'],
     'actions/' + action_id + '?evidence=' + evidence['id'],
    )
    if match(record, scoped_fields):
     seen_evidence.add(evidence['id'])
     result['evidence'].append(record)
  if submission and any(
   attempt['submission_id'] == submission['id'] and (
    attempt['proposed_result'] != 'EFFECTIVE' or attempt['decision'] == 'REJECT'
   )
   for check in controls.action_context(db, actor, action) for attempt in check['results']
  ):
   result['control_results'].append(work_record)

 for c in controls.listing(db,actor,'controls',{'current':'true'}):
  if c['review_date']<=day+timedelta(days=7):result['control_reviews'].append(row('Control',c,c['title'],c['owner_unit_id'],c['owner_user_id'],'','',c['control_status'],c['review_date'],'controls/'+c['id']))
 def metric_data(definition,rows):
  rows.sort(key=lambda r:(r['date'],r['id']))
  return {'label':definition[0],'definition':definition[1],'count':len(rows),'records':rows,
          'population_hash':hashlib.sha256(json.dumps(rows,sort_keys=True,default=str).encode()).hexdigest()}
 metrics={}
 for key,rows in result.items():
  fields=report_fields if key=='portfolio' else scoped_fields
  rows=[r for r in rows if match(r,fields)]
  if key=='portfolio':
   by_obligation={}
   for record in rows:
    previous=by_obligation.get(record['code'])
    if previous is None or (record['active'],record['revision'])>(previous['active'],previous['revision']):
     by_obligation[record['code']]=record
   rows=[record for record in by_obligation.values() if matches_fields(record,('department',))]
  metrics[key]=metric_data(DEFINITIONS[key],rows)
 work={identifier: record for identifier, record in action_records.items() if matches_fields(record, scoped_fields)}
 for key,rows in extension_records(db,actor,work,filters,held).items():
  metrics[key]=metric_data(EXTENSION_DEFINITIONS[key],rows)
 if cco_measures:
  escalations=set(db.execute(sa.select(m.notification.c.entity_id).where(
   m.notification.c.entity_type=='action',m.notification.c.notification_type=='ACTION_CCO_ESCALATION').distinct()).scalars())
  escalations.update(record['id'] for record in result['regulatory'])
  current_gaps={'no_business_owner':'MISSING_BUSINESS_OWNER','no_evidence_definition':'MISSING_EVIDENCE_STANDARD',
                'unapproved_non_applicability':'UNAPPROVED_NON_APPLICABILITY'}
  cco_rows={
   'portfolio_high':[r for r in metrics['portfolio']['records'] if r['criticality'] in {'HIGH','CRITICAL'}],
   'high_owner_validation':[r for r in result['owners'] if r['criticality'] in {'HIGH','CRITICAL'}],
   'escalated':[action_records[a['id']] for a in openrows if a['id'] in escalations],
   'no_linked_checks':[orow(o) for o in effective if o['id'] not in linked],
   'extended_due_date':[action_records[a['id']] for a in actions if a['current_due_date']>a['original_due_date']],
   **{key:[orow(o) for o in current_obligations if issue in o['issues']] for key,issue in current_gaps.items()},
  }
  for key,rows in cco_rows.items():
   metrics[key]=metric_data(CCO_DEFINITIONS[key],[r for r in rows if match(r,scoped_fields)])
 report={'generated_at':to_ist(now()).isoformat(),'business_date':day,'timezone':TIME_ZONE,'filters':{k:filters[k] for k in ['audience','domain','department','owner','criticality','status','from','to'] if filters.get(k)},'metrics':metrics,'date_semantics':'Source effective date; obligation next-review date; action internal target; evidence period end; extension approval date. Pending extensions are a current snapshot across all dates.'}
 if filters.get('audience')=='department':
  report['evidence_status']=evidence_status_counts(db,actor,actions,filters)
 if cco_view:
  report['scope_counts']={
   'instruments':sum(match(irow(r,r['regulatory_status']),scoped_fields) for r in sources),
   'obligations':metrics['portfolio']['count'],
   'actions':sum(match(record,scoped_fields) for record in action_records.values()),
   'evidence':sum(evidence_status_counts(db,actor,actions,filters).values()),
  }
 return report

REPORT_DATES = {
    'Instrument': 'Effective date',
    'Obligation': 'Next review date',
    'Action': 'Internal target date',
    'Evidence': 'Period end date',
    'Control': 'Next review date',
}
OBLIGATION_REVIEW_STAGES = {'COMPLIANCE_REVIEW', 'BUSINESS_VALIDATION', 'FINAL_APPROVAL'}


def report_values(row,field):
    return row.get(field+'_ids',[str(row.get(field,''))])


def export(db,report,metric,expected_hash):
    d.fail(metric in report['metrics'],'Choose a report measure.')
    data=report['metrics'][metric]
    d.fail(expected_hash and data['population_hash']==expected_hash,'The record population changed. Refresh the dashboard before exporting.',409)
    records=data['records']
    names={
        field: reference_values(db,column,(identifier for row in records for identifier in report_values(row,field)))
        for field,column in (
            ('department',m.organisational_unit.c.name),
            ('owner',m.user.c.full_name),
            ('domain',m.regulatory_domain.c.name),
        )
    }
    if metric in EXTENSION_DEFINITIONS:
        headers = ('Work reference', 'Title', 'Department', 'Owner', 'Current internal target',
                   'Proposed internal target', 'Stage', 'Waiting on', 'Approved on')
        values = [
            (row['code'], row['title'], ref(names, 'department', row['department']),
             ref(names, 'owner', row['owner']), row['current_target'], row['proposed_target'],
             label(row['stage']), row.get('waiting_on'), row.get('approved_date'))
            for row in records
        ]
        return csv_bytes((metric, headers, values)), data['count']
    headers=('Record type','Record reference','Revision','Title','Department','Owner','Regulatory domain',
             'Criticality','Status','Date type','Date')
    values=[
        ('Check' if row['kind']=='Control' else row['kind'],row['code'],row.get('revision'),row['title'],
         ', '.join(filter(None,(ref(names,'department',unit) for unit in report_values(row,'department')))),
         ', '.join(filter(None,(ref(names,'owner',owner) for owner in report_values(row,'owner')))),ref(names,'domain',row['domain']),
         label(row['criticality']),
         label(row['stage'] if row['kind']=='Obligation' and row.get('stage') in OBLIGATION_REVIEW_STAGES else row['status']),
         REPORT_DATES[row['kind']],row['date'])
        for row in records
    ]
    return csv_bytes((metric,headers,values)),data['count']
