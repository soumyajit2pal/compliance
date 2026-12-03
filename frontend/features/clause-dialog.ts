import { dialog } from '../core/dom.ts';
import { compareSourceClauses } from '../core/clause-order.ts';
import { area, esc, field, input, options, select } from '../ui/components.ts';
import { dashboardInfo } from '../ui/dashboard-info.ts';
import { guidedField, guidanceInfo } from '../ui/field-guidance.ts';
import { modal } from '../ui/dialog.ts';
import { icon } from '../ui/icons.ts';
import { clauseDocumentHierarchy } from './clause-document-hierarchy.ts';
import { clauseAncestors, isClauseChapter, sourceLocationField, updateSourceLocation } from './clause-source-location.ts';

type DraftClause = Record<string, any> & { id: string };

export interface ClauseDraftTarget {
  id: string;
  instrument_id: string;
  name: string;
  clauses: DraftClause[];
}

const clauseRequirements = [
  {
    key: 'mandatory', label: 'Mandatory',
    when: 'The clause requires the bank to do something or prohibits an action. Clear this box for wording that only defines a term.',
    example: '“The bank must verify the customer’s identity before opening an account.” Tick Mandatory.',
  },
  {
    key: 'conditional', label: 'Conditional',
    when: 'The requirement applies only when a stated event, threshold or situation occurs.',
    example: '“If a complaint remains unresolved after 30 days, the bank must tell the customer its status.” Tick Mandatory, Conditional and Disclosure.',
  },
  {
    key: 'reporting', label: 'Reporting',
    when: 'The clause requires the bank to submit information to a regulator or another designated recipient.',
    example: '“Submit a quarterly return to the regulator.” Tick Mandatory and Reporting.',
  },
  {
    key: 'disclosure', label: 'Disclosure',
    when: 'The clause requires the bank to communicate information to customers or publish it for the public.',
    example: '“Show the borrower the annual percentage rate before signing.” Tick Mandatory and Disclosure.',
  },
  {
    key: 'retention', label: 'Record retention',
    when: 'The clause requires the bank to keep specified records, sometimes for a stated period.',
    example: '“Keep customer verification records for five years.” Tick Mandatory and Record retention.',
  },
] as const;
const hierarchyFields = [
  ['source_chapter', 'Chapter', 'Chapter I - Preliminary', 500],
  ['source_section', 'Section', 'C. Definitions', 500],
  ['source_paragraph', 'Paragraph', '4', 100],
  ['source_subparagraph', 'Subparagraph', '(1)', 100],
  ['source_item', 'Item', '(i)', 100],
] as const;
const parentClauseGuidance = [
  'Choose the existing clause or heading this text sits immediately beneath in the same source edition.',
  'When manually adding item (a) under paragraph 7(2), choose 7(2) as its parent.',
] as const;

function hierarchyFieldsMarkup() {
  const controls = hierarchyFields.map(([name, label, placeholder, max]) =>
    field(label, input(name, '', 'text', `maxlength="${max}" placeholder="${placeholder}" ${name === 'source_chapter' ? 'required' : ''}`)));
  return `<fieldset class="clause-source-hierarchy full" data-source-hierarchy aria-labelledby="clause-source-hierarchy-title">
    <legend><span id="clause-source-hierarchy-title">Source hierarchy</span> ${guidanceInfo('Source hierarchy',
      'Fill the levels shown in the regulator’s document. Leave unused levels blank and check the generated number.',
      'For 4(1)(a), enter 4 as Paragraph, (1) as Subparagraph and (a) as Item.')}</legend>
    <div class="clause-heading-parts">${controls.slice(0, 2).join('')}</div>
    <div class="clause-number-parts">${controls.slice(2).join('')}</div>
    <p class="field-hint" data-source-number-preview aria-live="polite"></p>
    <p class="field-hint">For a direct child such as 4(i), put (i) in Subparagraph. Save a subparagraph’s introductory wording with Item blank before adding its items.</p>
  </fieldset>`;
}

function syncLocationFields(form: HTMLFormElement, hierarchy: HTMLFieldSetElement) {
  const get = (name: string) => hierarchy.querySelector<HTMLInputElement>(`[name=${name}]`);
  const [chapter, section, paragraph, subparagraph, item] = hierarchyFields.map(([name]) => get(name).value.trim());
  get('source_paragraph').required = Boolean(subparagraph || item);
  get('source_subparagraph').required = Boolean(item);
  const reference = (value: string) => value ? `(${value.replace(/^\(|\)$/g, '')})` : '';
  const citation = paragraph + reference(subparagraph) + reference(item);
  const location = hierarchy.querySelector<HTMLElement>('[data-source-number-preview]');
  location.textContent = item && !subparagraph ? 'Enter Subparagraph to place this Item under the right parent.' : '';
  if (chapter && paragraph && (!item || subparagraph)) {
    const parent = paragraph + (item ? reference(subparagraph) : '');
    location.textContent = citation === paragraph
      ? `Source clause / para number ${citation}`
      : `Parent ${parent} · Source clause / para number ${citation}`;
  }
  const complete = chapter && (!(subparagraph || item) || paragraph) && (!item || subparagraph);
  updateSourceLocation(form, complete ? [chapter, section, citation] : []);
  location.hidden = !location.textContent;
}

function bindClausePlacement(form: HTMLFormElement, choice: HTMLFieldSetElement) {
  const hierarchy = form.querySelector<HTMLFieldSetElement>('[data-source-hierarchy]');
  const manual = form.querySelector<HTMLFieldSetElement>('[data-manual-clause-placement]');
  const location = form.querySelector<HTMLTextAreaElement>('[data-clause-location]');
  const locationField = location.closest<HTMLElement>('.clause-source-location');
  const hierarchyLocation = document.createComment('source page reference');
  locationField.before(hierarchyLocation);
  const manualNumberField = manual.querySelector('[name=source_clause_reference]').closest('.field');
  const drafts = { hierarchy: { value: '', edited: false }, manual: { value: '', edited: false } };
  let active: keyof typeof drafts = 'hierarchy';

  hierarchy.addEventListener('input', () => syncLocationFields(form, hierarchy));
  choice.addEventListener('change', () => {
    const next = choice.querySelector<HTMLInputElement>('input:checked').value as keyof typeof drafts;
    if (next === active) return;
    drafts[active] = { value: location.value, edited: location.hasAttribute('data-location-edited') };
    active = next;
    const fromHierarchy = next === 'hierarchy';
    hierarchy.disabled = hierarchy.hidden = !fromHierarchy;
    manual.disabled = manual.hidden = fromHierarchy;
    if (fromHierarchy) hierarchyLocation.after(locationField);
    else manualNumberField.before(locationField);
    location.value = drafts[next].value;
    location.toggleAttribute('data-location-edited', drafts[next].edited);
    if (fromHierarchy) syncLocationFields(form, hierarchy);
    else updateSourceLocation(form, [], false);
  });
  syncLocationFields(form, hierarchy);
}

function editionClauses(target: ClauseDraftTarget) {
  return target.clauses.filter(row => row.instrument_version_id === target.id && row.clause_status !== 'DELETED');
}

function parentOptions(target: ClauseDraftTarget, clauseId: string, selected = '') {
  const clauses = editionClauses(target);
  const excluded = new Set<string>(clauseId ? [clauseId] : []);
  let changed = true;
  while (changed) {
    changed = false;
    for (const clause of clauses) {
      if (excluded.has(clause.parent_clause_id) && !excluded.has(clause.id)) {
        excluded.add(clause.id);
        changed = true;
      }
    }
  }
  return options(
    clauses
      .filter((clause) => !excluded.has(clause.id))
      .sort(compareSourceClauses)
      .map((clause) => ({
        id: clause.id,
        name: clause.heading_only_flag ? clause.heading || 'Document heading'
          : [clause.code, clause.source_clause_reference, clause.heading].filter(Boolean).join(' · '),
      })),
    selected,
    'name',
    'Top-level clause',
  );
}

function bindManualChapter(form: HTMLFormElement, initialTarget: ClauseDraftTarget) {
  const chapter = form.querySelector<HTMLSelectElement>('select[name=manual_chapter_id]');
  const name = form.querySelector<HTMLInputElement>('[name=manual_chapter_name]');
  const directChapter = form.querySelector<HTMLElement>('[data-manual-chapter-choice]');
  const chapterPicker = chapter.closest<HTMLElement>('.field');
  const chapterNameField = name.closest<HTMLElement>('#manual-chapter-name-field');
  const toggle = form.querySelector<HTMLButtonElement>('[data-add-manual-chapter]');
  const inheritedChapter = form.querySelector<HTMLElement>('[data-inherited-manual-chapter]');
  const chapterLabel = inheritedChapter.querySelector<HTMLInputElement>('input[readonly]');
  const inheritedId = inheritedChapter.querySelector<HTMLInputElement>('input[type=hidden]');
  const parent = form.querySelector<HTMLSelectElement>('[name=parent_clause_id]');
  const number = form.querySelector<HTMLInputElement>('[name=source_clause_reference]');
  const heading = form.querySelector<HTMLInputElement>('[name=heading]');
  const location = form.querySelector<HTMLTextAreaElement>('[data-clause-location]');
  const preview = form.querySelector<HTMLElement>('[data-manual-placement-preview]');
  const documentChapter = form.querySelector<HTMLElement>('[data-document-hierarchy=chapter]');
  const documentSource = form.querySelector<HTMLElement>('[data-document-hierarchy=source]');
  const documentNumber = form.querySelector<HTMLElement>('[data-document-hierarchy=number]');
  let byId = new Map<string, DraftClause>();
  let parentPath: DraftClause[] = [];
  let addingChapter = false;

  function showPlacement() {
    const chapterName = parentPath.length ? chapterLabel.value : addingChapter ? name.value.trim() : byId.get(chapter.value)?.heading;
    const printedNumber = number.value.trim();
    const parents = parentPath.length ? parentPath.map(row => row.source_clause_reference || row.heading) : [chapterName];
    const path = [...parents, printedNumber || heading.value.trim()].filter(Boolean).join(' › ');
    preview.textContent = path || 'Top-level clause';
    documentChapter.textContent = chapterName || 'No chapter';
    documentSource.textContent = location.value.trim() || 'Not entered';
    documentNumber.textContent = printedNumber || 'Unnumbered';
  }

  function parentChain(row: DraftClause) {
    return [...clauseAncestors(row, byId), row];
  }

  function syncChapter() {
    const selectedParent = byId.get(parent.value);
    parentPath = selectedParent ? parentChain(selectedParent) : [];
    const hasParent = Boolean(selectedParent);
    const root = parentPath[0];
    const parentChapter = isClauseChapter(root) ? root : undefined;
    directChapter.hidden = hasParent;
    inheritedChapter.hidden = !hasParent;
    chapterLabel.value = parentChapter?.heading || 'No chapter';
    inheritedId.value = parentChapter?.id || '';
    inheritedId.disabled = !parentChapter;

    chapterPicker.hidden = addingChapter;
    chapter.disabled = hasParent || addingChapter;
    chapterNameField.hidden = !addingChapter;
    name.disabled = hasParent || !addingChapter;
    name.required = addingChapter && !hasParent;
    toggle.setAttribute('aria-expanded', String(addingChapter));
    toggle.classList.toggle('primary', !addingChapter);
    toggle.querySelector('svg').toggleAttribute('hidden', addingChapter);
    toggle.querySelector('span').textContent = addingChapter ? 'Cancel new chapter' : 'Add chapter';
    showPlacement();
  }

  toggle.addEventListener('click', () => {
    addingChapter = !addingChapter;
    if (!addingChapter) name.value = '';
    syncChapter();
    (addingChapter ? name : toggle).focus();
  });
  chapter.addEventListener('change', showPlacement);
  name.addEventListener('input', showPlacement);
  parent.addEventListener('change', syncChapter);
  number.addEventListener('input', showPlacement);
  heading.addEventListener('input', showPlacement);
  location.addEventListener('input', showPlacement);
  form.querySelector('[data-clause-placement]').addEventListener('change', showPlacement);
  const setTarget = (next: ClauseDraftTarget) => {
    const clauses = editionClauses(next).sort(compareSourceClauses);
    byId = new Map(clauses.map(row => [row.id, row]));
    chapter.innerHTML = options(clauses.filter(isClauseChapter).map(row => ({id: row.id, name: row.heading})), '', 'name', 'No chapter');
    parent.innerHTML = options(clauses.map(row => ({
      id: row.id,
      code: row.code,
      name: parentChain(row).map(branch => [branch.source_clause_reference, branch.heading].filter(Boolean).join(' · ')).join(' › '),
    })), '', 'name', 'No parent clause');
    name.value = '';
    addingChapter = false;
    syncChapter();
  };
  setTarget(initialTarget);
  return setTarget;
}

export function clauseOptionalFields(clause: Record<string, any> = {}) {
  const requirements = clauseRequirements.map(({ key, label, when, example }) => {
    const name = key + '_flag';
    const checked = clause[name] ?? (key === 'mandatory');
    return `<div class="clause-requirement-option">
      <label class="check-label"><input type="checkbox" name="${name}"${checked ? ' checked' : ''}> ${esc(label)}</label>
      ${dashboardInfo(label, [['When to tick it', when], ['Example', example]])}
    </div>`;
  }).join('');
  return `${guidedField('Bank’s internal interpretation', area('internal_interpretation', clause.internal_interpretation || '', 'maxlength="50000" rows="5"'),
    'Explain how the clause applies to this bank, including the teams or activities covered and how the requirement will be carried out.',
    'Branch staff complete the identity check before opening the account and keep the signed checklist with the application.',
    'Record the bank’s explanation separately. You can complete it while the source edition is Draft.', 'full')}
    <fieldset class="clause-control-flags full"><legend>Clause requirements</legend><div>${requirements}</div></fieldset>`;
}

export function originalRegulatoryTextField(wording = '') {
  return guidedField('Original regulatory text', area('clause_text', wording, 'required maxlength="50000" rows="6"'),
    'Copy the source wording exactly so a reviewer can compare it against the published document.',
    'If paragraph 7 says “Retain the original notice”, enter those words here and explain the bank’s retention method in its interpretation.',
    'Preserve the regulator’s wording as it appears in the source.', 'full');
}

export function openClauseDialog(targets: ClauseDraftTarget[], formId: string, clause: Record<string, any> = {}) {
  const target = targets[0];
  const headingOnly = Boolean(clause.heading_only_flag);
  const targetControl = targets.length === 1
    ? input('source_edition_label', target.name, 'text', 'readonly') +
      input('instrument_version_id', target.id, 'hidden')
    : select('instrument_version_id', targets, target.id, 'name', 'required');
  modal(
    headingOnly ? 'Edit document heading' : clause.id ? 'Edit Draft clause / para' : 'Add a source-linked clause',
    `<div class="grid clause-editor-fields">
      ${field('Instrument and source edition', targetControl, 'Only your Draft source editions are listed.', headingOnly ? 'full' : '')}
      ${headingOnly ? '' : field('Clause reference', input('code', clause.code || 'Generated on save', 'text', 'readonly'), 'Assigned automatically and kept permanently.')}
      ${clause.id ? '' : `<fieldset class="clause-placement full" data-clause-placement aria-labelledby="clause-placement-title">
        <legend><span id="clause-placement-title">Clause placement</span> ${guidanceInfo('Clause placement',
          'Use the source hierarchy for printed numbering with multiple levels. Use manual placement for unusual numbering or an unnumbered provision.',
          'Use source hierarchy for 4(1)(a). Use manual placement for a provision marked “Schedule B, Rule 3”.')}</legend>
        <div class="clause-placement-options">
          <label class="clause-placement-choice"><input type="radio" name="clause_placement" value="hierarchy" checked> <span>Use source hierarchy</span></label>
          <span class="clause-placement-or" aria-hidden="true">or</span>
          <label class="clause-placement-choice"><input type="radio" name="clause_placement" value="manual"> <span>Enter manually</span></label>
        </div>
      </fieldset>${hierarchyFieldsMarkup()}`}
      <fieldset class="full clause-manual-placement${clause.id ? '' : ' clause-manual-create'}" data-manual-clause-placement aria-label="Manual placement"${clause.id ? '' : ' hidden disabled'}>
        ${clause.id ? '' : `${guidedField('Parent clause (optional)', '<select name="parent_clause_id"></select>', ...parentClauseGuidance, 'Choose a parent from this Draft edition to place the clause beneath it.', 'full')}
        <div class="full clause-chapter-control" data-manual-chapter-choice>
          ${field('Chapter (optional)', '<select name="manual_chapter_id"></select>')}
          <div id="manual-chapter-name-field" hidden>
            ${field('Chapter name', input('manual_chapter_name', '', 'text', 'required maxlength="500" placeholder="For example: Chapter II – Credit Facilities"'))}
          </div>
          <button type="button" class="btn primary" data-add-manual-chapter aria-controls="manual-chapter-name-field" aria-expanded="false">
            ${icon('plus')}<span>Add chapter</span>
          </button>
        </div>
        <div class="full" data-inherited-manual-chapter hidden>
          ${field('Chapter (inherited)', '<input type="text" readonly>')}
          ${input('manual_chapter_id', '', 'hidden', 'disabled')}
        </div>`}
        ${field('Source clause / para number', input('source_clause_reference', clause.source_clause_reference || '', 'text', 'maxlength="100" placeholder="For example: 14.2 or para 5"'), 'Copy the source numbering exactly. Leave blank if the provision is unnumbered.')}
        ${clause.id ? guidedField('Parent clause (optional)', `<select name="parent_clause_id">${parentOptions(target, clause.id, clause.parent_clause_id)}</select>`, ...parentClauseGuidance, 'Choose a parent from this source edition.')
          : `<section class="full clause-placement-preview" aria-label="Placement preview">
              <h3>Placement preview</h3>
              <p data-manual-placement-preview aria-live="polite"></p>
            </section>
            ${clauseDocumentHierarchy({sourcePageReference: 'Not entered'})}`}
      </fieldset>
      ${field('Clause heading', input('heading', clause.heading || '', 'text', 'required maxlength="500"'), '', 'full')}
      ${sourceLocationField(clause.source_page_reference || '', !headingOnly, !clause.id)}
      ${headingOnly ? input('heading_only_flag', 'true', 'hidden') : `${originalRegulatoryTextField(clause.clause_text || '')}
      ${clauseOptionalFields(clause)}`}
      <p class="clause-save-guidance full">Saving keeps this clause in Draft. Submit the source edition from its Workflow tab when it is ready for independent review.</p>
    </div>`,
    formId,
    'Save clause to Draft',
    'Original regulatory wording and the bank’s interpretation are separate fields.',
  );
  dialog.classList.add('clause-editor-dialog');
  const form = dialog.querySelector<HTMLFormElement>('form');
  form.dataset.instrumentId = target.instrument_id;
  form.dataset.versionId = target.id;
  form.dataset.clauseId = clause.id||'';
  const placement = form.querySelector<HTMLFieldSetElement>('[data-clause-placement]');
  if (placement) bindClausePlacement(form, placement);
  const setManualTarget = placement ? bindManualChapter(form, target) : undefined;
  form.querySelector<HTMLSelectElement>('[name=instrument_version_id]')?.addEventListener('change', (event) => {
    const selected = targets.find((item) => item.id === (event.target as HTMLSelectElement).value);
    form.dataset.instrumentId = selected?.instrument_id || '';
    form.dataset.versionId = selected?.id || '';
    if (setManualTarget) setManualTarget(selected || {id: '', instrument_id: '', name: '', clauses: []});
    else if (selected) form.querySelector<HTMLSelectElement>('[name=parent_clause_id]').innerHTML = parentOptions(selected, clause.id, clause.parent_clause_id);
  });
  form.querySelector<HTMLElement>('select[name=instrument_version_id], input[name=clause_placement]:checked, input[name=heading]')?.focus();
}

export function clausePayload(form: HTMLFormElement) {
  const values: Record<string, any> = Object.fromEntries(new FormData(form));
  delete values.instrument_version_id;
  delete values.source_edition_label;
  delete values.code;
  const placement = values.clause_placement;
  delete values.clause_placement;
  const hierarchy = Object.fromEntries(hierarchyFields.map(([name]) => [name, (values[name] || '').trim()]));
  hierarchyFields.forEach(([name]) => { delete values[name]; });
  if (Object.values(hierarchy).some(Boolean)) values.source_hierarchy = hierarchy;
  for (const key of ['heading', 'parent_clause_id', 'internal_interpretation', 'source_page_reference', 'source_clause_reference']) {
    if (!values[key]) values[key] = null;
  }
  if (placement === 'hierarchy') {
    delete values.parent_clause_id;
    delete values.source_clause_reference;
  }
  if (!values.manual_chapter_id) delete values.manual_chapter_id;
  for (const { key } of clauseRequirements) {
    const name = key + '_flag';
    values[name] = Boolean(form.querySelector<HTMLInputElement>(`[name=${name}]`)?.checked);
  }
  if (values.heading_only_flag) values.clause_text = values.source_clause_reference || values.heading;
  return values;
}

