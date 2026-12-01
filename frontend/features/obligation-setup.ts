import { referenceSelect } from '../ui/reference-options.ts';
/** The guided editor reuses the existing native fields, lookup and governed save contracts. */
import { state } from '../core/state.ts';
import { timingEntries } from './obligation-summary.ts';
import { esc,ref,field,input,select,fixedSelect,area,button,link,date,options } from '../ui/components.ts';
import { detailFields, note } from '../ui/widgets.ts';
import { primaryBusinessOwnerFields } from './obligation-accountability.ts';
import { splitBusinessAccountability } from '../core/obligation-accountability.ts';
import { obligationGroupingGuide, setupSectionSteps,assessmentLabel,scopeProcessChoices } from '../core/obligation-setup.ts';
import { processRelationshipLabel,ownerRoles } from '../core/obligation-detail.ts';
import { selectedSupportingClauses } from './supporting-clauses.ts';
import { dashboardInfo } from '../ui/dashboard-info.ts';

const additionalRequirements = [
  {
    key: 'testing', label: 'Testing required',
    when: 'The obligation calls for a formal test of whether a process is working.',
    effect: 'Before new work can close, the independent reviewer must accept the proof and a separate passing result.',
    example: 'Test a sample of 10 completed identity checks and record any exceptions.',
  },
  {
    key: 'certification', label: 'Certification required',
    when: 'The obligation calls for a formal sign-off by a person or role.',
    effect: 'New work uses the same passing-result requirement as testing. If both apply, list the test results and signed certification under What records will prove the task was done? so the reviewer can check both.',
    example: 'The department head signs a quarterly certification that the required checks were completed.',
  },
  {
    key: 'reporting', label: 'Reporting required',
    when: 'The obligation calls for sending a report to a regulator or another recipient.',
    effect: 'The portal records this requirement on the obligation and in exports. The assignee sends the report through the required channel.',
    example: 'File a quarterly return with RBI and attach the filing receipt as proof.',
  },
  {
    key: 'retention', label: 'Record retention required',
    when: 'The obligation calls for keeping records for a specified period.',
    effect: 'The portal records this requirement on the obligation and in exports. Set the retention date when adding each evidence item.',
    example: 'Keep the signed report for five years from its filing date.',
  },
];

const more=(label,body,open=false)=>`<details class="obligation-extra-details" ${open?'open':''}><summary>${esc(label)}</summary><div>${body}</div></details>`;
export function setupDepartmentCard(markup,scope,open=false){
  return `<details class="obligation-department-edit" ${open?'open':''}><summary><strong data-setup-department-name>${esc(scope.org_unit_id?ref('organisational_unit',scope.org_unit_id):'Choose a department')}</strong><span data-setup-department-decision>${esc(assessmentLabel(scope.applicability_status||'APPLICABLE'))} · proposed assessment</span></summary>${markup}</details>`;
}
export function syncTaskTiming(form: HTMLFormElement) {
  const frequency = (form.elements.namedItem('frequency_id') as HTMLSelectElement).value;
  const code = state.masters?.frequency?.find(entry => entry.id === frequency)?.code;
  for (const section of form.querySelectorAll<HTMLElement>('[data-task-timing]')) {
    section.hidden = section.dataset.taskTiming !== code;
    section.querySelector('input').disabled = section.hidden;
  }
}

export function syncRequirementDetails(form: HTMLFormElement, clause) {
  const reviewFields = form.querySelector('[data-requirement-review-fields]');
  const missingFields = form.querySelector('[data-missing-requirement-fields]');
  const suggestions = {
    title: clause?.heading?.trim() || '',
    internal_interpretation: clause?.interpretation_status === 'APPROVED'
      ? clause.internal_interpretation?.trim() || '' : '',
  };
  for (const name of ['title', 'internal_interpretation'] as const) {
    const control = form.elements.namedItem(name) as HTMLInputElement | HTMLTextAreaElement;
    const lastSuggestion = control.dataset.clauseSuggestion || '';
    if (form.dataset.setupNew === '1' && (!control.value.trim() || control.value === lastSuggestion)) {
      const suggestion = suggestions[name];
      control.value = suggestion.length >= control.minLength && suggestion.length <= control.maxLength ? suggestion : '';
      control.dataset.clauseSuggestion = control.value;
    }
    const field = control.closest('.field');
    const destination = control.value.trim().length < control.minLength ? missingFields : reviewFields;
    if (field.parentElement !== destination) destination.append(field);
  }
  const details = reviewFields.closest('details');
  details.hidden = !details.querySelector('.field');
}

export function renderSetupQuestions(value,c){
  const {row,ownerCard,primaryPeople,clauses,instruments,selectedInstrument,selectedEdition,reviewers,sourceMarkup,editing,showProcessOptions}=c;
  const accountability=splitBusinessAccountability(value.owners),additional=accountability.additional;
  const controls=additional.filter(owner=>owner.owner_role==='CONTROL'),others=additional.filter(owner=>owner.owner_role!=='CONTROL');
  const sourceClauses=clauses.filter(clause=>clause.instrument_id===selectedInstrument&&
    (!selectedEdition||clause.instrument_version_id===selectedEdition));
  const approvedDocument=select('wizard_instrument_id',instruments,selectedInstrument,'name','required',instruments.length?'Select…':'No eligible documents');
  const primaryClause=select('primary_clause_id',sourceClauses,value.primary_clause_id,'name','required',instruments.length?'Select…':'No eligible clauses');
  const supportingIds=(value.supporting_clause_ids || []).filter(id=>id!==value.primary_clause_id);
  const requirementFlags=additionalRequirements.map(({key,label,when,effect,example})=>{
    const name=key+'_required_flag';
    return `<div class="obligation-flag">
      <label class="check-row"><input type="checkbox" name="${name}" ${value[name]?'checked':''}>${esc(label)}</label>
      ${dashboardInfo(label,[['When to tick it',when],['What the system does',effect],['Example',example]])}
    </div>`;
  }).join('');
  const rows=(kind,label,add,values,hint='')=>`<section class="obligation-editor-group"><div class="obligation-group-heading"><h3>${esc(label)}</h3>${button('obl-add-row',add,`data-kind="${kind}"`,'small')}</div>${hint?`<p class="obligation-additional-hint">${esc(hint)}</p>`:''}<div data-obl-list="${kind}">${values.map((value,index)=>kind==='applicability'?setupDepartmentCard(row(kind,value),value,index===0):row(kind,value)).join('')}</div><p class="obligation-empty muted">No ${esc(label.toLowerCase())} added.</p></section>`;
  return [
    `<div class="form-grid">${field('Approved document',approvedDocument)}${field('Primary clause',primaryClause)}</div>
      <input type="hidden" name="regulatory_owner_unit_id" value="${esc(value.regulatory_owner_unit_id||'')}">
      <div class="obligation-source-context" data-obl-source-context>${sourceMarkup}</div>
      ${note(`<strong>${esc(obligationGroupingGuide.heading)}</strong>${obligationGroupingGuide.entries.map(([label, description]) =>
        `<p class="mt8"><strong>${esc(label)}</strong> ${esc(description)}</p>`).join('')}`)}
      ${more('Supporting clauses (optional)', `
        ${button('obl-browse-supporting-clauses', 'Browse supporting clauses', 'aria-haspopup="dialog"', 'small')}
        <ul class="supporting-clause-selections" data-obl-list="citations" aria-label="Selected supporting clauses">${selectedSupportingClauses(supportingIds, clauses)}</ul>
        <p class="obligation-empty muted">No supporting clauses selected.</p>`, supportingIds.length > 0)}`,
    `<div class="form-grid">
      ${field('What needs to be done?',area('statement',value.statement,'required minlength="10" maxlength="20000"'),'','full')}
      ${field('Category',referenceSelect('category_id','obligation_category',value.category_id,'required'))}
      ${field('Regulatory domain',referenceSelect('primary_domain_id','regulatory_domain',value.primary_domain_id,'required'),'Prefilled from the selected source.')}
    </div><div class="form-grid" data-missing-requirement-fields></div>
      ${more('Review details',`<div class="form-grid" data-requirement-review-fields>
        ${field('Give this requirement a short name',input('title',value.title,'text','required minlength="3" maxlength="500"'),'Suggested from the primary clause heading when available.','full')}
        ${field('How will your bank carry this out?',area('internal_interpretation',value.internal_interpretation,'required minlength="10" maxlength="20000"'),'Review and adapt any suggested interpretation to this task.','full')}
      </div>${editing ? `<div class="form-grid">${field('Reason for this update',area('change_reason',value.change_reason||'Draft obligation updated','required minlength="5" maxlength="2000"'),'','full')}</div>` : input('change_reason','Initial obligation capture','hidden')}`)}`,
    rows('applicability','Department assessments','Add department',value.applicability,'Choose the legal entity, department or sub-department, decision and reason. Product or customer limits are available within each assessment.')+
      more('Linked processes (optional)',
        rows('processes','Existing bank processes','Link an existing process',value.processes,'Link a process when it helps track which obligations to review after a change.')+
        more('Limit a department assessment to a linked process',`<p class="obligation-additional-hint">Choose a process only when the department assessment applies specifically to that process.</p><div data-setup-scope-processes></div>`),
        showProcessOptions),
    `<div class="obligation-business-accountability"><div class="form-grid">${field('Which department has lead business responsibility?',referenceSelect('business_owner_unit_id','organisational_unit',value.business_owner_unit_id,'required',undefined,{excludeSubDepartments: true, retainSelectedType: true}),'For work scoped to a sub-department, choose its parent department and name the primary Business owner below.','full')}</div>${primaryBusinessOwnerFields(value.business_owner_unit_id,accountability.primary,primaryPeople,false,true)}</div>
      <div data-obl-list="owners">${more('Check owners (optional)',`<section class="obligation-editor-group obligation-control-owners"><div class="obligation-group-heading"><p class="obligation-additional-hint">Add a Check owner here if someone has a separate oversight responsibility for this obligation. Name the person who maintains a reusable procedure in Checks and procedures.</p>${button('obl-add-row','Add Check owner','data-kind="owners" data-role="CONTROL"','small')}</div><div data-control-owner-list>${controls.map(owner=>row('owners',{...owner,setup_fixed_role:true})).join('')}</div><p class="obligation-empty muted" data-no-control ${controls.length?'hidden':''}>No Check owner assigned.</p></section>`,controls.length>0)}
      ${more('Regulatory owner and other responsibilities',`<section class="obligation-editor-group"><div class="obligation-group-heading"><h3>Additional owner assignments</h3>${button('obl-add-row','Add additional owner','data-kind="owners"','small')}</div><p class="obligation-additional-hint">Keep one primary Regulatory owner. An Evidence Owner is optional. The Business Owner chooses who provides proof for each work item.</p><div data-other-owner-list>${others.map(ownerCard).join('')}</div><p class="obligation-required-note" data-setup-missing-regulatory ${others.some(owner=>owner.owner_role==='REGULATORY'&&owner.primary_owner_flag)?'hidden':''}>A primary Regulatory owner must be added before sending for review.</p></section>`,!others.some(owner=>owner.owner_role==='REGULATORY'&&owner.primary_owner_flag))}</div>`,
    `<div class="form-grid">${field('What records will prove the task was done?',area('evidence_standard',value.evidence_standard,'required minlength="10" maxlength="10000"'),'','full')}${field('When must the task be carried out?',referenceSelect('frequency_id','frequency',value.frequency_id,'required'))}
      <div data-task-timing="EVENT" hidden>${field('What triggers the task?',input('task_trigger',value.task_trigger||'','text','maxlength="500" disabled'),'For example, before opening each new account.')}</div>
      <div data-task-timing="ONE_TIME" hidden>${field('Due date',input('task_due_date',value.task_due_date||'','date','disabled'),'Enter a deadline on or after the effective start if the task has one.')}</div>${field('Effective from',input('effective_from',value.effective_from,'date','required'))}${field('Next obligation review',input('next_review_date',value.next_review_date,'date','required'))}</div>
      ${more('End date and additional requirements',`<div class="form-grid">${field('End date (first day it no longer applies)',input('effective_to',value.effective_to||'','date'),'Leave blank if there is no end date.','full')}</div><div class="obligation-flags">${requirementFlags}</div>`)}`,
    `<div data-obl-review></div><section class="obligation-editor-group"><h3>Consequence and criticality</h3><div class="form-grid">
      ${field('What happens if this is missed?',area('breach_consequence',value.breach_consequence,'rows="2" required minlength="10" maxlength="10000"'),'Use one specific sentence. For example, a credit file could proceed without evidence of approval.','full')}
      ${field('Obligation criticality',fixedSelect('criticality',['CRITICAL','HIGH','MEDIUM','LOW'],value.criticality,'required'))}
      </div></section><section class="obligation-editor-group"><h3>Independent review and approval</h3><div class="form-grid">${field('Compliance reviewer',select('compliance_reviewer_user_id',reviewers,value.compliance_reviewer_user_id,'full_name','required'),'Reviews the requirement and assessments before owners accept their responsibilities.')}${field('Independent final approver',select('wizard_final_approver',[],'','full_name','','Choose an independent Approver'),'Must be independent of the author, reviewer and named owners. Required when sending for review.')}${field('Message to reviewers',area('wizard_submission_comments','Please review this requirement, its owners and department assessments.','minlength="5" maxlength="10000"'),'','full')}</div><p data-setup-approver-status role="status"></p>${button('obl-setup-retry-approvers','Retry approver lookup','data-setup-approver-retry hidden','small')}</section><p class="obligation-review-handoff">After you send: Compliance review → named owner acceptance → independent final approval. Sending does not approve or activate this obligation.</p>`,
  ];
}

export function renderSetupReview(value,clauses){
  const clause=clauses.find(row=>row.id===value.primary_clause_id);
  const sourceIds=new Set([value.primary_clause_id,...value.supporting_clause_ids]);
  const pending=clauses.filter(row=>sourceIds.has(row.id)&&row.interpretation_status!=='APPROVED');
  const interpretationNotice=pending.length?`<div class="note warn"><div><strong>Bank interpretation pending</strong>
    <p>Save a Draft while these clauses await interpretation approval. You can send the obligation for review after approval.</p>
    <ul>${pending.map(row=>`<li>${esc(row.name)}</li>`).join('')}</ul></div></div>`:'';
  const primary=splitBusinessAccountability(value.owners).primary;
  const edit=(index)=>button('obl-wizard-go','Change',`data-step-target="${index}"`,'small');
  const row=(label,body,index)=>`<div class="obligation-guided-review-row"><h3>${esc(label)}</h3><div>${body}</div>${edit(index)}</div>`;
  const decisions=value.applicability.map(scope=>`<li><strong>${esc(ref('organisational_unit',scope.org_unit_id))}</strong> · ${esc(assessmentLabel(scope.applicability_status))}<small>${esc(ref('legal_entity',scope.legal_entity_id))}</small><p>${esc(scope.basis)}</p>${scope.conditions?`<p>${esc(scope.conditions)}</p>`:''}${scope.process_id?`<small>Limited to ${esc(ref('process',scope.process_id))}</small>`:''}<small>Assessment review: ${date(scope.next_review_date)}</small></li>`).join('');
  const missing=[!value.owners.some(owner=>owner.owner_role==='REGULATORY'&&owner.primary_owner_flag)?'Add a primary Regulatory owner.':'',!primary?'Choose a primary Business owner.':'',!value.applicability.length?'Add at least one department assessment.':''].filter(Boolean);
  return `${interpretationNotice}<div class="obligation-guided-review">${row('Rule',esc(clause?.instrument_title||'Not selected')+`<small>${esc(clause?.heading||clause?.name||'')} · Edition ${esc(clause?.version_number||'')}</small>`,setupSectionSteps.source)}${row('Requirement',`<strong>${esc(value.title)}</strong><p>${esc(value.statement)}</p>${more('Bank’s approach and classification',detailFields([['Bank’s approach',esc(value.internal_interpretation)],['Category',esc(ref('obligation_category',value.category_id))],['Domain',esc(ref('regulatory_domain',value.primary_domain_id))]]))}`,setupSectionSteps.requirement)}${row('Departments',decisions?`<ul class="obligation-review-list">${decisions}</ul>`:'No department assessments added.',setupSectionSteps.applicability)}${value.processes.length?row('Linked processes',`<ul class="obligation-review-list">${value.processes.map(process=>`<li>${esc(ref('process',process.process_id))}<small>${esc(processRelationshipLabel(process.relevance_type))} · ${esc(process.criticality)} criticality</small></li>`).join('')}</ul>`,setupSectionSteps.processes):''}${row('People',`<p><strong>${esc(ref('organisational_unit',value.business_owner_unit_id))}</strong> · lead business department</p><p>${primary?esc(ref('user',primary.user_id)):'Not assigned'} · primary Business owner</p>${more('All named responsibilities',`<ul class="obligation-review-list">${value.owners.filter(owner=>owner!==primary).map(owner=>`<li>${esc(ref('user',owner.user_id))}<small>${esc(ownerRoles[owner.owner_role])}${owner.primary_owner_flag?' · Primary':''} · ${esc(ref('organisational_unit',owner.org_unit_id))}</small></li>`).join('')}</ul>`)}`,setupSectionSteps.owners)}${row('Evidence & dates',`<p>${esc(value.evidence_standard)}</p><small>${timingEntries(value).map(([,detail])=>detail).join(' · ')} · Effective from ${date(value.effective_from)}${value.effective_to?' · Ends before '+date(value.effective_to):''}</small><small>Next obligation review: ${date(value.next_review_date)}</small>${['testing','certification','reporting','retention'].some(key=>value[key+'_required_flag'])?'<small>Also required: '+esc(['testing','certification','reporting','retention'].filter(key=>value[key+'_required_flag']).join(', '))+'</small>':''}`,setupSectionSteps.evidence)}</div>${missing.length?`<div class="note warn obligation-send-readiness"><div><strong>Complete these before sending</strong><ul>${missing.map(text=>'<li>'+esc(text)+'</li>').join('')}</ul><p>A complete metadata Draft can still be saved before assigning every owner.</p></div></div>`:''}`;
}

export function refreshScopeProcessLimits(form:HTMLFormElement){
  const container=form.querySelector<HTMLElement>('[data-setup-scope-processes]');if(!container)return;
  const processIds=[...form.querySelectorAll<HTMLSelectElement>('[data-obl-row=processes] [data-obl-field=process_id]')].map(control=>control.value).filter(Boolean);
  const scopes=[...form.querySelectorAll<HTMLElement>('[data-obl-row=applicability]')];
  scopes.forEach((scope,index)=>scope.dataset.scopeIndex=String(index));
  container.innerHTML=scopes.length?scopes.map((scope,index)=>{
    const get=key=>scope.querySelector<HTMLInputElement>('[data-obl-field='+key+']')?.value||'';
    const selected=get('process_id'),choices=scopeProcessChoices(processIds,selected,id=>ref('process',id));
    return field((get('org_unit_id')?ref('organisational_unit',get('org_unit_id')):'Department assessment '+(index+1))+' · '+assessmentLabel(get('applicability_status')),select('wizard_scope_process_'+index,choices,selected,'name',`data-setup-scope-process="${index}"`,'No process limit'),selected&&!processIds.includes(selected)?'This saved scope uses a process not present in the linked list. It is retained until you explicitly change this limit.':'Only processes linked above can be newly selected as a limit.');
  }).join(''):'<p class="obligation-empty-state">Add a department assessment in Departments before setting a process limit.</p>';
}

export function refreshDepartmentFields(form:HTMLFormElement){
  form.querySelectorAll<HTMLElement>('[data-obl-row=applicability]').forEach(row=>{
    const status=row.querySelector<HTMLSelectElement>('[data-obl-field=applicability_status]')?.value;
    const condition=row.querySelector<HTMLTextAreaElement>('[data-obl-field=conditions]');
    if(condition){condition.required=status==='PARTIALLY_APPLICABLE';condition.closest<HTMLElement>('.field').hidden=status!=='PARTIALLY_APPLICABLE';}
    const card=row.closest('.obligation-department-edit');
    if(card){const department=row.querySelector<HTMLSelectElement>('[data-obl-field=org_unit_id]').value;card.querySelector('[data-setup-department-name]').textContent=department?ref('organisational_unit',department):'Choose a department';card.querySelector('[data-setup-department-decision]').textContent=assessmentLabel(status)+' · proposed assessment';}
  });
  const regulatory=form.querySelector<HTMLElement>('[data-setup-missing-regulatory]');if(regulatory)regulatory.hidden=[...form.querySelectorAll<HTMLElement>('[data-obl-list=owners] [data-obl-row=owners]')].some(row=>row.querySelector<HTMLInputElement>('[data-obl-field=owner_role]')?.value==='REGULATORY'&&row.querySelector<HTMLInputElement>('[data-obl-field=primary_owner_flag]')?.checked);
  const noControl=form.querySelector<HTMLElement>('[data-no-control]');
  if(noControl)noControl.hidden=[...form.querySelectorAll<HTMLInputElement>('[data-obl-list=owners] [data-obl-field=owner_role]')].some(control=>control.value==='CONTROL');
}
