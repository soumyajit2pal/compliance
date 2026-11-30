import {api} from '../core/api.ts';
import {state} from '../core/state.ts';
import {date,esc,field,input,ref,select,title} from '../ui/components.ts';
import {referenceAssignee} from '../ui/reference-options.ts';
import {note} from '../ui/widgets.ts';
import {workAndCheckGuide} from './work-context.ts';

const required='required';
export const workDescriptionAttributes='required minlength="10" maxlength="20000"';
export const inputDate=(value)=>String(value||'').slice(0,10);
const assignmentCheckGuide=note('<strong>How to assign this work</strong>'+workAndCheckGuide);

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
  field('Named owner',select('owner_user_id',owners,selection.owner_user_id,'option_label',
    required+' '+referenceAssignee('OWNER','',false,unit,obligation))),
  field('Independent Compliance reviewer',select('reviewer_user_id',reviewers.filter(user=>user.id!==state.identity.user.id),
    selection.reviewer_user_id,'full_name',required+' '+referenceAssignee('REVIEWER','',true,unit,obligation))),
].join('');

export function assignmentDateField(label:string,name:string,value:string,minimum='',maximum='',error='',prefix='delivery',edited=false){
  const errorId=prefix+'-'+name+'-error';
  const limits=`${minimum?` min="${esc(minimum)}"`:''}${maximum?` max="${esc(maximum)}"`:''}`;
  return `<div>${field(label,input(name,value,'date',`required${limits} aria-describedby="${errorId}"${error?' aria-invalid="true"':''}${edited?' data-target-edited="1"':''}`))}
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

