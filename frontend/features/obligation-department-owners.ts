import { coveredDepartmentIds,departmentsNeedingBusinessOwner } from '../core/obligation-accountability.ts';
import { setupSectionSteps } from '../core/obligation-setup.ts';
import { ownerRoles } from '../core/obligation-detail.ts';
import { button, esc, field, input, options, ref, select } from '../ui/components.ts';
import { refreshSelectOptions } from '../ui/refresh-options.ts';
import { guidedField } from '../ui/field-guidance.ts';

const departmentRoles = ['BUSINESS', 'CONTROL', 'EVIDENCE', 'DATA'];
export const isDepartmentOwner = (owner) => departmentRoles.includes(owner.owner_role);
const departmentChoices = departmentRoles.map(id => ({id, name:ownerRoles[id]}));
const ownerField = (row: HTMLElement, key: string) => row.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-obl-field=${key}]`);
type OwnerLookup = (role: string, unit: string) => Promise<any[]>;

export function renderDepartmentOwnerRow(unit: string, owner?, defaultRole = 'BUSINESS') {
  const role = owner?.owner_role ?? defaultRole;
  const choices = owner?.people || [];
  return `<div class="obligation-department-owner-row" data-department-owner-row data-obl-row="owners" data-lookup-state="${owner?'ready':'unloaded'}">
    ${input('department_owner_unit',unit,'hidden','data-obl-field="org_unit_id"')}
    <div class="form-grid">
      ${guidedField('Assigned role',select('department_owner_role',departmentChoices,role,'name','data-obl-field="owner_role"'),
        'Name one Business owner for delivery in each covered department. Add Check, Evidence or Data owners when someone else is responsible for that part of the work.',
        'For a monthly file review, name the Lending manager as Business owner and the officer who retains the sample sheets as Evidence owner.')}
      ${field('Named owner',select('department_named_owner',choices,owner?.user_id,'full_name',
        'data-obl-field="user_id"'+(owner?'':' disabled'),'Not assigned yet'))}
    </div>
    <p class="field-hint" data-department-owner-status role="status" hidden></p>
    <div class="obligation-department-owner-actions">
      ${button('obl-retry-department-owner','Retry owner lookup','data-department-owner-retry hidden','small')}
      ${button('obl-remove-row','Remove assignment','','small')}
    </div>
  </div>`;
}

function departmentCard(unit: string, owners: any[] = [], legacy = false) {
  return `<section class="obligation-department-owner-card" data-department-owner-card="${esc(unit)}" ${legacy?'data-retained-department-owners':''}>
    <div class="obligation-group-heading">
      <h4>${esc(ref('organisational_unit',unit))}</h4>
      ${button('obl-add-department-owner','Add assignment','','small')}
    </div>
    <p class="field-hint" data-department-owner-legacy ${legacy?'':'hidden'}>Earlier assignment outside the current scope. Review before sending.</p>
    <div data-department-owner-rows>
      ${(owners.length?owners:[null]).map(owner=>renderDepartmentOwnerRow(unit,owner)).join('')}
    </div>
  </section>`;
}

export function renderDepartmentOwners(scopes, owners) {
  const covered = coveredDepartmentIds(scopes);
  const grouped = new Map<string, any[]>(covered.map(unit => [unit,[]]));
  for(const owner of owners.filter(isDepartmentOwner)){
    if(!grouped.has(owner.org_unit_id))grouped.set(owner.org_unit_id,[]);
    grouped.get(owner.org_unit_id).push(owner);
  }
  return `<section class="obligation-editor-group obligation-department-ownership">
    <h3>Department assignments</h3>
    <p class="obligation-additional-hint">Name one Business owner for each covered department before sending for review. Add other roles where needed.</p>
    <p data-department-ownership-empty ${covered.length?'hidden':''}>No department needs a delivery assignment. Assess coverage in Departments.</p>
    <div data-department-owner-cards data-covered-owner-units="${esc(JSON.stringify(covered))}">
      ${[...grouped].map(([unit,owners])=>departmentCard(unit,owners,!covered.includes(unit))).join('')}
    </div>
  </section>`;
}

function wizardScopes(form: HTMLFormElement) {
  return [...form.querySelectorAll<HTMLElement>('[data-obl-row=applicability]')].map(row=>({
    org_unit_id: ownerField(row,'org_unit_id').value,
    applicability_status: ownerField(row,'applicability_status').value,
  }));
}

export function setDepartmentOwnerOptions(row: HTMLElement, choices: any[]) {
  const user = ownerField(row,'user_id') as HTMLSelectElement;
  user.setCustomValidity('');
  refreshSelectOptions(user,choices,'full_name','Not assigned yet');
  user.disabled = row.closest<HTMLElement>('[data-department-owner-card]').hidden === true;
  row.dataset.lookupState = 'ready';
  const status = row.querySelector<HTMLElement>('[data-department-owner-status]');
  status.hidden = choices.length > 0;
  status.textContent = 'No eligible people are available for this role and department.';
  row.querySelector<HTMLElement>('[data-department-owner-retry]').hidden = true;
}

export function loadDepartmentOwner(row: HTMLElement, lookup: OwnerLookup, roleChanged = false) {
  const user=ownerField(row,'user_id') as HTMLSelectElement;
  const revision=String(Number(row.dataset.lookupRevision||0)+1);
  row.dataset.lookupRevision=revision;
  const role=ownerField(row,'owner_role').value;
  row.dataset.lookupState=role?'pending':'unloaded';
  if(roleChanged)user.innerHTML=options([],'','full_name','Not assigned yet');
  user.disabled=!user.value;
  const status=row.querySelector<HTMLElement>('[data-department-owner-status]');
  status.hidden=!role;
  status.innerHTML='<span class="lookup-shimmer loading-shimmer" aria-hidden="true"></span>Loading eligible people…';
  const retry=row.querySelector<HTMLElement>('[data-department-owner-retry]');
  retry.hidden=true;
  if(!role)return;
  void lookup(role,ownerField(row,'org_unit_id').value).then(choices=>{
    if(row.isConnected&&row.dataset.lookupRevision===revision)setDepartmentOwnerOptions(row,choices);
  }).catch(()=>{
    if(!row.isConnected||row.dataset.lookupRevision!==revision)return;
    row.dataset.lookupState='failed';
    status.textContent='Eligible people could not load.';
    retry.hidden=false;
  });
}

export function syncDepartmentOwners(form: HTMLFormElement, lookup: OwnerLookup) {
  const container = form.querySelector<HTMLElement>('[data-department-owner-cards]');
  const wizard = form.id==='obligation-editor';
  const covered:string[] = wizard?coveredDepartmentIds(wizardScopes(form)):JSON.parse(container.dataset.coveredOwnerUnits);
  container.dataset.coveredOwnerUnits=JSON.stringify(covered);
  const available=new Set(covered);
  const cards=new Map([...container.querySelectorAll<HTMLElement>('[data-department-owner-card]')]
    .map(card=>[card.dataset.departmentOwnerCard,card]));
  for(const unit of covered){
    if(cards.has(unit))continue;
    container.insertAdjacentHTML('beforeend',departmentCard(unit));
    cards.set(unit,container.lastElementChild as HTMLElement);
  }
  form.querySelector<HTMLElement>('[data-department-ownership-empty]').hidden=covered.length>0;
  for(const [unit,card] of cards){
    const inScope=available.has(unit);
    const retained=card.hasAttribute('data-retained-department-owners');
    const rows=[...card.querySelectorAll<HTMLElement>('[data-department-owner-row]')];
    card.hidden=!(inScope||retained&&rows.some(row=>ownerField(row,'user_id').value));
    card.querySelector<HTMLElement>('[data-department-owner-legacy]').hidden=inScope;
    card.querySelector<HTMLElement>('[data-action=obl-add-department-owner]').hidden=!inScope;
    for(const row of rows){
      const role=ownerField(row,'owner_role');
      role.disabled=!inScope;
      const user=ownerField(row,'user_id');
      user.disabled=!inScope||!user.value&&row.dataset.lookupState!=='ready';
      if(inScope&&role.value&&(!wizard||Number(form.dataset.wizard)===setupSectionSteps.owners)&&row.dataset.lookupState==='unloaded')loadDepartmentOwner(row,lookup);
    }
  }
}

export function departmentOwnerProblems(form: HTMLFormElement, owners) {
  const container = form.querySelector<HTMLElement>('[data-department-owner-cards]');
  return departmentsNeedingBusinessOwner(JSON.parse(container.dataset.coveredOwnerUnits),owners);
}
