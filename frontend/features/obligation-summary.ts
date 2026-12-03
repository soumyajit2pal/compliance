/** Shared read-only summary for the workspace and mapped Excel validation preview. */
import {classificationName} from '../ui/dropdown-fields.ts';
import { bankDateAfter } from '../core/bank-time.ts';
import { dateTime, esc,ref,title,badge,date,statusTag,link,localDate,organisationScopeLabel,businessDepartmentNames } from '../ui/components.ts';
import { detailFields,table,recordCell } from '../ui/widgets.ts';
import { ownerRoles,ownerResponse,assignmentApproval,statusLabel } from '../core/obligation-detail.ts';

/** One field definition feeds the reader, wizard review and import preview. */
const narrativeFields=[['statement','Requirement','What needs to be done'],['internal_interpretation','Internal interpretation','Bank’s interpretation'],['evidence_standard','Evidence requirement','Evidence required'],['breach_consequence','Breach consequence','Breach consequence']];
export function requirementEntries(o,reading=false){return narrativeFields.map(([key,label,readingLabel])=>[reading?readingLabel:label,o[key]]);}
export function timingEntries(o){
  return [['Task timing',esc(ref('frequency',o.frequency_id))],
    ...(o.task_trigger?[['Task trigger',esc(o.task_trigger)]]:[]),
    ...(o.task_due_date?[['Due date',date(o.task_due_date)]]:[])];
}
export function classificationEntries(o){return [['Category',esc(ref('obligation_category',o.category_id))],['Domain',esc(ref('regulatory_domain',o.primary_domain_id))],...timingEntries(o),['Nature',esc(classificationName('obligation_nature',o.obligation_nature))]];}

export const obligationReviewStatuses = {
  UPCOMING: 'Upcoming review',
  PENDING: 'Pending review',
  OVERDUE: 'Review overdue',
};

export function obligationStatusTags(obligation, stage, {today = localDate(), returnPath = ''} = {}) {
  const status = statusLabel(obligation, stage, today);
  const stageTag = statusTag(status.label, status.tone);
  const effective = obligation.record_status === 'ACTIVE' && obligation.approval_status === 'APPROVED'
    && obligation.effective_from <= today && (!obligation.effective_to || today < obligation.effective_to);
  if (!effective) return stageTag;

  const badges = [stageTag];
  const reviewDate = obligation.next_review_date;
  const pendingRevision = obligation.pending_review_revision_id;
  if (reviewDate && reviewDate < today) {
    badges.push(`<span class="tag badge red obligation-review-overdue">${obligationReviewStatuses.OVERDUE}</span>`);
  } else if (!pendingRevision && reviewDate && reviewDate <= bankDateAfter(7, Date.parse(today))) {
    badges.push(`<span class="tag badge amber obligation-review-upcoming">${obligationReviewStatuses.UPCOMING}</span>`);
  }
  if (pendingRevision) {
    const query = returnPath ? '?' + new URLSearchParams({return_to: returnPath}) : '';
    badges.push(link('obligations/' + encodeURIComponent(pendingRevision) + query,
      obligationReviewStatuses.PENDING, 'tag badge blue obligation-review-pending'));
  }
  return badges.length > 1 ? `<span class="obligation-stage-badges">${badges.join(' ')}</span>` : stageTag;
}

export function obligationSummary(o,stage=o.approval_status||'PROPOSED'){
  return detailFields([
    ...(o.code?[['Obligation reference',esc(o.code)+' · revision '+esc(o.version_number)]]:[]),
    ...(o.legacy_codes?.length?[['Legacy references',o.legacy_codes.map(esc).join(', ')]]:[]),
    ['Title',esc(o.title)],['Status',badge(o.record_status==='DRAFT'?stage:o.record_status||stage)],
    ...requirementEntries(o).map(([label,value])=>[label,`<div class="source-wording">${esc(value)}</div>`,true]),
    ...classificationEntries(o),['Criticality',badge(o.criticality)],
    ['Lead regulatory department',esc(ref('organisational_unit',o.regulatory_owner_unit_id))],
    ['Business departments',businessDepartmentNames(o).map(esc).join('<br>')||'—'],
    ['Compliance reviewer',esc(ref('user',o.compliance_reviewer_user_id))],
    ['Effective period',date(o.effective_from)+' → '+(o.effective_to?date(o.effective_to):'Open-ended')],
    ['Next review',date(o.next_review_date)],...(o.content_validation_status?[['Content validation',badge(o.content_validation_status)]]:[]),
  ]);
}

function registerObligation(row,context,tab){
  const o=row.obligation,query=new URLSearchParams({tab});if(context.returnPath)query.set('return_to',context.returnPath);
  const status=statusLabel(o,o.approval_status,localDate());
  return recordCell(o.code+' · Revision '+o.version_number,o.title,'obligations/'+o.id+'?'+query)+statusTag(status.label,status.tone);
}

export function ownershipSummary(rows,tableOptions={},context:any={}){
  const tasks=context.tasks||[],versions=context.versions||[];
  const history=Boolean(context.history);
  return table([...(context.register?['Obligation']:[]),...(history?['Revision / recorded on']:[]),'Role','Department',history?'Previous owner':'Named owner','Owner response','Assignment approval','Effective period'],rows.map(r=>{
    const version=versions.find(v=>v.id===r.obligation_id);
    const last=tasks.filter(t=>t.owner_id===r.id).at(-1);
    const decision=r.validation_decision||(last?(last.decision||'PENDING'):r.owner_role==='REGULATORY'&&r.user_id===version?.created_by?'PROPOSED_BY_MAKER':r.owner_role==='COMPLIANCE_REVIEWER'&&['REVIEWED','APPROVED'].includes(r.approval_status)?'REVIEW_ACCEPTED':'NOT_STARTED');
    const response=ownerResponse({...r,validation_decision:decision},r.validation_task||last),approval=assignmentApproval(r.approval_status);
    const recordedOn = dateTime(r.created_at, 'Date not recorded');
    return [...(context.register?[registerObligation(r,context,'owners')]:[]),...(history?[esc('Revision '+(version?.version_number||'not recorded'))+'<small>Saved on '+esc(recordedOn)+'</small>']:[]),
      esc(ownerRoles[r.owner_role]||title(r.owner_role))+(r.primary_owner_flag?'<small>Primary owner</small>':''),
      esc(organisationScopeLabel(r.org_unit_id,r.department_name||r.org_unit_id||'—')),r.user_id?esc(r.owner_name||ref('user',r.user_id)):'Not assigned',
      statusTag(response.label,response.tone)+(last?.comments?'<small>'+esc(last.comments)+'</small>':''),statusTag(approval.label,approval.tone)+(r.ended_by_change_id?'<small>Previous assignment · replaced</small>':''),
      r.effective_from?(r.approval_status==='APPROVED'?'Approved from ':'Proposed from ')+date(r.effective_from)+'<small>'+(r.ended_by_change_id?'Replaced from '+date(r.replacement_effective_from):r.effective_to?'Ends before '+date(r.effective_to):'No end date')+'</small>':'Set with the obligation dates'];
  }),tableOptions);
}

export function applicabilitySummary(rows,tableOptions={},context:any={}){return table([...(context.register?['Obligation']:[]),'Scope','Assessment','Basis / limitations','Assessed by','Review / approval','Next review'],rows.map(a=>[
  ...(context.register?[registerObligation(a,context,'applicability')]:[]),
  ['legal_entity','organisational_unit','product','channel','customer_segment','geography'].map((key,i)=>{
    const name=['legal_entity_id','org_unit_id','product_id','channel_id','customer_segment_id','geography_id'][i];
    const value=key==='organisational_unit'?organisationScopeLabel(a[name],a.scope?.[key]||a[name]):a.scope?.[key]||ref(key,a[name]);
    return a[name]?`<small>${esc(title(key))}: ${esc(value)}</small>`:'';
  }).join(''),badge(a.applicability_status),esc(a.basis)+(a.conditions?'<p>'+esc(a.conditions)+'</p>':''),
  a.assessed_by?esc(a.assessor_name||ref('user',a.assessed_by))+'<small>'+date(a.assessed_date)+'</small>':'Proposed assessment',
  statusTag(assignmentApproval(a.approval_status).label,assignmentApproval(a.approval_status).tone)+(a.reviewed_by?'<small>Reviewed by '+esc(ref('user',a.reviewed_by))+'</small>':'')+(a.approved_by?'<small>Approved by '+esc(ref('user',a.approved_by))+'</small>':''),date(a.next_review_date),
]),tableOptions);}

