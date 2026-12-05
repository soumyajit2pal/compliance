import { referenceSelect } from '../ui/reference-options.ts';
import { documentAccept, documentHint, fileLimitHint } from '../core/upload-policy.ts';
import { state } from '../core/state.ts';
import { api } from '../core/api.ts';
import { apiPageQuery } from '../core/pagination.ts';
import { has } from '../core/access.ts';
import { uploadSource } from '../core/documents.ts';
import {
  esc,
  badge,
  statusTag,
  link,
  button,
  empty,
  field,
  input,
  area,
  select,
  message,
} from '../ui/components.ts';
import { modal, close } from '../ui/dialog.ts';
import { guidedField } from '../ui/field-guidance.ts';
import { templateUploadModal } from '../ui/template-upload.ts';
import { heading } from '../ui/layout.ts';
import { icon } from '../ui/icons.ts';
import { panel, table, tablePanel, note, searchForm } from '../ui/widgets.ts';
import { canUploadCorrection, combinedImportPreview, importedClausePath, importFindings, importHandoffs, importStage, importStageBadge, importStageLabel, savedEditionActions } from './import-preview.ts';

const importGuidance = 'Fill Regulatory records and optionally Clauses. Use Chapter through Item (B–F) for automatic hierarchy. If Source page reference (H) is blank, the preview shows the generated location. For manual placement, choose Enter manually in Clause placement (T). Enter a source location in H and a Clause import reference in K. Fill Chapter (B) to group clauses under it and leave C–F blank. Use Import reference to group clauses with their regulatory record. Attach the matching source file or use an existing Source document ID.';
const excelTemplate = '/api/migration-template?format=xlsx';
const csvTemplate = '/api/migration-template?format=csv';

type DiscardGroup = { reference: string; title: string; row_count: number; status?: string };

function discardableGroups(data): DiscardGroup[] {
  if (!data?.permissions.can_discard) return [];
  const loaded = new Set(data.rows.filter(row => row.validation_status === 'LOADED' || row.target_entity_id).map(row => row.id));
  return data.groups.filter(group => !group.row_ids.some(id => loaded.has(id)))
    .map(group => ({ reference: group.reference, title: group.title, row_count: group.row_ids.length, status: group.status }));
}

function groupLabel(group: DiscardGroup) {
  return `<strong>${esc(group.title || group.reference)}</strong><small>${esc(group.reference)} · ${group.row_count} ${group.row_count === 1 ? 'row' : 'rows'}${group.status ? ` · ${esc(importStageLabel(group.status))}` : ''}</small>`;
}

function confirmDiscard(batch, groups: DiscardGroup[], wholeBatch: boolean, replacementId = '') {
  const rowCount = groups.reduce((count, group) => count + group.row_count, 0);
  const groupInputs = wholeBatch || replacementId ? '' : groups.map(group => input('group_reference', group.reference, 'hidden')).join('');
  const title = replacementId ? 'Confirm replacement' : wholeBatch ? 'Discard upload' : 'Discard selected groups';
  const actionLabel = replacementId ? 'Replace earlier upload' : wholeBatch ? 'Discard upload' : 'Discard selected groups';
  modal(title, `
    <p><strong>${rowCount} staged ${rowCount === 1 ? 'row' : 'rows'}</strong> in ${groups.length} ${groups.length === 1 ? 'group' : 'groups'} will be removed from ${esc(batch.code)}. Drafts already loaded remain in Regulatory Library.</p>
    <ul class="import-discard-groups">${groups.map(group => `<li>${groupLabel(group)}</li>`).join('')}</ul>
    ${note('Discarding staged data is permanent. A record of who discarded it, when and why remains in the audit trail.', 'warn')}
    ${guidedField('Reason for discarding', area('reason', '', 'required minlength="3" maxlength="1000" rows="3"'),
      'Explain why these staged groups should be removed. The reason remains in the audit trail.',
      'Discard the staged circular group because it was uploaded with the wrong source edition.')}
    ${input('batch_id', batch.id, 'hidden')}${replacementId ? input('replacement_batch_id', replacementId, 'hidden') : ''}${groupInputs}
    <label class="check-label"><input type="checkbox" required> I confirm the staged rows listed above can be removed.</label>`,
  'discard-import-batch', { label: actionLabel, className: 'danger', icon: 'alert' });
}

function replacementPreview(replacement) {
  if (!replacement) return '';
  const earlier = link(`migration/${encodeURIComponent(replacement.original_batch_id)}`, replacement.original_batch_code, 'text-link');
  const instructions = replacement.eligible
    ? 'Review the imported groups below, then confirm which earlier staged rows will be removed. After confirming, you can save the replacement as Draft.'
    : 'Review the findings below. To try a corrected file, discard this replacement and start a new replacement from the earlier upload.';
  return panel('Replacement preview', `<p>Earlier upload ${earlier}</p><p>${instructions}</p>`, {
    action: replacement.eligible ? button('confirm-import-replacement', 'Confirm replacement', '', 'primary') : '',
  });
}

function discardedBatch(data) {
  return `<a class="back-link" href="#migration">${icon('back')}Back to Import existing regulatory records</a>` +
    heading(data.batch.code, 'Discarded regulatory import') +
    panel('Upload discarded', `<p>${data.discarded_rows} ${data.discarded_rows === 1 ? 'staged row was' : 'staged rows were'} removed. Discard activity is available in the audit trail.</p>`, {
      action: data.replacement_batch_id ? link(`migration/${encodeURIComponent(data.replacement_batch_id)}`, 'Open replacement upload', 'btn primary') : '',
    });
}

function kpi(label, value, sub, ic = 'file', href = '') {
  const tag = href ? 'a' : 'div';
  return `<${tag} class="kpi-card" ${href ? `href="#${href}"` : ''}><div class="kpi-label">${esc(label)}<span class="kpi-icon">${icon(ic)}</span></div><div class="kpi-number num">${value}</div><div class="kpi-footer">${esc(sub)}</div></${tag}>`;
}

export async function migrationPage(id, query = new URLSearchParams()) {
  const request = state.routeNumber;
  if (id) {
    const data = await api('/migration/' + id);
    if (request !== state.routeNumber || !state.identity) return '';
    state.batch = { ...data, is_upload_owner: Boolean(data.permissions.can_load || data.permissions.can_refresh ||
      (has('AUTHOR') && data.batch.uploaded_by === state.identity.user.id)) };
    return data.discarded ? discardedBatch(data) : renderBatch(query);
  }
  const columnOptionsUrl = '/migration?' + apiPageQuery(query, 'batches');
  const result = await api(columnOptionsUrl);
  const batches = Array.isArray(result) ? result : result.items;
  if (request !== state.routeNumber || !state.identity) return '';
  const q = (query.get('q') || '').toLowerCase(),
    rows = result.pagination ? batches : batches.filter((b) => JSON.stringify(b).toLowerCase().includes(q));
  const sum = (key) => result.summary ? result.summary[key] : batches.reduce((n, b) => n + (b[key] || 0), 0);
  const sourceRows = result.summary?.source_count ?? batches.reduce((n, b) => n + (b.active_source_count ?? b.source_count), 0);
  return (
    heading(
      'Import existing regulatory records',
      'Upload regulatory records, clauses and source documents. Check the import preview, then save eligible records as Drafts.',
      has('AUTHOR')
        ? button('stage', 'Import records & clauses', '', 'primary', 'upload') +
            button('source', 'Upload source document', '', '', 'file')
        : '',
    ) +
    `<div class="kpi-grid">${kpi('Source rows', sourceRows, 'Records and clauses', 'file')}${kpi('Saved rows', sum('loaded_count'), 'Drafts created', 'check')}${kpi('Pending rows', sum('pending_count'), 'Awaiting save or correction', 'clock')}${kpi('Source batches', result.summary?.batches ?? batches.length, 'Active source uploads', 'layers')}</div>` +
    searchForm('view-filter', 'Search source file or batch…', query.get('q') || '') +
    tablePanel(
      table(
        ['Source batch', 'Source file', 'Source rows', 'Saved', 'Pending', ''],
        rows.map((r) => [
          `<span class="record-code">${esc(r.code)}</span>`,
          `<span class="record-title">${esc(r.source_file)}</span>${r.record_status === 'REPLACEMENT_PENDING' ? '<small>Replacement awaiting confirmation</small>' : ''}`,
          r.active_source_count ?? r.source_count,
          r.loaded_count,
          r.pending_count,
          link('migration/' + r.id, 'Source profile', 'btn small'),
        ]),
        {pageKey: 'batches', pagination: result.pagination, columnOptionsUrl},
      ),
      'Source batches',
      `<div><div class="actions"><a class="btn small" href="${excelTemplate}" download>${icon('download')}Download Excel template</a><a class="btn small quiet" href="${csvTemplate}" download>CSV template</a></div><p>Excel choices refresh on every download. ${link('help?tab=excel&topic=regulatory-excel-fields', 'Regulatory records and clauses Excel fields', 'text-link')}</p></div>`,
    ) +
    `<div class="mt16">${note(esc(importGuidance) + ' After saving, open the Draft in Regulatory Library when it is ready to send for review.')}</div>`
  );
}
function renderBatch(query) {
  const { batch: b, rows, populations, permissions, replacement, discarded_rows, replacement_batch_id } = state.batch,
    q = (query.get('q') || '').toLowerCase(),
    status = query.get('status') && importStage(query.get('status')), entity = query.get('entity');
  const selected = rows.filter(
    (r) =>
      (!status || importStage(r.validation_status) === status) && (!entity || r.profile.entity_type === entity) && JSON.stringify(r).toLowerCase().includes(q),
  );
  const canDiscard = discardableGroups(state.batch).length > 0;
  const activeRows = state.batch.active_source_count ?? b.source_count;
  const canSubmit = state.batch.is_upload_owner;
  const statusCounts = Object.entries(populations).reduce<Record<string, number>>((counts, [name, count]) => {
    const stage = importStage(name);
    counts[stage] = (counts[stage] || 0) + Number(count);
    return counts;
  }, {});
  return (
    `<a class="back-link" href="#migration">${icon('back')}Back to Import existing regulatory records</a>` +
    heading(
      b.source_file,
      'Check the workbook, correct any findings and save ready records as Drafts.',
      `<a class="btn" href="/api/migration/${b.id}/report.csv" download>${icon('download')}Download profiling report</a>`,
    ) +
    replacementPreview(replacement) + importHandoffs(state.batch, query) +
    `<div class="kpi-grid">${[
      ...new Set([
        'LOADED',
        'CORRECTION_REQUIRED',
        'MIGRATION_READY',
        ...Object.keys(statusCounts),
      ]),
    ]
      .map((name) =>
        kpi(
          importStageLabel(name, Boolean(replacement)),
          statusCounts[name] || 0,
          'View rows',
          'file',
          'migration/' + b.id + '?status=' + name,
        ),
      )
      .join('')}</div>` +
    panel(
      'Migration batch · ' + b.code,
      `<div class="row between"><div><strong>${esc(b.source_file)}</strong><p class="small muted mt8">Active source rows: ${activeRows} · Loaded: ${b.loaded_count} · Pending: ${b.pending_count}${discarded_rows ? ` · Discarded: ${discarded_rows}` : ''}</p></div>${state.batch.reconciled ? statusTag('Row counts match') : badge('REVIEW_REQUIRED')}</div><progress class="migration-progress" max="${Math.max(activeRows, 1)}" value="${b.loaded_count}" aria-label="Loaded source rows"></progress>
      ${replacement_batch_id ? `<p class="mt8">${link(`migration/${encodeURIComponent(replacement_batch_id)}`, 'Open replacement upload', 'text-link')}</p>` : ''}<details class="mt16"><summary>File integrity and lineage</summary><p class="small mt8">Batch: ${esc(b.code)}</p><p class="small wordbreak">${state.batch.combined ? 'Bundle' : 'Source file'} SHA-256: ${esc(b.file_hash)}</p>${state.batch.combined ? `<p class="small wordbreak">Workbook SHA-256: ${esc(state.batch.workbook_sha256)}</p>` : ''}</details>
      ${canDiscard ? `<div class="actions mt16">${replacement ? '' : button('select-import-discard', 'Discard selected groups', '', 'small')}${!b.loaded_count ? button('discard-import', 'Discard upload', '', 'small danger') : ''}</div>` : ''}`,
      {
        action: !replacement && permissions.can_refresh && b.pending_count
          ? button('reprofile-batch', 'Refresh validation preview', '', 'small') : '',
      },
    ) +
    '<div id="import-review-content" role="region" aria-label="Import sources and validation rows" tabindex="-1">' +
    `<div class="mt24">${searchForm('view-filter', 'Search source record, issue or target…', query.get('q') || '', (state.batch.combined ? select('entity', [{id:'instrument',name:'Regulatory records'},{id:'clause',name:'Clauses'}], entity || '', 'name', 'aria-label="Record type"', 'All record types') : '') + (status ? `${importStageBadge(status, Boolean(replacement))}<input type="hidden" name="status" value="${esc(status)}"><a class="btn small" href="#migration/${b.id}">Clear status</a>` : ''))}</div>` +
    combinedImportPreview(state.batch, query) +
    tablePanel(
      table(
        ['Source lineage', 'Source content', 'Validation result', 'Issue / target'],
        selected.map((r) => {
          const normalized = r.profile.normalised || {};
          const issues = state.batch.combined ? importFindings(r) : r.profile.errors || [];
          const domainName = (id) =>
            state.masters.regulatory_domain.find((domain) => domain.id === id)?.name || id;
          const secondaryNames = (normalized.secondary_domain_ids || []).map(domainName);
          const domainSummary = normalized.primary_domain_id
            ? `<small>Primary domain: ${esc(domainName(normalized.primary_domain_id))}</small>${secondaryNames.length ? `<small>Additional domains: ${esc(secondaryNames.join(', '))}</small>` : ''}`
            : '';
          const editionActions = r.target_entity_type === 'instrument' || !state.batch.combined
            ? savedEditionActions(r, canSubmit) : '';
          const clauseAction = r.target_entity_type === 'clause' && r.target_entity_id
            ? link(importedClausePath(r), 'Open clause', 'btn small') : '';
          return [
            `<span class="record-title">${esc(r.source_system)}</span><small>${r.profile.generated_heading ? 'Generated document heading' : `${esc(r.sheet_name)} · Row ${r.row_number}`}</small>`,
            esc(
              normalized.title ||
                normalized.heading ||
                r.profile.clause_reference ||
                r.source.title ||
                r.source.Title ||
                r.source.clause_reference ||
                r.profile.entity_type,
            ) +
              domainSummary +
              (r.profile.generated_heading ? '' : `<details class="mt8"><summary>Original row</summary><pre>${esc(JSON.stringify(r.source, null, 2))}</pre></details>`),
          importStageBadge(r.validation_status, Boolean(replacement)),
            (issues.map(esc).join('<br>') ||
              (importStage(r.validation_status) === 'MIGRATION_READY' ? replacement ? 'Waiting for the uploader to confirm the replacement.' : 'Ready to save as a Draft.'
                : state.batch.combined && r.validation_status === 'CORRECTION_REQUIRED' ? 'Waiting for the correction shown in Validation preview.'
                : 'No field errors.')) +
              (editionActions || clauseAction ? `<div class="actions mt8">${editionActions}${clauseAction}</div>` : ''),
          ];
        }),
      ),
    ) +
    '</div>'
  );
}
export function migrationHandlers({ render, loadIdentity, loginView }) {
  return {
    actions: {
      source: () =>
        modal(
          'Upload a source document for import',
          /* HTML */ `<div class="grid">
            ${guidedField(
              'Owning department',
              referenceSelect('regulatory_owner_unit_id','organisational_unit',state.identity.user.org_unit_id,'required',undefined,{authorScope:true}),
              'Choose the department responsible for the original regulatory source. This affects who can use it during import.',
              'Select Compliance if it owns the uploaded regulator circular.',
            )}${guidedField(
              'Confidentiality',
              referenceSelect('confidentiality_class_id','confidentiality_class',state.masters.confidentiality_class.find(c=>c.code==='INTERNAL')?.id,'required'),
              'Use the bank-approved classification for the original file. It affects who can open or download the source.',
              'Use the approved restricted level if the source packet includes confidential attachments.',
            )}${field(
              'Original source',
              input('source_file', '', 'file', `required ${documentAccept()}`),
              documentHint(),
              'full',
            )}
          </div>`,
          'source',
          'Upload source',
        ),
      stage: ({ correction, replacement }) => {
        if ((replacement && !state.batch?.permissions.can_replace) ||
            (correction && !canUploadCorrection(state.batch))) return;
        const sourceName = correction || replacement ? state.batch.rows[0]?.source_system || '' : '';
        templateUploadModal(
          replacement ? 'Upload replacement workbook' : correction ? 'Upload corrected workbook' : 'Import records and clauses',
          `${replacement ? `${input('replaces_batch_id', state.batch.batch.id, 'hidden')}
            <p>Use the same Import reference for each group you intend to replace. Include the full regulatory record and its related clauses. Attach the source documents named in the workbook.</p>` :
            correction ? '<p>Include the complete regulatory record and clause groups you corrected. Leave already loaded and otherwise valid groups in the earlier batch. Attach any source files named in the corrected workbook.</p>' : ''}
          ${guidedField('Source system / register name', input('source_system', sourceName, 'text', 'required maxlength="100"'),
            'Record the name of the register or application that supplied these rows. The name appears in reconciliation history.',
            'Enter “Compliance circular register” when importing records kept in that register.')}${guidedField(
            replacement ? 'Workbook' : 'Workbook or CSV register',
            input('file', '', 'file', replacement ? 'required accept=".xlsx"' : 'required accept=".csv,.xlsx"'),
            'Use the current template. In an Excel workbook, link each clause to its regulatory record using the same Import reference.',
            'Use REG-001 on the Regulatory records row and the same REG-001 on every linked Clauses row.',
            fileLimitHint('workbook_mib') + ' Up to 10,000 rows.')}${guidedField(
            'Source documents (optional)', input('source_files', '', 'file', `multiple ${documentAccept()}`),
            'Attach the source files named in the workbook. A row can also refer to an existing portal source by ID.',
            'If Source file name contains Circular-17.pdf, attach that exact filename.',
            documentHint() + ' Match Source file name exactly. Up to 50 sources and 100 MiB total.')}<p class="small">${esc(importGuidance)}</p>`,
          { formId: 'stage', submitLabel: replacement ? 'Preview replacement' : 'Upload and profile', excelTemplate, csvTemplate: replacement ? undefined : csvTemplate,
            subtitle: replacement ? 'Check the new preview and confirm the groups to replace before the earlier staged rows are removed.' :
              correction ? 'The corrected workbook opens in a separate preview. Use Save as Draft after checking the results. The earlier batch stays in history.' : undefined },
        );
      },
      'discard-import': () => {
        const data = state.batch;
        const groups = discardableGroups(data);
        if (groups.length && !data.batch.loaded_count) confirmDiscard(data.batch, groups, true);
      },
      'select-import-discard': () => {
        const data = state.batch;
        const groups = discardableGroups(data);
        if (!groups.length || data.replacement) return;
        modal('Select groups to discard', `
          <p>Choose the complete regulatory record and clause groups you no longer need in this batch.</p>
          <ul class="import-discard-groups">${groups.map(group => `<li><label class="check-label"><input type="checkbox" name="group_reference" value="${esc(group.reference)}"><span>${groupLabel(group)}</span></label></li>`).join('')}</ul>`,
        'select-import-discard', 'Review selection');
      },
      'confirm-import-replacement': async () => {
        const data = state.batch;
        const routeNumber = state.routeNumber;
        const replacement = data?.replacement;
        if (!replacement?.eligible) return;
        const earlier = await api(`/migration/${encodeURIComponent(replacement.original_batch_id)}`);
        if (state.routeNumber !== routeNumber) return;
        const references = new Set(replacement.group_references);
        const groups = discardableGroups(earlier).filter(group => references.has(group.reference));
        if (!groups.length || groups.length !== references.size) {
          throw new Error('The earlier upload changed. Refresh the replacement preview and check the groups again.');
        }
        confirmDiscard(earlier.batch, groups, false, data.batch.id);
      },
      'open-import-section': ({ section }) => {
        const content = document.getElementById(section);
        content?.focus({ preventScroll: true });
        content?.scrollIntoView({ block: 'start' });
      },
      'load-batch': () => {
        const data = state.batch;
        if (!data?.permissions.can_load || data.replacement) return;
        const groups = (data.groups ?? []).filter(group => importStage(group.status) === 'MIGRATION_READY');
        if (data.combined && !groups.length) return;
        const choices = data.combined ? `<p>Choose the ready groups to save. Each group includes its regulatory record and linked clauses.</p>
          <ul class="import-discard-groups">${groups.map(group => `<li><label class="check-label"><input type="checkbox" name="save_group_reference" value="${esc(group.reference)}" checked><span>${groupLabel({ ...group, row_count: group.row_ids.length })}</span></label></li>`).join('')}</ul>` :
          '<p>This saves all rows marked Ready to save as Draft.</p>';
        modal(
          'Save Drafts',
          `${input('batch_id', data.batch.id, 'hidden')}${choices}<p>After saving, use Send for review to open the Draft’s Workflow tab. Submit it there when it is ready.</p>`,
          'load-batch',
          'Save Drafts',
        );
      },
      'reprofile-batch': () => modal('Refresh validation preview',
        '<p>Recheck the same uploaded workbook against current master data, source files and Draft targets. If the values in Excel need to change, use Upload corrected workbook in Validation preview.</p>',
        'reprofile-batch', 'Refresh preview'),
    },
    forms: {
      source: async (form) => {
        const result = await uploadSource(form);
        modal(
          'Source document preserved',
          /* HTML */ `<p>${esc(result.file_name)} is stored with its integrity hash.</p>
            ${field('Source document ID', input('document_id', result.id, 'text', 'readonly'))}
            <p>
              Copy this value into the Source document ID column. Department and confidentiality
              must match the row you import.
            </p>
            ${button('close', 'Done')}`,
        );
      },
      stage: async (form) => {
        const workbook = form.elements.file.files[0];
        const sources = Array.from(form.elements.source_files.files) as File[];
        if (sources.length > 50 || workbook.size + sources.reduce((total, file) => total + file.size, 0) > 100 * 1024 * 1024)
          throw new Error('Attach at most 50 source files; the complete upload must be at most 100 MiB.');
        const payload = new FormData(form);
        const result = await api('/migration', 'POST', payload);
        close();
        location.hash = 'migration/' + result.id;
        message(payload.has('replaces_batch_id') ? 'Replacement profiled. Review the preview before confirming.' : 'Import preview ready. Check the results before saving Drafts.');
        await render();
      },
      'select-import-discard': (form) => {
        if (state.batch?.replacement) return;
        const selected = new Set(new FormData(form).getAll('group_reference'));
        const groups = discardableGroups(state.batch).filter(group => selected.has(group.reference));
        if (!groups.length) throw new Error('Select at least one group to discard.');
        confirmDiscard(state.batch.batch, groups, false);
      },
      'discard-import-batch': async (form) => {
        const fields = new FormData(form);
        const batchId = String(fields.get('batch_id'));
        const groupReferences = fields.getAll('group_reference');
        const replacementId = fields.get('replacement_batch_id');
        const reason = String(fields.get('reason')).trim();
        if (reason.length < 3) throw new Error('Enter a reason of at least three characters for discarding the selected staged rows.');
        const result = await api(`/migration/${encodeURIComponent(batchId)}/discard`, 'POST', {
          reason,
          ...(groupReferences.length ? { group_references: groupReferences } : {}),
          ...(replacementId ? { replacement_batch_id: replacementId } : {}),
        });
        close();
        location.hash = `migration/${encodeURIComponent(String(replacementId || batchId))}`;
        message(replacementId ? 'Earlier staged groups replaced.' : `${result.discarded_rows} staged ${result.discarded_rows === 1 ? 'row' : 'rows'} discarded.`);
        await render();
      },
      'load-batch': async (form) => {
        const fields = new FormData(form);
        const id = String(fields.get('batch_id'));
        const data = state.batch;
        if (data?.batch.id !== id || !data.permissions.can_load) throw new Error('Open the import preview again before saving.');
        const { combined } = data;
        const groupReferences = fields.getAll('save_group_reference');
        if (combined && !groupReferences.length) throw new Error('Choose at least one ready group to save.');
        const result = await api('/migration/' + id + '/load', 'POST', combined ? { group_references: groupReferences } : {});
        close();
        history.replaceState(history.state, '', '#migration/' + id + '?status=LOADED');
        message(`${result.loaded} ${result.loaded === 1 ? 'row saved' : 'rows saved'} as Draft. Use Send for review when the Draft is ready.`);
        await render();
      },
      'reprofile-batch': async () => {
        await api('/migration/' + state.batch.batch.id + '/reprofile', 'POST', {});
        close();
        message('Validation preview refreshed. Check which rows are ready to save as Draft.', 'info');
        await render();
      },
    },
  };
}
