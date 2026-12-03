import { referenceSelect } from '../ui/reference-options.ts';
/** The guided editor reuses the existing native fields, lookup and governed save contracts. */
import { state } from '../core/state.ts';
import { timingEntries } from './obligation-summary.ts';
import { esc,ref,field,input,select,fixedSelect,area,button,link,date,options } from '../ui/components.ts';
import { detailFields, note } from '../ui/widgets.ts';
import { coveredDepartmentIds,departmentsNeedingBusinessOwner } from '../core/obligation-accountability.ts';
import { renderDepartmentOwners } from './obligation-department-owners.ts';
import { obligationGroupingGuide, setupSectionSteps,assessmentLabel } from '../core/obligation-setup.ts';
import { ownerRoles } from '../core/obligation-detail.ts';
import { selectedSupportingClauses } from './supporting-clauses.ts';
import { dashboardInfo } from '../ui/dashboard-info.ts';
import { guidedField } from '../ui/field-guidance.ts';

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
    key: 'reporting', label: 'Reporting required', sourceFlag: 'reporting_flag',
    when: 'The obligation calls for sending a report to a regulator or another recipient.',
    effect: 'The portal records this requirement on the obligation and in exports. The assignee sends the report through the required channel.',
    example: 'File a quarterly return with RBI and attach the filing receipt as proof.',
  },
  {
    key: 'retention', label: 'Record retention required', sourceFlag: 'retention_flag',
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

  if (form.dataset.setupNew !== '1') return;
  const hint = form.querySelector<HTMLElement>('[data-clause-requirement-hint]');
  hint.hidden = true;
  for (const checkbox of form.querySelectorAll<HTMLInputElement>('[data-clause-requirement]')) {
    const suggested = Boolean(clause?.[checkbox.dataset.clauseRequirement]);
    if (suggested) hint.hidden = false;
    if (!checkbox.dataset.requirementEdited) checkbox.checked = suggested;
  }
}

export function renderSetupQuestions(value,c){
  const {row,regulatoryOwners,clauses,instruments,selectedInstrument,selectedEdition,reviewers,sourceMarkup,editing}=c;
  const sourceClauses=clauses.filter(clause=>clause.instrument_id===selectedInstrument&&
    (!selectedEdition||clause.instrument_version_id===selectedEdition));
  const approvedDocument=select('wizard_instrument_id',instruments,selectedInstrument,'name','required',instruments.length?'Select…':'No eligible documents');
  const primaryClause=select('primary_clause_id',sourceClauses,value.primary_clause_id,'name','required',instruments.length?'Select…':'No eligible clauses');
  const supportingIds=(value.supporting_clause_ids || []).filter(id=>id!==value.primary_clause_id);
  const requirementFlags=additionalRequirements.map(({key,label,when,effect,example,sourceFlag})=>{
    const name=key+'_required_flag';
    const suggestion=sourceFlag?` data-clause-requirement="${sourceFlag}"`:'';
    return `<div class="obligation-flag">
      <label class="check-row"><input type="checkbox" name="${name}"${suggestion} ${value[name]?'checked':''}>${esc(label)}</label>
      ${dashboardInfo(label,[['When to tick it',when],['What the system does',effect],['Example',example]])}
    </div>`;
  }).join('');
  const rows=(kind,label,add,values,hint='')=>`<section class="obligation-editor-group"><div class="obligation-group-heading"><h3>${esc(label)}</h3>${button('obl-add-row',add,`data-kind="${kind}"`,'small')}</div>${hint?`<p class="obligation-additional-hint">${esc(hint)}</p>`:''}<div data-obl-list="${kind}">${values.map((value,index)=>kind==='applicability'?setupDepartmentCard(row(kind,value),value,index===0):row(kind,value)).join('')}</div><p class="obligation-empty muted">No ${esc(label.toLowerCase())} added.</p></section>`;
  return [
    `<div class="form-grid">${field('Approved document',approvedDocument)}${guidedField('Primary clause',primaryClause,
      'Select the clause in the chosen approved edition that most directly requires this task. Use Supporting clauses for related wording.',
      'Choose paragraph 12 as the primary clause if it requires the monthly return. Use the definition of reportable transactions as a supporting clause.')}</div>
      <input type="hidden" name="regulatory_owner_unit_id" value="${esc(value.regulatory_owner_unit_id||'')}">
      <div class="obligation-source-context" data-obl-source-context>${sourceMarkup}</div>
      ${note(`<strong>${esc(obligationGroupingGuide.heading)}</strong>${obligationGroupingGuide.entries.map(([label, description]) =>
        `<p class="mt8"><strong>${esc(label)}</strong> ${esc(description)}</p>`).join('')}`)}
      ${more('Supporting clauses (optional)', `
        ${button('obl-browse-supporting-clauses', 'Browse supporting clauses', 'aria-haspopup="dialog"'+(selectedInstrument?'':' disabled'), 'small')}
        <p class="field-hint" data-supporting-document-hint ${selectedInstrument?'hidden':''}>Select an approved document to browse its clauses.</p>
        <ul class="supporting-clause-selections" data-obl-list="citations" aria-label="Selected supporting clauses">${selectedSupportingClauses(supportingIds, clauses)}</ul>
        <p class="obligation-empty muted">No supporting clauses selected.</p>`, supportingIds.length > 0)}`,
    `<div class="form-grid">
      ${guidedField('What needs to be done?',area('statement',value.statement,'required minlength="10" maxlength="20000"'),
        'Write one actionable requirement. State the activity so an owner knows what they must deliver.',
        'Review a sample of credit files each month and record any missing approval documents.','','full')}
      ${guidedField('Category',referenceSelect('category_id','obligation_category',value.category_id,'required'),
        'Classify the type of task the obligation requires.',
        'Use the bank’s reporting category when the task is to submit a return to a regulator.')}
      ${guidedField('Regulatory domain',referenceSelect('primary_domain_id','regulatory_domain',value.primary_domain_id,'required'),
        'Choose the regulatory subject of the requirement. The subject can differ from the type of task chosen in Category.',
        'Use Credit Facilities for a requirement to report lending exposures.',
        'Prefilled from the selected source.')}
    </div><div class="form-grid" data-missing-requirement-fields></div>
      ${more('Review details',`<div class="form-grid" data-requirement-review-fields>
        ${field('Give this requirement a short name',input('title',value.title,'text','required minlength="3" maxlength="500"'),'Suggested from the primary clause heading when available.','full')}
        ${guidedField('How will your bank carry this out?',area('internal_interpretation',value.internal_interpretation,'required minlength="10" maxlength="20000"'),
          'Describe the bank’s procedure for meeting this requirement.', 'IRM samples the previous month’s approved files, records any gaps and follows up with the relevant teams.',
          'Review and adapt any suggested interpretation to this task.','full')}
      </div>${editing ? `<div class="form-grid">${field('Reason for this update',area('change_reason',value.change_reason||'Draft obligation updated','required minlength="5" maxlength="2000"'),'','full')}</div>` : input('change_reason','Initial obligation capture','hidden')}`)}`,
    rows('applicability','Department assessments','Add department',value.applicability,'Choose the legal entity and department. If only some activities are covered, describe what is included and excluded.'),
    renderDepartmentOwners(value.applicability,value.owners)+regulatoryOwners,
    `<div class="form-grid">${guidedField('What records will prove the task was done?',area('evidence_standard',value.evidence_standard,'required minlength="10" maxlength="10000"'),
      'Specify the records a reviewer needs to see and what those records should show.', 'Keep the signed sample checklist, the file list and evidence of follow-up on exceptions for that month.','','full')}
      ${guidedField('When must the task be carried out?',referenceSelect('frequency_id','frequency',value.frequency_id,'required'),
        'Choose how often the requirement is performed. A frequency can suggest reporting dates when an owner assigns work.',
        'Select Monthly for a monthly review. Select the event-based option when staff must act before each account is opened.')}
      <div data-task-timing="EVENT" hidden>${guidedField('What triggers the task?',input('task_trigger',value.task_trigger||'','text','maxlength="500" disabled'),
        'Name the specific event that starts the task.', 'Before opening each new account.', 'For example, before opening each new account.')}</div>
      <div data-task-timing="ONE_TIME" hidden>${guidedField('Due date',input('task_due_date',value.task_due_date||'','date','disabled'),
        'Use the date by which the one-time requirement must be completed, when a deadline is given.', 'Enter 31 March if a one-time implementation notice must be issued by then.', 'Enter a deadline on or after the effective start if the task has one.')}</div>
      ${guidedField('Effective from',input('effective_from',value.effective_from,'date','required'),
        'Enter the first day this obligation revision applies. The approved source edition needs to cover this date.',
        'If the requirement starts on 16 January, enter 16 January.')}
      ${guidedField('Next obligation review',input('next_review_date',value.next_review_date,'date','required'),
        'Set the next date to check whether the obligation, its wording and ownership still reflect the requirement.',
        'For a monthly task, the owner can submit proof every month while Compliance reviews the obligation itself on 30 June.')}</div>
      ${more('End date and additional requirements',`<div class="form-grid">${guidedField('End date (first day it no longer applies)',input('effective_to',value.effective_to||'','date'),
        'Enter the first date this revision is outside its effective period.', 'If 15 January is the last day the earlier revision applies, enter 16 January.', 'Leave blank if there is no end date.','full')}</div><p class="field-hint" data-clause-requirement-hint hidden>The primary clause suggests reporting or record retention. Keep the boxes that apply to this obligation.</p><div class="obligation-flags">${requirementFlags}</div>`)}`,
    `<div data-obl-review></div><section class="obligation-editor-group"><h3>Consequence and criticality</h3><div class="form-grid">
      ${field('What happens if this is missed?',area('breach_consequence',value.breach_consequence,'rows="2" required minlength="10" maxlength="10000"'),'Use one specific sentence. For example, a credit file could proceed without evidence of approval.','full')}
      ${guidedField('Obligation criticality',fixedSelect('criticality',['CRITICAL','HIGH','MEDIUM','LOW'],value.criticality,'required'),
        'Assess the consequence of missing this particular requirement using the bank’s risk criteria.',
        'Consider the regulatory and customer impact of omitting a mandatory check across every new account.')}
      </div></section><section class="obligation-editor-group"><h3>Independent review and approval</h3><div class="form-grid">${field('Compliance reviewer',select('compliance_reviewer_user_id',reviewers,value.compliance_reviewer_user_id,'full_name','required'),'Reviews the requirement and assessments before owners accept their responsibilities.')}<div data-setup-named-approver>${field('Independent final approver',select('wizard_final_approver',[],'','full_name','','Choose an independent Approver'),'Must be independent of the author, reviewer and named owners. Required when sending for review.')}</div>${field('Message to reviewers',area('wizard_submission_comments','Please review this requirement, its owners and department assessments.','minlength="5" maxlength="10000"'),'','full')}</div><p data-setup-approver-status role="status"></p>${button('obl-setup-retry-approvers','Retry approver lookup','data-setup-approver-retry hidden','small')}</section><p class="obligation-review-handoff">After you send: Compliance review → named owner acceptance → independent final approval. Sending does not approve or activate this obligation.</p>`,
  ];
}

export function renderSetupReview(value,clauses){
  const clause=clauses.find(row=>row.id===value.primary_clause_id);
  const sourceIds=new Set([value.primary_clause_id,...value.supporting_clause_ids]);
  const pending=clauses.filter(row=>sourceIds.has(row.id)&&row.interpretation_status!=='APPROVED');
  const interpretationNotice=pending.length?`<div class="note warn"><div><strong>Bank interpretation pending</strong>
    <p>Save a Draft while these clauses await interpretation approval. You can send the obligation for review after approval.</p>
    <ul>${pending.map(row=>`<li>${esc(row.name)}</li>`).join('')}</ul></div></div>`:'';
  const departmentGaps=departmentsNeedingBusinessOwner(coveredDepartmentIds(value.applicability),value.owners);
  const assignments=value.owners.map(owner=>`<li>${esc(ref('user',owner.user_id))}<small>${esc(ownerRoles[owner.owner_role])} · ${esc(ref('organisational_unit',owner.org_unit_id))}</small></li>`).join('');
  const edit=(index)=>button('obl-wizard-go','Change',`data-step-target="${index}"`,'small');
  const row=(label,body,index)=>`<div class="obligation-guided-review-row"><h3>${esc(label)}</h3><div>${body}</div>${edit(index)}</div>`;
  const decisions=value.applicability.map(scope=>`<li><strong>${esc(ref('organisational_unit',scope.org_unit_id))}</strong> · ${esc(assessmentLabel(scope.applicability_status))}<small>${esc(ref('legal_entity',scope.legal_entity_id))}</small>${scope.basis?`<p>${esc(scope.basis)}</p>`:''}${scope.conditions?`<p>${esc(scope.conditions)}</p>`:''}<small>Assessment review: ${date(scope.next_review_date)}</small></li>`).join('');
  const missing=[!value.owners.some(owner=>owner.owner_role==='REGULATORY'&&owner.primary_owner_flag)?'Add a primary Regulatory owner.':'',...departmentGaps.map(unit=>'Name one Business owner for '+ref('organisational_unit',unit)+'.'),!value.applicability.length?'Add at least one department assessment.':''].filter(Boolean);
  return `${interpretationNotice}<div class="obligation-guided-review">${row('Rule',esc(clause?.instrument_title||'Not selected')+`<small>${esc(clause?.heading||clause?.name||'')} · Edition ${esc(clause?.version_number||'')}</small>`,setupSectionSteps.source)}${row('Requirement',`<strong>${esc(value.title)}</strong><p>${esc(value.statement)}</p>${more('Bank’s approach and classification',detailFields([['Bank’s approach',esc(value.internal_interpretation)],['Category',esc(ref('obligation_category',value.category_id))],['Domain',esc(ref('regulatory_domain',value.primary_domain_id))]]))}`,setupSectionSteps.requirement)}${row('Departments',decisions?`<ul class="obligation-review-list">${decisions}</ul>`:'No department assessments added.',setupSectionSteps.applicability)}${row('People',assignments?`<ul class="obligation-review-list">${assignments}</ul>`:'No named owners assigned.',setupSectionSteps.owners)}${row('Evidence & dates',`<p>${esc(value.evidence_standard)}</p><small>${timingEntries(value).map(([,detail])=>detail).join(' · ')} · Effective from ${date(value.effective_from)}${value.effective_to?' · Ends before '+date(value.effective_to):''}</small><small>Next obligation review: ${date(value.next_review_date)}</small>${['testing','certification','reporting','retention'].some(key=>value[key+'_required_flag'])?'<small>Also required: '+esc(['testing','certification','reporting','retention'].filter(key=>value[key+'_required_flag']).join(', '))+'</small>':''}`,setupSectionSteps.evidence)}</div>${missing.length?`<div class="note warn obligation-send-readiness"><div><strong>Complete these before sending</strong><ul>${missing.map(text=>'<li>'+esc(text)+'</li>').join('')}</ul><p>A complete metadata Draft can still be saved before assigning every owner.</p></div></div>`:''}`;
}

export function refreshDepartmentFields(form:HTMLFormElement){
  form.querySelectorAll<HTMLElement>('[data-obl-row=applicability]').forEach(row=>{
    const status=row.querySelector<HTMLSelectElement>('[data-obl-field=applicability_status]')?.value;
    const reason=row.querySelector<HTMLTextAreaElement>('[data-obl-field=basis]');
    const reasonDetails=reason.closest('details');
    const reasonToggle=reasonDetails.querySelector('summary');
    const requiresReason=status==='PARTIALLY_APPLICABLE'||status==='NOT_APPLICABLE';
    const reasonLength=Array.from(reason.value.trim()).length;
    if(requiresReason||reasonToggle.hidden)reasonDetails.open=requiresReason||reasonLength>0;
    reasonToggle.hidden=requiresReason;
    const toggleLabel=reasonLength>0?'Reason (optional)':'Add reason (optional)';
    if(reasonToggle.textContent!==toggleLabel)reasonToggle.textContent=toggleLabel;
    reason.required=requiresReason;
    const reasonLabel=reason.labels[0];
    const requiredMarker=reasonLabel.querySelector('span[aria-hidden="true"]');
    if(requiresReason&&!requiredMarker){
      const marker=document.createElement('span');
      marker.setAttribute('aria-hidden','true');
      marker.textContent='*';
      reasonLabel.append(marker);
    }else if(!requiresReason)requiredMarker?.remove();
    const minimum=status==='NOT_APPLICABLE'?20:10;
    reason.setCustomValidity((requiresReason||reasonLength>0)&&reasonLength<minimum
      ? `Enter a reason with at least ${minimum} characters.` : '');
    const condition=row.querySelector<HTMLTextAreaElement>('[data-obl-field=conditions]');
    if(condition){condition.required=status==='PARTIALLY_APPLICABLE';condition.closest<HTMLElement>('.field').hidden=!condition.required&&!condition.value.trim();}
    const card=row.closest('.obligation-department-edit');
    if(card){const department=row.querySelector<HTMLSelectElement>('[data-obl-field=org_unit_id]').value;card.querySelector('[data-setup-department-name]').textContent=department?ref('organisational_unit',department):'Choose a department';card.querySelector('[data-setup-department-decision]').textContent=assessmentLabel(status)+' · proposed assessment';}
  });
}
