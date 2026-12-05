import { api, downloadProtected } from '../core/api.ts';
import { hasOwnGlobalRole } from '../core/access.ts';
import { fileLimitHint } from '../core/upload-policy.ts';
import { area, badge, button, date, dateTime, esc, field, input, link, message, select, statusTag, versionLabel } from '../ui/components.ts';
import { close, modal } from '../ui/dialog.ts';
import { clearFormError, reportError } from '../ui/feedback.ts';
import { heading } from '../ui/layout.ts';
import { beginInteraction } from '../ui/loading.ts';
import { templateUploadModal } from '../ui/template-upload.ts';
import { detailFields, note, panel, table, tablePanel } from '../ui/widgets.ts';

const importsEndpoint = '/historical-compliance/imports';
const templateUrl = '/api' + importsEndpoint + '/template';
export const historicalComplianceTitle = 'Import historical compliance';
export const historicalCompliancePath = 'obligations/imports?history=1';

type Finding = { field?: string; message: string; cell?: string; action?: string };
type ReviewDecision = 'VERIFY' | 'RETURN';
type RowStatus = 'AWAITING_OBLIGATION_APPROVAL' | 'REVIEW_PENDING' | 'CORRECTION_REQUIRED' | 'RETURNED' | 'VERIFIED' | 'OUTSTANDING' | 'REPLACED';
type AttachedProof = {
  id: string;
  file_name: string;
  uploaded_at: string;
  uploaded_by_name?: string | null;
  download_path: string;
};
type Batch = {
  id: string;
  code: string;
  source_file: string;
  source_system: string;
  uploaded_at: string;
  source_count: number;
  pending_count: number;
  loaded_count: number;
  rejected_count: number;
  awaiting_approval_count?: number;
  obligation_import_batch_id?: string | null;
  replaces_batch_id?: string | null;
  corrected_by_batch_id?: string | null;
};

export type HistoricalComplianceItem = {
  id: string;
  obligation_id?: string | null;
  obligation_code?: string | null;
  obligation_version?: string | number | null;
  obligation_title?: string | null;
  department_code?: string | null;
  department_name?: string | null;
  period_from?: string | null;
  period_to?: string | null;
  disposition: 'VERIFIED' | 'OUTSTANDING';
  source_system?: string | null;
  legacy_reference?: string | null;
  completed_on?: string | null;
  original_result?: string | null;
  original_signoff?: string | null;
  evidence_code?: string | null;
  evidence_id?: string | null;
  evidence_downloadable?: boolean;
  repository_uri?: string | null;
  attached_proof?: AttachedProof | null;
  file_hash?: string | null;
  verified_at?: string | null;
  reviewer_name?: string | null;
  review_reason?: string | null;
  work_id?: string | null;
  work_code?: string | null;
  work_status?: string | null;
  can_assign?: boolean;
  assignment_blocker?: string | null;
};

type ImportRow = Omit<HistoricalComplianceItem, 'disposition'> & {
  row_number: number;
  validation_status: RowStatus;
  review_available?: boolean;
  can_upload_proof?: boolean;
  disposition?: 'COMPLETED' | 'OUTSTANDING' | null;
  reviewed_at?: string | null;
  findings?: Finding[];
  target_id?: string | null;
  import_reference?: string | null;
  legacy_reference_generated?: boolean;
};

type BatchPreview = {
  batch: Batch;
  rows: ImportRow[];
  permissions: {can_review: boolean; can_upload_correction: boolean};
};
type ReviewResult = { verified_count: number; outstanding_count: number; returned_count: number; correction_count: number };
type TemplateRevision = { id: string; code: string; title: string; version_number: number | string };

export function historicalComplianceBatchPath(identifier: string) {
  return historicalCompliancePath + '&' + new URLSearchParams({batch: identifier});
}

const statusLabels: Record<RowStatus, [string, string]> = {
  AWAITING_OBLIGATION_APPROVAL: ['Awaiting obligation approval', 'amber'],
  REVIEW_PENDING: ['Awaiting Compliance review', 'amber'],
  CORRECTION_REQUIRED: ['Correction required', 'red'],
  RETURNED: ['Returned for correction', 'amber'],
  VERIFIED: ['Verified historical compliance', 'green'],
  OUTSTANDING: ['Outstanding', 'blue'],
  REPLACED: ['Corrected in a later upload', 'neutral'],
};

function historyStatus(status: RowStatus) {
  const [label, tone] = statusLabels[status] ?? ['Status unavailable', 'neutral'];
  return statusTag(label, tone);
}

function reportingPeriod(item: Pick<HistoricalComplianceItem, 'period_from' | 'period_to'>) {
  if (!item.period_from || !item.period_to) return '—';
  return item.period_from === item.period_to
    ? esc(date(item.period_from))
    : esc(date(item.period_from) + ' – ' + date(item.period_to));
}

function proofLinks(item: HistoricalComplianceItem | ImportRow) {
  const code = item.evidence_code;
  const retainedFile = code && item.evidence_id && item.evidence_downloadable
    ? `<a class="text-link" href="/api/evidence/${encodeURIComponent(item.evidence_id)}/file" download>${esc('Download proof · ' + code)}</a>`
    : esc(code);
  let repository = '';
  if (item.repository_uri) {
    try {
      const url = new URL(item.repository_uri);
      if (url.protocol === 'https:' && !url.username && !url.password) {
        repository = `<a class="text-link" href="${esc(url.href)}" target="_blank" rel="noopener noreferrer">Open repository proof (new tab)</a>`;
      }
    } catch { /* Skip malformed links in retained rows. */ }
  }
  const attached = item.attached_proof;
  let attachedFile = '';
  if (attached) {
    const path = attached.download_path;
    const download = /^\/api\/historical-compliance\/imports\/[\w-]+\/rows\/[\w-]+\/proof$/.test(path)
      ? `<a class="text-link" href="${esc(path)}" download>${esc('Download historical proof · ' + attached.file_name)}</a>`
      : esc(attached.file_name);
    const metadata = [attached.uploaded_by_name, attached.uploaded_at && dateTime(attached.uploaded_at)].filter(Boolean).join(' · ');
    attachedFile = download + (metadata ? `<div class="muted">${esc(metadata)}</div>` : '');
  }
  const fingerprint = item.file_hash
    ? `<details><summary>Proof fingerprint (SHA-256)</summary><code>${esc(item.file_hash)}</code></details>`
    : '';
  return [attachedFile, retainedFile, repository, fingerprint].filter(Boolean).join('<br>') || '—';
}

function workLink(item: HistoricalComplianceItem) {
  if (item.work_id) {
    return link('actions/' + encodeURIComponent(item.work_id), item.work_code || 'Open work') +
      (item.work_status ? ' ' + badge(item.work_status) : '');
  }
  if (item.disposition === 'VERIFIED') return 'Period covered';
  if (item.can_assign) {
    return link('actions/new?' + new URLSearchParams({historical: item.id}), 'Assign outstanding work', 'btn small');
  }
  return esc(item.assignment_blocker || '—');
}

function department(item: HistoricalComplianceItem | ImportRow) {
  return esc(item.department_name || item.department_code || '—');
}

function complianceProof(item: HistoricalComplianceItem | ImportRow) {
  const reviewed = 'reviewed_at' in item ? item.reviewed_at : item.verified_at;
  return detailFields([
    ...(item.source_system ? [['Source system', esc(item.source_system)], ['Legacy reference', esc(item.legacy_reference)]] : []),
    ['Result from the original tracker', esc(item.original_result), true],
    ['Original completion date', item.completed_on ? esc(date(item.completed_on)) : '—'],
    ['Original sign-off reference', esc(item.original_signoff)],
    ['Existing proof', proofLinks(item), true],
    ['Compliance review date', reviewed ? esc(dateTime(reviewed)) : '—'],
    ...(item.reviewer_name ? [['Reviewed by', esc(item.reviewer_name)]] : []),
    ['Compliance review reason', esc(item.review_reason)],
  ]);
}

export function renderHistoricalComplianceRecords(items: HistoricalComplianceItem[]) {
  if (!items.length) return panel('Historical compliance',
    '<p>No historical compliance records have been retained for this obligation.</p>' +
      (hasOwnGlobalRole('AUTHOR', 'REVIEWER') ? link(historicalCompliancePath, historicalComplianceTitle, 'btn') : ''));
  return tablePanel(table(['Department', 'Reporting period', 'Review status', 'Proof and decision', 'Work'], items.map(item => [
    department(item),
    reportingPeriod(item),
    historyStatus(item.disposition),
    `<details><summary>View proof and decision</summary>${complianceProof(item)}</details>`,
    workLink(item),
  ]), {pageKey: 'obligation-historical-compliance', label: 'historical compliance records', columnFilters: false}),
  'Historical compliance', '', 'historical-compliance-table');
}

function workbookFindings(row: ImportRow) {
  if (!row.findings?.length) return '';
  return `<ul class="import-findings">${row.findings.map(finding => {
    const cell = finding.cell ? 'Historical compliance!' + finding.cell : finding.field;
    return `<li>${cell ? `<strong>${esc(cell)}</strong> · ` : ''}${esc(finding.message)}
      ${finding.action ? `<p><strong>What to change</strong> ${esc(finding.action)}</p>` : ''}</li>`;
  }).join('')}</ul>`;
}

function isReviewable(row: ImportRow) {
  return row.validation_status === 'REVIEW_PENDING' && row.review_available !== false;
}

function importRowCells(row: ImportRow, canReview: boolean) {
  const documentId = row.attached_proof?.id;
  const checkbox = canReview && isReviewable(row)
    ? `<input type="checkbox" name="review_row" value="${esc(row.id)}" aria-label="${esc('Select row ' + row.row_number + (row.legacy_reference ? ', ' + row.legacy_reference : ''))}"
        ${documentId ? `data-proof-document="${esc(documentId)}"` : ''}>`
    : '';
  const source = row.obligation_code ? [row.obligation_code, row.obligation_version == null ? '' : 'v' + versionLabel(row.obligation_version)].filter(Boolean).join(' · ') : '';
  const obligationTitle = row.obligation_title || row.obligation_code;
  const obligationLabel = row.obligation_id && obligationTitle
    ? link('obligations/' + encodeURIComponent(row.obligation_id), obligationTitle)
    : esc(obligationTitle || (row.validation_status === 'AWAITING_OBLIGATION_APPROVAL' ? 'Waiting for Draft loading' : 'Unmatched obligation'));
  const reported = row.validation_status === 'VERIFIED' || row.validation_status === 'OUTSTANDING' ? ''
    : row.disposition === 'COMPLETED' ? 'Reported complete' : row.disposition === 'OUTSTANDING' ? 'Reported outstanding' : '';
  const status = historyStatus(row.validation_status) + (reported ? `<div class="muted">${esc(reported)}</div>` : '');
  const work = row.validation_status === 'OUTSTANDING' && row.target_id
    ? workLink({...row, id: row.target_id, disposition: 'OUTSTANDING'})
    : '';
  const proofAction = row.can_upload_proof ? button('historical-proof-upload',
    row.attached_proof ? 'Replace historical proof' : 'Upload historical proof',
    `data-row="${esc(row.id)}" data-row-number="${esc(row.row_number)}" data-reference="${esc(row.legacy_reference || row.import_reference)}"
     data-obligation="${esc([row.obligation_title, source].filter(Boolean).join(' · '))}"
     data-department="${department(row)}" data-period="${reportingPeriod(row)}" data-file-name="${esc(row.attached_proof?.file_name)}"`,
    'small') : '';
  return [
    `${checkbox} <strong>Row ${esc(row.row_number)}</strong>${row.legacy_reference ? `<div class="muted">Legacy reference <code>${esc(row.legacy_reference)}</code>${row.legacy_reference_generated ? ' · Generated' : ''}</div>` : ''}${
      row.import_reference ? `<div class="muted">Import reference <code>${esc(row.import_reference)}</code></div>` : ''}`,
    `${obligationLabel}${source ? `<div class="muted">${esc(source)}</div>` : ''}<div>${department(row)}</div>`,
    reportingPeriod(row),
    status,
    `${workbookFindings(row)}<details><summary>View proof and decision</summary>${complianceProof(row)}</details>${proofAction}${work}`,
  ];
}

function importPreview({batch, rows, permissions}: BatchPreview, query: URLSearchParams) {
  const counts = Object.fromEntries(Object.keys(statusLabels).map(status => [
    status, rows.filter(row => row.validation_status === status).length,
  ]));
  const requestedStatus = query.get('status');
  const filter = requestedStatus && Object.hasOwn(statusLabels, requestedStatus) ? requestedStatus : null;
  const visibleRows = filter ? rows.filter(row => row.validation_status === filter) : rows;
  const reviewActions = permissions.can_review && visibleRows.some(isReviewable)
    ? `<div class="actions">
        ${button('historical-import-select', 'Select reviewable rows on this page', '', 'small')}
        ${button('historical-import-review', 'Verify selected rows', 'data-decision="VERIFY"', 'primary')}
        ${button('historical-import-review', 'Return selected rows', 'data-decision="RETURN"')}
      </div>`
    : '';
  const headingActions = `<a class="btn" href="/api${importsEndpoint}/${encodeURIComponent(batch.id)}/source" download>Original workbook</a>` +
    (permissions.can_upload_correction
      ? button('historical-import-correct', 'Upload corrected workbook',
          `data-batch="${esc(batch.id)}" data-source="${esc(batch.source_system)}"${batch.obligation_import_batch_id ? ' data-linked="1"' : ''}`)
      : '');
  const filterLinks = link(historicalComplianceBatchPath(batch.id), 'All rows', filter ? 'btn small' : 'btn small primary') +
    Object.entries(statusLabels).filter(([key]) => counts[key]).map(([key, [label]]) =>
      link(historicalComplianceBatchPath(batch.id) + '&' + new URLSearchParams({status: key}), label + ' (' + counts[key] + ')',
        filter === key ? 'btn small primary' : 'btn small')).join('');
  return link(historicalCompliancePath, '← Historical compliance imports', 'back-link') +
    heading(batch.source_file, batch.code + ' · ' + batch.source_system, headingActions) +
    (batch.obligation_import_batch_id ? note('These rows came from ' + link('obligations/imports?' + new URLSearchParams({batch: batch.obligation_import_batch_id}), 'the obligation workbook') +
      '. Attach PDF proof after the exact linked obligation revision is approved. Compliance reviews the proof separately.') : '') +
    (batch.replaces_batch_id ? note('Corrects ' + link(historicalComplianceBatchPath(batch.replaces_batch_id), 'an earlier upload') + '.') : '') +
    (batch.corrected_by_batch_id ? note('A ' + link(historicalComplianceBatchPath(batch.corrected_by_batch_id), 'linked correction') + ' is available.') : '') +
    panel('Import reconciliation', detailFields([
      ['Workbook rows', esc(batch.source_count)],
      ...(batch.obligation_import_batch_id ? [['Awaiting obligation approval', esc(counts.AWAITING_OBLIGATION_APPROVAL)]] : []),
      ['Awaiting Compliance review', esc(counts.REVIEW_PENDING)],
      ['Verified historical compliance', esc(counts.VERIFIED)],
      ...(counts.OUTSTANDING ? [['Outstanding', esc(counts.OUTSTANDING)]] : []),
      ['Correction required', esc(counts.CORRECTION_REQUIRED)],
      ['Returned', esc(counts.RETURNED)],
      ['Corrected in a later upload', esc(counts.REPLACED)],
    ])) +
    `<section data-historical-batch="${esc(batch.id)}">${panel('Workbook preview',
      '<div class="historical-review-tools"><div class="actions" aria-label="Filter workbook rows">' + filterLinks + '</div>' +
      (reviewActions ? '<p class="muted">Open each selected row and check its period and existing proof before verifying it.</p>' + reviewActions : '') + '</div>' +
      table(['Workbook row', 'Obligation and department', 'Reporting period', 'Review status', 'Details'], visibleRows.map(row =>
        importRowCells(row, permissions.can_review)), {
          pageKey: 'historical-import-rows', label: 'workbook rows', empty: 'No workbook rows match this status.', columnFilters: false,
        }),
      {cls: 'historical-compliance-table'}
    )}</section>`;
}

export async function historicalCompliancePage(query: URLSearchParams) {
  if (!hasOwnGlobalRole('AUTHOR', 'REVIEWER')) {
    return link('obligations/imports', '← Obligation imports', 'back-link') +
      heading(historicalComplianceTitle, '') +
      note('Historical compliance imports require a bank-wide Author or Compliance Reviewer role.', 'warn');
  }
  const identifier = query.get('batch');
  if (identifier) return importPreview(await api<BatchPreview>(importsEndpoint + '/' + encodeURIComponent(identifier)), query);
  const {items, permissions} = await api<{items: Batch[]; permissions: {can_upload: boolean}}>(importsEndpoint);
  const hasLinkedImports = items.some(batch => batch.obligation_import_batch_id);
  return link('obligations/imports', '← Obligation imports', 'back-link') +
    heading(historicalComplianceTitle, 'Bring in work your departments already completed and the proof they kept.',
      `<a class="btn" href="${templateUrl}" download>Download Excel template</a>` +
      button('historical-import-template', 'Download for an approved obligation') +
      (permissions.can_upload ? button('historical-import-upload', 'Upload historical compliance', '', 'primary') : '')) +
    note('Use one row per approved obligation revision, department and completed period. Compliance verifies the existing proof before the period is covered. For work still due, open the active obligation and choose <strong>Assign work</strong>. ' +
      link('help?tab=excel&topic=historical-excel-fields', 'Historical compliance Excel fields', 'text-link')) +
    tablePanel(table(['Source workbook', 'Uploaded', 'Workbook rows', ...(hasLinkedImports ? ['Awaiting obligation approval'] : []),
      'Awaiting review', 'Retained', 'Correction history'], items.map(batch => [
      link(historicalComplianceBatchPath(batch.id), batch.source_file),
      esc(dateTime(batch.uploaded_at)),
      esc(batch.source_count),
      ...(hasLinkedImports ? [esc(batch.awaiting_approval_count ?? 0)] : []),
      esc(batch.pending_count),
      esc(batch.loaded_count),
      esc(batch.rejected_count),
    ]), {pageKey: 'historical-import-batches', label: 'workbooks', empty: 'No historical compliance workbooks are available.', columnFilters: false}),
    'Uploaded workbooks', '', 'historical-compliance-table');
}

function openTemplateDialog(trigger: HTMLElement) {
  const formId = 'historical-import-template-form';
  const placeholder = 'Select a revision…';
  modal('Download for an approved obligation',
    field('Search approved obligations', input('q', '', 'search', 'maxlength="200" autocomplete="off" placeholder="Obligation title or code"')) +
    field('Approved obligation revision', select('obligation_id', [], '', 'name', 'required', placeholder)) +
    '<p data-historical-template-status class="field-hint" role="status"></p>',
    formId, 'Download Excel',
    'Choose the approved revision for the completed periods. A single applicable department is filled in. Use separate rows for multiple departments.', trigger);
  const form = document.getElementById(formId) as HTMLFormElement;
  const dialog = form.closest('dialog');
  const search = form.querySelector<HTMLInputElement>('[name="q"]');
  const revision = form.querySelector<HTMLSelectElement>('[name="obligation_id"]');
  const submit = form.querySelector<HTMLButtonElement>('[type="submit"]');
  const status = form.querySelector<HTMLElement>('[data-historical-template-status]');
  const lifetime = new AbortController();
  const listeners = { signal: lifetime.signal };
  const active = () => !lifetime.signal.aborted && form.isConnected && dialog.open;
  let lookup: AbortController;
  let searchDelay: number;
  let downloading = false;

  function cancelSearch() {
    window.clearTimeout(searchDelay);
    lookup?.abort();
  }

  function end() {
    cancelSearch();
    lifetime.abort();
  }

  async function loadRevisions() {
    if (!active()) return;
    const request = new AbortController();
    lookup = request;
    const codeOrTitle = search.value.trim();
    const query = codeOrTitle ? '?' + new URLSearchParams({q: codeOrTitle}) : '';
    try {
      const {items} = await api<{items: TemplateRevision[]}>(importsEndpoint + '/template-options' + query, 'GET', undefined, {signal: request.signal});
      if (!active() || request.signal.aborted) return;
      revision.replaceChildren(new Option(placeholder, ''), ...items.map(item => new Option(
        `${item.title} · ${item.code} · v${versionLabel(item.version_number)}`, item.id)));
      revision.disabled = !items.length;
      status.textContent = items.length ? '' : codeOrTitle ? 'No approved obligations match your search.' : 'No approved obligations are available.';
    } catch (error) {
      if (!active() || request.signal.aborted) return;
      status.textContent = '';
      reportError(error, form);
    }
  }

  function searchRevisions() {
    cancelSearch();
    clearFormError(form);
    revision.replaceChildren(new Option(placeholder, ''));
    revision.disabled = true;
    submit.disabled = true;
    status.textContent = 'Loading approved obligations…';
    searchDelay = window.setTimeout(loadRevisions, 200);
  }

  dialog.addEventListener('close', end, listeners);
  window.addEventListener('hashchange', end, listeners);
  search.addEventListener('input', searchRevisions, listeners);
  revision.addEventListener('change', () => { submit.disabled = !revision.value; }, listeners);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!active() || !revision.value || downloading) return;
    clearFormError(form);
    downloading = true;
    const finish = beginInteraction(submit, 'Preparing Excel…');
    const query = new URLSearchParams({obligation_id: revision.value});
    search.disabled = revision.disabled = true;
    try {
      await downloadProtected(templateUrl + '?' + query, {
        signal: lifetime.signal, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      if (active()) {
        close();
        message('Excel downloaded. Complete the historical rows and upload the workbook.');
      }
    } catch (error) {
      if (active()) reportError(error, form);
    } finally {
      downloading = false;
      search.disabled = revision.disabled = false;
      finish();
    }
  }, listeners);
  searchRevisions();
  search.focus();
}

function uploadDialog(batch = '', source = '', linked = false) {
  const sourceField = field('Source system', input('source_system', source, 'text',
    'required maxlength="100"' + (batch ? ' readonly' : '')), 'Enter the name of the original department compliance tracker.');
  const file = field('Excel workbook', input('file', '', 'file', 'required accept=".xlsx"'), fileLimitHint('workbook_mib'));
  templateUploadModal(batch ? 'Upload corrected historical workbook' : 'Upload historical compliance',
    sourceField + file + (batch ? input('replaces_batch_id', batch, 'hidden') : ''), {
      formId: 'historical-import-upload-form',
      submitLabel: 'Preview validation',
      excelTemplate: templateUrl,
      correctionWorkbook: batch ? '/api' + importsEndpoint + '/' + encodeURIComponent(batch) + '/correction-template' : undefined,
      templateDescription: linked
        ? 'Keep the Legacy reference. The copy includes the linked obligation revision when available. Use the obligation workbook to correct its import link before Draft loading.'
        : batch
        ? 'Keep the prefilled Legacy references on the rows you correct. The new preview links to the earlier workbook.'
        : 'Enter completed work and its original outcome. For a local PDF, leave the Excel proof fields blank and attach it in the row preview. Use the old tracker ID for Legacy reference or leave it blank.',
    });
}

function openHistoricalProofUpload(trigger: HTMLElement) {
  const batch = trigger.closest<HTMLElement>('[data-historical-batch]')?.dataset.historicalBatch;
  const { row, rowNumber, reference, obligation, department, period, fileName } = trigger.dataset;
  if (!batch || !row) return;
  const replacing = Boolean(fileName);
  modal(replacing ? 'Replace historical proof' : 'Upload historical proof',
    detailFields([
      ['Workbook row', esc(rowNumber)],
      ...(reference ? [['Reference', esc(reference)]] : []),
      ['Approved obligation revision', esc(obligation), true],
      ['Department', esc(department)],
      ['Reporting period', esc(period)],
      ...(fileName ? [['Current proof', esc(fileName), true]] : []),
    ]) + field('Historical proof PDF', input('file', '', 'file', 'required accept=".pdf,application/pdf"'),
      'PDF only. ' + fileLimitHint('evidence_mib')) +
    input('batch_id', batch, 'hidden') + input('row_id', row, 'hidden'),
    'historical-proof-upload-form', replacing ? 'Replace PDF' : 'Upload PDF',
    'Check the obligation, department and period before attaching the original proof.', trigger);
}

export function historicalComplianceHandlers({render}) {
  return {
    actions: {
      'historical-import-template': (_data, trigger: HTMLElement) => openTemplateDialog(trigger),
      'historical-import-upload': () => uploadDialog(),
      'historical-import-correct': ({batch, source, linked}) => uploadDialog(batch, source, linked === '1'),
      'historical-proof-upload': (_data, trigger: HTMLElement) => openHistoricalProofUpload(trigger),
      'historical-import-select': (_data, trigger: HTMLElement) => {
        const checkboxes = trigger.closest('[data-historical-batch]')?.querySelectorAll<HTMLInputElement>('[name="review_row"]');
        for (const checkbox of checkboxes ?? []) {
          if (checkbox.getClientRects().length) checkbox.checked = true;
        }
      },
      'historical-import-review': ({decision}, trigger: HTMLElement) => {
        const view = trigger.closest<HTMLElement>('[data-historical-batch]');
        const selected = Array.from(view?.querySelectorAll<HTMLInputElement>('[name="review_row"]:checked') ?? []);
        if (!selected.length) throw new Error('Select at least one row awaiting Compliance review.');
        const verifying = decision === 'VERIFY';
        const rows = selected.length + (selected.length === 1 ? ' row' : ' rows');
        modal(verifying ? 'Verify ' + rows : 'Return ' + rows,
          (verifying ? `<label class="check-label"><input type="checkbox" required>
            I checked the obligation, department and reporting period, and reviewed existing proof for every completed row.
          </label>` : '') +
          field(verifying ? 'Verification reason' : 'Reason for returning', area('reason', '', 'required minlength="10" maxlength="4000"'),
            verifying ? 'Explain why the selected historical entries can be retained.'
              : 'Describe what the Author should fix before another review.') +
          input('batch_id', view.dataset.historicalBatch, 'hidden') + input('decision', decision, 'hidden') +
          selected.map(row => input('row_ids', row.value, 'hidden') + (row.dataset.proofDocument
            ? input('proof_document_' + row.value, row.dataset.proofDocument, 'hidden') : '')).join(''),
          'historical-import-review-form', verifying ? 'Verify rows' : 'Return rows', undefined, trigger);
      },
    },
    forms: {
      'historical-proof-upload-form': async (form: HTMLFormElement) => {
        const fields = new FormData(form);
        const file = fields.get('file');
        if (!(file instanceof File) || !file.size || !/\.pdf$/i.test(file.name)) {
          throw new Error('Choose a non-empty PDF file.');
        }
        const batch = encodeURIComponent(String(fields.get('batch_id')));
        const row = encodeURIComponent(String(fields.get('row_id')));
        const body = new FormData();
        body.set('file', file);
        const route = location.hash;
        await api(importsEndpoint + '/' + batch + '/rows/' + row + '/proof', 'POST', body);
        if (location.hash !== route) return;
        if (form.isConnected && form.closest('dialog[open]')) close();
        if (document.querySelector('dialog[open]')) return;
        await render();
        if (location.hash === route) message('Historical proof saved.');
      },
      'historical-import-upload-form': async (form: HTMLFormElement) => {
        const result = await api<{id: string}>(importsEndpoint, 'POST', new FormData(form));
        close();
        location.hash = historicalComplianceBatchPath(result.id);
      },
      'historical-import-review-form': async (form: HTMLFormElement) => {
        const fields = new FormData(form);
        const decision = String(fields.get('decision')) as ReviewDecision;
        const rowIds = fields.getAll('row_ids').map(String);
        const proofDocuments = Object.fromEntries(rowIds.flatMap(rowId => {
          const documentId = fields.get('proof_document_' + rowId);
          return documentId ? [[rowId, String(documentId)]] : [];
        }));
        const result = await api<ReviewResult>(importsEndpoint + '/' + encodeURIComponent(String(fields.get('batch_id'))) + '/review', 'POST', {
          row_ids: rowIds,
          decision,
          reason: String(fields.get('reason')).trim(),
          ...(Object.keys(proofDocuments).length ? { proof_documents: proofDocuments } : {}),
        });
        close();
        const summary = [
          result.verified_count ? `${result.verified_count} historical rows verified` : '',
          result.outstanding_count ? `${result.outstanding_count} outstanding rows recorded` : '',
          result.returned_count ? `${result.returned_count} rows returned` : '',
          result.correction_count ? `${result.correction_count} rows need correction` : '',
        ].filter(Boolean).join(' · ');
        message(summary || 'Review recorded.');
        await render();
      },
    },
  };
}
