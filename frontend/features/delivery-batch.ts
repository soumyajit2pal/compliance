import {api} from '../core/api.ts';
import {state} from '../core/state.ts';
import {area,button,date,esc,fixedSelect,input,link,organisationScopeLabel,ref,select,title} from '../ui/components.ts';
import {close,modal} from '../ui/dialog.ts';
import {captureCustom,customFieldGroup} from '../ui/dropdown-fields.ts';
import {icon} from '../ui/icons.ts';
import {heading} from '../ui/layout.ts';
import {referenceAssignee,referenceSelect,unavailableSelection} from '../ui/reference-options.ts';
import {note,panel,table} from '../ui/widgets.ts';
import {assignmentDateErrors,assignmentDateField,assignmentField,assignmentPeople,assignmentRoles,checkAssignmentDates,
  assignmentChecks,assignmentValidationNotice,inputDate,workDescriptionAttributes} from './delivery-assignment-fields.ts';

const types=['IMPLEMENTATION','PERIODIC_REVIEW','CORRECTIVE','FOLLOW_UP'];
const priorities=['CRITICAL','HIGH','MEDIUM','LOW'];
const required='required';
const copyGroups=[
  {id:'period',label:'Reporting period',fields:['period_from','period_to']},
  {id:'target',label:'Internal target date',fields:['due_date']},
  {id:'type',label:'Type of work',fields:['action_type']},
  {id:'priority',label:'Priority',fields:['priority']},
  {id:'evidence',label:'Evidence type',fields:['evidence_type_id']},
  {id:'instructions',label:'Work and proof instructions',fields:['description','evidence_requirement']},
];
const copyFieldLabel={period_from:'Period starts',period_to:'Period ends',due_date:'Internal target date',
  action_type:'Type of work',priority:'Priority',evidence_type_id:'Evidence type',
  description:'Work instructions',evidence_requirement:'Proof instructions'};
const periodFields=['period_from','period_to','action_type'] as const;

type DepartmentDraft={
  period_from:string; period_to:string; due_date:string; action_type:string; priority:string;
  evidence_type_id:string; owner_user_id:string; reviewer_user_id:string; escalation_user_id:string;
  description:string; evidence_requirement:string;
  control_mapping_ids:string[]; custom_fields:Record<string,string|null>;
};
type Department={
  unit:string;
  defaults:any; owners:any[]; reviewers:any[]; escalations:any[]; mappings:any[];
  draft:DepartmentDraft; targetEdited?:boolean;
};
type WorkReference={id:string;code:string;unit_id:string};
type WorkConflict={id:string;code:string}|{historical_record_id:string};
type ReviewRow={unit:string;issues:string[];existing?:WorkConflict};
type CopyChange={unit:string;field:string;before:string;after:string};
type Workspace={
  id:string; key:string; step:'departments'|'details'|'review'|'saved';
  selected:string[]; active?:string; departments:Map<string,Department>;
  review:ReviewRow[]; copyChanges?:CopyChange[]; results?:WorkReference[]; status?:string; saveError?:string;
};

const current=():Workspace=>state.view.deliveryBatch;
const choices=(options,preferred='')=>options.some(person=>person.id===preferred)?preferred:options.length===1?options[0].id:'';
const reviewDate=(draft:DepartmentDraft)=>Object.fromEntries(periodFields.map(key=>[key,draft[key]]));
const blank=(value:string)=>!value?.trim();
const textLength=(value:string)=>[...value.trim()].length;
const label=(unit:string)=>organisationScopeLabel(unit);
const departmentCount=(count:number)=>`${count} ${count===1?'department':'departments'} selected`;
const routeFor=(path:string,params:Record<string,string>)=>path+'?'+new URLSearchParams(params);
const applicableDeadline=(defaults,start:string)=>inputDate(defaults.expired_period_cutoff&&start>inputDate(defaults.expired_period_cutoff)
  ?'' : defaults.source_regulatory_due_date??defaults.regulatory_due_date);

async function loadDepartment(obligation:string,unit:string):Promise<Department>{
  const params={obligation_id:obligation,unit_id:unit};
  const [defaults,[owners,eligibleReviewers,escalations],mappings]=await Promise.all([
    api(routeFor('/actions/assignment-defaults',params)),
    assignmentRoles(obligation,unit,['OWNER','REVIEWER','ESCALATION']),
    api(routeFor('/action-control-options',{obligation_id:obligation,department:unit})),
  ]);
  const reviewers=eligibleReviewers.filter(person=>person.id!==state.identity?.user.id);
  return {unit,defaults,owners,reviewers,escalations,mappings,draft:{
    period_from:inputDate(defaults.period_from),period_to:inputDate(defaults.period_to),due_date:inputDate(defaults.due_date),
    action_type:'IMPLEMENTATION',priority:defaults.priority,evidence_type_id:'',
    owner_user_id:choices(owners,defaults.work_owner_user_id),reviewer_user_id:choices(reviewers,defaults.compliance_reviewer_user_id),
    escalation_user_id:choices(escalations),description:defaults.description,evidence_requirement:defaults.evidence_requirement,
    control_mapping_ids:[],custom_fields:{},
  }};
}

async function loadSelection(batch:Workspace,selected:string[]){
  const missing=selected.filter(unit=>!batch.departments.has(unit));
  for(let start=0;start<missing.length;start+=4){
    const rows=await Promise.all(missing.slice(start,start+4).map(unit=>loadDepartment(batch.id,unit)));
    for(const row of rows)batch.departments.set(row.unit,row);
  }
  batch.selected=selected;
  if(!selected.includes(batch.active))batch.active=selected[0];
  batch.step='details';
}

function scopePicker(batch:Workspace,units:string[]){
  const count=batch.selected.length;
  return panel('Choose departments',`<form id="delivery-batch-setup">
    <fieldset class="assignment-department-picker"><legend class="sr-only">Departments to receive work</legend>
      <div class="assignment-department-choices">
      ${units.map(unit=>`<label class="assignment-department-choice"><input type="checkbox" name="department" value="${esc(unit)}"
        ${batch.selected.includes(unit)?'checked':''}><span>${esc(label(unit))}</span></label>`).join('')}
    </div></fieldset>
    <p class="field-hint" data-assignment-error role="alert"></p>
    <div class="assignment-picker-footer">
      <p class="muted" data-department-count role="status">${departmentCount(count)}</p>
      <div class="actions">
        ${link('actions/new','Change obligation','text-link')} ${link('actions','Cancel','text-link')}
        <button type="submit" class="btn primary" ${count&&count<=50?'':'disabled'}>Continue</button>
      </div>
    </div>
  </form>`,{sub:'Each selected department gets its own work item.',explanation:[
    ['Which departments to select','Choose the eligible departments that each need to carry out this obligation during the period.'],
    ['Example','Select Deposit Operations and Branch Operations if each team needs to submit its own January reconciliation.'],
  ]});
}

function dateFields(row:Department,prefix:string){
  const {draft,defaults}=row;
  const cap=applicableDeadline(defaults,draft.period_from);
  const {periodError,targetError}=assignmentDateErrors(draft.period_from,draft.period_to,draft.due_date,cap);
  return `<fieldset class="full delivery-dates" data-source-regulatory-due="${esc(inputDate(defaults.source_regulatory_due_date??defaults.regulatory_due_date))}"
    data-expired-period-cutoff="${esc(inputDate(defaults.expired_period_cutoff))}" data-task-due="${esc(inputDate(defaults.task_due_date))}">
    <legend>Reporting period and target</legend>
    <div class="form-grid">
      ${assignmentField('Period starts',input('period_from',draft.period_from,'date',required))}
      ${assignmentDateField('Period ends','period_to',draft.period_to,draft.period_from,cap,periodError,prefix)}
      ${assignmentDateField('Internal target date','due_date',draft.due_date,draft.period_to,cap,targetError,prefix,row.targetEdited)}
    </div>
    ${defaults.historical_period_suggestion?'<p class="muted">Suggested from the first uncovered period in this department’s compliance history. You can edit either date.</p>':
      defaults.period_from&&defaults.period_to?'<p class="muted">The obligation’s frequency suggests this period. You can edit either date.</p>':''}
    ${defaults.task_due_date?`<p class="muted">Obligation due date <strong>${date(defaults.task_due_date)}</strong></p>`:''}
    <p class="muted" data-assignment-deadline ${cap?'':'hidden'}>Approved regulatory deadline <strong>${date(defaults.source_regulatory_due_date??defaults.regulatory_due_date)}</strong></p>
  </fieldset>`;
}

function departmentForm(batch:Workspace,row:Department,index:number){
  const {draft,defaults,owners,reviewers,escalations,unit}=row;
  const prefix=index?'delivery-'+index:'delivery';
  const answers=Object.fromEntries(Object.entries(draft.custom_fields).filter(([,code])=>code).map(([key,code])=>
    [key,{code,label:code,field_label:key}]));
  return `<form id="${prefix}-assign" class="form-grid" data-department-assignment="${esc(unit)}">
    ${assignmentPeople(batch.id,unit,owners,reviewers,draft)}
    ${assignmentField('Escalate to',select('escalation_user_id',escalations,draft.escalation_user_id,'full_name',
      required+' '+referenceAssignee('ESCALATION','',false,unit,batch.id)))}
    ${assignmentField('Type of work',fixedSelect('action_type',types,draft.action_type,required))}
    ${assignmentField('Priority',fixedSelect('priority',priorities,draft.priority,required))}
    ${assignmentField('Evidence type',referenceSelect('evidence_type_id','evidence_type',draft.evidence_type_id,required))}
    ${dateFields(row,prefix)}
    <details class="full delivery-assignment-context" ${draft.description!==defaults.description||draft.evidence_requirement!==defaults.evidence_requirement?'open':''}>
      <summary>Adjust instructions for this assignment</summary>
      <div class="form-grid">
        ${assignmentField('Work instructions',area('description',draft.description,workDescriptionAttributes))}
        ${assignmentField('Proof instructions',area('evidence_requirement',draft.evidence_requirement,'required minlength="10" maxlength="10000"'))}
      </div>
    </details>
    ${assignmentChecks(row.mappings,draft.control_mapping_ids)}
    ${customFieldGroup('action',answers)}
  </form>`;
}

function detailsPage(batch:Workspace,canChooseDepartments:boolean){
  const defaults=batch.departments.get(batch.selected[0]).defaults;
  const multiple=batch.selected.length>1;
  const selectors=multiple?`<div role="tablist" class="assignment-tabs" aria-label="Department assignments">
    ${batch.selected.map((unit,index)=>`<button type="button" role="tab" id="assignment-tab-${index}" aria-controls="assignment-panel-${index}"
      aria-selected="${unit===batch.active}" tabindex="${unit===batch.active?0:-1}" data-action="assignment-tab" data-department-tab="${esc(unit)}">${esc(label(unit))}</button>`).join('')}
  </div>`:'';
  return `<section class="delivery-assignment-context" aria-labelledby="delivery-inherited">
    <h2 id="delivery-inherited">From the approved obligation</h2>
    <dl class="form-grid">
      <div><dt>What needs to be done</dt><dd>${esc(defaults.description)}</dd></div>
      <div><dt>Proof needed</dt><dd>${esc(defaults.evidence_requirement)}</dd></div>
    </dl>
  </section>`+
  assignmentValidationNotice(defaults.testing_or_certification_required)+
  panel(multiple?'Department details':'Assignment for '+label(batch.selected[0]),selectors+`<p class="field-hint" data-assignment-status role="status">${esc(batch.status||'')}</p>`+
    batch.selected.map((unit,index)=>`<section id="assignment-panel-${index}" data-assignment-panel="${esc(unit)}"
        ${multiple?`role="tabpanel" aria-labelledby="assignment-tab-${index}"`:`aria-label="${esc(label(unit))}"`}
        ${unit===batch.active?'':'hidden'}>
      ${multiple?`<div class="assignment-tab-header"><h3>${esc(label(unit))}</h3>
        ${button('assignment-copy','Copy to other departments')}</div>`:''}
      ${batch.departments.get(unit).defaults.covered_activities?`<dl class="delivery-assignment-context"><div><dt>Covered activities and limits</dt><dd>${esc(batch.departments.get(unit).defaults.covered_activities)}</dd></div></dl>`:''}
      ${departmentForm(batch,batch.departments.get(unit),index)}
    </section>`).join('')+
    `<div class="actions assignment-footer">${canChooseDepartments?button('assignment-edit-departments','Edit departments'):
      link('actions/new','Change obligation','text-link')}
      ${button('assignment-review','Review assignments','','primary')} ${link('actions','Cancel','text-link')}</div>`);
}

function readDraft(form:HTMLFormElement,row:Department){
  const due=form.elements.namedItem('due_date') as HTMLInputElement;
  checkAssignmentDates(form);
  const fields=new FormData(form);
  const draft=row.draft;
  for(const key of Object.keys(draft)){
    if(key==='control_mapping_ids'||key==='custom_fields')continue;
    draft[key]=String(fields.get(key)??'');
  }
  draft.control_mapping_ids=fields.getAll('control_mapping_ids').map(String);
  draft.custom_fields=captureCustom(form);
  row.targetEdited=Boolean(due.dataset.targetEdited);
}

function formsFor(workspace:HTMLElement,batch:Workspace){
  return [...workspace.querySelectorAll<HTMLFormElement>('[data-department-assignment]')].map(form=>{
    const row=batch.departments.get(form.dataset.departmentAssignment);
    readDraft(form,row);
    return {row,form};
  });
}

function fieldIssues(row:Department,form:HTMLFormElement){
  const {draft,defaults,mappings}=row;
  const {periodError,targetError}=assignmentDateErrors(draft.period_from,draft.period_to,draft.due_date,applicableDeadline(defaults,draft.period_from));
  const issues=[periodError,targetError].filter(Boolean);
  if(!draft.period_from||!draft.period_to)issues.push('Enter both reporting period dates.');
  if(!draft.due_date)issues.push('Enter an internal target date.');
  if(!draft.owner_user_id||!draft.reviewer_user_id||!draft.escalation_user_id)issues.push('Choose an eligible person for each responsibility.');
  if(draft.owner_user_id&&draft.owner_user_id===draft.reviewer_user_id)issues.push('Choose a reviewer independent of the work owner.');
  if(!draft.evidence_type_id)issues.push('Choose an evidence type.');
  if(draft.evidence_type_id&&mappings.some(mapping=>draft.control_mapping_ids.includes(mapping.id)&&mapping.evidence_type_id!==draft.evidence_type_id))
    issues.push('Choose the evidence type required by every selected check.');
  if(textLength(draft.description)<10||textLength(draft.description)>20000||
      textLength(draft.evidence_requirement)<10||textLength(draft.evidence_requirement)>10000)
    issues.push('Complete the work and proof instructions within the displayed limits.');
  for(const control of form.querySelectorAll<HTMLSelectElement>('select')){
    if(unavailableSelection(control)||(control.hasAttribute('data-custom-field')&&control.required&&!control.value))
      issues.push(`Review ${control.labels?.[0]?.textContent?.replace(/\s*\*\s*$/,'').trim() || 'the unavailable option'}.`);
  }
  return [...new Set(issues)];
}

async function reviewAssignments(batch:Workspace,workspace:HTMLElement){
  const rows=formsFor(workspace,batch);
  const filters=new Map<string,Record<string,string>>();
  for(const {row} of rows){
    const draft=row.draft;
    if(draft.period_from&&draft.period_to&&draft.period_from<=draft.period_to)
      filters.set(JSON.stringify(reviewDate(draft)),reviewDate(draft));
  }
  const results=new Map<string,any[]>();
  const list=[...filters];
  for(let start=0;start<list.length;start+=4){
    await Promise.all(list.slice(start,start+4).map(async ([key,filter])=>{
      results.set(key,await api(routeFor('/actions/assignment-conflicts',{obligation_id:batch.id,...filter})));
    }));
  }
  if(!workspace.isConnected||current()!==batch)return false;
  batch.review=rows.map(({row,form})=>({unit:row.unit,issues:fieldIssues(row,form),
    existing:results.get(JSON.stringify(reviewDate(row.draft)))?.find(item=>item.owner_unit_id===row.unit)}));
  batch.step='review';
  batch.saveError='';
  return true;
}

function reviewPage(batch:Workspace){
  const open=batch.review.filter(row=>!row.existing);
  const includesHistory=batch.review.some(row=>row.existing&&'historical_record_id' in row.existing);
  const canSave=open.length>0&&open.every(row=>!row.issues.length);
  const rows=batch.review.map(({unit,issues,existing})=>{
    const row=batch.departments.get(unit),draft=row.draft;
    const owner=row.owners.find(person=>person.id===draft.owner_user_id);
    const workMode=draft.control_mapping_ids.length? 'Includes a reusable check':'Direct work';
    const status=existing?'historical_record_id' in existing
      ?'Overlaps verified historical compliance · '+link('obligations/'+batch.id+'?tab=historical-compliance','View history','text-link')
      :`Already assigned · ${link('actions/'+existing.id,existing.code,'text-link')}`:
      issues.length?`<ul class="assignment-review-issues">${issues.map(issue=>`<li>${esc(issue)}</li>`).join('')}</ul>`:`Ready to assign <small class="assignment-review-mode">${workMode}</small>`;
    return [esc(label(unit)),esc(owner?.option_label||owner?.full_name||'—'),
      draft.period_from&&draft.period_to?date(draft.period_from)+' – '+date(draft.period_to):'—',
      date(draft.due_date),esc(title(draft.action_type)),status,
      button('assignment-edit-tab','Edit',`data-unit="${esc(unit)}" aria-label="Edit ${esc(label(unit))}"`,'small')];
  });
  return panel('Review assignments',
    (batch.saveError?note(esc(batch.saveError),'warn'):'')+
    table(['Department','Named owner','Reporting period','Internal target','Type of work','Status','Actions'],rows,
      {summary:false,caption:'Assignments by department',rowHeaders:true})+
    `<p class="muted">${open.length?('The portal will create '+open.length+(open.length===1?' separate work item.':' separate work items.')):
      includesHistory?'Each selected period is already assigned or overlaps verified historical compliance.':'Each selected department already has work for its reporting period.'}
      ${open.length<rows.length?(includesHistory?'Already assigned or overlapping periods will be skipped.':'Existing assignments will be skipped.'):''}</p>
    <form id="delivery-batch-confirm" class="actions assignment-footer">
      ${button('assignment-edit-tab','Back to department details')}
      ${open.length?`<button type="submit" class="btn primary" ${canSave?'':'disabled'}>${open.length===1?'Assign and notify owner':`Assign work to ${open.length} departments`}</button>`:''}
    </form>`);
}

export async function assignmentWorkspace(query:URLSearchParams){
  const id=query.get('obligation');
  const key=JSON.stringify([id,state.identity?.user.id,state.identity?.delegation?.id,query.get('department')]);
  const before=state.routeNumber;
  const scopes=await api(routeFor('/actions/assignment-scopes',{obligation_id:id}));
  const header=heading('Assign work',scopes.title,link('obligations/'+id,'View approved requirement','btn'));
  if(before!==state.routeNumber)return '';
  const covered=new Set<string>(scopes.historically_covered_unit_ids||[]);
  const assignable=scopes.unit_ids.filter(unit=>!covered.has(unit));
  const historyLink=link('obligations/'+id+'?tab=historical-compliance','View historical compliance','text-link');
  if(!assignable.length&&covered.size)return header+panel('One-time work already verified',
    note('Verified historical compliance covers this one-time requirement in each available department.')+historyLink);
  if(!assignable.length)return header+panel('No assignable work scopes',
    note('There is no currently applicable department where your role can assign this work.')+link('actions/new','Change obligation','text-link'));
  let batch=current();
  const isNew=batch?.key!==key;
  const requestedDepartment=query.get('department');
  if(isNew){
    batch={key,id,step:'departments',selected:[],departments:new Map(),review:[]};
  }
  const stillAvailable=batch.selected.filter(unit=>assignable.includes(unit));
  if(batch.step!=='saved'&&stillAvailable.length!==batch.selected.length){
    batch.step='departments';
    batch.selected=stillAvailable;
  }
  if(batch.step==='departments'){
    if(assignable.length===1)await loadSelection(batch,[assignable[0]]);
    else if(isNew&&assignable.includes(requestedDepartment))await loadSelection(batch,[requestedDepartment]);
  }
  if(before!==state.routeNumber)return '';
  state.view.deliveryBatch=batch;
  const body=batch.step==='departments'?scopePicker(batch,assignable):batch.step==='details'?detailsPage(batch,assignable.length>1):
    batch.step==='review'?reviewPage(batch):panel('Work assigned',`<ul class="assignment-result-list">${batch.results.map(work=>`<li>
      ${esc(label(work.unit_id))} · ${link('actions/'+work.id,work.code,'text-link')}</li>`).join('')}</ul>
      <div class="actions">${link('actions?obligation='+encodeURIComponent(id),'Open the work tracker','btn primary')}
        ${button('assignment-restart','Assign more work')}</div>`);
  const coverageNotice=covered.size?note('One-time work already verified for '+esc([...covered].map(label).join(', '))+'. '+historyLink):'';
  return header+coverageNotice+`<div id="assignment-workspace">${body}</div>`;
}

function activateTab(tab:HTMLButtonElement,focus=true){
  const batch=current(),unit=tab.dataset.departmentTab;
  batch.active=unit;
  const workspace=tab.closest('#assignment-workspace');
  for(const item of workspace.querySelectorAll<HTMLButtonElement>('[data-department-tab]')){
    item.setAttribute('aria-selected',String(item===tab));
    item.tabIndex=item===tab?0:-1;
  }
  for(const panel of workspace.querySelectorAll<HTMLElement>('[data-assignment-panel]'))panel.hidden=panel.dataset.assignmentPanel!==unit;
  if(focus)tab.focus();
}

function copyValue(key:string,value:string){
  if(blank(value))return 'Blank';
  if(['period_from','period_to','due_date'].includes(key))return date(value);
  if(['action_type','priority'].includes(key))return title(value);
  if(key==='evidence_type_id')return ref('evidence_type',value);
  return value;
}

function copyPicker(batch:Workspace,trigger:HTMLElement){
  const checkboxes=(name:'group'|'destination',entries:string[][])=>entries.map(([value,text])=>`
    <label class="assignment-copy-choice">
      <input type="checkbox" name="${name}" value="${esc(value)}">
      <span>${esc(text)}</span>
    </label>`).join('');
  const destinations=batch.selected.filter(unit=>unit!==batch.active);
  modal('Copy to other departments',`
    <div class="assignment-copy-groups">
      <fieldset class="assignment-copy-group"><legend>Fields to copy</legend>
        ${checkboxes('group',copyGroups.map(group=>[group.id,group.label]))}
      </fieldset>
      <fieldset class="assignment-copy-group"><legend>Destination departments</legend>
        ${checkboxes('destination',destinations.map(unit=>[unit,label(unit)]))}
      </fieldset>
    </div>
    <p class="assignment-copy-note">${icon('info')}
      <span>Choose owners, reviewers, escalation contacts and linked checks in each department’s tab.</span>
    </p>
    <p class="assignment-copy-error" data-assignment-error role="alert"></p>
  `,'assignment-copy-preview','Preview copy',`From ${label(batch.active)}`,trigger);
}

export function assignmentWorkspaceHandlers(render){
  const refresh=async(focusTab=false)=>{
    await render();
    const target=focusTab?document.querySelector<HTMLElement>('[data-department-tab][aria-selected=true]'):
      document.querySelector<HTMLElement>('#assignment-workspace .panel-head h2');
    if(target){
      if(!focusTab)target.tabIndex=-1;
      target.focus();
    }
  };
  const withWorkspaceBusy=async(trigger:HTMLElement,work:()=>Promise<void>)=>{
    const workspace=trigger.closest<HTMLElement>('#assignment-workspace');
    if(workspace.inert)return;
    workspace.inert=true;
    try{await work();}finally{workspace.inert=false;}
  };
  document.addEventListener('change',({target})=>{
    if(!(target instanceof HTMLInputElement)||target.name!=='department'||target.form?.id!=='delivery-batch-setup')return;
    const form=target.form;
    const count=form.querySelectorAll('input[name=department]:checked').length;
    form.querySelector('[data-department-count]').textContent=departmentCount(count);
    form.querySelector<HTMLButtonElement>('button[type=submit]').disabled=!count||count>50;
    form.querySelector('[data-assignment-error]').textContent=count>50?'Select up to 50 departments.':'';
  });
  document.addEventListener('keydown',event=>{
    const tab=(event.target as HTMLElement).closest<HTMLButtonElement>('[data-department-tab]');
    if(!tab||!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
    const tabs=[...tab.parentElement.querySelectorAll<HTMLButtonElement>('[data-department-tab]')];
    const index=event.key==='Home'?0:event.key==='End'?tabs.length-1:
      (tabs.indexOf(tab)+(event.key==='ArrowLeft'?-1:1)+tabs.length)%tabs.length;
    event.preventDefault();
    activateTab(tabs[index]);
  });
  return {actions:{
    'assignment-tab':(_data,trigger)=>activateTab(trigger),
    'assignment-edit-departments':async(_data,trigger)=>{
      const batch=current();
      formsFor(trigger.closest('#assignment-workspace'),batch);
      batch.step='departments';
      await refresh();
    },
    'assignment-edit-tab':async({unit})=>{
      const batch=current();
      batch.active=unit||batch.active;
      batch.step='details';
      await refresh(batch.selected.length>1);
    },
    'assignment-review':(_data,trigger)=>withWorkspaceBusy(trigger,async()=>{
      if(await reviewAssignments(current(),trigger.closest('#assignment-workspace')))await refresh();
    }),
    'assignment-copy':(_data,trigger)=>{
      const batch=current();
      formsFor(trigger.closest('#assignment-workspace'),batch);
      copyPicker(batch,trigger);
    },
    'assignment-restart':async()=>{
      delete state.view.deliveryBatch;
      await refresh();
    },
  },forms:{
    'delivery-batch-setup':(form:HTMLFormElement)=>withWorkspaceBusy(form,async()=>{
      const units=new FormData(form).getAll('department').map(String);
      if(!units.length||units.length>50){
        form.querySelector('[data-assignment-error]').textContent='Select between 1 and 50 departments.';
        return;
      }
      const batch=current();
      batch.status='';
      await loadSelection(batch,units);
      if(form.isConnected&&current()===batch)await refresh(units.length>1);
    }),
    'assignment-copy-preview':(form:HTMLFormElement)=>{
      const batch=current(),fields=new FormData(form);
      const selected=fields.getAll('group');
      const destinations=batch.selected.filter(unit=>unit!==batch.active&&fields.getAll('destination').includes(unit));
      if(!selected.length||!destinations.length){
        form.querySelector('[data-assignment-error]').textContent='Choose at least one field and one destination.';
        return;
      }
      const source=batch.departments.get(batch.active).draft;
      batch.copyChanges=destinations.flatMap(unit=>copyGroups.filter(group=>selected.includes(group.id))
        .flatMap(group=>group.fields.map(field=>({unit,field,before:batch.departments.get(unit).draft[field],after:source[field]}))))
        .filter(change=>change.before!==change.after);
      if(!batch.copyChanges.length){
        form.querySelector('[data-assignment-error]').textContent='The selected fields already match in those departments.';
        return;
      }
      modal('Review copy',`<p>These fields will be replaced with the values below.</p>`+
        table(['Department','Field','Current value','Copy value'],batch.copyChanges.map(change=>[
          esc(label(change.unit)),esc(copyFieldLabel[change.field]),esc(copyValue(change.field,change.before)),
          esc(copyValue(change.field,change.after))]),{summary:false,caption:'Fields to copy',tableClass:'assignment-copy-preview'}),
        'assignment-copy-confirm','Apply copy',label(batch.active));
    },
    'assignment-copy-confirm':async()=>{
      const batch=current();
      const changes=batch.copyChanges||[];
      for(const change of changes){
        const row=batch.departments.get(change.unit);
        row.draft[change.field]=change.after;
        if(change.field==='due_date')row.targetEdited=true;
      }
      const count=new Set(changes.map(change=>change.unit)).size;
      batch.status=`Copied selected fields to ${count} ${count===1?'department':'departments'}.`;
      delete batch.copyChanges;
      close();
      await refresh(batch.selected.length>1);
    },
    'delivery-batch-confirm':(form:HTMLFormElement)=>withWorkspaceBusy(form,async()=>{
      const batch=current(),open=batch.review.filter(row=>!row.existing);
      const request=state.routeNumber,hash=location.hash;
      const isCurrent=()=>current()===batch&&form.isConnected&&request===state.routeNumber&&hash===location.hash;
      if(!open.length||open.some(row=>row.issues.length))return;
      const assignments=open.map(({unit})=>{
        const {draft,defaults}=batch.departments.get(unit);
        return {...draft,owner_unit_id:unit,obligation_id:batch.id,
          description:draft.description===defaults.description?undefined:draft.description,
          evidence_requirement:draft.evidence_requirement===defaults.evidence_requirement?undefined:draft.evidence_requirement};
      });
      try{
        const {items}=await api('/actions/batch','POST',{assignments});
        if(!isCurrent())return;
        delete state.view.deliveryBatch;
        if(batch.selected.length===1){location.hash='actions/'+items[0].id;return;}
        batch.step='saved';
        batch.results=items;
        state.view.deliveryBatch=batch;
      }catch(error){
        if(!isCurrent())return;
        if(!error.unitId)throw error;
        const row=batch.review.find(entry=>entry.unit===error.unitId);
        if(!row)throw error;
        row.issues.push(error.message);
        batch.saveError='No work was assigned. Edit the highlighted department and review the assignments again.';
      }
      await refresh();
    }),
  }};
}
