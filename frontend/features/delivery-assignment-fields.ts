import {api} from '../core/api.ts';
import {state} from '../core/state.ts';
import {date,esc,field,input,ref,select,title} from '../ui/components.ts';
import {referenceAssignee} from '../ui/reference-options.ts';
import {note} from '../ui/widgets.ts';
import {guidedField} from '../ui/field-guidance.ts';
import {workAndCheckGuide} from './work-context.ts';

const required='required';
export const workDescriptionAttributes='required minlength="10" maxlength="20000"';
export const inputDate=(value)=>String(value||'').slice(0,10);
const assignmentCheckGuide=note('<strong>How to assign this work</strong>'+workAndCheckGuide);

const assignmentGuidance={
  'Named owner': ['Choose the person who will do the work, record the outcome and submit proof for this assignment.', 'Choose the Deposit Operations officer who runs the monthly reconciliation.'],
  'Independent Compliance reviewer': ['Choose an eligible person who can independently review the outcome and proof. The reviewer must differ from the owner and assigner.', 'Use the Compliance officer who checks the reconciliation evidence and returns incomplete work for correction.'],
  'Escalate to': ['Choose the eligible person who receives an escalation if the work or its proof review is overdue.', 'Choose the Deposit Operations lead to follow up if the month-end reconciliation is late.'],
  'Type of work': ['Describe the purpose of this assignment. Use Implementation to put a requirement into effect, Periodic review for recurring work, Corrective to fix a gap, or Follow-up to confirm progress.', 'Choose Periodic review for a reconciliation that runs every month.'],
  'Priority': ['Set the urgency of this work item so teams can review it alongside other assignments.', 'Choose High for a time-sensitive correction to a customer disclosure.'],
  'Evidence type': ['Choose the category of proof the owner is expected to submit. If you link a reusable check, use the evidence type required by that check.', 'For an exception report exported from the banking system, use the bank’s configured evidence type for system reports.'],
  'Period starts': ['The reporting period is the activity window the outcome and proof must cover. Enter its first and last days in the period fields.', 'For the January reconciliation, enter 1 January as the start and 31 January as the end.'],
  'Internal target date': ['Set the bank’s deadline for the assignment. It must be on or after the period end and within any applicable approved regulatory deadline.', 'For a period ending 31 January with a regulatory deadline of 15 February, set an internal target of 7 February.'],
  'Work instructions': ['Describe the action this department should carry out and any activity limits it needs to follow.', 'Reconcile January suspense-account entries and record any item outstanding more than seven days.'],
  'Proof instructions': ['Describe which evidence will let an independent reviewer verify the work and its reporting period.', 'Attach the January reconciliation report and the signed exception log.'],
} as const;

export function assignmentField(label:keyof typeof assignmentGuidance,control:string){
  const [context,example]=assignmentGuidance[label];
  return guidedField(label,control,context,example);
}

export function assignmentChecks(mappings,selectedIds:string[]=[]){
  const checks=mappings.filter(mapping=>mapping.control_status==='IMPLEMENTED');
  const selected=new Set(selectedIds);
  const unavailable=selectedIds.some(id=>!checks.some(mapping=>mapping.id===id));
  return `<section class="full assignment-checks">
    ${assignmentCheckGuide}
    ${unavailable?note('A check from the original assignment is unavailable here. Review the work and proof instructions before assigning.','warn'):''}
    ${checks.length?`<details class="assignment-check-options" ${checks.some(mapping=>selected.has(mapping.id))?'open':''}>
      <summary>Add a reusable check (optional)</summary>
      <div class="cm-mapping-choices">${checks.map(mapping=>`<label class="cm-mapping-choice">
        <input type="checkbox" name="control_mapping_ids" value="${esc(mapping.id)}" ${selected.has(mapping.id)?'checked':''}>
        <span>${esc(mapping.control_code)} · ${esc(mapping.control_title)}
        <small>Revision ${esc(mapping.control_version)} · ${esc(title(mapping.coverage_type))} coverage · ${esc(ref('evidence_type',mapping.evidence_type_id))}</small>
        ${mapping.gap_description?`<small>${esc(mapping.gap_description)}</small>`:''}</span></label>`).join('')}</div>
    </details>`:''}
  </section>`;
}

export function assignmentValidationNotice(required:boolean){
  return required?`<div class="full" data-assignment-validation-notice>${note(
    '<strong>Testing or certification required by the obligation</strong><p>A Compliance reviewer must accept a separate passing result before this work can close.</p>',
  )}</div>`:'';
}

export const assignmentRoles=(obligation,unit,roles)=>Promise.all(roles.map(role=>
  api('/actions/assignees?'+new URLSearchParams({obligation_id:obligation,unit_id:unit,role}))));
export const assignmentPeople=(obligation,unit,owners,reviewers,selection)=>[
  assignmentField('Named owner',select('owner_user_id',owners,selection.owner_user_id,'option_label',
    required+' '+referenceAssignee('OWNER','',false,unit,obligation))),
  assignmentField('Independent Compliance reviewer',select('reviewer_user_id',reviewers.filter(user=>user.id!==state.identity.user.id),
    selection.reviewer_user_id,'full_name',required+' '+referenceAssignee('REVIEWER','',true,unit,obligation))),
].join('');

export function assignmentDateField(label:string,name:string,value:string,minimum='',maximum='',error='',prefix='delivery',edited=false,locked=false){
  const errorId=prefix+'-'+name+'-error';
  const limits=`${minimum?` min="${esc(minimum)}"`:''}${maximum?` max="${esc(maximum)}"`:''}`;
  const control=input(name,value,'date',`${locked?'readonly':'required'}${limits} aria-describedby="${errorId}"${error?' aria-invalid="true"':''}${edited?' data-target-edited="1"':''}`);
  return `<div>${name==='due_date'?guidedField(label,control,...assignmentGuidance['Internal target date']):field(label,control)}
    <span id="${errorId}" class="delivery-date-error" data-assignment-date-error="${esc(name)}" aria-live="polite">${esc(error)}</span></div>`;
}

export function assignmentDateErrors(start:string,end:string,target:string,regulatoryTarget='',fixedTarget=''){
  let periodError='';
  if(start&&end&&end<start)periodError='Choose '+date(start)+' or later for the period end.';
  else if(fixedTarget&&end>fixedTarget)periodError='Choose '+date(fixedTarget)+' or earlier for the period end. This is the current internal target date.';
  else if(regulatoryTarget&&end>regulatoryTarget)periodError='The approved regulatory deadline of '+date(regulatoryTarget)+' falls before the period ends. Review the reporting period and deadline.';
  let targetError='';
  if(!periodError&&target){
    if(end&&target<end)targetError='Choose '+date(end)+' or later for the internal target. The current target falls before the period ends.';
    else if(regulatoryTarget&&target>regulatoryTarget)targetError='Choose '+date(regulatoryTarget)+' or earlier for the internal target. This is the regulatory deadline.';
  }
  return {periodError,targetError};
}

function applyAssignmentDeadline(form:HTMLFormElement,start:string,end:string,target:HTMLInputElement){
  const dates=form.querySelector<HTMLElement>('[data-source-regulatory-due]');
  if(!dates)return;
  const {sourceRegulatoryDue,expiredPeriodCutoff,taskDue,copiedTarget}=dates.dataset;
  const due=expiredPeriodCutoff&&start>expiredPeriodCutoff?'':sourceRegulatoryDue;
  if(target.max===due)return;
  target.max=due;
  dates.querySelector<HTMLElement>('[data-assignment-deadline]').hidden=!due;
  if(!target.dataset.targetEdited){
    const inherited=[taskDue,due].filter(Boolean).sort()[0];
    target.value=inherited||(copiedTarget&&copiedTarget>=end?copiedTarget:'');
  }
}

export function checkAssignmentDates(form:HTMLFormElement){
  const start=form.elements.namedItem('period_from') as HTMLInputElement;
  const end=form.elements.namedItem('period_to') as HTMLInputElement;
  const target=form.elements.namedItem('due_date') as HTMLInputElement|null;
  const fixedTarget=form.querySelector<HTMLElement>('[data-current-target]')?.dataset.currentTarget;
  if(target)applyAssignmentDeadline(form,start.value,end.value,target);
  const regulatoryTarget=target?.max;
  end.min=start.value;
  end.max=fixedTarget||regulatoryTarget||'';
  if(target)target.min=end.value;
  const {periodError,targetError}=assignmentDateErrors(start.value,end.value,target?.value||'',regulatoryTarget,fixedTarget);
  for(const [control,error] of [[end,periodError],[target,targetError]] as const){
    if(!control)continue;
    control.setCustomValidity(error);
    if(error)control.setAttribute('aria-invalid','true');
    else control.removeAttribute('aria-invalid');
    const feedback=form.querySelector('[data-assignment-date-error='+control.name+']');
    if(feedback.textContent!==error)feedback.textContent=error;
  }
  return !periodError&&!targetError;
}

