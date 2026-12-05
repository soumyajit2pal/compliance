import { deliveryReviewStep,workProofRequests } from '../core/delivery-progress.ts';
import { button, date, esc, localDate, ref } from '../ui/components.ts';
import { workCutoverNextStep } from './work-cutover.ts';

const steps=['Start work','Record outcome and proof','Independent review','Completed'];
const roleLabels={owner:'Work owner',reviewer:'Compliance reviewer',author:'Regulatory Author',approver:'Independent approver'};

export function workResponsible(action,role){
  const id=role==='owner'?action.owner_user_id:role==='reviewer'?action.reviewer_user_id:null;
  const name=id&&ref('user',id);
  return name&&name!==id?name:roleLabels[role]||'';
}

const jump=(label,target,appearance='primary')=>button('delivery-jump',label,
  `data-target="${target}"`,appearance,'arrow');

function reviewHandoff(detail,submission,proof){
  const reviewing=detail.permissions.can_review;
  switch(deliveryReviewStep(detail,submission,proof)){
    case 'return': return {next:'Return the work for correction',description:'The submitted proof or check result needs correction. The owner receives the work again after the reviewer records the reason.',
      action:reviewing?jump('Open review decision','delivery-review',detail.completion_readiness?.proof_rejected?'btn':'primary'):''};
    case 'proof': return {next:'Review the submitted proof',description:'Review each submitted proof item and record a decision.',
      action:reviewing?jump('Go to supporting evidence','delivery-evidence'):''};
    case 'checks': return {next:'Review the linked check results',description:'Record a decision for the check results in this submission.',
      action:reviewing?jump('Go to check results','delivery-linked-checks'):''};
    case 'review-result': return {next:'Review the testing or certification result',description:'The reviewer decides whether to accept the recorded result.',
      action:reviewing?jump('Go to testing or certification result','delivery-validation-results'):''};
    case 'record-result': return {role:'author',next:'Record a passing testing or certification result',description:'The Regulatory Author records the formal result. The named Compliance reviewer then reviews it before the work can close.',
      action:detail.permissions.can_validate?button('delivery-validation','Record retained result','','primary'):''};
    case 'blocked': return {next:'Check completion requirements',description:'Open the review decision to see what is still pending.',
      action:reviewing?jump('Open review decision','delivery-review'):''};
    default: return {next:'Complete or return the work',description:'Review the submitted outcome and record the decision for this period.',
      action:reviewing?jump('Open review decision','delivery-review'):''};
  }
}

export function workProgress(detail,phase,submission,proof){
  const {action,permissions}=detail;
  const transition=workCutoverNextStep(action.cutover);
  const recording=['IN_PROGRESS','RETURNED'].includes(phase.key);
  const requests=workProofRequests(detail);
  const pendingProof=requests.filter(request=>request.record_status==='OPEN');
  const waitingForProof=recording&&!transition&&pendingProof.length>0;
  const handoff={role:phase.role,next:phase.next,description:'',action:''};
  if(phase.key==='CANCELLATION_PENDING'){
    const review=detail.cancellation_request?.stage==='COMPLIANCE_REVIEW';
    const step=review?'Compliance reviews the cancellation request':'the approver reviews the cancellation request';
    handoff.description=action.record_status==='OPEN'
      ? `Starting work is paused while ${step}.`
      : action.record_status==='PENDING_VALIDATION'
        ? `Independent review is paused while ${step}. You can view the submitted outcome and proof below.`
        : `Work is paused while ${step}. You can view saved progress and proof below.`;
    if(review)handoff.next='Compliance reviews cancellation';
    if(permissions.can_work&&action.record_status==='OPEN')handoff.action=button('delivery-start','Start work','disabled','primary','arrow');
  }else if(transition){
    const split=detail.cutover_split;
    if(action.cutover.status==='PERIOD_SPLIT')handoff.role=split?.review?undefined:'reviewer';
    handoff.next=split?.review?(split.replacement?'Open the post-cutover assignment':
      split.review.replacement_required?'Follow the recorded split review':'Review the recorded decision'):transition;
    handoff.description='See the clause change above for the next step on this assignment.';
  }else if(phase.key==='UPCOMING'){
    handoff.description='This assignment appears in the owner’s My tasks on '+date(action.period_from)+'.';
  }else if(phase.key==='OPEN'){
    handoff.description=permissions.can_work?'Start this assignment, then record the outcome and attach proof.'
      :'The owner starts this assignment from My tasks, records the outcome and attaches proof before submitting to Compliance.';
    if(permissions.can_work)handoff.action=button('delivery-start','Start work','','primary','arrow');
  }else if(phase.key==='EARLY_REVIEW'){
    handoff.description='The reviewer can assess the early snapshot while the owner continues recording work for the period.';
    if(permissions.can_work)handoff.action=jump('Continue recording work','delivery-outcome-editor');
    else if(detail.early_review?.pending?.can_decide)handoff.action=jump('Open early review','delivery-early-review');
  }else if(phase.key==='IN_PROGRESS'||phase.key==='RETURNED'){
    const readyToSubmit=action.period_to.slice(0,10)<=localDate();
    handoff.description=phase.key==='RETURNED'?'Address the reviewer’s comments and submit a corrected outcome and proof.'
      :readyToSubmit?'Record the outcome, attach proof and submit for independent review.'
      :'Record the outcome and attach proof. Submit for review on or after '+date(action.period_to)+'.';
    if(permissions.can_work)handoff.action=jump(phase.key==='RETURNED'?'Go to corrections':'Go to outcome and proof','delivery-outcome-editor');
    if(waitingForProof){
      handoff.next='Record the outcome while proof is collected';
      handoff.description=pendingProof.length===1?'Submit for independent review after the Evidence Owner sends the requested proof.'
        :'Submit for independent review after the remaining Evidence Owners send their proof.';
    }else if(requests.some(request=>request.record_status==='READY')){
      handoff.next='Check the uploaded proof';
      handoff.description='Check the proof and record the outcome before submitting for independent review.';
    }
  }else if(phase.key==='PENDING_VALIDATION'){
    Object.assign(handoff,reviewHandoff(detail,submission,proof));
  }else if(phase.key==='COMPLETED'){
    handoff.description='This period was completed'+(action.completed_at?' on '+date(action.completed_at):'')+'. The outcome and independent review are available below.';
    if(detail.obligation?.record_status==='ACTIVE')handoff.description+=' The obligation remains active.';
  }else if(phase.key==='CANCELLED'){
    handoff.description='The assignment and cancellation decision are available in its recorded history.';
  }else{
    handoff.description='The assignment needs a reporting period and named Compliance reviewer before delivery can proceed.';
  }
  const name=waitingForProof?pendingProof.map(request=>request.assignee_name).join(', '):
    phase.key==='CANCELLATION_PENDING'&&detail.cancellation_request?.approver_name||workResponsible(action,handoff.role);
  const role=waitingForProof?(pendingProof.length===1?'Evidence Owner':'Evidence Owners'):
    phase.key==='CANCELLATION_PENDING'&&detail.cancellation_request?.required_role==='CCO'?'CCO':
    phase.key==='CANCELLATION_PENDING'&&detail.cancellation_request?.stage==='COMPLIANCE_REVIEW'?'Compliance reviewer':roleLabels[handoff.role];
  const stepper=phase.step<0?'':`<ol class="delivery-steps" aria-label="Work progress">${steps.map((label,index)=>
    `<li ${index===phase.step?'aria-current="step"':index<phase.step?'class="is-complete"':''}>
      <span class="delivery-step-number" aria-hidden="true">${index+1}</span>${esc(label)}
      ${index===phase.step?'<span class="sr-only"> · Current stage</span>':index<phase.step?'<span class="sr-only"> · Complete</span>':''}</li>`).join('')}</ol>`;
  return `<section class="delivery-progress" data-stage="${phase.key}" data-tone="${phase.tone}" aria-labelledby="delivery-progress-heading">
    <div class="delivery-progress-grid">
      <div><p class="delivery-progress-label">Current stage</p><h2 id="delivery-progress-heading">${esc(phase.label)}</h2></div>
      ${name?`<div><p class="delivery-progress-label">${phase.key==='UPCOMING'?'Assigned to':'Waiting on'}</p>
        <strong>${esc(name)}</strong>${name!==role?`<p>${esc(role)}</p>`:''}</div>`:''}
      <div class="delivery-progress-next"><p class="delivery-progress-label">Next step</p><strong>${esc(handoff.next)}</strong>
        <p>${esc(handoff.description)}</p>${handoff.action}</div>
    </div>
    ${detail.return_reason&&phase.key==='RETURNED'?`<p class="delivery-progress-reason"><strong>Reviewer’s reason</strong> ${esc(detail.return_reason)}</p>`:''}
    ${stepper}
  </section>`;
}
