import { referenceSelect, referenceAssignee } from '../ui/reference-options.ts';
import { documentAccept, documentHint } from '../core/upload-policy.ts';
import {workflowActionGroup, workflowButton, workflowSubmit} from '../ui/workflow-actions.ts';
import {customFieldGroup,customDetails,captureCustom} from '../ui/dropdown-fields.ts';
import {workContext,workReferenceLink} from './work-context.ts';
import { dateTime } from '../ui/components.ts';
/** Actual authenticated Week 5 workflow. No browser-owned business state. */
import { api } from '../core/api.ts';
import { state } from '../core/state.ts';
import { has } from '../core/access.ts';
import { approvalRoleLabel, approvalRoute } from '../core/approval-routing.ts';
import { esc,title,ref,badge,date,localDate,link,button,field,input,select,fixedSelect,area,message,organisationScopeLabel } from '../ui/components.ts';
import { heading,canNavigate } from '../ui/layout.ts';
import { panel,note,table,tablePanel,detailFields,tabs } from '../ui/widgets.ts';
import { activityDate, activityLabel, activityReference, activityStatus, recordActivity } from '../ui/record-activity.ts';
import { modal,close } from '../ui/dialog.ts';
import { actionTrackerPage,trackerMonthChange,trackerBack } from './action-tracker.ts';
import { dashboardTiles } from '../ui/dashboard.ts';
import { activeObligationOptions } from './action-assignment-options.ts';
import { bankDateAfter } from '../core/bank-time.ts';
import { deliveryPhase,workProofRequests } from '../core/delivery-progress.ts';
import { workProgress } from './delivery-progress.ts';
import { workCutoverLabel } from './work-cutover.ts';
import { proofOwnersDialog,proofRequestPanel } from './delivery-proof-owners.ts';
import { periodSplitHelpPath, periodSplitInfo, periodSplitTitle } from '../core/period-split-guidance.ts';
import { dashboardInfo } from '../ui/dashboard-info.ts';
import { guidedField } from '../ui/field-guidance.ts';
import {assignmentWorkspace, assignmentWorkspaceHandlers} from './delivery-batch.ts';
import {assignmentRoles, assignmentPeople, assignmentDateField, assignmentDateErrors, assignmentField, checkAssignmentDates,
  assignmentChecks, assignmentValidationNotice, inputDate, workDescriptionAttributes} from './delivery-assignment-fields.ts';

const values=(form)=>Object.fromEntries(new FormData(form)) as Record<string,any>;
const required='required';
const extensionAction='Request deadline extension';

function outcomeIssue(notes,readiness){
  const length=[...notes.trim()].length;
  if(!length)return 'Enter what was done.';
  if(length<readiness.outcome_min_length)return `Enter at least ${readiness.outcome_min_length} characters for the outcome.`;
  if(length>readiness.outcome_max_length)return `Keep the outcome within ${readiness.outcome_max_length} characters.`;
  return '';
}

function submissionFeedback(blockers){
  return blockers.length?`<p>Before you submit</p><ul>${blockers.map(message=>`<li>${esc(message)}</li>`).join('')}</ul>`
    : '<p>Ready for independent review.</p>';
}

function syncOutcomeActions(form,readiness){
  const issue=outcomeIssue(form.elements.namedItem('notes').value,readiness);
  const confirm=form.elements.namedItem('full_period_confirmed');
  const coverageMissing=Boolean(confirm&&!confirm.checked);
  form.querySelector('[value="save"]').disabled=Boolean(issue);
  form.querySelector('[value="submit"]').disabled=Boolean(issue||readiness.blockers.length||coverageMissing);
  const early=form.querySelector('[data-action="delivery-early-review-request"]');
  if(early)early.disabled=Boolean(issue||readiness.early_review.blockers.length);
  const outcomeFeedback=form.querySelector('#delivery-outcome-feedback');
  if(outcomeFeedback.textContent!==issue)outcomeFeedback.textContent=issue;
  const feedback=submissionFeedback([...(issue?[issue]:[]),...readiness.blockers,
    ...(coverageMissing?['Confirm full-period coverage.']:[])]);
  const live=form.querySelector('#delivery-submission-feedback');
  if(live.innerHTML!==feedback)live.innerHTML=feedback;
  return issue;
}

function outcomeEditor(action,readiness,notes){
  const issue=outcomeIssue(notes,readiness);
  const confirmation=readiness.confirm_full_period&&!readiness.early_review;
  const blockers=[...(issue?[issue]:[]),...readiness.blockers,...(confirmation?['Confirm full-period coverage.']:[])];
  const early=readiness.early_review;
  const earlyDisabled=early&&Boolean(issue||early.blockers.length);
  return panel('Record outcome and proof',`<p>${esc(action.evidence_requirement)}</p>
    <form id="delivery-result">
      ${guidedField('What was done?',area('notes',notes,'required aria-describedby="delivery-outcome-hint delivery-outcome-feedback"'),
        'Record the actual outcome for this reporting period and identify the proof and any exceptions.',
        'Reviewed all 34 January entries. Item 218 remained open and is recorded in the attached exception log.')}
      <p id="delivery-outcome-hint" class="field-hint">State the outcome, any exceptions and how the proof supports it.</p>
      <p id="delivery-outcome-feedback" class="field-hint" aria-live="polite">${esc(issue)}</p>
      ${confirmation?'<p><label class="check-label"><input type="checkbox" name="full_period_confirmed"> My outcome and proof cover the full reporting period</label></p>':''}
      <div class="actions">
        <button class="btn" type="submit" name="intent" value="save" aria-describedby="delivery-outcome-feedback" ${issue?'disabled':''}>Save progress</button>
        ${early?button('delivery-early-review-request','Send for early review',`aria-describedby="delivery-early-review-help" ${earlyDisabled?'disabled':''}`,'btn'):''}
        <button class="btn primary" type="submit" name="intent" value="submit" aria-describedby="delivery-submission-feedback" ${blockers.length?'disabled':''}>Submit for independent review</button>
      </div>
      ${early?`<p id="delivery-early-review-help" class="field-hint">${esc(early.blockers[0]||'Send the proof available so far. You can keep recording work during early review.')}</p>`:''}
      <div id="delivery-submission-feedback" class="delivery-submission-feedback" aria-live="polite">${submissionFeedback(blockers)}</div>
    </form>
    <div class="actions mt24">${button('delivery-proof','Add proof','','small')}${button('delivery-reuse','Reuse existing proof','','small')}</div>`);
}
async function contributorPage(actionId,requestId){
  const request=await api('/work-proof-requests/'+encodeURIComponent(requestId));
  if(request.action.id!==actionId)throw new Error('This proof request belongs to a different work item.');
  state.view.deliveryProof=request;
  const {action}=request;
  const status=request.status==='READY'?'Proof sent to '+request.owner_name:request.status==='WITHDRAWN'?'Proof request withdrawn':
    request.cancellation_pending?'Cancellation pending':request.can_upload?'Upload the requested proof':'This work is no longer accepting proof';
  const uploads=request.uploads.length?`<ul>${request.uploads.map(file=>`<li>${esc(file.code)} · ${esc(file.title)}</li>`).join('')}</ul>`:note('Upload proof for this reporting period.');
  return heading('Provide proof',action.code,link('tasks','Back to My tasks','btn'))+
    panel(status,detailFields([['Work owner',esc(request.owner_name)],['Reporting period',date(action.period_from)+' – '+date(action.period_to)],
      ['Internal target',date(action.current_due_date)],['Proof needed',esc(action.evidence_requirement),true],
      ...(request.instructions?[['Request instructions',esc(request.instructions),true]]:[])])+
      uploads+(request.can_upload?`<div class="actions">${button('delivery-add-requested-proof','Add proof','','btn')}
        ${button('delivery-proof-ready','Send proof to work owner',request.uploads.length?'':'disabled','primary')}</div>`:''));
}

function proofUploadDialog(action,corrections,formId){
  modal('Add proof',`<p>${esc(action.evidence_requirement)}</p><p>Period ${date(action.period_from)} – ${date(action.period_to)} is inherited from this work.</p>
    <div class="form-grid">${field('Proof title',input('title','','text','required minlength="3" maxlength="500"'))}
    ${field('File',input('file','','file',documentAccept()),documentHint('evidence_mib')+' You can also provide an approved repository reference.')}
    ${guidedField('Source system',input('source_system','','text','required maxlength="250"'),
      'Enter the system or controlled record collection where the original proof was produced.',
      'Use Core Banking for an exception report exported from the core banking system.')}
    ${guidedField('Source record / reference',input('source_record','','text','required maxlength="250"'),
      'Give the identifier that lets the reviewer trace the proof back to its original record.',
      'Enter the reconciliation run reference RECON-JAN-014 or the controlled file reference on the signed checklist.')}
    ${proofClassification()}
    ${guidedField('Retain until',input('retention_end_date','','date',required),
      'Enter the date through which the bank must keep the proof under its retention policy. It must cover the reporting period and today.',
      'If bank policy requires January 2026 proof to be kept through 31 January 2031, enter 31 January 2031.')}</div>
    <details><summary>Existing repository or corrected proof</summary><div class="form-grid">
    ${guidedField('Repository HTTPS reference',input('repository_uri','','url'),
      'Point to the exact original evidence in an approved repository that the reviewer can access.',
      'Link the saved January reconciliation report in the bank’s records repository.')}
    ${guidedField('Source record SHA-256',input('file_hash','','text','pattern="[a-fA-F0-9]{64}"'),
      'Enter the 64-character SHA-256 fingerprint of the exact original file in the repository.',
      'Copy the checksum recorded for the January report’s original PDF from the approved repository.',
      'Required for an external repository.')}
    ${corrections.length?guidedField('Corrects this original proof',select('supersedes_evidence_id',corrections.map(e=>({id:e.id,name:e.code+' · '+e.title}))),
      'Choose the earlier proof this item corrects. The portal preserves both records so reviewers can trace the correction.',
      'Link a corrected January exception report to the earlier upload that omitted one branch.') : ''}
    </div></details>`,formId,'Save proof');
}

function proofFormData(form,action){
  const fields=new FormData(form),file=fields.get('file') as File,v=values(form);
  delete v.file;
  for(const key of ['repository_uri','file_hash','supersedes_evidence_id'])if(!v[key])v[key]=null;
  const body=new FormData();
  body.set('metadata',JSON.stringify({...v,evidence_type_id:action.evidence_type_id,expected_revision:action.edit_revision}));
  if(file?.size)body.set('file',file);
  return body;
}

const proofClassification=()=>guidedField('Classification',referenceSelect('confidentiality_class_id','confidentiality_class','',required),
  'Choose the bank’s information classification for this evidence based on what it contains. Classification affects access to the record.',
  'Use the approved classification for a report that includes customer account details.');
const reason=(label='Reason / review notes',context='Explain what you checked or why this workflow action is needed. Include a relevant source or work reference.',
  example='The January reconciliation covers all 34 entries. Item 218 remains outstanding and is recorded in the exception log.')=>
  guidedField(label,area('reason','','required minlength="10" maxlength="10000"'),context,example);
const cancellableWork=(status)=>['OPEN','IN_PROGRESS','PENDING_VALIDATION'].includes(status);
const details=(d)=>detailFields([
  ['Requirement',esc(d.obligation.statement),true],['What proof is needed?',esc(d.action.evidence_requirement),true],
  ...(d.covered_activities?[['Covered activities and limits',esc(d.covered_activities),true]]:[]),
  ['Exact source edition',workReferenceLink(d,'repository/'+d.source.id+'?version='+d.source.version_id,d.source.title+' · '+d.source.version_number)],
])+`<details class="delivery-metadata"><summary>Responsibilities and retained dates</summary>`+detailFields([
  ['Obligation',workReferenceLink(d,'obligations/'+d.obligation.id,d.obligation.code)],
  ['Work scope',esc(organisationScopeLabel(d.action.owner_unit_id))],['Owner',esc(ref('user',d.action.owner_user_id))],
  ['Type / priority',esc(title(d.action.action_type))+' · '+esc(title(d.action.priority))],
  ['Independent reviewer',esc(ref('user',d.action.reviewer_user_id))],['Escalation authority',esc(ref('user',d.action.escalation_user_id))],
  ['Reporting period',date(d.action.period_from)+' – '+date(d.action.period_to)],['Original target',date(d.action.original_due_date)],
  ['Current internal target',date(d.action.current_due_date)],['Regulatory deadline',d.regulatory_deadline?date(d.regulatory_deadline.due_date):'No approved source-backed date recorded'],
])+`</details>`;

export async function actionsPage(id,query=new URLSearchParams()){
  if(id==='new'&&query.get('obligation')&&!query.get('copy')&&!query.get('historical'))return assignmentWorkspace(query);
  if(id==='new')return assignmentPage(query);
  if(id&&query.get('proof_request'))return contributorPage(id,query.get('proof_request'));
  if(id)return actionDetail(id,query);
  return actionTrackerPage(query);
}

async function assignmentPage(query){
  const historicalId=query.get('historical');
  const historical=historicalId?await api('/historical-compliance/records/'+encodeURIComponent(historicalId)+'/assignment'):null;
  const identifier=historical?.obligation_id||query.get('obligation');
  const unit=historical?.org_unit_id||query.get('department');
  const copyId=historical?null:query.get('copy');
  const copy=copyId?await api('/actions/'+copyId):null;
  if(copy&&!copy.permissions.can_copy_assignment)throw new Error('Your role cannot copy this work assignment.');
  const original=copy?.action;
  const cancel=historical?'obligations/'+identifier+'?tab=historical-compliance':original?'actions/'+original.id:'actions';
  const sameObligation=Boolean(identifier&&original?.obligation_id===identifier);
  const canReplace=original&&cancellableWork(original.record_status);
  const isSuccessor=Boolean(canReplace&&identifier&&original.cutover?.replacement_obligation_id===identifier);
  const split=isSuccessor&&original.cutover.status==='PERIOD_SPLIT'?copy.cutover_split:null;
  const splitReplacement=Boolean(split?.can_assign_replacement);
  const cutoverReplacement=isSuccessor&&(original.cutover.status==='REPLACEMENT_NEEDED'||splitReplacement);
  const pageTitle=historical?'Assign outstanding work':splitReplacement?'Assign post-cutover work':cutoverReplacement?'Create replacement assignment':original?'Copy as new assignment':'Assign work';
  const lineage=historical?note('This work covers the department and reporting period recorded as outstanding in the historical import.'):
    original?note('Original work '+esc(original.code)+'. Review the new scope and dates before assigning.'):'';
  if(historical?.work_id)return heading(pageTitle,'Work already exists for this department and period.')+
    link('actions/'+historical.work_id,'Open existing work','btn');
  if(historical&&!historical.can_assign)return heading(pageTitle,historical.assignment_blocker||'There is no current approved assignment scope for this record.')+
    link(historical.obligation_id?cancel:'obligations/imports?history=1','Back to historical compliance','btn');
  if(isSuccessor&&copy.cutover_replacement)return heading(pageTitle,'A linked replacement already exists.')+
    link('actions/'+copy.cutover_replacement.id,'Open replacement work','btn');
  if(isSuccessor&&copy.cutover_replacement_blocker)return heading(pageTitle,copy.cutover_replacement_blocker)+
    link(cancel,'Back to original assignment','btn');
  if(split&&!splitReplacement)return heading('Assign post-cutover work','Review the period split on the original assignment.')+
    link(cancel,'Back to original assignment','btn');
  if(splitReplacement&&unit&&unit!==original.owner_unit_id)return heading(pageTitle,'Use the original work scope for the post-cutover portion.')+
    link(cancel,'Back to original assignment','btn');
  if(!identifier||!unit){
    const selected=identifier?await api('/actions/assignment-scopes?'+new URLSearchParams({obligation_id:identifier})):null;
    const obls=identifier?[]:await activeObligationOptions(api);
    const availableUnits=selected?.unit_ids||[];
    const units=cutoverReplacement&&(splitReplacement||availableUnits.includes(original.owner_unit_id))
      ? availableUnits.filter(unitId=>unitId===original.owner_unit_id):availableUnits;
    if(!identifier&&!obls.length)return heading(pageTitle,'Work must start from an approved obligation.')+
      panel('No active approved obligations available',note('No Active, approved obligations are available in your authorised scope.')+
        link('obligations','Open obligations','btn')+' '+link(cancel,'Back to work','btn'));
    const changeObligation=link('actions/new'+(copyId?'?'+new URLSearchParams({copy:copyId}):''),'Change obligation','text-link');
    if(identifier&&!units.length)return heading(pageTitle,selected.title)+lineage+
      panel('No assignable work scopes',note('There is no currently applicable department where your role can assign this work.')+
        changeObligation+' '+link(cancel,'Back to work','text-link'));
    const obligation=identifier?input('obligation',identifier,'hidden')+field('Approved obligation',`<p>${esc(selected.title)}</p>`):
      field('Approved obligation',select('obligation',obls.map(o=>({id:o.id,name:o.code+' · '+o.title})),original?.obligation_id||'','name',required));
    const department=identifier?guidedField('Work scope',referenceSelect('department','organisational_unit',
      (sameObligation||cutoverReplacement)&&units.includes(original.owner_unit_id)?original.owner_unit_id:'',required,undefined,{only:units}),
      'Choose the department or sub-department that will carry out this assignment under its approved applicability.',
      'Choose Deposit Operations when it is responsible for the monthly reconciliation.'):'';
    return heading(pageTitle,'Choose the approved obligation and the department or sub-department it applies to.')+lineage+
      panel('Where does this work belong?',`<form id="delivery-choose" class="form-grid">
        ${copyId?input('copy',copyId,'hidden'):''}${obligation}${department}
        <div class="full actions"><button class="btn primary" type="submit">Continue</button>
        ${identifier&&!cutoverReplacement?changeObligation:''}
        ${link(cancel,'Back to work','text-link')}</div></form>`);
  }
  const copied=sameObligation?original:null;
  const reportingPeriod=historical|| (splitReplacement?{period_from:split.later_period.from,period_to:split.later_period.to}:cutoverReplacement?original:copied);
  const fixedPeriod=Boolean(historical||cutoverReplacement);
  const [defaults,[owners,reviewers,escalations],mappings]=await Promise.all([
    api('/actions/assignment-defaults?'+new URLSearchParams({obligation_id:identifier,unit_id:unit,
      ...(reportingPeriod?.period_from?{period_from:inputDate(reportingPeriod.period_from)}:{})})),
    assignmentRoles(identifier,unit,['OWNER','REVIEWER','ESCALATION']),
    api('/action-control-options?'+new URLSearchParams({obligation_id:identifier,department:unit})),
  ]);
  if(defaults.historical_one_time_complete)return heading(pageTitle,'Verified historical compliance covers this one-time requirement.')+
    link('obligations/'+identifier+'?tab=historical-compliance','View historical compliance','btn');
  const sameScope=sameObligation&&original.owner_unit_id===unit;
  const periodStart=inputDate(reportingPeriod?reportingPeriod.period_from:defaults.period_from);
  const periodEnd=inputDate(reportingPeriod?reportingPeriod.period_to:defaults.period_to);
  const due=inputDate(defaults.due_date||copied?.current_due_date);
  const regulatoryDue=inputDate(defaults.regulatory_due_date);
  const sourceRegulatoryDue=inputDate(defaults.source_regulatory_due_date??defaults.regulatory_due_date);
  const {periodError,targetError}=assignmentDateErrors(periodStart,periodEnd,due,regulatoryDue);
  const description=copied?.description??defaults.description;
  const proof=copied?.evidence_requirement??defaults.evidence_requirement;
  const hasCustomInstructions=description!==defaults.description||proof!==defaults.evidence_requirement;
  const selectedChecks=sameScope?copy.controls.map(item=>item.mapping.id):[];
  const legacyScopeNote=sameScope?original.control_scope_reason:'';
  state.view.deliveryAssignment={id:identifier,unit,originalId:canReplace?original.id:null,defaults,historicalId};
  const actions=link('obligations/'+identifier,'View approved requirement','btn')+
    (original&&!cutoverReplacement?link('actions/new?'+new URLSearchParams({copy:copyId}),'Change obligation or department','btn'):'');
  return heading(pageTitle,defaults.title+' · '+organisationScopeLabel(unit),actions)+lineage+
    panel('Work and responsibility',`<form id="delivery-assign" class="form-grid">
      ${cutoverReplacement?input('copy_purpose','replace','hidden')+`<div class="full">${note(splitReplacement?'This assignment covers the post-cutover dates recorded by Compliance. The original assignment retains the split review and its proof.':'This assignment uses the replacement obligation’s instructions and links back to the original work. Once assigned, use Request cancellation if the original is obsolete.')}</div>`:canReplace?`<fieldset class="full delivery-copy-purpose" aria-describedby="copy-purpose-help">
        <legend>Purpose of this copy</legend>
        <label><input type="radio" name="copy_purpose" value="additional" checked> Create additional work and keep the original</label>
        <label><input type="radio" name="copy_purpose" value="replace"> Replace an assignment created in error</label>
        <p class="muted" id="copy-purpose-help">For a replacement, request cancellation from the new assignment. The named approver receives the original in My decisions.</p>
      </fieldset>`:''}
      <section class="full delivery-assignment-context" aria-labelledby="delivery-inherited">
        <h3 id="delivery-inherited">From the approved obligation</h3>
        <dl class="form-grid">
          <div><dt>What needs to be done</dt><dd>${esc(defaults.description)}</dd></div>
          <div><dt>Proof needed</dt><dd>${esc(defaults.evidence_requirement)}</dd></div>
          ${defaults.covered_activities?`<div><dt>Covered activities and limits</dt><dd>${esc(defaults.covered_activities)}</dd></div>`:''}
        </dl>
        <details ${hasCustomInstructions?'open':''}>
          <summary>Adjust instructions for this assignment</summary>
          <div class="form-grid">
            ${assignmentField('Work instructions',area('description',description,workDescriptionAttributes))}
            ${assignmentField('Proof instructions',area('evidence_requirement',proof,'required minlength="10" maxlength="10000"'))}
          </div>
        </details>
      </section>
      ${assignmentPeople(identifier,unit,owners,reviewers,{owner_user_id:copied?.owner_user_id||defaults.work_owner_user_id||'',reviewer_user_id:copied?.reviewer_user_id||defaults.compliance_reviewer_user_id})}
      ${assignmentField('Escalate to',select('escalation_user_id',escalations,copied?.escalation_user_id||'','full_name',required+' '+referenceAssignee('ESCALATION','',false,unit,identifier)))}
      ${assignmentField('Type of work',fixedSelect('action_type',['IMPLEMENTATION','PERIODIC_REVIEW','CORRECTIVE','FOLLOW_UP'],original?.action_type||'IMPLEMENTATION',required))}
      ${assignmentField('Priority',fixedSelect('priority',['CRITICAL','HIGH','MEDIUM','LOW'],copied?.priority||defaults.priority,required))}
      ${assignmentField('Evidence type',referenceSelect('evidence_type_id','evidence_type',copied?.evidence_type_id||'',required))}
      <fieldset class="full delivery-dates" data-source-regulatory-due="${esc(sourceRegulatoryDue)}"
        data-expired-period-cutoff="${esc(inputDate(defaults.expired_period_cutoff))}"
        data-task-due="${esc(inputDate(defaults.task_due_date))}" data-copied-target="${esc(inputDate(copied?.current_due_date))}">
        <legend>Reporting period and target</legend>
        <div class="form-grid">
          ${assignmentField('Period starts',input('period_from',periodStart,'date',fixedPeriod?'readonly':required))}
          ${assignmentDateField('Period ends','period_to',periodEnd,periodStart,regulatoryDue,periodError,'delivery',false,fixedPeriod)}
          ${assignmentDateField('Internal target date','due_date',due,periodEnd,regulatoryDue,targetError)}
        </div>
        ${!reportingPeriod&&defaults.historical_period_suggestion?'<p class="muted">Suggested from the first uncovered period in this department’s compliance history. You can edit either date.</p>':
          !reportingPeriod&&periodStart&&periodEnd?'<p class="muted">The obligation’s frequency suggests this period. You can edit either date.</p>':''}
        <p class="muted">The internal target can be the same day as the period end or later.</p>
        ${defaults.task_due_date?`<p class="muted">Obligation due date <strong>${date(defaults.task_due_date)}</strong></p>`:''}
        <p class="muted" data-assignment-deadline ${regulatoryDue?'':'hidden'}>Approved regulatory deadline <strong>${date(sourceRegulatoryDue)}</strong></p>
      </fieldset>
      ${assignmentChecks(mappings,selectedChecks)}
      ${legacyScopeNote?field('Notes for the reviewer (optional)',area('control_scope_reason',legacyScopeNote,'maxlength="10000"'),'Copied from the original assignment.','full'):''}
      ${assignmentValidationNotice(defaults.testing_or_certification_required)}
      ${customFieldGroup('action')}
      <div class="full actions"><button type="submit" class="btn primary">Assign and notify owner</button>${link(cancel,'Cancel','text-link')}</div>
    </form>`);
}

function replacementHandoff(original){
  if(!original)return '';
  const active=cancellableWork(original.record_status);
  const request=original.cancellation_request;
  const details=request?.required_role?`The request is in the ${approvalRoleLabel(request.required_role)} role queue. The original stays open until cancellation is approved.`:
    request?`The request is in ${request.approver_name}’s My decisions. The original stays open until cancellation is approved.`:
    active?'Request cancellation to send the original assignment and your reason to an independent approver.':
    'The original assignment is '+title(original.record_status).toLowerCase()+'. Its history is available on the original record.';
  const actions=(original.can_request_cancellation?button('delivery-request-cancellation','Request cancellation','data-replacement="true"','primary'):'')+
    link('actions/'+original.id,'Open original assignment','btn small');
  return panel(request?'Cancellation awaiting approval':active?'Cancellation needed for the original':'Original assignment',
    `<p class="delivery-work-reference">${esc(original.code)} ${badge(original.record_status)}</p><p>${esc(details)}</p><div class="actions">${actions}</div>`);
}

function cancellationPanel(request){
  if(!request)return '';
  const review=request.stage==='COMPLIANCE_REVIEW';
  const decisions=request.can_decide?workflowActionGroup(
    (review?workflowButton('delivery-review-cancellation','Send for final approval','REVIEW','data-choice="REVIEW"'):
      workflowButton('delivery-review-cancellation','Approve cancellation','APPROVE','data-choice="APPROVE"'))+
    workflowButton('delivery-review-cancellation','Reject request','REJECT','data-choice="REJECT"')):'';
  return panel(request.can_decide?(review?'Review cancellation request':'Decide cancellation request'):
    review?'Cancellation awaiting Compliance review':'Cancellation awaiting approval',
    `<p>${review?'Reviewer':'Approver'} <strong>${esc(request.approver_name)}</strong></p><p>Reason for cancellation</p>
    <p class="delivery-outcome">${esc(request.reason)}</p>${decisions}`);
}

const periodText=(period)=>`${date(period.from)} – ${date(period.to)}`;

function cutoverPanel(detail) {
  const {action,permissions,cutover_split:split,cutover_replacement:linked,cutover_replacement_blocker:blocker}=detail;
  const change = action.cutover;
  if(split){
    const review=split.review;
    const decision=review?`<p><strong>Reviewed by ${esc(review.reviewer_name)}</strong> · ${dateTime(review.reviewed_at)}</p>`+
      detailFields([['Earlier period basis',esc(review.earlier_basis)],['Post-cutover basis',esc(review.later_basis)],
        ['Post-cutover assignment',review.replacement_required?'Required':'No additional assignment required']]):
      '<p>Compliance reviews what was required during each period before new work is assigned.</p>';
    const actions=(split.can_review?button('delivery-split-review','Record split review','','primary'):
      split.can_revise_review?button('delivery-split-review','Revise split review','data-revise="true"','btn'):'')+
      (split.replacement?link('actions/'+split.replacement.id,'Open post-cutover work '+split.replacement.code,'btn'):
        split.can_assign_replacement&&change?.replacement_obligation_id
          ?link('actions/new?'+new URLSearchParams({copy:action.id,obligation:change.replacement_obligation_id}),'Assign post-cutover work','btn primary'):'');
    return panel(change?'Review period split':'Period split review',
      detailFields([['Before the clause change',periodText(split.earlier_period)],['From the clause change',periodText(split.later_period)]])+
      decision+(split.assignment_blocker?note(esc(split.assignment_blocker),'warn'):'')+
      `<div class="actions">${actions}${link(periodSplitHelpPath,'See the period split example','text-link')}</div>`,
      {cls:'delivery-cutover',explanation:periodSplitInfo});
  }
  const label = workCutoverLabel(change);
  if (!label) return linked?panel('Replacement work',
    link('actions/'+linked.id,'Open replacement work '+linked.code,'btn'),{cls:'delivery-cutover'}):'';
  const guidance = {
    PRE_CUTOVER: 'Continue the original assignment if the transition terms still require this period. The Compliance reviewer confirms the basis when completing it. If the period was waived, request cancellation and record the reason.',
    REPLACEMENT_NEEDED: 'Assign this period under the replacement obligation. If the original assignment is obsolete, request its cancellation after creating the replacement.',
    PERIOD_SPLIT: 'Ask Compliance to confirm what was required before the change and what needs a new assignment from the effective date. Keep the original assignment and its proof for review.',
  }[change.status];
  const replacement = linked?link('actions/'+linked.id,'Open replacement work '+linked.code,'btn'):
    !blocker&&change.status === 'REPLACEMENT_NEEDED' && change.replacement_obligation_id && permissions.can_copy_assignment
    ? link('actions/new?' + new URLSearchParams({copy: action.id, obligation: change.replacement_obligation_id}), 'Create replacement assignment', 'btn primary') : '';
  return panel(label, (change.effective_from ? `<p>Clause change effective <strong>${esc(date(change.effective_from))}</strong></p>` : '') +
    `<p>${esc(linked?'Linked replacement work has been assigned. Review whether the original should be cancelled.':guidance)}</p>`+
    (blocker?note(esc(blocker),'warn'):'')+(replacement ? `<div class="actions">${replacement}</div>` : ''),
    {cls:'delivery-cutover',explanation:change.status==='PERIOD_SPLIT'?periodSplitInfo:''});
}

function earlyReviewPanel(detail){
  const review=detail.early_review?.pending;
  if(!review)return '';
  const links=review.proof.map(item=>{
    const evidence=detail.evidence.find(e=>e.id===item.evidence_id);
    return `<li>${esc(item.code)} · ${esc(item.title)}${evidence?' '+link('evidence/'+item.evidence_id,'Open proof','text-link'):''}</li>`;
  }).join('');
  const controls=review.can_decide?workflowActionGroup(
    workflowButton('delivery-early-review-decide','Mark early review complete','REVIEW','data-choice="REVIEWED"')+
    workflowButton('delivery-early-review-decide','Flag changes','RETURN','data-choice="CHANGES_REQUESTED"')):'';
  return `<div id="delivery-early-review" tabindex="-1">${panel('Early review',
    `<p>Proof submitted through <strong>${esc(date(review.covered_through))}</strong></p>
    <div class="delivery-outcome">${esc(review.notes)}</div><h3>Proof in the early snapshot</h3><ul>${links}</ul>${controls}`)}</div>`;
}

function earlyReviewHistory(history){
  if(!history?.length)return '';
  const labels={OPEN:'Awaiting review',APPROVED:'Reviewed',RETURNED:'Changes requested',WITHDRAWN:'Closed with the assignment or final submission'};
  return panel('Early review history',table(['Proof submitted through','Review status','Reviewer notes'],
    history.map(review=>[date(review.covered_through),esc(labels[review.record_status]||title(review.record_status)),esc(review.comments||'—')])));
}

function finalReviewChanges(changes){
  if(!changes)return '';
  const proofList=(label,items)=>items.length?`<p><strong>${label}</strong></p><ul>${items.map(item=>
    `<li>${esc(item.code)} · ${esc(item.title)}</li>`).join('')}</ul>`:'';
  const baseline=changes.record_status==='APPROVED'?'Reviewed through':'Early snapshot through';
  return panel('Changes since early review',`<p>${baseline} <strong>${esc(date(changes.covered_through))}</strong></p>
    ${changes.record_status==='WITHDRAWN'?'<p>The early snapshot was still awaiting a decision when the final submission was recorded.</p>':''}
    ${changes.comments&&changes.record_status!=='WITHDRAWN'?`<p>Early reviewer notes</p><p class="delivery-outcome">${esc(changes.comments)}</p>`:''}
    ${changes.previous_notes===null?'<p>The outcome wording is unchanged.</p>':`<details><summary>See the earlier outcome</summary><div class="delivery-outcome">${esc(changes.previous_notes)}</div></details>`}
    ${proofList('Added proof',changes.added_proof)}${proofList('Removed or replaced proof',changes.removed_proof)}${proofList('Unchanged proof',changes.unchanged_proof)}`);
}

function periodReviewActions(detail) {
  const readiness = detail.completion_readiness;
  const canComplete = detail.permissions.can_complete !== false && readiness?.ready === true;
  const rejectedProof = readiness?.proof_rejected === true;
  const blockers = readiness?.blockers?.length ? readiness.blockers.map(blocker => blocker.message)
    : ['Completion readiness is unavailable. Refresh the review before completing this period.'];
  const complete = workflowButton('delivery-decide','Complete this period','COMPLETE',
    'data-choice="COMPLETE"' + (canComplete ? '' : ' disabled aria-describedby="delivery-completion-blockers"'));
  const returnWork = workflowButton('delivery-decide','Return for correction',rejectedProof ? 'RETURN_PRIMARY' : 'RETURN','data-choice="RETURN"');
  return (canComplete ? '' : `<div id="delivery-completion-blockers" class="delivery-completion-blockers">
    <p><strong>Before you can complete this period</strong></p>
    <ul>${blockers.map(message => `<li>${esc(message)}</li>`).join('')}</ul>
  </div>`) + workflowActionGroup(rejectedProof ? returnWork + complete : complete + returnWork);
}

async function actionDetail(identifier,query=new URLSearchParams()){
  const back=trackerBack(query);
  const d=await api('/actions/'+identifier);state.view.delivery=d;
  const a=d.action,p=d.permissions,pending=a.record_status==='PENDING_VALIDATION';
  const requiresCutoverDecision=['REPLACEMENT_NEEDED','PERIOD_SPLIT'].includes(a.cutover?.status);
  const phase=deliveryPhase({...a,cancellation_pending:Boolean(d.cancellation_request),
    early_review_pending:d.early_review?.history.some(review=>review.record_status==='OPEN')});
  const editable=a.record_status==='IN_PROGRESS'&&phase.key!=='CANCELLATION_PENDING'&&!requiresCutoverDecision;
  const latest=d.submissions.at(-1),proof=latest?JSON.parse(latest.evidence_snapshot):[];
  const evidence=d.evidence.map(e=>{
    const item=proof.find(x=>x.link_id===e.link_id),decision=item&&d.evidence_decisions.find(x=>x.submission_id===latest.id&&x.evidence_link_id===item.link_id);
    const decisionLabel=decision?.decision==='ACCEPT'?'Accepted':decision?.decision==='REJECT'?'Rejected':'Awaiting review';
    const access=e.document_id?`<a href="/api/evidence/${esc(e.id)}/file" class="text-link">Download original</a>`:e.repository_uri?`<a href="${esc(e.repository_uri)}" target="_blank" rel="noopener noreferrer" class="text-link">Open repository reference</a>`:'';
    return [link('evidence/'+e.id,e.code)+`<strong>${esc(e.title)}</strong><small>${esc(e.source_system)} · ${esc(e.source_record)}</small>`,badge(e.evidence_status)+(item?`<small>This submission · ${decisionLabel}</small>`:''),date(e.period_from)+' – '+date(e.period_to)+`<small>Retain to ${date(e.retention_end_date)}</small>`,`<code class="delivery-hash">${esc(e.file_hash)}</code>`,access+(p.can_review&&pending&&item&&!decision?workflowButton('delivery-evidence-review','Review proof','OPEN',`data-id="${esc(item.link_id)}"`):'')];
  });
  // The server rechecks the named stage and current role on every decision.
  const assignedExtensions = new Set(state.work.filter(task=>task.workflow_kind==='ACTION_EXTENSION').map(task=>task.extension_id));
  const selectedExtension=d.extensions.find(e=>e.id===query.get('extension'));
  const extensionRows=selectedExtension?[selectedExtension,...d.extensions.filter(e=>e.id!==selectedExtension.id)]:d.extensions;
  const hasOpenExtension=extensionRows.some(request=>['DRAFT','IN_REVIEW','REVIEWED'].includes(request.approval_status));
  const extensions=extensionRows.map(e=>{
    const named=assignedExtensions.has(e.id);
    return [date(e.previous_due_date)+' → '+date(e.revised_due_date),esc(e.reason),badge(e.approval_status),dateTime(e.applied_at),named?workflowButton('delivery-extension-review','Review request','OPEN',`data-id="${esc(e.id)}" data-stage="${esc(e.approval_status)}"`):''];
  });
  const extensionPanel=panel('Deadline extension requests',table(['Target change','Reason','Decision','Applied','Next step'],extensions));
  const controlPanel=d.controls?.length?relatedControls(d,editable):'';
  const showAssignedDecisions = d.extensions.some(e=>assignedExtensions.has(e.id)) ||
    (p.can_review && d.validations.some(v=>v.decision==='PENDING'));
  const validation=d.validations.map(v=>[esc(v.reference)+`<small>${esc(v.procedure_text)}</small>`,badge(v.result),badge(v.decision),`<a class="text-link" href="/api/documents/${esc(v.document_id)}">Read result</a>`+(p.can_review&&v.decision==='PENDING'?workflowButton('delivery-validation-review','Review result','OPEN',`data-id="${esc(v.id)}"`):'')]);
  const needsWorkReview=p.can_review&&pending&&!requiresCutoverDecision;
  const workReview=needsWorkReview?panel('Review and decide',
    `<p>Check the submitted outcome and every proof item, then record a decision with reasons.</p><div class="delivery-outcome">${esc(latest?.result_notes)}</div>`+
    periodReviewActions(d),{cls:'delivery-work-review'}):'';
  const assignmentActions=(p.can_reassign_work?button('delivery-reassign-work','Reassign work','','primary'):'')+
    (p.can_edit_assignment?button('delivery-edit-assignment','Edit assignment','',p.can_reassign_work?'btn':'primary','edit'):'')+
    (p.can_copy_assignment?link('actions/new?'+new URLSearchParams({copy:a.id}),'Copy as new assignment','btn'):'')+
    (p.can_work&&cancellableWork(a.record_status)&&!d.cancellation_request&&!hasOpenExtension?button('delivery-extension',extensionAction,'','btn'):'')+
    (p.can_request_cancellation?button('delivery-request-cancellation',d.replaces_assignment?'Request cancellation of this assignment':'Request cancellation','','btn'):'')+
    (p.can_cancel&&cancellableWork(a.record_status)?workflowButton('delivery-decide','Cancel assignment with reason','CANCEL','data-choice="CANCEL"'):'');
  const taskView=p.can_work||needsWorkReview;
  const cancellationDecision=query.has('cancellation');
  const backLink=cancellationDecision||query.has('early_review')||assignedExtensions.has(selectedExtension?.id)?link('approvals','Back to My decisions','btn'):
    link(back||(taskView?'tasks':'actions'),back||!taskView?'Back to tracker':'Back to My tasks','btn');
  const draft=state.view.deliveryOutcomeDraft;
  const notes=draft?.workId===identifier&&draft.userId===state.identity?.user.id?draft.notes:a.result_notes||'';
  const outcome=p.can_work&&editable&&d.submission_readiness?outcomeEditor(a,d.submission_readiness,notes):
    !needsWorkReview&&a.result_notes?panel('Recorded outcome',`<div class="delivery-outcome">${esc(a.result_notes)}</div>`):'';
  const proofPanel=panel('Supporting evidence',evidence.length?table(
    ['Evidence / source','Review status','Period / retention','SHA-256','Next step'],evidence,{caption:'Retained action evidence'}):
    '<p class="muted">No supporting evidence is visible in this view.</p>');
  const recordedChanges=recordActivity(d.audit, {
    pageKey:'work-record-activity',
    fields: {
      owner_user_id: activityReference('Named owner','user'),
      reviewer_user_id: activityReference('Independent Compliance reviewer','user'),
      owner_unit_id: activityReference('Department','organisational_unit'),
      escalation_user_id: activityReference('Escalate to','user'),
      period_from: activityDate('Period starts'), period_to: activityDate('Period ends'),
      current_due_date: activityDate('Internal target date'), original_due_date: activityDate('Original internal target date'),
      record_status: activityStatus('Work status'), action_type: activityStatus('Type of work'), priority: activityStatus('Priority'),
      evidence_type_id: activityReference('Evidence type','evidence_type'), description:['Work instructions'],
      evidence_requirement:['Proof instructions'],
    },
    label: event => ({
      ASSIGNED:'Work assigned', STARTED:'Work started', DRAFT_SAVED:'Progress saved',
      WORK_REASSIGNED:'Work reassigned', WORK_REVIEWER_REASSIGNED:'Independent reviewer reassigned',
      ASSIGNMENT_UPDATED:'Assignment updated', DUE_DATE_CHANGED:'Internal target date changed',
      SUBMITTED:'Submitted for independent review', COMPLETE:'Work completed', CANCEL:'Assignment cancelled',
      PRE_CUTOVER_REQUIREMENT_CONFIRMED:'Earlier period requirement confirmed',
      EXTENSION_REQUESTED:'Internal target date change requested', EARLY_REVIEW_SUBMITTED:'Sent for early review',
      EVIDENCE_SUBMITTED:'Proof uploaded', EVIDENCE_LINKED:'Existing proof linked',
    })[event.action] || activityLabel(event),
  });
  const headingText=a.record_status==='COMPLETED'?'This period is complete':needsWorkReview?'Review assigned work':p.can_work?'Your assigned work':'Work assignment';
  return `<div class="delivery-workspace">${heading(headingText,a.description,backLink)}
    <div class="delivery-status"><span class="delivery-work-reference">Work reference ${esc(a.code)}</span>
    <span>Period ${date(a.period_from)} – ${date(a.period_to)}</span><span>Internal target ${date(a.current_due_date)}</span>
    ${assignmentActions||p.can_administer_workflow?`<div class="actions delivery-assignment-actions">${assignmentActions}${p.can_administer_workflow?link('workflow-administration?'+new URLSearchParams({kind:'work',reference:a.code}),'Workflow Administration','btn small'):''}</div>`:''}</div>`+
    replacementHandoff(d.replaces_assignment)+cancellationPanel(d.cancellation_request)+cutoverPanel(d)+workProgress(d,phase,latest,proof)+proofRequestPanel(d)+earlyReviewPanel(d)+
    (selectedExtension?extensionPanel:'')+
    (needsWorkReview?`<div id="delivery-review" tabindex="-1">${finalReviewChanges(d.early_review?.final_changes)}${workReview}</div>`:'')+
    `${workContext(d)}${customDetails(a.custom_answers)}<div class="delivery-columns"><div>
    ${outcome?`<div id="delivery-outcome-editor" tabindex="-1">${outcome}</div>`:''}
    ${controlPanel?`<div id="delivery-linked-checks" tabindex="-1">${controlPanel}</div>`:''}
    <div id="delivery-evidence" tabindex="-1">${proofPanel}</div>${earlyReviewHistory(d.early_review?.history)}
    </div><aside>${panel('Requirement and dates',details(d))}</aside></div>`+
    `<details class="delivery-records" ${showAssignedDecisions?'open':''}><summary>${selectedExtension?'Retained validation and history':'Deadline extensions, retained validation and history'}</summary>${selectedExtension?'':extensionPanel}<div id="delivery-validation-results" tabindex="-1">${panel('Testing and certification results',note(a.retained_validation_required_flag?'A PASS result recorded by an independent person and accepted by the named reviewer is required before completion.':'Use this area when a retained bank testing or certification process supplies a result.')+table(['Reference / procedure','Result','Review','Original'],validation)+(p.can_validate&&phase.key!=='CANCELLATION_PENDING'&&['OPEN','IN_PROGRESS','PENDING_VALIDATION'].includes(a.record_status)?button('delivery-validation','Record retained result','','small'):''))}</div>${panel('Submissions',table(['Submission','Outcome','Submitted by','Date'],d.submissions.map(s=>[esc(s.submission_number),esc(s.result_notes),esc(ref('user',s.submitted_by)),dateTime(s.submitted_at)])))}${panel('Recorded changes',recordedChanges)}</details></div>`;
}

export async function libraryPage(){
  const items=[['actions','Compliance work tracker','Follow a requirement through outcome, proof and independent review.'],['obligations','Obligations','Approved requirements, applicability, owners and retained revisions.'],['repository','Regulatory sources','Original documents, exact editions and independent approval.'],['notification-families','Source families and regulatory dates','Amendments, supersession and source-backed date governance.'],['clauses','Clauses / Para','Source wording, interpretation, validation and references.'],['clause-relationships','Clause relationships','Governed links between exact source clauses.'],['controls','Checks and procedures','Approved checks, their owners and review dates.'],['evidence','Evidence library','Review the evidence you can access and open its linked work.'],['migration','Import existing records','Preview, independent review, lineage and reconciliation.'],['applications','Retained applications','Bank processes and applications retained outside this release.']];
  const symbols={actions:'checkSquare',obligations:'layers',repository:'book','notification-families':'org',clauses:'file',
    'clause-relationships':'link',controls:'shield',evidence:'folder',migration:'upload',applications:'external'};
  return heading('Compliance library','Find the governed records behind your work.')+
    dashboardTiles('Library destinations',items.filter(([key])=>canNavigate(key)).map(([key,title,description])=>({
      title, description, explanation:description, href:key, symbol:symbols[key],
    })));
}


export function deliveryHandlers({render}){
  const d=()=>state.view.delivery;
  const workspace=assignmentWorkspaceHandlers(render);
  document.addEventListener('input',({target})=>{
    if(target instanceof HTMLTextAreaElement&&target.form?.id==='delivery-result')syncOutcomeActions(target.form,d().submission_readiness);
    if(target instanceof HTMLInputElement&&target.name==='full_period_confirmed'&&target.form?.id==='delivery-result')syncOutcomeActions(target.form,d().submission_readiness);
    if(target instanceof HTMLInputElement&&target.type==='date'&&target.form&&
      (target.form.matches('[data-department-assignment]')||
        ['delivery-assign','delivery-edit-assignment-form'].includes(target.form.id))){
      if(target.name==='due_date')target.dataset.targetEdited='1';
      checkAssignmentDates(target.form);
    }
  });
  const mutate=async(path,body,method='POST')=>{
    const workId=d()?.action.id;
    const notes=document.querySelector<HTMLTextAreaElement>('#delivery-result textarea[name=notes]');
    const draft=notes&&!path.endsWith('/result')?{workId,userId:state.identity?.user.id,notes:notes.value}:null;
    await api(path,method,body);
    if(draft)state.view.deliveryOutcomeDraft=draft;
    try{
      await render();
    }finally{
      if(draft&&state.view.deliveryOutcomeDraft===draft)delete state.view.deliveryOutcomeDraft;
    }
    close();message('Saved. The record and history have been updated.');
  };
  const mutateContributorProof=async(step,body)=>{
    const path='/work-proof-requests/'+encodeURIComponent(state.view.deliveryProof.id);
    const current=await api(path);
    if(!current.can_upload)throw new Error('This request no longer accepts proof. Open the request again to see its current status.');
    await mutate(path+'/'+step,body(current.action));
  };
  return {actions:{
    ...workspace.actions,
    'delivery-early-review-request':(_data,trigger)=>{
      const {action,submission_readiness:readiness}=d();
      const early=readiness?.early_review;
      const notes=document.querySelector<HTMLTextAreaElement>('#delivery-result textarea[name=notes]')?.value;
      if(!early||early.blockers.length||outcomeIssue(notes||'',readiness))return;
      modal('Send for early review',`<p>Work reference ${esc(action.code)}</p>`+
        input('action_id',action.id,'hidden')+input('expected_revision',action.edit_revision,'hidden')+
        input('notes',notes,'hidden')+
        guidedField('Proof covers through',input('covered_through',early.maximum_through,'date',
          `required min="${esc(early.period_from)}" max="${esc(early.maximum_through)}"`),
          'For early review, enter the last day supported by the current proof. The final submission still covers the full reporting period.',
          'For a January assignment with proof through the 15th, choose 15 January and attach the remaining proof before final review.',
          'Choose the last date covered by the attached proof.')+
        note('The reviewer receives a snapshot of your outcome and proof. You can keep recording work for the period.'),
        'delivery-early-review-form','Send for early review','',trigger);
    },
    'delivery-early-review-decide':({choice},trigger)=>{
      const {action,early_review}=d();
      const review=early_review?.pending;
      if(!review?.can_decide)return;
      modal(choice==='REVIEWED'?'Mark early review complete':'Flag changes for early review',
        `<p>Proof submitted through ${esc(date(review.covered_through))}</p>`+
        input('action_id',action.id,'hidden')+input('review_id',review.id,'hidden')+input('decision',choice,'hidden')+reason(),
        'delivery-early-decision-form',workflowSubmit('Record early review',choice==='REVIEWED'?'REVIEW':'RETURN'),'',trigger);
    },
    'delivery-control-result':({mapping})=>{
      state.view.controlResultMapping=mapping;
      modal('Record this check’s period result',field('Performance date',input('performed_date','','date',required))+
        guidedField('Result',fixedSelect('result',['EFFECTIVE','EXCEPTION','FAILED'],'EFFECTIVE',required),
          'Record the result of running this check for the assigned period. It will be reviewed against the submitted proof.',
          'Choose Exception if the reconciliation identified an unmatched item, and record it in the findings.')+
        field('Exceptions found',input('exception_count','0','number','required min="0" step="1"'))+
        guidedField('What was checked and what did you find?',area('comments','','required minlength="10" maxlength="10000"'),
          'State the procedure run, the items covered and the exceptions found. Link the result to the proof for this period.',
          'Compared 34 entries to the ledger. Item 218 was unmatched and appears in the attached exception report.')+
        note('The independent reviewer checks this result against the submitted proof. Failed or exception results remain retained.'),
        'delivery-control-result-form','Save result');
    },
    'delivery-control-review':({id,choice},trigger)=>{state.view.controlResultDecision={id,choice};modal('Review this check result',reason()+note('Accept the submitted proof before accepting a result. Confirm the exact check, period, procedure and exceptions.'),'delivery-control-review-form',workflowSubmit('Record decision',choice),'',trigger);},
    'delivery-split-review':({revise},trigger)=>{
      const {action,cutover_split:split}=d();
      if(!(revise?split?.can_revise_review:split?.can_review))return;
      const previous=revise?split.review:null;
      modal(revise?'Revise split review':'Record split review',
        input('expected_revision',action.edit_revision,'hidden')+(revise?input('revise','true','hidden'):'')+
        field('Earlier period basis',area('earlier_basis',previous?.earlier_basis||'','required minlength="10" maxlength="10000"'),
          `${periodText(split.earlier_period)}. Explain what the earlier clause still requires or cite the waiver.`,
          '',dashboardInfo(periodSplitTitle,periodSplitInfo))+
        field('Post-cutover basis',area('later_basis',previous?.later_basis||'','required minlength="10" maxlength="10000"'),
          `${periodText(split.later_period)}. Explain what the replacement clause requires during these dates.`)+
        `<fieldset class="delivery-copy-purpose"><legend>Does the post-cutover period need a new assignment?</legend>
          <label><input type="radio" name="replacement_required" value="yes" required ${previous?.replacement_required===true?'checked':''}> Yes, assign post-cutover work</label>
          <label><input type="radio" name="replacement_required" value="no" required ${previous?.replacement_required===false?'checked':''}> No additional assignment required</label>
        </fieldset>`+
        note('The original dates and proof stay on this assignment. A new assignment uses the dates from the clause change onward.'),
        'delivery-split-review-form','Save split review','',trigger);
    },
    'delivery-request-cancellation':async({replacement},trigger)=>{
      const original=replacement?d().replaces_assignment:d().action;
      const replaced=replacement||original.cutover?.status==='REPLACEMENT_NEEDED';
      const split=original.cutover?.status==='PERIOD_SPLIT';
      const cancellationHelp=replaced
        ?'Explain why the original assignment is obsolete and include the replacement work reference.'
        :split?'Refer to the split review. Explain how earlier work was handled and where any replacement work is recorded.'
        :original.cutover?'If the period was waived, cite the repeal or transition wording and explain what was waived.':'';
      const cancellationExample=split?'Compliance reviewed 1–15 January on this assignment. Replacement ACT-2026-000123 covers 16–31 January.'
        :replaced?'Replacement ACT-2026-000123 covers the same period under the approved clause revision.'
        :original.cutover?'The approved transition terms waive the 1–15 January reconciliation. The source reference is recorded in the review.'
        :'The January assignment duplicates ACT-2026-000123, which covers the same department, period and work.';
      const route=approvalRoute('ACTION_CANCELLATION');
      const approvers=route ? [] : await api('/actions/'+original.id+'/cancellation-approvers');
      if(!trigger.isConnected)return;
      if(!route&&!approvers.length){message('No independent approver is available for this assignment.','error');return;}
      const final=route ? input('approval_template_version_id',route.id,'hidden')+
        note(`Template version ${esc(route.version)} · ${route.review_required?'Compliance review → ':''}${esc(approvalRoleLabel(route.final_role))} role queue`) :
        field('Independent approver',select('approver_id',approvers,'','full_name',required));
      modal('Request cancellation',`<p>Work reference ${esc(original.code)}</p>`+
        input('action_id',original.id,'hidden')+input('expected_revision',original.edit_revision,'hidden')+
        final+
        guidedField('Reason for cancellation',area('reason','','required minlength="10" maxlength="10000"'),
          'Explain why the assignment should close by cancellation and point the approver to the supporting record.',
          cancellationExample,cancellationHelp)+
        note(route?'The request opens in My decisions. The assignment stays open until cancellation is approved.':
          'The approver receives this request in My decisions. The assignment stays open until cancellation is approved.'),
        'delivery-cancellation-form','Send cancellation request','',trigger);
    },
    'delivery-review-cancellation':({choice},trigger)=>{
      const request=d().cancellation_request;
      state.view.deliveryDecision={kind:'cancellation',id:request.id,choice};
      modal(choice==='REVIEW'?'Send cancellation for final approval':choice==='APPROVE'?'Approve cancellation':'Reject cancellation request',
        `<p>Work reference ${esc(d().action.code)}</p>`+
        (request.approval_template_version_id?input('task_id',request.task_id,'hidden'):'')+reason(),
        'delivery-decision-form',workflowSubmit('Record decision',choice),'',trigger);
    },
    'delivery-jump':({target})=>{
      const section=document.getElementById(target);
      if(!section)return;
      const disclosure=section.closest('details');
      if(disclosure)disclosure.open=true;
      section.focus({preventScroll:true});
      section.scrollIntoView({block:'start'});
    },
    'delivery-reassign-work':async(_data,trigger)=>{
      const a=d().action;
      const owners=await api('/actions/'+a.id+'/reassignment-candidates');
      if(!trigger.isConnected)return;
      const context=detailFields([
        ['Work reference',esc(a.code)],['Current owner',esc(ref('user',a.owner_user_id))],
        ['Internal target',date(a.current_due_date)],['Independent reviewer',esc(ref('user',a.reviewer_user_id))],
      ]);
      if(!owners.length){
        modal('Reassign work',context+note('No other eligible work owner is available in this department or its sub-departments.','warn'),undefined,undefined,'',trigger);
        return;
      }
      modal('Reassign work',context+input('action_id',a.id,'hidden')+input('expected_revision',a.edit_revision,'hidden')+
        field('New owner',select('owner_user_id',owners,'','option_label',required))+
        guidedField('Reason for reassignment',area('reason','','required minlength="10" maxlength="10000"'),
          'Record why responsibility is moving and what the successor needs to pick up.',
          'The original owner transferred departments. The new owner will finish the January exception review using the retained report.')+
        note('The new owner will be notified and can continue with the saved outcome, proof and check results.'),
        'delivery-reassign-work-form','Reassign work','',trigger);
    },
    'delivery-edit-assignment':async(_data,trigger)=>{
      const {action:a,permissions}=d();
      const locked=permissions.can_edit_reporting_period===false;
      const [owners,reviewers]=await assignmentRoles(a.obligation_id,a.owner_unit_id,['OWNER','REVIEWER']);
      if(!trigger.isConnected)return;
      modal('Edit assignment',input('expected_revision',a.edit_revision,'hidden')+
        `<div class="form-grid">
          ${field('What needs to be done?',area('description',a.description,workDescriptionAttributes),'','full')}
          ${assignmentPeople(a.obligation_id,a.owner_unit_id,owners,reviewers,a)}
          ${assignmentField('Priority',fixedSelect('priority',['CRITICAL','HIGH','MEDIUM','LOW'],a.priority,required))}
          <fieldset class="full delivery-dates" data-current-target="${esc(inputDate(a.current_due_date))}">
            <legend>Reporting period</legend>
            <div class="form-grid">
              ${assignmentField('Period starts',input('period_from',inputDate(a.period_from),'date',locked?'readonly':required))}
              ${assignmentDateField('Period ends','period_to',inputDate(a.period_to),inputDate(a.period_from),inputDate(a.current_due_date),'','delivery',false,locked)}
            </div>
            <p class="muted">${locked?'Linked cutover work keeps the reviewed reporting dates.':
              `The reporting period must end on or before the current internal target date of ${date(a.current_due_date)}.`}</p>
          </fieldset>
          ${field('Proof needed',area('evidence_requirement',a.evidence_requirement,'required minlength="10" maxlength="10000"'),'','full')}
        </div>`,'delivery-edit-assignment-form','Save assignment','',trigger);
    },
    'delivery-start':async()=>mutate('/actions/'+d().action.id+'/start',{expected_revision:d().action.edit_revision}),
    'delivery-proof':()=>proofUploadDialog(d().action,d().evidence.filter(e=>e.uploaded_by===state.identity.user.id),'delivery-proof-form'),
    'delivery-add-requested-proof':()=>{
      const request=state.view.deliveryProof;
      proofUploadDialog(request.action,request.uploads,'delivery-requested-proof-form');
    },
    'delivery-proof-ready':()=>mutateContributorProof('ready',action=>({expected_revision:action.edit_revision})),
    'delivery-manage-proof':async(_data,trigger:HTMLElement)=>{
      const detail=d();
      const people=await api('/actions/'+detail.action.id+'/proof-options');
      if(!trigger.isConnected)return;
      const pending=workProofRequests(detail).filter(request=>request.record_status==='OPEN');
      proofOwnersDialog(detail.action,pending,people,trigger);
    },
    'delivery-withdraw-proof':({request:identifier},trigger:HTMLElement)=>{
      const {action}=d();
      const request=workProofRequests(d()).find(item=>item.id===identifier&&item.record_status==='OPEN');
      if(!request)return;
      modal('Withdraw proof request',note('Withdraw the request from '+esc(request.assignee_name)+'. Any uploaded proof stays on this work item.')+
        input('proof_id',request.id,'hidden')+input('expected_revision',action.edit_revision,'hidden')+
        field('Reason for withdrawing',area('reason','','required maxlength="10000"')),
        'delivery-withdraw-proof-form','Withdraw proof request','',trigger);
    },
    'delivery-reuse':async()=>{const a=d().action;const rows=(await api('/evidence')).filter(e=>e.evidence_type_id===a.evidence_type_id&&e.period_from===a.period_from&&e.period_to===a.period_to&&!['REJECTED','EXPIRED','SUPERSEDED'].includes(e.evidence_status));modal('Reuse proof',field('Existing proof',select('evidence_id',rows.map(e=>({id:e.id,name:e.code+' · '+e.title})),'','name',required))+`<p>The server checks department, classification, reporting period and retention. Reuse creates a retained link and requires a fresh decision for this submission.</p>`,'delivery-reuse-form','Link proof');},
    'delivery-evidence-review':({id},trigger)=>{
      state.view.deliveryDecision={id,kind:'evidence'};
      modal('Review submitted proof',guidedField('Decision',fixedSelect('decision',['ACCEPT','REJECT'],'ACCEPT',required),
        'Decide whether this proof item supports the submitted outcome for the exact reporting period.',
        'Reject the reconciliation report if it stops on 20 January and the assignment covers the whole month.')+
        reason()+note('Inspect the original bytes or repository reference, source, exact period, hash and retention before deciding.'),
        'delivery-decision-form',workflowSubmit('Record proof decision','REVIEW'),'',trigger);
    },
    'delivery-decide':({choice},trigger)=>{
      state.view.deliveryDecision={kind:'work',choice};
      const cancelled=choice==='CANCEL';
      const earlierPeriod=choice==='COMPLETE'&&d().action.cutover?.status==='PRE_CUTOVER';
      const description=cancelled?`<p>Work reference ${esc(d().action.code)}</p>`+note('The owner will be notified. Proof, history and the cancellation reason are retained.'):
        note(choice==='COMPLETE'?'Complete this reporting period and retain the independent review decision.':'The Work owner will receive your reason and can correct the submission.');
      const confirmation=earlierPeriod?`<p><label class="check-label"><input type="checkbox" name="cutover_requirement_confirmed" required> I confirmed that the repeal or transition terms still require this reporting period.</label></p>`:'';
      const reviewReason=choice==='RETURN'
        ? reason('Reason for return','Tell the Work owner what needs to change in the outcome or supporting evidence.',
          'Replace the reconciliation report with the version that covers the full reporting period.')
        : reason(earlierPeriod?'Review notes and basis for completing the earlier period':undefined);
      modal(title(choice)+' this assignment',description+confirmation+reviewReason,'delivery-decision-form',workflowSubmit(cancelled?'Cancel assignment':'Record decision',choice),'',trigger);
    },
    'delivery-extension':async(_data,trigger)=>{
      const {action:a,regulatory_deadline:deadline}=d();
      const approvers=await api('/actions/'+a.id+'/extension-approvers');
      if(!trigger.isConnected)return;
      const current=inputDate(a.current_due_date);
      const minimum=[localDate(),current?bankDateAfter(1,Date.parse(current)):''].sort().at(-1);
      const maximum=inputDate(deadline?.due_date);
      if(!approvers.length||maximum&&minimum>maximum){
        modal(extensionAction,note(!approvers.length?'No independent final approver is available for this assignment.':
          'The approved regulatory deadline leaves no later internal target date.'),undefined,undefined,'',trigger);
        return;
      }
      modal(extensionAction,guidedField('Proposed internal target date',input('due_date','','date',
        `required min="${esc(minimum)}"${maximum?` max="${esc(maximum)}"`:''}`),
        'Choose a later bank target date within any applicable approved regulatory deadline. The reporting period stays the same.',
        'Move the internal target from 7 to 10 February to collect the final report, with the regulatory deadline still on 15 February.',
        maximum?`Choose a date on or before the approved regulatory deadline of ${date(maximum)}.`:'Choose a date later than the current target.')+
        field('Independent final approver',select('approver_id',approvers,'','full_name',required))+
        reason('Reason / review notes','Explain why the current internal target cannot be met and what will be completed by the proposed date.',
          'The January data extract is delayed until 8 February. The department can finish the review by 10 February.')+
        note('This request changes the internal target date only. Your current target applies until Compliance reviews the request and a separate approver approves it.'),
        'delivery-extension-form','Send request','',trigger);
    },
    'delivery-extension-review':({id,stage},trigger)=>{state.view.deliveryDecision={kind:'extension',id};modal('Review deadline extension',field('Decision',fixedSelect('decision',[stage==='IN_REVIEW'?'REVIEW':'APPROVE','RETURN','REJECT'],stage==='IN_REVIEW'?'REVIEW':'APPROVE',required))+reason(),'delivery-decision-form',workflowSubmit('Record decision','REVIEW'),'',trigger);},
    'delivery-validation':()=>modal('Record retained bank result',
      field('Result reference',input('reference','','text','required minlength="5"'))+
      guidedField('Procedure and scope',area('procedure_text','','required minlength="10"'),
        'Describe the bank’s testing or certification procedure, what it covered and the period assessed.',
        'Validated the January reconciliation for all three branches and recorded the independent test result.')+
      field('Result',fixedSelect('result',['PASS','FAIL'],'PASS',required))+
      field('Original result file',input('file','','file',`required ${documentAccept()}`),documentHint())+
      proofClassification(),'delivery-validation-form','Submit result for review'),
    'delivery-validation-review':({id},trigger)=>{state.view.deliveryDecision={kind:'validation',id};modal('Review retained result',field('Decision',fixedSelect('decision',['ACCEPT','REJECT'],'ACCEPT',required))+reason(),'delivery-decision-form',workflowSubmit('Record decision','REVIEW'),'',trigger);},
  },forms:{
    'delivery-early-review-form':async(form)=>{
      const {action_id,...request}=values(form);
      await mutate('/actions/'+action_id+'/early-reviews',request);
    },
    'delivery-early-decision-form':async(form)=>{
      const {action_id,review_id,...decision}=values(form);
      await mutate('/actions/'+action_id+'/early-reviews/'+review_id+'/decision',decision);
    },
    'delivery-control-result-form':async form=>{const v=values(form);v.exception_count=Number(v.exception_count);v.mapping_id=state.view.controlResultMapping;await mutate('/actions/'+d().action.id+'/control-results',{...v,expected_revision:d().action.edit_revision});},
    'delivery-control-review-form':async form=>{const s=state.view.controlResultDecision;await mutate('/control-results/'+s.id+'/decision',{...values(form),decision:s.choice,expected_revision:d().action.edit_revision});},
    ...workspace.forms,
    'action-tracker-month':trackerMonthChange,
    'delivery-choose':async(form)=>{location.hash='actions/new?'+new URLSearchParams(values(form));},
    'delivery-reassign-work-form':async(form)=>{
      const {action_id,...reassignment}=values(form);
      await mutate('/actions/'+action_id+'/owner',reassignment,'PUT');
    },
    'delivery-edit-assignment-form':async(form)=>{
      if(!checkAssignmentDates(form)){form.reportValidity();return;}
      await mutate('/actions/'+d().action.id+'/assignment',values(form),'PUT');
    },
    'delivery-assign':async(form)=>{
      if(form.hasAttribute('data-department-assignment'))return;
      if(!checkAssignmentDates(form)){form.reportValidity();return;}
      const {copy_purpose,...v}=values(form),s=state.view.deliveryAssignment;
      if(copy_purpose==='replace'&&s.originalId)v.replaces_assignment_id=s.originalId;
      if(s.historicalId)v.historical_record_id=s.historicalId;
      v.custom_fields=captureCustom(form,v);v.obligation_id=s.id;v.owner_unit_id=s.unit;
      v.control_mapping_ids=new FormData(form).getAll('control_mapping_ids');
      if(!v.control_scope_reason)v.control_scope_reason=null;
      for(const key of ['description','evidence_requirement']){
        if(v[key]===s.defaults[key])delete v[key];
      }
      const r=await api('/actions','POST',v);location.hash='actions/'+r.id;
    },
    'delivery-result':async(form,submitter)=>{
      const readiness=d().submission_readiness;
      if(!readiness)return;
      const issue=syncOutcomeActions(form,readiness);
      const submit=submitter?.value==='submit';
      const {full_period_confirmed,...body}=values(form);
      if(issue||submit&&(readiness.blockers.length||readiness.confirm_full_period&&!full_period_confirmed))return;
      if(submit&&full_period_confirmed)body.full_period_confirmed=true;
      await mutate('/actions/'+d().action.id+(submit?'/submit':'/result'),
        {...body,expected_revision:d().action.edit_revision},submit?'POST':'PUT');
    },
    'delivery-proof-form':async(form)=>mutate('/actions/'+d().action.id+'/evidence',proofFormData(form,d().action)),
    'delivery-requested-proof-form':form=>mutateContributorProof('evidence',action=>proofFormData(form,action)),
    'delivery-manage-proof-form':async(form)=>{
      const data=new FormData(form);
      const assignee_user_ids=data.getAll('assignee_user_ids');
      if(!assignee_user_ids.length)throw new Error('Select at least one Evidence Owner.');
      await mutate('/actions/'+d().action.id+'/proof-requests',{
        assignee_user_ids,instructions:data.get('instructions')||'',expected_revision:Number(data.get('expected_revision')),
      });
    },
    'delivery-withdraw-proof-form':async(form)=>{
      const {proof_id,...withdrawal}=values(form);
      await mutate('/actions/'+d().action.id+'/proof-requests/'+proof_id+'/withdraw',withdrawal);
    },
    'delivery-reuse-form':async(form)=>mutate('/actions/'+d().action.id+'/evidence-links',{...values(form),expected_revision:d().action.edit_revision}),
    'delivery-extension-form':async(form)=>mutate('/actions/'+d().action.id+'/extensions',{...values(form),expected_revision:d().action.edit_revision}),
    'delivery-split-review-form':async(form)=>{
      const {replacement_required,revise,...review}=values(form);
      await mutate('/actions/'+d().action.id+'/cutover-split-review',{
        ...review,replacement_required:replacement_required==='yes',...(revise?{revise:true}:{}),
      });
    },
    'delivery-cancellation-form':async(form)=>{
      const {action_id,...request}=values(form);
      await mutate('/actions/'+action_id+'/cancellation-requests',request);
    },
    'delivery-validation-form':async(form)=>{const v=values(form),body=new FormData();body.set('file',new FormData(form).get('file'));body.set('owner_unit_id',d().action.owner_unit_id);body.set('confidentiality_class_id',v.confidentiality_class_id);const doc=await api('/documents','POST',body);await mutate('/actions/'+d().action.id+'/validations',{reference:v.reference,procedure_text:v.procedure_text,result:v.result,document_id:doc.id,expected_revision:d().action.edit_revision});},
    'delivery-decision-form':async(form)=>{const v=values(form),s=state.view.deliveryDecision,a=d().action;if(s.kind==='extension')return mutate('/action-extensions/'+s.id+'/decision',v);if(s.kind==='cancellation')return mutate('/actions/'+a.id+'/cancellation-requests/'+s.id+'/decision',{...v,decision:s.choice,expected_revision:a.edit_revision});if(s.kind==='validation')return mutate('/action-validations/'+s.id+'/decision',v);if(s.kind==='evidence')return mutate('/actions/'+a.id+'/evidence-decision',{...v,submission_id:d().submissions.at(-1).id,evidence_link_id:s.id,expected_revision:a.edit_revision});if(v.cutover_requirement_confirmed)v.cutover_requirement_confirmed=true;return mutate('/actions/'+a.id+'/decision',{...v,decision:s.choice,expected_revision:a.edit_revision});},
  }};
}

function relatedControls(d,editable){
  const a=d.action,p=d.permissions,sub=d.submissions.at(-1);
  return panel('Linked checks and period results',table(['Check / obligation link','Coverage','Period result','Next step'],d.controls.map(x=>{
    const last=x.results.at(-1),e=last?.execution;
    const review=p.can_review&&a.record_status==='PENDING_VALIDATION'&&last?.submission_id===sub?.id&&last?.decision==='PENDING';
    const next=p.can_work&&editable?button('delivery-control-result',last?'Record corrected / fresh result':'Record period result',`data-mapping="${esc(x.mapping.id)}"`,'small'):review?workflowActionGroup(workflowButton('delivery-control-review','Accept result','ACCEPT',`data-id="${esc(last.id)}" data-choice="ACCEPT"`)+workflowButton('delivery-control-review','Reject result','REJECT',`data-id="${esc(last.id)}" data-choice="REJECT"`),'Decision required',true):'';
    return [workReferenceLink(d,'controls/'+x.control.id,x.control.code+' · '+x.control.title)+`<small>Check revision ${x.control.version_number} · ${workReferenceLink(d,'control-mappings/'+x.mapping.id,'Obligation link revision '+x.mapping.version_number)}</small>`,badge(x.mapping.coverage_type)+(x.mapping.gap_description?`<small>${esc(x.mapping.gap_description)}</small>`:''),last?badge(last.proposed_result)+`<small>Independent review: ${esc(title(last.decision))}</small><p>${esc(e.comments)}</p>`:'Not recorded',next+`<details><summary>Retained attempts (${x.results.length})</summary>${x.results.map(r=>`<p>Attempt ${r.attempt_number} · ${esc(title(r.proposed_result))} · ${esc(title(r.decision))}<br>${esc(r.execution.comments)}<br>${esc(r.decision_reason||'')}</p>`).join('')}</details>`];
  })))+note('Partial or compensating coverage remains an assessed limitation. Completing this period does not prove full obligation coverage or sustained effectiveness.');
}
