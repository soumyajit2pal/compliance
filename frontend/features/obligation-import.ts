import { fileLimitHint } from '../core/upload-policy.ts';
import { api } from '../core/api.ts';
import { state } from '../core/state.ts';
import { hasOwnGlobalRole } from '../core/access.ts';
import { apiPageQuery } from '../core/pagination.ts';
import { dateTime, esc,input,button,link,badge,message,versionLabel } from '../ui/components.ts';
import { guidedField } from '../ui/field-guidance.ts';
import { heading } from '../ui/layout.ts';
import { panel,table,tablePanel,note,detailFields } from '../ui/widgets.ts';
import { modal,close } from '../ui/dialog.ts';
import { templateUploadModal } from '../ui/template-upload.ts';
import { obligationSummary,ownershipSummary,applicabilitySummary } from './obligation-summary.ts';
import { obligationWorkbookPage, openObligationWorkbook } from './obligation-workbook.ts';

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

export async function obligationImportsPage(query){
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
    return link('obligations/imports','← Obligation imports','back-link')+
      heading(b.source_file,b.code,(canValidate?button('obl-import-validate','Validate import','','primary'):'')+
        (canLoad?button('obl-import-confirm','Load '+data.ready_obligations+' ready Draft obligation(s)','','primary'):'')+
        (canAuthor&&b.uploaded_by===state.identity.user.id&&!notes.corrected_by_batch_id&&b.loaded_count<b.source_count?button('obl-import-correct','Upload corrected workbook'):'')+
        `<a class="btn" href="/api/obligation-imports/${esc(identifier)}/report.csv" download>Download reconciliation</a><a class="btn" href="/api/obligation-imports/${esc(identifier)}/source" download>Original workbook</a>`)+
      (notes.replaces_batch_id?note('Corrects '+link('obligations/imports?batch='+notes.replaces_batch_id,'the retained earlier workbook')+'. Earlier files and findings remain available.'):'')+
      (notes.corrected_by_batch_id?note('A '+link('obligations/imports?batch='+notes.corrected_by_batch_id,'linked correction')+' is available. Retained rows and loaded targets are preserved.'):'')+
      panel('Import reconciliation',detailFields([['Status',badge(b.record_status.replace(/^OBL_/,''))],['Source system',esc(notes.source_system)],['Atomic obligation groups',esc(data.obligation_count)],
        ['Source rows',esc(b.source_count)],['Loaded source rows',esc(b.loaded_count)],['Correction / not loaded rows',esc(b.rejected_count)],['Pending source rows',esc(b.pending_count)]]))+
      note('Only complete, valid groups load into Draft. Source file, sheet, row and legacy references are retained. Loading does not approve ownership, applicability or obligation activation.')+
      tablePanel(table(['Sheet / row','Import reference','Readiness','Findings','Loaded obligation'],data.rows.filter(r=>r.sheet_name!=='Processes').map(r=>[
        esc(r.sheet_name)+' · '+r.row_number,esc(r.profile.reference),badge(r.validation_status),
        ((r.profile.errors||[]).map(error=>`<p>${esc(error)}</p>`).join('')||'No structural findings')+
          `<details><summary>Original row values</summary>${detailFields(Object.entries(JSON.parse(r.source_payload)).filter(([key])=>!['process','process id','process limit'].includes(key.replaceAll('_',' ').replace(/\*\s*$/, '').trim().toLowerCase())).map(([key,value])=>[esc(key.replaceAll('_',' ')),esc(value??'—')]))}</details>`,
        r.target_entity_id?link('obligations/'+r.target_entity_id,'Open Draft obligation')+'<small>'+esc(r.profile.target_code)+'</small>':'—',
      ]),{pageKey:'obligation-import-rows'}))+
      data.rows.filter(r=>r.sheet_name==='Obligations'&&(r.profile.normalised||r.profile.citations?.length)).map(r=>{
        const p=r.profile.normalised;
        const citations=citationSummary(r.profile.citations||[],Boolean(p?.supporting_clause_ids?.length));
        if (!p) return panel('Obligation source clauses · '+r.profile.reference,`<details><summary>Review source clauses</summary>${citations}</details>`);
        return panel('Mapped obligation · '+r.profile.reference,`<details><summary>Review requirement, source, owners and applicability</summary>
          ${obligationSummary(p)}${citations}${ownershipSummary(p.owners)}${applicabilitySummary(p.applicability)}</details>`);
      }).join('');
  }
  const columnOptionsUrl = '/obligation-imports?' + apiPageQuery(query, 'obligation-imports');
  const result = await api(columnOptionsUrl);
  return link('obligations','← Obligation register','back-link')+
    heading('Import obligations','Use approved regulatory clauses; load owned, assessed requirements into Draft.',
      `<a class="btn" href="${excelTemplate}" download>Download blank Excel template</a>`+
      (canAuthor ? button('obl-generate-workbook','Generate Excel from approved document','aria-haspopup="dialog"') +
        button('obl-import-new','Upload obligations','','primary') : ''))+
    note('Use one import reference per obligation across Obligations, Owners and Applicability. A Check owner row is optional. For Applies to some activities, record the activities included and excluded on Applicability. An independent Reviewer validates the import before the uploader loads ready Drafts.')+
    tablePanel(table(['Source workbook','Date','Status','Source rows','Loaded','Not loaded'],result.items.map(b=>[
      link('obligations/imports?batch='+b.id,b.source_file),dateTime(b.uploaded_at),badge(b.record_status.replace(/^OBL_/,'')),esc(b.source_count),esc(b.loaded_count),esc(b.rejected_count),
    ]),{pageKey: 'obligation-imports', pagination: result.pagination, columnOptionsUrl}));
}

export function obligationImportHandlers({render}){
  return {actions:{
    'obl-generate-workbook':(_data, trigger:HTMLElement)=>openObligationWorkbook(trigger),
    'obl-import-new':()=>templateUploadModal('Upload obligation workbook',guidedField('Source system',input('source_system','','text','required maxlength="90"'),
      'Name the register or system from which these obligations came. This name is retained for reconciliation.',
      'Enter “Credit Facilities obligation register” for requirements taken from that register.')+
      guidedField('Obligation Excel workbook',input('file','','file','required accept=".xlsx"'),
        'Use the current template to link each obligation to its Owners and Applicability rows through the same import reference.',
        'Use OBL-001 for the obligation, its named owner rows and its department assessment rows.',fileLimitHint('workbook_mib')),
      { formId: 'obl-import-upload', submitLabel: 'Preview validation', excelTemplate,
        templateDescription: 'Use a completed workbook generated from an approved document or filled in from the blank Excel template.' }),
    'obl-import-correct':()=>{
      const b=state.view.obligationImport.batch,notes=JSON.parse(b.reconciliation_notes);
      templateUploadModal('Upload corrected obligation workbook',input('replaces_batch_id',b.id,'hidden')+guidedField('Source system',input('source_system',notes.source_system,'text','required readonly'),
        'The source name stays with the original upload so the two workbooks can be reconciled.',
        'A correction to the Credit Facilities obligation register keeps that same source name.')+
        guidedField('Corrected Excel workbook',input('file','','file','required accept=".xlsx"'),
          'Upload the corrected complete groups. Use the same import references so the findings can be linked to the earlier workbook.',
          'If OBL-001 had an incorrect owner, resubmit its Obligation, Owners and Applicability rows together.',fileLimitHint('workbook_mib')),
        { formId: 'obl-import-upload', submitLabel: 'Preview linked correction', excelTemplate,
          templateDescription: 'Correct the workbook from the earlier upload. This can be a generated workbook or one filled in from the blank Excel template.' });
    },
    'obl-import-validate':async()=>{await api('/obligation-imports/'+state.view.obligationImport.batch.id+'/validate','POST',{});await render();},
    'obl-import-confirm':()=>modal('Load ready Draft obligations',note('Only complete ready groups will load. Other rows remain in the reconciliation report. Approval and activation still require the full obligation workflow.'),'obl-import-load','Load ready Drafts'),
  },forms:{
    'obl-import-upload':async form=>{const result=await api('/obligation-imports','POST',new FormData(form));close();location.hash='obligations/imports?batch='+result.id;},
    'obl-import-load':async()=>{const result=await api('/obligation-imports/'+state.view.obligationImport.batch.id+'/load','POST',{});close();message(result.loaded_obligations+' Draft obligation(s) loaded. '+(result.message||''));await render();},
  }};
}
