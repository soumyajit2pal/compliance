import { referenceSelect } from '../ui/reference-options.ts';
import { fileLimitHint } from '../core/upload-policy.ts';
import {customFieldGroup, captureCustom, formFields} from '../ui/dropdown-fields.ts';
import { state } from '../core/state.ts';
import { api, downloadProtected } from '../core/api.ts';
import { dialog } from '../core/dom.ts';
import { childIndex, organisationUnitLabel } from '../core/hierarchy.ts';
import { esc, title, ref, badge, button, field, select, input, area, fixedSelect, localDate, message } from '../ui/components.ts';
import { modal, close } from '../ui/dialog.ts';
import { icon } from '../ui/icons.ts';
import { heading } from '../ui/layout.ts';
import { guidanceInfo, guidedField } from '../ui/field-guidance.ts';
import { domainStatus } from '../ui/domains.ts';
import { organisationImportTree, type OrganisationImportRow } from '../ui/organisation-import-tree.ts';
import { masterImportButtons, masterImportHandlers } from './master-import.ts';
import { templateUploadModal } from '../ui/template-upload.ts';
import { panel, table, tablePanel, tabs, note, searchForm, detailFields, pagedCollection } from '../ui/widgets.ts';

const otherLookups = ['frequency', 'evidence_type', 'confidentiality_class', 'legal_entity', 'product', 'channel', 'customer_segment', 'geography', 'system', 'taxonomy_scheme', 'control_type', 'execution_mode', 'obligation_nature', 'role'];
const organisationImportPath = '/admin/organisation-import';
const organisationTemplateUrl = '/api' + organisationImportPath + '/template';
const availableNow = (row) => row.active_flag &&
  (!row.effective_from || row.effective_from <= localDate()) &&
  (!row.effective_to || row.effective_to > localDate());
export const editButton = (key, row, label = 'Edit') => key === 'regulator' && row.approval_status !== 'DRAFT'
  ? '<span class="small muted">Retained approval record</span>'
  : button('edit-master', label, `data-key="${esc(key)}" data-id="${esc(row.id)}"`, 'small', 'pen');
const addButton = (key, parent = '') => {
  const definition = state.view.masterCatalogue.find((d) => d.key === key);
  return definition?.can_create ? button('add-master', 'Add ' + definition.label.toLowerCase(),
    `data-key="${esc(key)}" data-parent="${esc(parent)}"`, 'primary', 'plus') : '';
};

function organisationView(query) {
  const all = state.masters.organisational_unit,
    selected =
      all.find((u) => u.id === query.get('unit')) || all.find((u) => u.code === 'BANK') || all[0];
  const actions = addButton('organisational_unit') + button('organisation-import-upload', 'Upload Excel', '', '', 'upload') +
    button('organisation-import-template', 'Download Excel template', '', 'quiet', 'download');
  if (!selected) return heading('Organisation hierarchy', '', actions) +
    panel('No organisation units', '<p>Add the first organisation unit to start the hierarchy.</p>');
  const indexed = childIndex(all, 'parent_org_unit_id');
  const byId = new Map(all.map(unit => [unit.id, unit]));
  const unitLabel = unit => organisationUnitLabel(unit, byId.get(unit.parent_org_unit_id));
  const children = indexed.get(selected.id) || [];
  function branch(parent = null, seen = new Set(), units = indexed.get(parent) || []) {
    return units
      .map((u) => {
        if (seen.has(u.id)) return '';
        const next = new Set(seen);
        next.add(u.id);
        return `<div class="runtime-tree-branch"><a class="tree-node ${u.id === selected.id ? 'active' : ''}" href="#masters?tab=organisation&unit=${u.id}">${icon(u.unit_type === 'BRANCH' ? 'home' : 'org')}<span>${esc(unitLabel(u))}${u.active_flag ? '' : ' · inactive'}</span></a><div class="runtime-tree-children">${branch(u.id, next)}</div></div>`;
      })
      .join('');
  }
  const roots = indexed.get(null) || [];
  const root = roots.length === 1 ? roots[0] : null;
  const branches = root ? indexed.get(root.id) || [] : roots;
  const ancestry = new Set<string>();
  for (let unit = selected; unit && !ancestry.has(unit.id); unit = byId.get(unit.parent_org_unit_id)) ancestry.add(unit.id);
  const revealIndex = branches.findIndex(unit => ancestry.has(unit.id));
  const pages = pagedCollection(branches.map(unit => branch(null, new Set(root ? [root.id] : []), [unit])),
    {pageKey:'org-tree',label:'organisation branches',summary:false,revealIndex});
  const tree = root ? `<div class="runtime-tree-branch"><a class="tree-node ${root.id === selected.id ? 'active' : ''}" href="#masters?tab=organisation&unit=${root.id}">${icon('org')}<span>${esc(root.name)}${root.active_flag ? '' : ' · inactive'}</span></a><div class="runtime-tree-children">${pages}</div></div>` : pages;
  return (
    heading(
      'Organisation hierarchy',
      '',
      actions,
    ) +
    `<div class="tree-layout">${panel('Organisation units', `<div class="tree">${tree}</div>`, { sub: all.length + ' active and retained units' })}<div class="stack">${panel(
      unitLabel(selected),
      detailFields([
        ['Code', esc(selected.code)],
        ['Unit type', esc(title(selected.unit_type))],
        ['Parent organisation', esc(ref('organisational_unit', selected.parent_org_unit_id))],
        ['Status', badge(selected.active_flag ? 'ACTIVE' : 'INACTIVE')],
        ['Effective from', esc(selected.effective_from || '—')],
        ['Effective to', esc(selected.effective_to || 'Open-ended')],
      ]),
      { action: `<div class="row">${availableNow(selected) ? button('add-master', 'Add child unit', `data-key="organisational_unit" data-parent="${esc(selected.id)}"`, 'small primary', 'plus') : '<span class="small muted">Child units need an active, effective parent.</span>'}${editButton('organisational_unit', selected)}</div>` },
    )}${panel(
      'Direct child units',
      table(
        ['Unit', 'Type', 'Status', ''],
        children.map((c) => [
          esc(unitLabel(c)),
          esc(title(c.unit_type)),
          badge(c.active_flag ? 'ACTIVE' : 'INACTIVE'),
          `<a class="btn small" href="#masters?tab=organisation&unit=${c.id}">Open unit</a>`,
        ]),
        { summary: false, pageKey: 'org-children' },
      ),
    )}${note('Role scope applies to the assigned organisation and its active, effective descendants. Home organisation describes membership; a task still needs a named owner.')}</div></div>`
  );
}

function organisationUploadDialog() {
  const config = state.masters.dropdown_configuration?.[0];
  const custom = Object.entries(config?.fields || {}).filter(([, rule]: [string, any]) => rule.form === 'master.organisational_unit' && rule.active);
  const instructions = custom.length ? `<details class="mt16"><summary>Additional Excel columns</summary>${table(
    ['Column heading', 'Field', 'Active option codes'], custom.map(([key, rule]: [string, any]) => [
      esc('Custom: ' + key), esc(rule.label + (rule.required ? ' (required)' : ' (optional)')),
      esc(config.lists[rule.source].options.filter(option => option.active).map(option => option.code).join(', ')),
    ]), { caption: 'Additional organisation fields', pageKey: 'org-import-fields', summary: false },
  )}</details>` : '';
  templateUploadModal('Upload organisation units', guidedField('Excel workbook', input('file', '', 'file', 'accept=".xlsx" required'),
    'Use the organisation template to add units in bulk. Preview the hierarchy and correct any parent codes before importing.',
    'To add Customer Services under TMD, use the existing TMD code as the parent and select Sub-department for Customer Services.',
    'Up to 2,000 rows. ' + fileLimitHint('organisation_mib')) + instructions, {
    formId: 'organisation-import-upload',
    submitLabel: 'Preview import',
    excelTemplate: organisationTemplateUrl,
    subtitle: 'The workbook adds new units by code and parent code.',
  });
}
export async function renderMasters(_id, query = new URLSearchParams()) {
  const request = state.routeNumber;
  const [masters, catalogue] = await Promise.all([api('/masters'), api('/masters/catalogue')]);
  if (request !== state.routeNumber || !state.identity) return '';
  state.masters = masters;
  state.view.masterCatalogue = catalogue;
  if (query.get('tab') === 'organisation') return organisationView(query);
  const key = query.get('tab') || 'domains',
    q = (query.get('q') || '').toLowerCase();
  const definitions = {
    domains: ['Regulatory domains', 'regulatory_domain'],
    regulators: ['Regulators', 'regulator'],
    types: ['Instrument types', 'instrument_type'],
    categories: ['Obligation categories', 'obligation_category'],
    other: ['Other lookups', null],
  };
  const [tabName, tabSource] = definitions[key] || definitions.domains;
  const source = tabSource || (otherLookups.includes(query.get('lookup')) ? query.get('lookup') : otherLookups[0]);
  const definition = catalogue.find((d) => d.key === source);
  const name = tabSource ? tabName : definition.label;
  let rows = state.masters[source] || [];
  rows = rows.filter((r) => JSON.stringify(r).toLowerCase().includes(q));
  return (
    heading(
      'Master data',
      '',
      addButton(source) + masterImportButtons(definition),
    ) +
    tabs(
      [
        ['domains', 'Regulatory domains', state.masters.regulatory_domain.length],
        ['regulators', 'Regulators', state.masters.regulator.length],
        ['types', 'Instrument types', state.masters.instrument_type.length],
        ['categories', 'Obligation categories', state.masters.obligation_category.length],
        ['other', 'Other lookups'],
      ],
      key,
      'masters',
      query,
    ) +
    searchForm(
      'view-filter',
      'Search ' + name.toLowerCase() + '…',
      query.get('q') || '',
      `<input type="hidden" name="tab" value="${esc(key)}">${key === 'other' ? field('Lookup type', select('lookup', catalogue.filter((d) => otherLookups.includes(d.key)).map((d) => ({ id: d.key, name: d.label })), source, 'name', 'required')) : ''}`,
    ) +
    tablePanel(
      table(
        ['Code', name, 'Classification / owner', 'Status', ''],
        rows.map((r) => [
          `<code>${esc(r.code)}</code>`,
          `<span class="record-title">${esc(r.name)}</span>`,
          key === 'domains'
            ? (r.domain_owner_unit_id ? esc(ref('organisational_unit', r.domain_owner_unit_id)) : badge('NOT_ASSIGNED'))
            : esc(r.classification || 'Controlled reference'),
          key === 'domains' ? domainStatus(r) : badge(r.active_flag ? 'ACTIVE' : 'INACTIVE'),
          `<div class="row">${editButton(source, r)}${key === 'domains' ? button('domain', 'Set owner', `data-id="${esc(r.id)}"`, r.domain_owner_unit_id ? 'small quiet' : 'small primary', 'users') : ''}</div>`,
        ]),
      ),
    ) +
    (definition.note ? `<div class="mt16">${note(esc(definition.note))}</div>` : '')
  );
}

async function masterDialog(key, id = '', parent = '') {
  const definition = state.view.masterCatalogue.find((d) => d.key === key);
  if (!definition) throw new Error('Reload Master data before editing.');
  const row = id ? state.masters[key].find((r) => r.id === id) : null;
  if (id && !row) throw new Error('This record no longer exists. Reload the page.');
  const formKey='master.'+key,request=state.routeNumber;
  const answers=id && formFields(formKey).length ? await api('/admin/masters/'+key+'/'+id+'/custom-fields') : {};
  if(request!==state.routeNumber || !state.identity) return;
  state.view.masterEdit = { key, id, definition };
  // Exclude the current record and all its descendants from a parent picker.
  const fields = definition.fields.map((f) => {
    let value = row?.[f.name] ?? (f.name === definition.parent_field ? parent : f.default) ?? '';
    if (!row && key === 'organisational_unit' && f.name === 'unit_type' && f.choices.includes('SUB_DEPARTMENT') &&
        state.masters.organisational_unit.some(unit => unit.id === parent && unit.unit_type === 'DEPARTMENT')) value = 'SUB_DEPARTMENT';
    if (!row && f.kind === 'date' && f.name === 'effective_from') value = localDate();
    if (!row && f.name === 'scheme_id') value = state.masters.taxonomy_scheme.find((s) => s.code === 'REGULATORY')?.id || '';
    const required = f.required ? 'required' : '';
    const immutable = row && f.immutable;
    let control;
    if (f.kind === 'checkbox') {
      const label = key === 'regulatory_domain' && f.name === 'active_flag' ? 'Allow submissions for Compliance review' : f.label;
      return `<div class="field"><label class="check-label"><input type="checkbox" name="${esc(f.name)}" ${value ? 'checked' : ''}> ${esc(label)}</label></div>`;
    }
    if (f.kind === 'reference') {
      control = referenceSelect(f.name, f.source, value, required, undefined, {
        format: 'code',
        ...(f.name === definition.parent_field && id ? {excludeTree: {id, parentField: definition.parent_field}} : {}),
        ...(f.name === 'domain_owner_unit_id' ? {unitTypes: ['DEPARTMENT']} : {}),
      });
    } else if (f.kind === 'select') control = fixedSelect(f.name, f.choices, value, required);
    else if (f.kind === 'textarea') control = area(f.name, value, `${required} maxlength="${f.max_length || 10000}"`);
    else control = input(f.name, value, f.kind === 'number' ? 'number' : f.kind === 'date' ? 'date' : 'text',
      `${required} ${immutable ? 'readonly' : ''} ${f.max_length ? `maxlength="${f.max_length}"` : ''} ${f.minimum !== null ? `min="${f.minimum}"` : ''} ${f.maximum !== null ? `max="${f.maximum}"` : ''} ${f.kind === 'number' ? 'step="1"' : ''}`);
    const hint = immutable ? 'Permanent code.' : key === 'organisational_unit' && f.name === 'unit_type'
      ? 'A Sub-department belongs under a Department and can be selected for applicability and work.' : '';
    if (key === 'organisational_unit' && f.name === 'unit_type') return guidedField(f.label, control,
      'Choose the kind of unit this record represents in the bank hierarchy.',
      'Use Department for TMD and Sub-department for its Customer Services team.', hint);
    if (key === 'organisational_unit' && f.name === 'parent_org_unit_id') return guidedField(f.label, control,
      'Choose the unit directly above this one. This relationship determines its position in the hierarchy.',
      'For Customer Services under TMD, choose TMD as the parent.', hint);
    return field(f.label, control, hint, f.kind === 'textarea' ? 'full' : '');
  }).join('');
  modal((row ? 'Edit ' : 'Add ') + definition.label.toLowerCase(),
    `<div class="form-grid">${fields}${customFieldGroup(formKey,answers)}${field('Reason for change', area('reason', '', 'required minlength="5" maxlength="2000"'), '', 'full')}</div>`,
    'master-record', row ? 'Save changes' : 'Add record',
    key === 'organisational_unit' ? 'Parent changes also update descendant levels and organisation scope.' : 'Changes are retained in the audit history.');
}

export function masterHandlers({ render }) {
  const imports = masterImportHandlers({ render });
  type ImportPreview = {
    total: number;
    ready: number;
    imported: number;
    file_hash: string;
    errors: { row: number; code: string; message: string }[];
    rows: OrganisationImportRow[];
  };
  const pending = new WeakMap<HTMLFormElement, { file: File; hash: string }>();
  function showOrganisationPreview(result: ImportPreview, file: File) {
    const replace = button('organisation-import-upload', 'Choose another workbook');
    if (result.errors.length) {
      const findings = table(['Excel row', 'Code', 'Finding'], result.errors.map(row => [esc(row.row), esc(row.code || '—'), esc(row.message)]),
        { pageKey: 'org-import-errors', caption: 'Workbook findings' });
      modal('Organisation import preview', note(`${result.errors.length} of ${result.total} rows need attention. Correct them in Excel and preview the workbook again.`, 'warn') +
        `<div class="organisation-import-findings">${findings}</div><div class="mt16">${replace}</div>`);
      return;
    }
    const tree = organisationImportTree(result.rows, state.masters.organisational_unit);
    modal('Organisation import preview', `${tree}<div class="mt16">${field('Reason for import', area('reason', '', 'required minlength="5" maxlength="2000"'))}${replace}</div>`,
      'organisation-import-confirm', `Import ${result.ready} ${result.ready === 1 ? 'unit' : 'units'}`, `${result.ready} ${result.ready === 1 ? 'unit is' : 'units are'} ready to add.`);
    pending.set(dialog.querySelector<HTMLFormElement>('#organisation-import-confirm')!, { file, hash: result.file_hash });
  }
  return {
    actions: {
      ...imports.actions,
      'organisation-import-template': () => downloadProtected(organisationTemplateUrl),
      'organisation-import-upload': organisationUploadDialog,
      'add-master': ({ key, parent }) => masterDialog(key, '', parent),
      'edit-master': ({ key, id }) => masterDialog(key, id),
      domain: ({ id }) => {
        const d = state.masters.regulatory_domain.find((r) => r.id === id);
        const defaultOwner = state.view.masterCatalogue.find(item => item.key === 'regulatory_domain')
          ?.fields.find(field => field.name === 'domain_owner_unit_id')?.default;
        state.view.domain = id;
        modal(
          'Configure domain ownership',
          `<div class="source-column mb16"><h4>REGULATORY DOMAIN</h4><p>${esc(d.code)} · ${esc(d.name)}</p></div><div class="form-grid">${guidedField(
            'Bank-approved owning department',
            referenceSelect('domain_owner_unit_id','organisational_unit',d.domain_owner_unit_id ?? defaultOwner,'required',undefined,{unitTypes: ['DEPARTMENT']}),
            'Select the bank-approved department accountable for maintaining this domain. New obligations use it as the regulatory department.',
            'If Compliance Department is approved to maintain Credit Facilities, select it here. Record the departments that carry out each requirement on the obligation.',
          )}<div class="field-label-row"><label class="check-label"><input type="checkbox" name="active_flag" ${d.active_flag ? 'checked' : ''}> Allow submissions for Compliance review</label>
          ${guidanceInfo('Allow submissions for Compliance review', 'Enable this after the domain and its owning department have been approved for use in submissions.',
            'Keep a new domain available for Drafts while its owning department is being confirmed. Enable submissions once the setup is ready.')}</div></div><div class="mt24"><h4 class="mb16">Current saved status</h4>${domainStatus(d)}</div><div class="mt24">${note('Choose the bank-approved owning department and tick “Allow submissions for Compliance review” when the domain is ready. Leaving it unticked keeps the domain available for Drafts only. Your changes take effect when you save. A department’s presence in the hierarchy does not nominate it as domain owner.')}</div>`,
          'domain',
          'Save master configuration',
          'Complete the domain setup before Authors submit notifications for review.',
        );
      },
    },
    forms: {
      ...imports.forms,
      'organisation-import-upload': async (form: HTMLFormElement) => {
        const data = new FormData(form);
        const file = data.get('file');
        if (!(file instanceof File) || !file.size) throw new Error('Choose a populated Excel workbook.');
        const result = await api<ImportPreview>(organisationImportPath + '/preview', 'POST', data);
        if (form.isConnected && dialog.open) showOrganisationPreview(result, file);
      },
      'organisation-import-confirm': async (form: HTMLFormElement) => {
        const upload = pending.get(form);
        if (!upload) throw new Error('Preview the workbook again.');
        const data = new FormData(form);
        data.set('file', upload.file);
        data.set('file_hash', upload.hash);
        const result = await api<ImportPreview>(organisationImportPath, 'POST', data);
        if (result.errors.length) {
          if (form.isConnected && dialog.open) showOrganisationPreview(result, upload.file);
          return;
        }
        pending.delete(form);
        if (form.isConnected && dialog.open) close();
        message(`${result.imported} organisation ${result.imported === 1 ? 'unit' : 'units'} imported.`);
        await render();
      },
      'master-record': async (form) => {
        const { key, id, definition } = state.view.masterEdit;
        const values = {};
        for (const f of definition.fields) {
          const control = form.elements.namedItem(f.name);
          values[f.name] = f.kind === 'checkbox' ? control.checked : f.kind === 'number'
            ? control.value === '' ? null : Number(control.value)
            : control.value || null;
        }
        const result = await api('/admin/masters/' + key + (id ? '/' + id : ''), id ? 'PATCH' : 'POST', {
          values, custom_fields:captureCustom(form), reason: form.elements.reason.value,
        });
        for (const record of result.records) {
          const cached = state.masters[key].find(row => row.id === record.id);
          if (cached) Object.assign(cached, record);
          else state.masters[key].push(record);
        }
        close();
        message(id ? 'Changes saved.' : 'Record added.');
        if (key === 'organisational_unit' && new URLSearchParams(location.hash.split('?')[1]).get('unit') !== result.id)
          location.hash = 'masters?tab=organisation&unit=' + result.id;
        else await render();
      },
      domain: async (form) => {
        await api('/masters/domains/' + state.view.domain, 'PATCH', {
          domain_owner_unit_id: form.elements.domain_owner_unit_id.value,
          active_flag: form.elements.active_flag.checked,
        });
        close();
        state.masters = await api('/masters');
        message('Domain ownership configuration saved.');
        await render();
      },
    },
  };
}
