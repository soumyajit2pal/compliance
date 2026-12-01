import { referenceSelect, referenceAssignee } from '../ui/reference-options.ts';
import { documentAccept, documentHint } from '../core/upload-policy.ts';
import {workflowActionGroup, workflowButton, workflowSubmit} from '../ui/workflow-actions.ts';
import {customFieldGroup,customDetails,captureCustom} from '../ui/dropdown-fields.ts';
import {workContext,workReferenceLink} from './work-context.ts';
import { dateTime } from '../ui/components.ts';
/** Actual authenticated Week 5 workflow. No browser-owned business state. */
import { api,throwApiError,apiHeaders } from '../core/api.ts';
import { state } from '../core/state.ts';
import { has } from '../core/access.ts';
import { esc,title,ref,badge,date,link,button,field,input,select,fixedSelect,area,message,organisationScopeLabel } from '../ui/components.ts';
import { heading,canNavigate } from '../ui/layout.ts';
import { panel,note,table,tablePanel,detailFields,tabs } from '../ui/widgets.ts';
import { activityDate, activityLabel, activityReference, activityStatus, recordActivity } from '../ui/record-activity.ts';
import { modal,close } from '../ui/dialog.ts';
import { actionTrackerPage,trackerMonthChange,trackerBack } from './action-tracker.ts';
import {reportView} from '../core/navigation.ts';
import { dashboardTiles } from '../ui/dashboard.ts';
import { ccoOverview, departmentOverview, extensionMeasures, extensionOverview, reportInsights, reportRecords, reportTiles } from './report-dashboard.ts';
import { activeObligationOptions } from './action-assignment-options.ts';
import { deliveryPhase } from '../core/delivery-progress.ts';
import { workProgress } from './delivery-progress.ts';
import {assignmentWorkspace, assignmentWorkspaceHandlers} from './delivery-batch.ts';
import {assignmentRoles, assignmentPeople, assignmentDateField, assignmentDateErrors, checkAssignmentDates,
  assignmentChecks, assignmentValidationNotice, inputDate, workDescriptionAttributes} from './delivery-assignment-fields.ts';

const choices=(values)=>values.map(id=>({id,name:title(id)}));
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
      ${field('What was done?',area('notes',notes,'required aria-describedby="delivery-outcome-hint delivery-outcome-feedback"'))}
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
    <div class="actions mt24">${button('delivery-proof','Add proof','','small')}${button('delivery-reuse','Reuse existing proof','','small')}${button('delivery-extension',extensionAction,'','small')}</div>`);
}
function proofRequestPanel(d){
  const request=d.proof_request;
  const canManage=d.permissions.can_request_proof;
  if(!request&&!canManage)return '';
  const waiting=request?.record_status==='OPEN';
  const status=waiting?'Waiting for proof from '+request.assignee_name:request?.record_status==='READY'?'Proof ready':
    request?'Proof request withdrawn':'Choose who provides the proof';
  const instructions=waiting&&request.instructions?'<p>'+esc(request.instructions)+'</p>':'';
  const feedback=canManage&&request?.record_status==='READY'?'Check the uploaded proof, then submit your outcome for independent review.':
    !waiting&&canManage?'You can upload proof yourself or request it from an Evidence Owner.':'';
  const buttons=canManage?`<div class="actions">${button('delivery-manage-proof',waiting?'Change evidence owner':'Request proof','','btn')}
    ${waiting?button('delivery-withdraw-proof','Withdraw proof request','','small'):''}</div>`:'';
  return panel('Providing proof',`<p><strong>${esc(status)}</strong></p>${instructions}${feedback?'<p>'+esc(feedback)+'</p>':''}${buttons}`);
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
    ${field('Source system',input('source_system','','text','required maxlength="250"'))}
    ${field('Source record / reference',input('source_record','','text','required maxlength="250"'))}
    ${field('Classification',referenceSelect('confidentiality_class_id','confidentiality_class','',required))}
    ${field('Retain until',input('retention_end_date','','date',required))}</div>
    <details><summary>Existing repository or corrected proof</summary><div class="form-grid">
    ${field('Repository HTTPS reference',input('repository_uri','','url'))}
    ${field('Source record SHA-256',input('file_hash','','text','pattern="[a-fA-F0-9]{64}"'),'Required for an external repository.')}
    ${corrections.length?field('Corrects this original proof',select('supersedes_evidence_id',corrections.map(e=>({id:e.id,name:e.code+' · '+e.title})))):''}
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

const reason=()=>field('Reason / review notes',area('reason','','required minlength="10" maxlength="10000"'));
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
  if(id==='new'&&query.get('obligation')&&!query.get('copy'))return assignmentWorkspace(query);
  if(id==='new')return assignmentPage(query);
  if(id&&query.get('proof_request'))return contributorPage(id,query.get('proof_request'));
  if(id)return actionDetail(id,query);
  return actionTrackerPage(query);
}

async function assignmentPage(query){
  const identifier=query.get('obligation'),unit=query.get('department'),copyId=query.get('copy');
  const copy=copyId?await api('/actions/'+copyId):null;
  if(copy&&!copy.permissions.can_copy_assignment)throw new Error('Your role cannot copy this work assignment.');
  const original=copy?.action;
  const cancel=original?'actions/'+original.id:'actions';
  const pageTitle=original?'Copy as new assignment':'Assign work';
  const sameObligation=Boolean(identifier&&original?.obligation_id===identifier);
  const canReplace=original&&cancellableWork(original.record_status);
  const lineage=original?note('Copying '+esc(original.code)+'. Review the new scope and dates before assigning.'):'';
  if(!identifier||!unit){
    const selected=identifier?await api('/actions/assignment-scopes?'+new URLSearchParams({obligation_id:identifier})):null;
    const obls=identifier?[]:await activeObligationOptions(api);
    const units=selected?.unit_ids||[];
    if(!identifier&&!obls.length)return heading(pageTitle,'Work must start from an approved obligation.')+
      panel('No active approved obligations available',note('No Active, approved obligations are available in your authorised scope.')+
        link('obligations','Open obligations','btn')+' '+link(cancel,'Back to work','btn'));
    const changeObligation=link('actions/new'+(copyId?'?'+new URLSearchParams({copy:copyId}):''),'Change obligation','text-link');
    if(identifier&&!units.length)return heading(pageTitle,selected.title)+lineage+
      panel('No assignable work scopes',note('There is no currently applicable department where your role can assign this work.')+
        changeObligation+' '+link(cancel,'Back to work','text-link'));
    const obligation=identifier?input('obligation',identifier,'hidden')+field('Approved obligation',`<p>${esc(selected.title)}</p>`):
      field('Approved obligation',select('obligation',obls.map(o=>({id:o.id,name:o.code+' · '+o.title})),original?.obligation_id||'','name',required));
    const department=identifier?field('Work scope',referenceSelect('department','organisational_unit',
      sameObligation?original.owner_unit_id:'',required,undefined,{only:units,format:'scope'})):'';
    return heading(pageTitle,'Choose the approved obligation and the department or sub-department it applies to.')+lineage+
      panel('Where does this work belong?',`<form id="delivery-choose" class="form-grid">
        ${copyId?input('copy',copyId,'hidden'):''}${obligation}${department}
        <div class="full actions"><button class="btn primary" type="submit">Continue</button>
        ${identifier?changeObligation:''}
        ${link(cancel,'Back to work','text-link')}</div></form>`);
  }
  const copied=sameObligation?original:null;
  const [defaults,[owners,reviewers,escalations],mappings]=await Promise.all([
    api('/actions/assignment-defaults?'+new URLSearchParams({obligation_id:identifier,unit_id:unit,
      ...(copied?.period_from?{period_from:inputDate(copied.period_from)}:{})})),
    assignmentRoles(identifier,unit,['OWNER','REVIEWER','ESCALATION']),
    api('/action-control-options?'+new URLSearchParams({obligation_id:identifier,department:unit})),
  ]);
  const sameScope=sameObligation&&original.owner_unit_id===unit;
  const periodStart=inputDate(copied?copied.period_from:defaults.period_from);
  const periodEnd=inputDate(copied?copied.period_to:defaults.period_to);
  const due=inputDate(defaults.due_date||copied?.current_due_date);
  const regulatoryDue=inputDate(defaults.regulatory_due_date);
  const sourceRegulatoryDue=inputDate(defaults.source_regulatory_due_date??defaults.regulatory_due_date);
  const {periodError,targetError}=assignmentDateErrors(periodStart,periodEnd,due,regulatoryDue);
  const description=copied?.description??defaults.description;
  const proof=copied?.evidence_requirement??defaults.evidence_requirement;
  const hasCustomInstructions=description!==defaults.description||proof!==defaults.evidence_requirement;
  const selectedChecks=sameScope?copy.controls.map(item=>item.mapping.id):[];
  const legacyScopeNote=sameScope?original.control_scope_reason:'';
  state.view.deliveryAssignment={id:identifier,unit,originalId:canReplace?original.id:null,defaults};
  const actions=link('obligations/'+identifier,'View approved requirement','btn')+
    (original?link('actions/new?'+new URLSearchParams({copy:copyId}),'Change obligation or department','btn'):'');
  return heading(pageTitle,defaults.title+' · '+organisationScopeLabel(unit),actions)+lineage+
    panel('Work and responsibility',`<form id="delivery-assign" class="form-grid">
      ${canReplace?`<fieldset class="full delivery-copy-purpose" aria-describedby="copy-purpose-help">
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
            ${field('Work instructions',area('description',description,workDescriptionAttributes))}
            ${field('Proof instructions',area('evidence_requirement',proof,'required minlength="10" maxlength="10000"'))}
          </div>
        </details>
      </section>
      ${assignmentPeople(identifier,unit,owners,reviewers,{owner_user_id:copied?.owner_user_id||'',reviewer_user_id:copied?.reviewer_user_id||defaults.compliance_reviewer_user_id})}
      ${field('Escalate to',select('escalation_user_id',escalations,copied?.escalation_user_id||'','full_name',required+' '+referenceAssignee('ESCALATION','',false,unit,identifier)))}
      ${field('Type of work',fixedSelect('action_type',['IMPLEMENTATION','PERIODIC_REVIEW','CORRECTIVE','FOLLOW_UP'],original?.action_type||'IMPLEMENTATION',required))}
      ${field('Priority',fixedSelect('priority',['CRITICAL','HIGH','MEDIUM','LOW'],copied?.priority||defaults.priority,required))}
      ${field('Evidence type',referenceSelect('evidence_type_id','evidence_type',copied?.evidence_type_id||'',required))}
      <fieldset class="full delivery-dates" data-source-regulatory-due="${esc(sourceRegulatoryDue)}"
        data-expired-period-cutoff="${esc(inputDate(defaults.expired_period_cutoff))}"
        data-task-due="${esc(inputDate(defaults.task_due_date))}" data-copied-target="${esc(inputDate(copied?.current_due_date))}">
        <legend>Reporting period and target</legend>
        <div class="form-grid">
          ${field('Period starts',input('period_from',periodStart,'date',required))}
          ${assignmentDateField('Period ends','period_to',periodEnd,periodStart,regulatoryDue,periodError)}
          ${assignmentDateField('Internal target date','due_date',due,periodEnd,regulatoryDue,targetError)}
        </div>
        ${!copied&&periodStart&&periodEnd?'<p class="muted">The obligation’s frequency suggests this period. You can edit either date.</p>':''}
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
  const details=request?`The request is in ${request.approver_name}’s My decisions. The original stays open until cancellation is approved.`:
    active?'Request cancellation to send the original assignment and your reason to an independent approver.':
    'The original assignment is '+title(original.record_status).toLowerCase()+'. Its history is available on the original record.';
  const actions=(original.can_request_cancellation?button('delivery-request-cancellation','Request cancellation','data-replacement="true"','primary'):'')+
    link('actions/'+original.id,'Open original assignment','btn small');
  return panel(request?'Cancellation awaiting approval':active?'Cancellation needed for the original':'Original assignment',
    `<p class="delivery-work-reference">${esc(original.code)} ${badge(original.record_status)}</p><p>${esc(details)}</p><div class="actions">${actions}</div>`);
}

function cancellationPanel(request){
  if(!request)return '';
  const decisions=request.can_decide?workflowActionGroup(
    workflowButton('delivery-review-cancellation','Approve cancellation','APPROVE','data-choice="APPROVE"')+
    workflowButton('delivery-review-cancellation','Reject request','REJECT','data-choice="REJECT"')):'';
  return panel(request.can_decide?'Decide cancellation request':'Cancellation awaiting approval',
    `<p>Approver <strong>${esc(request.approver_name)}</strong></p><p>Reason for cancellation</p>
    <p class="delivery-outcome">${esc(request.reason)}</p>${decisions}`);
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

async function actionDetail(identifier,query=new URLSearchParams()){
  const back=trackerBack(query);
  const d=await api('/actions/'+identifier);state.view.delivery=d;
  const a=d.action,p=d.permissions,pending=a.record_status==='PENDING_VALIDATION';
  const phase=deliveryPhase({...a,cancellation_pending:Boolean(d.cancellation_request),
    early_review_pending:d.early_review?.history.some(review=>review.record_status==='OPEN')});
  const editable=a.record_status==='IN_PROGRESS'&&phase.key!=='CANCELLATION_PENDING';
  const latest=d.submissions.at(-1),proof=latest?JSON.parse(latest.evidence_snapshot):[];
  const evidence=d.evidence.map(e=>{
    const item=proof.find(x=>x.evidence_id===e.id),decision=item&&d.evidence_decisions.find(x=>x.submission_id===latest.id&&x.evidence_link_id===item.link_id);
    const access=e.document_id?`<a href="/api/evidence/${esc(e.id)}/file" class="text-link">Download original</a>`:e.repository_uri?`<a href="${esc(e.repository_uri)}" target="_blank" rel="noopener noreferrer" class="text-link">Open repository reference</a>`:'';
    return [link('evidence/'+e.id,e.code)+`<strong>${esc(e.title)}</strong><small>${esc(e.source_system)} · ${esc(e.source_record)}</small>`,badge(e.evidence_status)+(decision?`<small>This submission: ${esc(title(decision.decision))}</small>`:''),date(e.period_from)+' – '+date(e.period_to)+`<small>Retain to ${date(e.retention_end_date)}</small>`,`<code class="delivery-hash">${esc(e.file_hash)}</code>`,access+(p.can_review&&pending&&item&&!decision?workflowButton('delivery-evidence-review','Review proof','OPEN',`data-id="${esc(item.link_id)}"`):'')];
  });
  // The server rechecks the named stage and current role on every decision.
  const assignedExtensions = new Set(state.work.filter(task=>task.workflow_kind==='ACTION_EXTENSION').map(task=>task.extension_id));
  const selectedExtension=d.extensions.find(e=>e.id===query.get('extension'));
  const extensionRows=selectedExtension?[selectedExtension,...d.extensions.filter(e=>e.id!==selectedExtension.id)]:d.extensions;
  const extensions=extensionRows.map(e=>{
    const named=assignedExtensions.has(e.id);
    return [date(e.previous_due_date)+' → '+date(e.revised_due_date),esc(e.reason),badge(e.approval_status),dateTime(e.applied_at),named?workflowButton('delivery-extension-review','Review request','OPEN',`data-id="${esc(e.id)}" data-stage="${esc(e.approval_status)}"`):''];
  });
  const extensionPanel=panel('Deadline extension requests',table(['Target change','Reason','Decision','Applied','Next step'],extensions));
  const controlPanel=d.controls?.length?relatedControls(d,editable):'';
  const showAssignedDecisions = d.extensions.some(e=>assignedExtensions.has(e.id)) ||
    (p.can_review && d.validations.some(v=>v.decision==='PENDING'));
  const validation=d.validations.map(v=>[esc(v.reference)+`<small>${esc(v.procedure_text)}</small>`,badge(v.result),badge(v.decision),`<a class="text-link" href="/api/documents/${esc(v.document_id)}">Read result</a>`+(p.can_review&&v.decision==='PENDING'?workflowButton('delivery-validation-review','Review result','OPEN',`data-id="${esc(v.id)}"`):'')]);
  const needsWorkReview=p.can_review&&pending;
  const workReview=needsWorkReview?panel('Review and decide',
    `<p>Check the submitted outcome and every proof item, then record a decision with reasons.</p><div class="delivery-outcome">${esc(latest?.result_notes)}</div>`+
    workflowActionGroup(workflowButton('delivery-decide','Complete this period','COMPLETE','data-choice="COMPLETE"')+
      workflowButton('delivery-decide','Return for correction','RETURN','data-choice="RETURN"')),{cls:'delivery-work-review'}):'';
  const assignmentActions=(p.can_reassign_work?button('delivery-reassign-work','Reassign work','','primary'):'')+
    (p.can_edit_assignment?button('delivery-edit-assignment','Edit assignment','',p.can_reassign_work?'btn':'primary','edit'):'')+
    (p.can_copy_assignment?link('actions/new?'+new URLSearchParams({copy:a.id}),'Copy as new assignment','btn'):'')+
    (p.can_work&&a.record_status==='OPEN'&&!d.cancellation_request?button('delivery-extension',extensionAction,'','btn'):'')+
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
      EXTENSION_REQUESTED:'Internal target date change requested', EARLY_REVIEW_SUBMITTED:'Sent for early review',
      EVIDENCE_SUBMITTED:'Proof uploaded', EVIDENCE_LINKED:'Existing proof linked',
    })[event.action] || activityLabel(event),
  });
  const headingText=a.record_status==='COMPLETED'?'This period is complete':needsWorkReview?'Review assigned work':p.can_work?'Your assigned work':'Work assignment';
  return `<div class="delivery-workspace">${heading(headingText,a.description,backLink)}
    <div class="delivery-status"><span class="delivery-work-reference">Work reference ${esc(a.code)}</span>
    <span>Period ${date(a.period_from)} – ${date(a.period_to)}</span><span>Internal target ${date(a.current_due_date)}</span>
    ${assignmentActions||p.can_administer_workflow?`<div class="actions delivery-assignment-actions">${assignmentActions}${p.can_administer_workflow?link('workflow-administration?'+new URLSearchParams({kind:'work',reference:a.code}),'Workflow Administration','btn small'):''}</div>`:''}</div>`+
    replacementHandoff(d.replaces_assignment)+cancellationPanel(d.cancellation_request)+workProgress(d,phase,latest,proof)+proofRequestPanel(d)+earlyReviewPanel(d)+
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

export async function teamPage(_id,query=new URLSearchParams()){
  const request=state.routeNumber;
  const report=await api('/team-overview?'+query);
  if(request!==state.routeNumber||!state.identity)return '';
  state.view.deliveryReport=report;
  const view=reportView(query);
  const audience=query.get('audience');
  const metric=report.metrics[query.get('metric')]?query.get('metric'):view.defaultMetric;
  const selectedExtensionMeasure=extensionMeasures.has(metric);
  const preferred=audience==='cco'?['instruments','obligations','open','approval',
    'portfolio_high','high_owner_validation','content','overdue','escalated','evidence',
    'no_business_owner','no_evidence_definition','no_linked_checks','unapproved_non_applicability','extended_due_date']:[];
  const metrics=[...new Set([...preferred,...(view.metrics||Object.keys(report.metrics)),metric])]
    .filter(key=>!extensionMeasures.has(key)&&key!=='portfolio'&&(key!=='due_30'||audience==='department')
      &&(key!=='high'||audience!=='cco'||!report.metrics.portfolio_high)&&report.metrics[key]);
  const clear=new URLSearchParams();
  if(audience)clear.set('audience',audience);
  const clearPath='team'+(clear.size?'?'+clear:'');
  const filter=(key,label,rows)=>field(label,select(key,rows,query.get(key)||'','name','','All '+label.toLowerCase()));
  const additional=metrics.slice(4);
  return `<div class="report-dashboard${audience==='cco'?' cco-dashboard':''}">`+heading(view.label,view.description,button('delivery-refresh','Refresh'))+
    reportTiles(report.metrics,metrics.slice(0,4),metric,query)+
    `<form id="view-filter" class="delivery-filters form-grid">${query.get('audience')?input('audience',query.get('audience'),'hidden'):''}
      ${field('Domains',referenceSelect('domain','regulatory_domain',query.get('domain')||'','','All domains'))}${field('Departments',referenceSelect('department','organisational_unit',query.get('department')||'','','All departments'))}${field('Owners',referenceSelect('owner','user',query.get('owner')||'','','All owners',{label:'full_name'}))}${filter('criticality','Criticalities',choices(['CRITICAL','HIGH','MEDIUM','LOW']))}${filter('status','Statuses',choices(['ACTIVE','OPEN','IN_PROGRESS','PENDING_VALIDATION','COMPLETED','DRAFT','ACCEPTED','SUBMITTED']))}${field('Relevant date from',input('from',query.get('from')||'','date'))}${field('Relevant date to',input('to',query.get('to')||'','date'))}<div class="actions"><button type="submit" class="btn primary">Apply filters</button>${link(clearPath,'Clear','text-link')}</div></form>`+
    `<p class="muted delivery-refresh">Refreshed ${esc(dateTime(report.generated_at))} · Business date ${date(report.business_date)} · ${esc(report.timezone)} · ${report.delivery.scheduler_enabled?'In-app reminders enabled':'In-app reminder scheduler disabled'}</p>`+
    extensionOverview(report.metrics,metric,query)+
    (selectedExtensionMeasure?reportRecords(report.metrics[metric],metric):'')+
    (audience==='department'?departmentOverview(report.metrics.portfolio,report.evidence_status):'')+
    (additional.length?`<details class="dashboard-more-measures" open><summary>More measures <span>${additional.length}</span></summary>${
      reportTiles(report.metrics,additional,metric,query)
    }</details>`:'')+
    (audience==='cco'?ccoOverview(report.metrics,query,report.scope_counts):'')+
    reportInsights(report.metrics,metric,query)+
    (selectedExtensionMeasure?'':reportRecords(report.metrics[metric],metric))+
    note('Open the underlying records for the approved scope and review evidence.')+'</div>';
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
        field('Proof covers through',input('covered_through',early.maximum_through,'date',
          `required min="${esc(early.period_from)}" max="${esc(early.maximum_through)}"`),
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
    'delivery-control-result':({mapping})=>{state.view.controlResultMapping=mapping;modal('Record this check’s period result',field('Performance date',input('performed_date','','date',required))+field('Result',fixedSelect('result',['EFFECTIVE','EXCEPTION','FAILED'],'EFFECTIVE',required))+field('Exceptions found',input('exception_count','0','number','required min="0" step="1"'))+field('What was checked and what did you find?',area('comments','','required minlength="10" maxlength="10000"'))+note('The independent reviewer checks this result against the submitted proof. Failed or exception results remain retained.'),'delivery-control-result-form','Save result');},
    'delivery-control-review':({id,choice},trigger)=>{state.view.controlResultDecision={id,choice};modal('Review this check result',reason()+note('Accept the submitted proof before accepting a result. Confirm the exact check, period, procedure and exceptions.'),'delivery-control-review-form',workflowSubmit('Record decision',choice),'',trigger);},
    'delivery-refresh':async()=>render(),
    'delivery-request-cancellation':async({replacement},trigger)=>{
      const original=replacement?d().replaces_assignment:d().action;
      const approvers=await api('/actions/'+original.id+'/cancellation-approvers');
      if(!trigger.isConnected)return;
      if(!approvers.length){message('No independent approver is available for this assignment.','error');return;}
      modal('Request cancellation',`<p>Work reference ${esc(original.code)}</p>`+
        input('action_id',original.id,'hidden')+input('expected_revision',original.edit_revision,'hidden')+
        field('Independent approver',select('approver_id',approvers,'','full_name',required))+
        field('Reason for cancellation',area('reason','','required minlength="10" maxlength="10000"'))+
        note('The approver receives this request in My decisions. The assignment stays open until cancellation is approved.'),
        'delivery-cancellation-form','Send cancellation request','',trigger);
    },
    'delivery-review-cancellation':({choice},trigger)=>{
      const request=d().cancellation_request;
      state.view.deliveryDecision={kind:'cancellation',id:request.id,choice};
      modal(choice==='APPROVE'?'Approve cancellation':'Reject cancellation request',
        `<p>Work reference ${esc(d().action.code)}</p>`+reason(),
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
        field('Reason for reassignment',area('reason','','required minlength="10" maxlength="10000"'))+
        note('The new owner will be notified and can continue with the saved outcome, proof and check results.'),
        'delivery-reassign-work-form','Reassign work','',trigger);
    },
    'delivery-edit-assignment':async(_data,trigger)=>{
      const a=d().action;
      const [owners,reviewers]=await assignmentRoles(a.obligation_id,a.owner_unit_id,['OWNER','REVIEWER']);
      if(!trigger.isConnected)return;
      modal('Edit assignment',input('expected_revision',a.edit_revision,'hidden')+
        `<div class="form-grid">
          ${field('What needs to be done?',area('description',a.description,workDescriptionAttributes),'','full')}
          ${assignmentPeople(a.obligation_id,a.owner_unit_id,owners,reviewers,a)}
          ${field('Priority',fixedSelect('priority',['CRITICAL','HIGH','MEDIUM','LOW'],a.priority,required))}
          <fieldset class="full delivery-dates" data-current-target="${esc(inputDate(a.current_due_date))}">
            <legend>Reporting period</legend>
            <div class="form-grid">
              ${field('Period starts',input('period_from',inputDate(a.period_from),'date',required))}
              ${assignmentDateField('Period ends','period_to',inputDate(a.period_to),inputDate(a.period_from),inputDate(a.current_due_date))}
            </div>
            <p class="muted">The reporting period must end on or before the current internal target date of ${date(a.current_due_date)}.</p>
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
    'delivery-proof-ready':async()=>{
      const request=state.view.deliveryProof;
      await mutate('/work-proof-requests/'+request.id+'/ready',{expected_revision:request.action.edit_revision});
    },
    'delivery-manage-proof':async()=>{
      const {action,proof_request:request}=d();
      const people=await api('/actions/'+action.id+'/proof-options');
      const suggested=people.filter(person=>person.suggested);
      const existing=request?.record_status==='OPEN'?request.assignee_user_id:'';
      const selected=people.some(person=>person.id===existing)?existing:suggested.length===1?suggested[0].id:'';
      const options=people.map(person=>({id:person.id,name:person.full_name+(person.suggested?' · Suggested on the obligation':'')}));
      modal(existing?'Change evidence owner':'Request proof',people.length?
        field('Evidence Owner',select('assignee_user_id',options,selected,'name',required))+
        field('Instructions for this request',area('instructions',existing?request.instructions||'':'','maxlength="1000"'))+
        note('The Evidence Owner can upload proof for this work. You will review it and submit the outcome.')+
        input('expected_revision',action.edit_revision,'hidden'):
        note('No eligible Evidence Owner is available in this department. You can upload the proof yourself.'),
        people.length?'delivery-manage-proof-form':undefined,people.length?'Send proof request':undefined);
    },
    'delivery-withdraw-proof':()=>{
      const {action,proof_request:request}=d();
      modal('Withdraw proof request',note('Withdraw the request from '+esc(request.assignee_name)+'. Any uploaded proof stays on this work item.')+
        input('proof_id',request.id,'hidden')+input('expected_revision',action.edit_revision,'hidden')+
        field('Reason for withdrawing',area('reason','','required maxlength="10000"')),
        'delivery-withdraw-proof-form','Withdraw proof request');
    },
    'delivery-reuse':async()=>{const a=d().action;const rows=(await api('/evidence')).filter(e=>e.evidence_type_id===a.evidence_type_id&&e.period_from===a.period_from&&e.period_to===a.period_to&&!['REJECTED','EXPIRED','SUPERSEDED'].includes(e.evidence_status));modal('Reuse proof',field('Existing proof',select('evidence_id',rows.map(e=>({id:e.id,name:e.code+' · '+e.title})),'','name',required))+`<p>The server checks department, classification, reporting period and retention. Reuse creates a retained link and requires a fresh decision for this submission.</p>`,'delivery-reuse-form','Link proof');},
    'delivery-evidence-review':({id},trigger)=>{state.view.deliveryDecision={id,kind:'evidence'};modal('Review submitted proof',field('Decision',fixedSelect('decision',['ACCEPT','REJECT'],'ACCEPT',required))+reason()+note('Inspect the original bytes or repository reference, source, exact period, hash and retention before deciding.'),'delivery-decision-form',workflowSubmit('Record proof decision','REVIEW'),'',trigger);},
    'delivery-decide':({choice},trigger)=>{
      state.view.deliveryDecision={kind:'work',choice};
      const cancelled=choice==='CANCEL';
      const description=cancelled?`<p>Work reference ${esc(d().action.code)}</p>`+note('The owner will be notified. Proof, history and the cancellation reason are retained.'):
        note(choice==='COMPLETE'?'Every proof item in the latest submission must be accepted. Required testing or certification results must also pass independent review.':'The decision and reason will remain in history.');
      modal(title(choice)+' this assignment',description+reason(),'delivery-decision-form',workflowSubmit(cancelled?'Cancel assignment':'Record decision',choice),'',trigger);
    },
    'delivery-extension':async(_data,trigger)=>{const a=d().action;const rows=await api('/actions/'+a.id+'/extension-approvers');modal(extensionAction,field('Proposed internal target date',input('due_date','','date',required),'The proposed date must stay within any approved regulatory deadline.')+field('Independent final approver',select('approver_id',rows,'','full_name',required))+reason()+note('Your current target applies until Compliance reviews the request and a separate approver approves it.'),'delivery-extension-form','Send request','',trigger);},
    'delivery-extension-review':({id,stage},trigger)=>{state.view.deliveryDecision={kind:'extension',id};modal('Review deadline extension',field('Decision',fixedSelect('decision',[stage==='IN_REVIEW'?'REVIEW':'APPROVE','RETURN','REJECT'],stage==='IN_REVIEW'?'REVIEW':'APPROVE',required))+reason(),'delivery-decision-form',workflowSubmit('Record decision','REVIEW'),'',trigger);},
    'delivery-validation':()=>modal('Record retained bank result',field('Result reference',input('reference','','text','required minlength="5"'))+field('Procedure and scope',area('procedure_text','','required minlength="10"'))+field('Result',fixedSelect('result',['PASS','FAIL'],'PASS',required))+field('Original result file',input('file','','file',`required ${documentAccept()}`),documentHint())+field('Classification',referenceSelect('confidentiality_class_id','confidentiality_class','',required)),'delivery-validation-form','Submit result for review'),
    'delivery-validation-review':({id},trigger)=>{state.view.deliveryDecision={kind:'validation',id};modal('Review retained result',field('Decision',fixedSelect('decision',['ACCEPT','REJECT'],'ACCEPT',required))+reason(),'delivery-decision-form',workflowSubmit('Record decision','REVIEW'),'',trigger);},
    'delivery-export':async({metric})=>{const report=state.view.deliveryReport,m=report.metrics[metric];const q=new URLSearchParams(report.filters);q.set('metric',metric);q.set('population_hash',m.population_hash);const path='/team-overview/export?'+q;const response=await fetch('/api'+path,{cache:'no-store',headers:apiHeaders(path)});if(!response.ok)throwApiError(response.status,await response.json(),path);if(response.headers.get('X-Source-Records')!==String(m.count))throw new Error('The export count does not match. Refresh the dashboard.');const url=URL.createObjectURL(await response.blob()),a=document.createElement('a');a.href=url;a.download='compliance-'+metric+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);},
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
    'delivery-requested-proof-form':async(form)=>{
      const request=state.view.deliveryProof;
      await mutate('/work-proof-requests/'+request.id+'/evidence',proofFormData(form,request.action));
    },
    'delivery-manage-proof-form':async(form)=>mutate('/actions/'+d().action.id+'/proof-requests',values(form)),
    'delivery-withdraw-proof-form':async(form)=>{
      const {proof_id,...withdrawal}=values(form);
      await mutate('/actions/'+d().action.id+'/proof-requests/'+proof_id+'/withdraw',withdrawal);
    },
    'delivery-reuse-form':async(form)=>mutate('/actions/'+d().action.id+'/evidence-links',{...values(form),expected_revision:d().action.edit_revision}),
    'delivery-extension-form':async(form)=>mutate('/actions/'+d().action.id+'/extensions',{...values(form),expected_revision:d().action.edit_revision}),
    'delivery-cancellation-form':async(form)=>{
      const {action_id,...request}=values(form);
      await mutate('/actions/'+action_id+'/cancellation-requests',request);
    },
    'delivery-validation-form':async(form)=>{const v=values(form),body=new FormData();body.set('file',new FormData(form).get('file'));body.set('owner_unit_id',d().action.owner_unit_id);body.set('confidentiality_class_id',v.confidentiality_class_id);const doc=await api('/documents','POST',body);await mutate('/actions/'+d().action.id+'/validations',{reference:v.reference,procedure_text:v.procedure_text,result:v.result,document_id:doc.id,expected_revision:d().action.edit_revision});},
    'delivery-decision-form':async(form)=>{const v=values(form),s=state.view.deliveryDecision,a=d().action;if(s.kind==='extension')return mutate('/action-extensions/'+s.id+'/decision',v);if(s.kind==='cancellation')return mutate('/actions/'+a.id+'/cancellation-requests/'+s.id+'/decision',{...v,decision:s.choice,expected_revision:a.edit_revision});if(s.kind==='validation')return mutate('/action-validations/'+s.id+'/decision',v);if(s.kind==='evidence')return mutate('/actions/'+a.id+'/evidence-decision',{...v,submission_id:d().submissions.at(-1).id,evidence_link_id:s.id,expected_revision:a.edit_revision});return mutate('/actions/'+a.id+'/decision',{...v,decision:s.choice,expected_revision:a.edit_revision});},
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
