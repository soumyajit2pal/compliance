import { documentAccept, documentHint } from '../../core/upload-policy.ts';
import {customFieldGroup} from '../../ui/dropdown-fields.ts';
import { state } from '../../core/state.ts';
import { api } from '../../core/api.ts';
import { covered, has } from '../../core/access.ts';
import { choosePeople } from '../../core/assignees.ts';
import { notificationRelationshipTypes } from '../../core/notification-relationships.ts';
import {
  esc,
  title,
  localDate,
  field,
  input,
  select,
  fixedSelect,
  area,
} from '../../ui/components.ts';
import { icon } from '../../ui/icons.ts';
import { heading } from '../../ui/layout.ts';
import { domainGuidance, secondaryDomainPicker } from '../../ui/domains.ts';
import { note, detailFields } from '../../ui/widgets.ts';
import { showWizardStep, validateWizardStep } from '../../ui/wizard.ts';
import { referenceSelect, referenceAssignee } from '../../ui/reference-options.ts';
import { relationshipHint } from '../../ui/relationship-guidance.ts';
import { guidedField } from '../../ui/field-guidance.ts';
import { instrumentGuidance as guidance } from './guidance.ts';
const steps = [
  'Basic information',
  'Classification',
  'Accountability',
  'Source & version',
  'Review & create',
];
export async function instrumentWizard(query=new URLSearchParams()) {
  if (!has('AUTHOR'))
    return note('Your role does not permit registration of regulatory sources.', 'warn');
  const units = state.masters.organisational_unit.filter(
    (u) => u.active_flag && covered(u.id, ['AUTHOR']),
  );
  const parent=query.get('family_parent')?(await api('/instruments/'+query.get('family_parent'))).instrument:null;
  if(parent&&!covered(parent.regulatory_owner_unit_id,['AUTHOR']))throw new Error('Author access to the original notification is required.');
  const unit = parent?.regulatory_owner_unit_id||units.find((u) => u.id === state.identity.user.org_unit_id)?.id || units[0]?.id;
  const people = unit ? await choosePeople('AUTHOR', unit) : [];
  const reviewers=parent?await choosePeople('REVIEWER',parent.regulatory_owner_unit_id,[state.identity.user.id]):[];
  const approvers=parent?await choosePeople('APPROVER',parent.regulatory_owner_unit_id,[state.identity.user.id]):[];
  state.view.editInstrument = false;
  const basic =
    field(
      'Instrument title',
      input(
        'title',
        '',
        'text',
        'required maxlength="500" placeholder="e.g. Master Direction — Know Your Customer"',
      ),
      'Use the title printed on the official source.',
      'full',
    ) +
    field('Short title', input('short_title', '', 'text', 'maxlength="250"')) +
    guidedField(
      'Official reference number',
      input('official_reference_number', '', 'text', 'maxlength="150"'),
      ...guidance.reference,
      'Record it exactly as issued, when available.',
    ) +
    field('Issue date', input('issue_date', localDate(), 'date', 'required')) +
    guidedField('Effective date', input('effective_date', localDate(), 'date', 'required'), ...guidance.effective) +
    guidedField('Applicability date, if different', input('applicability_date', '', 'date'), ...guidance.applicability);
  const classification =
    field(
      'Regulator',
      referenceSelect('regulator_id', 'regulator',
        parent?.regulator_id || state.masters.regulator.find(r => r.code === 'RBI')?.id, 'required', undefined,
        parent ? {only: [parent.regulator_id]} : {}),
    ) +
    guidedField(
      'Primary regulatory domain',
      referenceSelect('primary_domain_id', 'regulatory_domain', parent?.primary_domain_id || '', 'required', undefined, {format: 'domain'}) + `<div data-domain-guidance role="status" aria-live="polite">${domainGuidance(state.masters.regulatory_domain.find(row=>row.id===parent?.primary_domain_id))}</div>`,
      ...guidance.domain,
      'Choose the required primary domain. The permanent instrument ID uses this domain; assign every other affected domain below.',
    ) +
    secondaryDomainPicker(state.masters.regulatory_domain) +
    field(
      'Instrument type',
      referenceSelect('instrument_type_id', 'instrument_type', parent?.instrument_type_id || '', 'required'),
    ) +
    guidedField(
      'Materiality',
      fixedSelect('materiality', ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'], 'MEDIUM', 'required'),
      ...guidance.materiality,
    ) +
    guidedField(
      'Confidentiality',
      referenceSelect('confidentiality_class_id', 'confidentiality_class',
        parent?.confidentiality_class_id || state.masters.confidentiality_class.find(r => r.code === 'INTERNAL')?.id, 'required'),
      ...guidance.confidentiality,
    ) +
    field(
      'Search keywords',
      input('keywords', '', 'text', 'placeholder="Separate keywords with commas"'),
    ) + customFieldGroup('instrument');
  const account =
    guidedField(
      'Regulatory owner department',
      referenceSelect('regulatory_owner_unit_id', 'organisational_unit', unit, 'required', undefined, {format: 'hierarchy', authorScope: true}),
      ...guidance.owner,
      'Choose the department responsible for maintaining this source.',
    ) +
    guidedField(
      'Interpretation contact',
      select(
        'interpretation_owner_user_id',
        people,
        '',
        'full_name',
        referenceAssignee('AUTHOR', 'regulatory_owner_unit_id'),
      ),
      ...guidance.contact,
      'Optional. Any Author scoped to the department can propose interpretations.',
    ) +
    `<div class="full">${note('The regulatory owner department is mandatory. Source interpretation, review and approval remain independently governed.')}</div>`;
  const source = `<div class="full">${detailFields([
    ['First source version', '1'],
    ['Version status', 'Draft'],
  ])}</div><div class="full upload-zone">${icon('upload')}<h3>Attach the authoritative source</h3><p>Choose the original source file.</p>${input('source_file', '', 'file', `required ${documentAccept()} aria-label="Original source document"`)}<small class="field-hint">${documentHint()} The file is uploaded when you create the Draft.</small></div>`;
  const defaultType = 'AMENDS';
  const hintId = 'amendment-relationship-guidance';
  const familyFields = parent ? `
    <div class="full">${note('This separately issued amendment will receive its own library identity. Its family link requires independent review and approval; source approval remains separate.')}</div>
    ${field('Relationship',
      select('family_relationship_type', notificationRelationshipTypes, defaultType, 'name', `required aria-describedby="${hintId}"`) +
      relationshipHint('notification', hintId, defaultType))}
    ${guidedField('Relationship basis', area('family_basis', '', 'required minlength="10"'), ...guidance.relationship)}
    ${field('Family-link reviewer', select('family_reviewer_id', reviewers, '', 'full_name', 'required ' + referenceAssignee('REVIEWER', 'regulatory_owner_unit_id', true)))}
    ${field('Family-link approver', select('family_approver_id', approvers, '', 'full_name', 'required ' + referenceAssignee('APPROVER', 'regulatory_owner_unit_id', true)))}` : '';
  const fields = [
    basic,
    classification,
    account,
    source + familyFields,
    '<div class="full" id="wizard-review"></div>',
  ];
  return (
    `<a class="back-link" href="#repository">${icon('back')}Back to regulatory library</a>` +
    heading(
      parent?'Register an amendment':'Register a new instrument',
      parent?'Original notification: '+parent.code+' · '+parent.title:'Preserve an authoritative source and a governed first version.',
    ) +
    `<div class="wizard instrument-wizard"><aside class="wizard-steps"><div class="eyebrow mb16">INSTRUMENT SETUP</div>${steps.map((name, i) => `<div class="wizard-step ${i === 0 ? 'active' : ''}" data-step-label="${i}"><span>${i + 1}</span>${name}</div>`).join('')}<p class="small muted mt24">Your entries stay in this form as you move between steps. Leaving this page discards unsaved entries.</p></aside><div class="wizard-body"><form id="instrument" data-wizard="0" data-family-parent="${esc(parent?.id||'')}" novalidate>${fields.map((content, i) => `<fieldset class="form-section wizard-step-panel" data-step="${i}" ${i ? 'hidden' : ''}><div class="eyebrow mb16">STEP ${i + 1} OF ${steps.length}</div><h3>${steps[i]}</h3><p>Fields marked * are required for this stage.</p><div class="form-grid">${content}</div></fieldset>`).join('')}<p class="inline-error" id="form-error" role="alert"></p><div class="wizard-footer"><div><a class="btn" href="#repository">Cancel</a><button type="button" class="btn" data-action="wizard-back" hidden>Previous step</button></div><div class="row"><button type="button" class="btn primary" data-action="wizard-next">Continue ${icon('arrow')}</button><button type="submit" class="btn primary" id="wizard-create" hidden>Create Draft instrument</button></div></div></form></div></div>`
  );
}
function validStep(form, step) {
  return validateWizardStep(form, step);
}
function summary(form) {
  const data = new FormData(form);
  const values: Record<string, any> = Object.fromEntries(data);
  values.secondary_domain_ids = data.getAll('secondary_domain_ids');
  const selected = (name) =>
    form.elements[name].selectedOptions?.[0]?.textContent.trim() || values[name];
  const secondaryDomainNames = values.secondary_domain_ids
    .map((id) => state.masters.regulatory_domain.find((domain) => domain.id === id)?.name)
    .filter(Boolean);
  form.querySelector('#wizard-review').innerHTML =
    detailFields([
      ['Instrument title', esc(values.title), true],
      [
        'Official reference number',
        esc(values.official_reference_number || 'Not provided by regulator'),
      ],
      ['Issue / effective date', esc(values.issue_date) + ' / ' + esc(values.effective_date)],
      ['Regulator', esc(selected('regulator_id'))],
      ['Regulatory domain', esc(selected('primary_domain_id'))],
      ['Other affected domains', esc(secondaryDomainNames.join(', ') || 'None')],
      ['Instrument type', esc(selected('instrument_type_id'))],
      ['Materiality', esc(title(values.materiality))],
      ['Owner department', esc(selected('regulatory_owner_unit_id'))],
      ['Interpretation contact', form.elements.namedItem('interpretation_owner_user_id').value ? esc(selected('interpretation_owner_user_id')) : 'None assigned'],
      ['Confidentiality', esc(selected('confidentiality_class_id'))],
      ['Source document', esc(form.elements.source_file.files[0]?.name || 'Not selected'), true],
      ...(form.dataset.familyParent?[
        ['Amendment relationship',esc(selected('family_relationship_type'))],
        ['Relationship basis',esc(values.family_basis),true],
        ['Family-link reviewer',esc(selected('family_reviewer_id'))],
        ['Family-link approver',esc(selected('family_approver_id'))],
      ]:[]),
    ]) +
    `<div class="mt24">${note('Create a Draft first, then capture its source Clauses / Para and submit to a named independent Reviewer and Approver. Creating this record does not approve it or make it current.')}</div>`;
}
export function setWizardStep(form, index) {
  showWizardStep(form, index);
  if (index === steps.length - 1) summary(form);
}
export function validateWizard(form) {
  for (let i = 0; i < steps.length - 1; i++) if (!validStep(form, i)) return false;
  return true;
}
export function wizardActions() {
  return {
    'wizard-next': () => {
      const form = document.querySelector<HTMLFormElement>('#instrument');
      if (!form) return;
      const index = Number(form.dataset.wizard);
      if (validStep(form, index)) {
        setWizardStep(form, index + 1);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    },
    'wizard-back': () => {
      const form = document.querySelector<HTMLFormElement>('#instrument');
      if (!form) return;
      setWizardStep(form, Math.max(0, Number(form.dataset.wizard) - 1));
    },
  };
}
