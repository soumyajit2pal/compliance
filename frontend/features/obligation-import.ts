import { fileLimitHint } from '../core/upload-policy.ts';
import { api, SessionExpired } from '../core/api.ts';
import { state } from '../core/state.ts';
import { hasOwnGlobalRole } from '../core/access.ts';
import { apiPageQuery } from '../core/pagination.ts';
import { dateTime, esc,input,button,link,badge,message,versionLabel } from '../ui/components.ts';
import { guidedField } from '../ui/field-guidance.ts';
import { heading } from '../ui/layout.ts';
import { panel,table,tablePanel,note,detailFields,pagedCollection } from '../ui/widgets.ts';
import { icon } from '../ui/icons.ts';
import { modal,close } from '../ui/dialog.ts';
import { clearFormError } from '../ui/feedback.ts';
import { templateUploadModal } from '../ui/template-upload.ts';
import { obligationSummary,ownershipSummary,applicabilitySummary } from './obligation-summary.ts';
import { obligationWorkbookPage, openObligationWorkbook } from './obligation-workbook.ts';
import { historicalComplianceBatchPath, historicalCompliancePage, historicalCompliancePath, historicalComplianceTitle } from './historical-compliance.ts';

const excelTemplate = '/api/obligation-import-template';

type ImportCitation = {
  role: 'PRIMARY' | 'SUPPORTING';
  heading?: string;
  reference?: string;
  instrument_title?: string;
  edition_number?: string;
  path?: string;
  restricted?: boolean;
};

type WorkbookRow = { sheet: string; row: number };

type PreviewRow = {
  sheet_name: string;
  row_number: number;
  source_payload: string;
  validation_status: string;
  target_entity_id?: string | null;
  profile: {
    reference?: string;
    errors?: string[];
    citations?: ImportCitation[];
    target_code?: string;
    normalised?: {title?: string; supporting_clause_ids?: string[]; owners?: unknown[]; applicability?: unknown[]};
  };
};

type PreviewGroup = { rows: PreviewRow[]; parent?: PreviewRow; title?: string };

type CorrectionGuidance = {
  message: string;
  action?: string;
  responsible?: string;
  affected_rows?: WorkbookRow[];
  current_check?: boolean;
  sheet?: string;
  row?: number;
  field?: string;
  cell?: string;
  value?: string | number | boolean | null;
};

type CorrectionFinding = CorrectionGuidance & { reference: string };

type CorrectionGroup = {
  id: string;
  title?: string;
  findings: CorrectionFinding[];
};

function previewGroups(rows: PreviewRow[]) {
  const groups = new Map<string, PreviewGroup>();
  for (const row of rows) {
    const reference = row.profile.reference ?? '';
    const group = groups.get(reference) ?? {rows: []};
    groups.set(reference, group);
    group.rows.push(row);
    if (row.sheet_name !== 'Obligations' || group.parent) continue;
    group.parent = row;
    const values = JSON.parse(row.source_payload || '{}');
    const title = Object.entries(values).find(([header]) => ['title', 'give this requirement a short name']
      .includes(header.replace(/\*\s*$/, '').trim().toLowerCase()))?.[1];
    group.title = row.profile.normalised?.title || String(title ?? '').trim();
  }
  return groups;
}

function correctionGroups(preview: Map<string, PreviewGroup>, findings: CorrectionFinding[] = []) {
  const groups = new Map<string, CorrectionGroup>();
  for (const finding of findings) {
    const reference = finding.reference ?? '';
    if (!groups.has(reference)) groups.set(reference, {id: `obligation-correction-${groups.size}`, title: preview.get(reference)?.title, findings: []});
    groups.get(reference).findings.push(finding);
  }
  for (const [reference, group] of preview) {
    if (groups.has(reference)) continue;
    const errors = new Set(group.rows.flatMap(row => row.profile.errors ?? []));
    if (!errors.size) continue;
    const affected_rows = group.rows.map(row => ({sheet: row.sheet_name, row: row.row_number}));
    groups.set(reference, {id: `obligation-correction-${groups.size}`, title: group.title,
      findings: Array.from(errors, message => ({reference, message, affected_rows}))});
  }
  return groups;
}

function correctionLocation(finding: CorrectionGuidance) {
  if (!finding.sheet) return '';
  if (finding.cell) return `${finding.sheet}!${finding.cell}`;
  if (finding.row) return `${finding.sheet} · Row ${finding.row}`;
  return finding.sheet;
}

function affectedRows(rows: WorkbookRow[]) {
  const sheets = new Map<string, Set<number>>();
  for (const {sheet, row} of rows) {
    if (!sheets.has(sheet)) sheets.set(sheet, new Set());
    sheets.get(sheet).add(row);
  }
  return Array.from(sheets, ([sheet, numbers]) => {
    const ranges: [number, number][] = [];
    for (const row of Array.from(numbers).sort((a, b) => a - b)) {
      const last = ranges.at(-1);
      if (last && last[1] + 1 === row) last[1] = row;
      else ranges.push([row, row]);
    }
    return `${sheet} · ${numbers.size === 1 ? 'Row' : 'Rows'} ${ranges.map(([start, end]) => start === end ? start : `${start}–${end}`).join(', ')}`;
  }).join(' · ');
}

function correctionInstructions(finding: CorrectionGuidance) {
  const action = finding.action || 'Review the finding and the original workbook. If you need help resolving it, share the finding and import reference with portal support.';
  return `<p class="obligation-import-finding-action"><strong>What to change</strong> ${esc(action)}</p>
      <p class="obligation-import-finding-responsible"><strong>Responsible</strong> ${esc(finding.responsible || 'Uploading Author')}</p>`;
}

function correctionFinding(finding: CorrectionFinding) {
  const location = correctionLocation(finding);
  const guidance = finding.field && finding.message.startsWith(finding.field + ': ')
    ? finding.message.slice(finding.field.length + 2) : finding.message;
  const value = finding.value == null || typeof finding.value === 'string' && !finding.value.trim()
    ? '<em>Blank</em>' : `<code>${esc(finding.value)}</code>`;
  return `<li class="obligation-import-finding">
    <div class="obligation-import-finding-location">
      ${location ? `<code>${esc(location)}</code>` : '<strong>Obligation group</strong>'}
      ${finding.field ? `<span>${esc(finding.field)}</span>` : ''}
    </div>
    <div class="obligation-import-finding-explanation">
      <p>${esc(guidance)}</p>
      ${finding.affected_rows?.length ? `<p class="obligation-import-affected-rows"><strong>Affected rows</strong> ${esc(affectedRows(finding.affected_rows))}</p>` : ''}
      ${Object.hasOwn(finding, 'value') ? `<p class="obligation-import-entered-value"><span>Entered value</span> ${value}</p>` : ''}
      ${correctionInstructions(finding)}
      ${finding.current_check ? '<small class="obligation-import-current-check">Checked against current access</small>' : ''}
    </div>
  </li>`;
}

function correctionSection(groups: Map<string, CorrectionGroup>, workbook: string, canCorrect: boolean, superseded: boolean) {
  const instructions = canCorrect
    ? 'Follow What to change for each finding. To replace workbook entries, upload the complete corrected groups with the same import references.'
    : superseded ? '' : 'The uploading Author can correct the workbook and upload the corrected groups.';
  return `<section class="obligation-import-corrections" aria-labelledby="obligation-import-corrections-title">
    <div class="obligation-import-corrections-header">
      <div class="obligation-import-corrections-intro">
        ${icon('alert')}
        <div><h2 id="obligation-import-corrections-title">Corrections to make</h2>${instructions ? `<p>${instructions}</p>` : ''}</div>
      </div>
      <div class="obligation-import-corrections-actions">
        ${workbook}${canCorrect ? button('obl-import-correct','Upload corrected workbook','','primary') : ''}
      </div>
    </div>
    ${Array.from(groups, ([reference, group]) => `<section id="${group.id}" class="obligation-import-correction-group" tabindex="-1" aria-labelledby="${group.id}-title">
      <h3 id="${group.id}-title">${esc(reference ? group.title || 'Obligation group' : 'Rows without an import reference')}</h3>
      ${reference ? `<p class="obligation-import-correction-reference"><span>Import reference</span> <code>${esc(reference)}</code></p>` : ''}
      <ul>${group.findings.map(correctionFinding).join('')}</ul>
    </section>`).join('')}
  </section>`;
}

const workbookFeedback = '<div id="obligation-workbook-error" class="obligation-workbook-error" data-dialog-feedback="error" role="alert" aria-atomic="true" tabindex="-1"></div>';

function openObligationUpload(title: string, sourceField: string, corrected = false, correctionWorkbook?: string) {
  const fileField = guidedField(corrected ? 'Corrected Excel workbook' : 'Obligation Excel workbook',
    input('file','','file','required accept=".xlsx"'),
    corrected
      ? 'Upload the complete corrected groups with their existing import references.'
      : 'Use the current template to link each obligation to its Owners and Applicability rows through the same import reference.',
    'Use OBL-001 for the obligation, its named owner rows and its department assessment rows.', fileLimitHint('workbook_mib'));
  templateUploadModal(title, sourceField + fileField + workbookFeedback, {
    formId: 'obl-import-upload', submitLabel: corrected ? 'Preview linked correction' : 'Preview validation', excelTemplate, correctionWorkbook,
    templateDescription: correctionWorkbook
      ? 'This copy includes unloaded obligation groups and their historical references. Keep the assigned Legacy references on the historical rows you correct.'
      : 'Use a completed workbook generated from an approved document or filled in from the blank Excel template.',
  });
  const form = document.getElementById('obl-import-upload');
  const file = form?.querySelector<HTMLInputElement>('[name="file"]');
  if (file) file.setAttribute('aria-describedby', [file.getAttribute('aria-describedby'), 'obligation-workbook-error'].filter(Boolean).join(' '));
  form?.addEventListener('input', () => clearFormError(form));
}

function showWorkbookError(form: HTMLFormElement, error: unknown) {
  const alert = form.querySelector<HTMLElement>('#obligation-workbook-error');
  if (!alert || !form.isConnected || !form.closest('dialog[open]') || error instanceof SessionExpired) throw error;
  const detail = error instanceof Error && 'detail' in error && typeof error.detail === 'object' && error.detail
    ? error.detail as CorrectionGuidance : undefined;
  const status = error instanceof Error && 'status' in error ? error.status : undefined;
  const serviceFailure = typeof status !== 'number' || status >= 500;
  const uploadHelp = status === 413 ? 'Choose a smaller Excel workbook. You can split the upload into files with complete obligation groups.'
    : serviceFailure ? 'Try the upload again. If it still fails, contact portal support.'
    : 'Review the upload message and try again. If you need help, share the message with portal support.';
  const finding: CorrectionGuidance = {
    ...detail,
    message: detail?.message || (!serviceFailure && error instanceof Error ? error.message
      : 'The upload could not be completed.'),
    action: detail?.action || uploadHelp,
    responsible: detail?.responsible || (serviceFailure ? 'Uploading Author or portal support' : undefined),
  };
  const location = correctionLocation(finding);
  alert.innerHTML = `<p><strong>${location ? esc(location) + ' · ' : ''}${esc(finding.message)}</strong></p>
    ${finding.affected_rows?.length ? `<p><strong>Affected rows</strong> ${esc(affectedRows(finding.affected_rows))}</p>` : ''}
    ${correctionInstructions(finding)}`;
  alert.focus({preventScroll:true});
  alert.scrollIntoView({block:'nearest'});
}

function citationSource(citation: ImportCitation) {
  if (citation.restricted) return '<span class="muted">Source clause unavailable</span>';
  const label = [citation.reference, citation.heading].filter(Boolean).join(' · ') || 'Linked clause';
  const source = [citation.instrument_title, citation.edition_number && `Edition ${versionLabel(citation.edition_number)}`]
    .filter(Boolean).join(' · ');
  return `${citation.path ? link(esc(citation.path),label,'text-link') : esc(label)}${source ? `<small>${esc(source)}</small>` : ''}`;
}

function citationSummary(citations: ImportCitation[], hasSupportingIds: boolean) {
  const primary = citations.find(citation=>citation.role==='PRIMARY');
  const supporting = citations.filter(citation=>citation.role==='SUPPORTING');
  return `<div class="obligation-import-citations">
    <section aria-label="Primary clause"><h3>Primary clause</h3>
      <p>${primary ? citationSource(primary) : '<span class="muted">Source clause unavailable</span>'}</p>
    </section>
    <section aria-label="Supporting clauses"><h3>Supporting clauses</h3>
      ${supporting.length ? `<ul>${supporting.map(citation=>`<li>${citationSource(citation)}</li>`).join('')}</ul>`
        : `<p class="muted">${hasSupportingIds ? 'Source clause details unavailable' : 'No supporting clauses selected'}</p>`}
    </section>
  </div>`;
}

function originalWorkbookRows(rows: PreviewRow[], showReadiness: boolean, showTargets: boolean) {
  if (!rows.length) return '';
  const legacyProcessColumns = ['process', 'process id', 'process limit'];
  return `<details class="obligation-import-original-rows"><summary>Original workbook rows</summary><div>
    ${rows.map(row => {
      const entries = Object.entries(JSON.parse(row.source_payload || '{}'))
        .filter(([key]) => !legacyProcessColumns.includes(key.replaceAll('_', ' ').replace(/\*\s*$/, '').trim().toLowerCase()));
      return `<details><summary>${esc(row.sheet_name)} · ${row.row_number}${showReadiness ? badge(row.validation_status) : ''}</summary>
        ${showTargets && row.target_entity_id ? `<p>${link('obligations/'+row.target_entity_id,'Open Draft obligation')} ${esc(row.profile.target_code || '')}</p>` : ''}
        ${detailFields(entries.map(([key,value]) => [key.replaceAll('_',' '),esc(value ?? '—')]))}</details>`;
    }).join('')}
  </div></details>`;
}

function previewGroupCard(reference: string, group: PreviewGroup, correction: CorrectionGroup | undefined, index: number) {
  const {parent} = group;
  const rows = group.rows.filter(row => row.sheet_name !== 'Processes');
  const statuses = new Set(group.rows.map(row => row.validation_status));
  const mixed = statuses.size > 1;
  const readiness = correction || statuses.has('CORRECTION_REQUIRED') ? 'CORRECTION_REQUIRED'
    : mixed ? 'MIXED_READINESS' : parent?.validation_status || group.rows[0].validation_status;
  const targets = new Set(group.rows.map(row => row.target_entity_id).filter(Boolean));
  const loaded = readiness === 'LOADED' && targets.size === 1
    ? group.rows.find(row => row.target_entity_id) : undefined;
  const title = reference ? group.title || (parent ? 'Untitled obligation' : 'Rows without an obligation') : 'Rows without an import reference';
  const found = correction?.findings.length ?? 0;
  const location = found === 1 ? correctionLocation(correction.findings[0]) : '';
  const data = parent?.profile.normalised;
  const citations = parent?.profile.citations ?? [];
  return `<details class="import-group obligation-import-preview-group" data-import-reference="${esc(reference)}">
    <summary>
      <span><strong>${esc(title)}</strong>${reference ? `<small>Import reference <code>${esc(reference)}</code></small>` : ''}</span>
      <span class="obligation-import-preview-state">${badge(readiness)}
        <small><span>${rows.length} workbook ${rows.length === 1 ? 'row' : 'rows'}</span>${found ? ` · ${found} ${found === 1 ? 'finding' : 'findings'}` : ''}${location ? ` · ${esc(location)}` : ''}</small>
      </span>
    </summary>
    <div class="import-group-body obligation-import-preview-body">
      ${correction ? button('obl-import-show-correction','See correction details',`data-target="${correction.id}"`,'text-link') : ''}
      ${loaded ? `<p>${link('obligations/'+loaded.target_entity_id,'Open Draft obligation')} ${esc(loaded.profile.target_code || '')}</p>` : ''}
      ${data || citations.length ? citationSummary(citations,Boolean(data?.supporting_clause_ids?.length)) : ''}
      ${data ? `<h3>Requirement</h3>${obligationSummary(data)}
        <h3>Owners</h3>${ownershipSummary(data.owners || [],{pageKey:`import-owners-${index}`,summary:false,columnFilters:false})}
        <h3>Applicability</h3>${applicabilitySummary(data.applicability || [],{pageKey:`import-applicability-${index}`,summary:false,columnFilters:false})}` : ''}
      ${originalWorkbookRows(rows,mixed,Boolean(targets.size && !loaded))}
    </div>
  </details>`;
}

export async function obligationImportsPage(query){
  if (query.get('history') === '1') return historicalCompliancePage(query);
  const canAuthor = hasOwnGlobalRole('AUTHOR');
  if(query.get('generate')==='1') {
    if(canAuthor) return obligationWorkbookPage();
    return link('obligations/imports','← Obligation imports','back-link')+
      heading('Generate Excel from approved document','Workbook generation requires a bank-wide Author role.')+
      note('Use the blank template from Obligation imports if you have access.', 'warn');
  }
  const identifier=query.get('batch');
  if(identifier){
    const data=await api('/obligation-imports/'+identifier);state.view.obligationImport=data;
    const b=data.batch,notes=JSON.parse(b.reconciliation_notes),canValidate=hasOwnGlobalRole('REVIEWER')&&b.uploaded_by!==state.identity.user.id&&b.record_status==='OBL_STAGED';
    const canLoad=canAuthor&&b.uploaded_by===state.identity.user.id&&b.record_status==='OBL_VALIDATED'&&data.ready_obligations>0;
    const canCorrect=canAuthor&&b.uploaded_by===state.identity.user.id&&!notes.corrected_by_batch_id&&b.loaded_count<b.source_count;
    const preview=previewGroups(data.rows);
    const groups=correctionGroups(preview,data.correction_findings);
    const historyBatches: string[] = data.historical_batch_ids ?? [];
    const ordered=Array.from(preview).sort(([,left],[,right]) =>
      (left.parent?.row_number ?? Number.MAX_SAFE_INTEGER) - (right.parent?.row_number ?? Number.MAX_SAFE_INTEGER));
    const workbook=`<a class="btn" href="/api/obligation-imports/${esc(identifier)}/source" download>Original workbook</a>`;
    return link('obligations/imports','← Obligation imports','back-link')+
      heading(b.source_file,b.code,(canValidate?button('obl-import-validate','Validate import','','primary'):'')+
        (canLoad?button('obl-import-confirm','Load '+data.ready_obligations+' ready Draft obligation(s)','','primary'):'')+
        (!groups.size && canCorrect ? button('obl-import-correct','Upload corrected workbook') : '')+
        `<a class="btn" href="/api/obligation-imports/${esc(identifier)}/report.csv" download>Download reconciliation</a>`+
        (groups.size ? '' : workbook))+
      (notes.replaces_batch_id?note('Corrects '+link('obligations/imports?batch='+notes.replaces_batch_id,'the retained earlier workbook')+'. Earlier files and findings remain available.'):'')+
      (notes.corrected_by_batch_id?note('A '+link('obligations/imports?batch='+notes.corrected_by_batch_id,'linked correction')+' is available. Retained rows and loaded targets are preserved.'):'')+
      (groups.size ? correctionSection(groups, workbook, canCorrect, Boolean(notes.corrected_by_batch_id)) : '')+
      (historyBatches.length ? panel('Historical compliance',
        '<p>Review the completed periods and existing proof submitted with this upload. Compliance can verify each row after its linked obligation revision is approved.</p>' +
        '<div class="actions">' + historyBatches.map((id, index) => link(historicalComplianceBatchPath(id),
          historyBatches.length === 1 ? 'Open historical compliance preview' : 'Open historical compliance preview ' + (index + 1), 'btn')).join('') + '</div>') : '')+
      panel('Import reconciliation',detailFields([['Status',badge(b.record_status.replace(/^OBL_/,''))],['Source system',esc(notes.source_system)],['Obligation groups',esc(preview.size)],
        ['Source rows',esc(b.source_count)],['Loaded source rows',esc(b.loaded_count)],['Correction / not loaded rows',esc(b.rejected_count)],['Pending source rows',esc(b.pending_count)]]))+
      panel('Obligation preview',`<div role="region" aria-label="Obligation preview">${pagedCollection(
        ordered.map(([reference, group],index) => previewGroupCard(reference,group,groups.get(reference),index)),
        {pageKey:'obligation-import-groups',label:'obligation groups',className:'obligation-import-preview-list',
          empty:'<p>No obligation groups in this workbook.</p>'}
      )}</div>`,{sub:'Open an obligation to review its source, owners, applicability and original workbook rows.'});
  }
  const columnOptionsUrl = '/obligation-imports?' + apiPageQuery(query, 'obligation-imports');
  const result = await api(columnOptionsUrl);
  return link('obligations','← Obligation register','back-link')+
    heading('Import obligations','Use approved regulatory clauses; load owned, assessed requirements into Draft.',
      `<a class="btn" href="${excelTemplate}" download>Download blank Excel template</a>`+
      (hasOwnGlobalRole('AUTHOR','REVIEWER') ? link(historicalCompliancePath, historicalComplianceTitle, 'btn') : '')+
      (canAuthor ? button('obl-generate-workbook','Generate Excel from approved document','aria-haspopup="dialog"') +
        button('obl-import-new','Upload obligations','','primary') : ''))+
    note('Use one import reference per obligation across Obligations, Owners, Applicability and any Historical compliance rows for completed work with proof. An independent Reviewer validates the import before the uploader loads ready Drafts. ' +
      link('help?tab=excel&topic=obligation-excel-fields', 'Obligation workbook fields', 'text-link'))+
    tablePanel(table(['Source workbook','Date','Status','Source rows','Loaded','Not loaded'],result.items.map(b=>[
      link('obligations/imports?batch='+b.id,b.source_file),dateTime(b.uploaded_at),badge(b.record_status.replace(/^OBL_/,'')),esc(b.source_count),esc(b.loaded_count),esc(b.rejected_count),
    ]),{pageKey: 'obligation-imports', pagination: result.pagination, columnOptionsUrl}));
}

export function obligationImportHandlers({render}){
  return {actions:{
    'obl-generate-workbook':(_data, trigger:HTMLElement)=>openObligationWorkbook(trigger),
    'obl-import-show-correction':({target})=>{
      const group=document.getElementById(target);
      group?.focus({preventScroll:true});
      group?.scrollIntoView({block:'nearest'});
    },
    'obl-import-new':()=>openObligationUpload('Upload obligation workbook',guidedField('Source system',input('source_system','','text','required maxlength="90"'),
      'Name the register or system from which these obligations came. This name is retained for reconciliation.',
      'Enter “Credit Facilities obligation register” for requirements taken from that register.')),
    'obl-import-correct':()=>{
      const data=state.view.obligationImport,b=data.batch,notes=JSON.parse(b.reconciliation_notes);
      openObligationUpload('Upload corrected obligation workbook',input('replaces_batch_id',b.id,'hidden')+guidedField('Source system',input('source_system',notes.source_system,'text','required readonly'),
        'The source name stays with the original upload so the two workbooks can be reconciled.',
        'A correction to the Credit Facilities obligation register keeps that same source name.'),true,
        data.historical_batch_id ? '/api/obligation-imports/'+b.id+'/correction-template' : undefined);
    },
    'obl-import-validate':async()=>{await api('/obligation-imports/'+state.view.obligationImport.batch.id+'/validate','POST',{});await render();},
    'obl-import-confirm':()=>modal('Load ready Draft obligations',note('Only complete ready groups will load. Other rows remain in the reconciliation report. Approval and activation still require the full obligation workflow.'),'obl-import-load','Load ready Drafts'),
  },forms:{
    'obl-import-upload':async (form: HTMLFormElement)=>{
      const fields = new FormData(form);
      const file = form.querySelector<HTMLInputElement>('[name="file"]');
      const source = form.querySelector<HTMLInputElement>('[name="source_system"]');
      const submittedFile = file?.files?.[0];
      try {
        const result=await api('/obligation-imports','POST',fields);
        close();
        location.hash='obligations/imports?batch='+result.id;
      } catch (error) {
        if (error instanceof SessionExpired || file?.files?.[0] === submittedFile && source?.value === fields.get('source_system')) {
          showWorkbookError(form,error);
        }
      }
    },
    'obl-import-load':async()=>{const result=await api('/obligation-imports/'+state.view.obligationImport.batch.id+'/load','POST',{});close();message(result.loaded_obligations+' Draft obligation(s) loaded. '+(result.message||''));await render();},
  }};
}
