import { esc, badge, link, button, date, title } from '../ui/components.ts';
import { panel, note, pagedCollection } from '../ui/widgets.ts';
import { icon } from '../ui/icons.ts';
import { guidanceInfo } from '../ui/field-guidance.ts';
import { compareSourceClauses } from '../core/clause-order.ts';
import { clauseWorkspacePath, instrumentWorkspacePath } from '../core/source-navigation.ts';

export function importedClausePath(row) {
  return clauseWorkspacePath(row.target_entity_id, new URLSearchParams({
    instrument: row.profile.target_instrument_id || 'all',
    edition: row.profile.target_version_id || 'all',
  }));
}

export function canUploadCorrection(data) {
  return Boolean(data?.combined && !data.replacement && data.permissions.can_refresh && data.populations.CORRECTION_REQUIRED);
}

const importStages = {
  MIGRATION_READY: { label: 'Ready to save as Draft', tone: 'ready', symbol: 'folder',
    context: 'This group passed validation. The uploading Author can save it as a Draft in Regulatory Library.',
    example: 'Save a complete circular and its clauses as one Draft, then submit the edition for Compliance review when ready.' },
  CORRECTION_REQUIRED: { label: 'Correction required', tone: 'correction', symbol: 'alert',
    context: 'Read the group’s findings. Upload a corrected workbook for Excel changes or refresh the preview after fixing portal data.',
    example: 'If the filename in Excel is wrong, correct the workbook and attach the matching source file.' },
  LOADED: { label: 'Saved as Draft', tone: 'loaded', symbol: 'check',
    context: 'The rows have created a Draft edition in Regulatory Library. Its review and approval happen on the edition itself.',
    example: 'Open the saved circular edition and use its Workflow tab to send it for Compliance review.' },
};
type ImportStage = keyof typeof importStages;

export function importStage(status: string) {
  return status === 'CONTENT_VALIDATION_PENDING' ? 'MIGRATION_READY' : status;
}

export function importStageLabel(status: string, replacing = false) {
  const stage = importStage(status);
  if (replacing && stage === 'MIGRATION_READY') return 'Awaiting replacement confirmation';
  return importStages[stage]?.label ?? title(stage);
}

export function importStageBadge(status: string, replacing = false) {
  const stage = importStages[importStage(status)];
  return stage ? `<span class="import-stage-tag" data-import-tone="${stage.tone}">${importStageLabel(status, replacing)}</span>` : badge(status);
}

export function savedEditionActions(row, canSubmit = false) {
  const instrument = row.profile.target_instrument_id || (row.target_entity_type === 'instrument' ? row.target_entity_id : '');
  const edition = row.profile.target_version_id;
  if (!instrument || !edition) return '';
  const draft = row.target_version_status === 'DRAFT' || row.target_version_status === undefined;
  const open = link(instrumentWorkspacePath(instrument, edition), draft ? 'Open Draft' : 'Open edition', 'btn small');
  const review = draft && canSubmit ? link(instrumentWorkspacePath(instrument, edition, new URLSearchParams({tab: 'workflow'})), 'Send for review', 'btn small primary') : '';
  return open + review;
}

type Handoff = { stage: ImportStage; owner: string; next: string; actions?: string; id?: string };

export function importHandoffs(data, query: URLSearchParams, preview = false) {
  if (data.replacement) return '';
  const { batch, permissions } = data;
  const populations = { ...data.populations, MIGRATION_READY:
    (data.populations.MIGRATION_READY || 0) + (data.populations.CONTENT_VALIDATION_PENDING || 0) };
  if (!Object.keys(importStages).some(stage => populations[stage])) return '';
  const uploader = data.uploader_name ? `${data.uploader_name} · Uploading Regulatory Author` : 'Uploading Regulatory Author';
  const ownUpload = data.is_upload_owner || permissions.can_refresh || permissions.can_load;
  const uploadOwner = ownUpload ? 'You · Uploading Regulatory Author' : uploader;
  const scrollTo = (label: string, id: string, primary = false) =>
    button('open-import-section', label, `data-section="${id}"`, primary ? 'primary' : '');
  const load = permissions.can_load;
  const correct = canUploadCorrection(data);
  const hasDrafts = data.rows?.some(row => row.validation_status === 'LOADED' &&
    (row.target_version_status === 'DRAFT' || row.target_version_status === undefined));
  const loadButton = () => button('load-batch', 'Save as Draft', '', 'primary');
  const stages: Handoff[] = [
    { stage: 'MIGRATION_READY',
      owner: uploadOwner,
      next: load
        ? 'Check the source and findings, then choose Save as Draft. Submit the saved source editions when you’re ready to start Compliance review.'
        : 'The uploading Author can save the eligible groups as Drafts.',
      id: preview ? 'import-draft-loading' : undefined,
      actions: load ? data.combined && !preview ? scrollTo('Go to Draft saving', 'import-draft-loading', true) : loadButton() : '' },
    { stage: 'CORRECTION_REQUIRED',
      owner: uploadOwner,
      next: data.combined
        ? correct ? 'Check the findings. If Excel values need to change, use Upload corrected workbook. If portal data changed, use Refresh validation preview to recheck the same file.'
          : 'The uploading Author checks the findings and either uploads a corrected workbook or rechecks the existing file after portal data changes.'
        : 'Check the findings. Correct the source file and upload it from Import existing regulatory records.',
      actions: preview ? '' : scrollTo('Open validation findings', 'import-review-content') },
    { stage: 'LOADED',
      owner: uploadOwner,
      next: hasDrafts && ownUpload
        ? 'Open a saved edition or choose Send for review to submit it through the usual Regulatory Library workflow.'
        : 'Open the source editions in Regulatory Library to see their status.',
      actions: preview ? '' : query.get('status') === 'LOADED' ? scrollTo('View saved records', 'import-review-content') :
        link(`migration/${batch.id}?status=LOADED`, 'View saved records', 'btn') },
  ];
  const cards = stages.filter(({stage}) => populations[stage]);
  if (!cards.length) return '';
  return `<div class="import-workflow ${preview ? 'import-preview-handoffs' : 'import-review-guide'}" role="region" aria-label="${preview ? 'Validation preview handoffs' : 'Import handoffs'}">
    ${cards.map(({stage, owner, next, actions, id}) => {
      const { label, tone, symbol, context, example } = importStages[stage];
      const count = populations[stage];
      const headingTag = preview ? 'h3' : 'h2';
      const headingId = `import-${preview ? 'preview' : 'batch'}-${tone}-title`;
      return `<section class="import-handoff" data-import-tone="${tone}" aria-labelledby="${headingId}"${id ? ` id="${id}" tabindex="-1"` : ''}>
        <header class="import-handoff-header"><span class="import-handoff-icon">${icon(symbol)}</span>
          <div class="dashboard-panel-title"><${headingTag} id="${headingId}">${label}</${headingTag}>${guidanceInfo(label, context, example)}</div>
          <span class="import-handoff-count">${count} ${count === 1 ? 'row' : 'rows'}</span></header>
        <dl class="import-handoff-details"><div><dt>Responsible</dt><dd>${esc(owner)}</dd></div><div><dt>Next step</dt><dd>${esc(next)}</dd></div></dl>
        ${actions ? `<div class="actions">${actions}</div>` : ''}
      </section>`;
    }).join('')}
  </div>`;
}

export function importFindings(row): string[] {
  const targetIssue = row.profile.target_issue;
  return (row.profile.errors || [])
    .filter((error) => error !== 'This record and its clauses are pending corrections in another row of the group')
    .map((error) => error === targetIssue?.replaces ? targetIssue.reason
      : error === 'Existing target must be a Draft edition created by the uploading Author'
        ? 'The requested edition could not accept these clauses. Choose Refresh validation preview to check the reason.'
        : error);
}

function findings(row, showRow = false) {
  const issue = row.profile.target_issue;
  const errors = importFindings(row).filter((error) => error !== issue?.reason);
  const target = issue ? `<div class="import-target-issue"><p><strong>${esc(issue.reason)}</strong></p><ol>${issue.steps.map((step) => `<li>${esc(step)}</li>`).join('')}</ol></div>` : '';
  const location = showRow ? `<p class="small"><strong>${esc(row.sheet_name)} · Row ${esc(row.row_number)}</strong></p>` : '';
  if (!errors.length && !issue) return '';
  return `${location}${target}${errors.length ? `<ul class="import-findings">${errors.map((error) => `<li>${esc(error)}</li>`).join('')}</ul>` : ''}`;
}

function orderedClauses(rows) {
  const references = new Map();
  for (const row of rows) {
    const reference = row.profile.clause_reference;
    references.set(reference, [...(references.get(reference) || []), row]);
  }
  const children = new Map(), roots = [];
  for (const row of rows) {
    const parent = references.get(row.profile.parent_reference);
    if (parent?.length === 1) {
      children.set(parent[0].id, [...(children.get(parent[0].id) || []), row]);
    } else roots.push(row);
  }
  const compare = (a, b) => compareSourceClauses(
    {...a.profile.normalised, sequence_number: a.row_number},
    {...b.profile.normalised, sequence_number: b.row_number},
  );
  roots.sort(compare);
  for (const siblings of children.values()) siblings.sort(compare);
  const result = [], visited = new Set();
  const stack = roots.reverse().map((row) => ({row, depth: 0}));
  // Unresolved/cyclic rows remain visible with their findings.
  const append = () => {
    while (stack.length) {
      const item = stack.pop();
      if (visited.has(item.row.id)) continue;
      visited.add(item.row.id);
      result.push(item);
      for (const child of [...(children.get(item.row.id) || [])].reverse()) {
        stack.push({row: child, depth: item.depth + 1});
      }
    }
  };
  append();
  for (const row of [...rows].sort(compare)) {
    if (!visited.has(row.id)) {
      stack.push({row, depth: 0});
      append();
    }
  }
  return result;
}

export function combinedImportPreview(data, query) {
  if (!data.combined) return '';
  const q = (query.get('q') || '').toLowerCase();
  const status = importStage(query.get('status') || ''), entity = query.get('entity');
  const byId = new Map(data.rows.map((row) => [row.id, row]));
  const visible = data.groups.filter((group) => group.row_ids.some((id) => {
    const row: any = byId.get(id);
    return (!status || importStage(row.validation_status) === status) &&
      (!entity || row.profile.entity_type === entity) && JSON.stringify(row).toLowerCase().includes(q);
  }));
  const sources = data.sources.length ? pagedCollection(data.sources.map((source) =>
    `<div><a class="btn small" href="/api/migration/${esc(data.batch.id)}/sources/${esc(source.id)}" download>Download ${esc(source.file_name)}</a><details><summary>Source integrity</summary><small>${esc(source.file_size)} bytes</small><code>${esc(source.file_hash)}</code></details></div>`),{pageKey:'import-sources',className:'import-sources',label:'source files',summary:false}) : '';
  const groups = visible.map((group) => {
    const members: any[] = group.row_ids.map((id) => byId.get(id));
    const records = members.filter((row) => row.profile.entity_type === 'instrument');
    const record = records[0];
    const clauses = members.filter((row) => row.profile.entity_type === 'clause');
    const clauseCount = clauses.filter((row) => !row.profile.generated_heading).length;
    const existingCode = String(Object.entries(record?.source || {}).find(([label]) =>
      ['existing instrument code', 'existing_instrument_code'].includes(label.trim().replace(/\*$/, '').trim().toLowerCase()),
    )?.[1] ?? '').trim();
    const target = group.existing_draft ? 'Existing Draft' : existingCode ? `Requested target ${existingCode}` : 'New regulatory record';
    const correction = group.status === 'CORRECTION_REQUIRED' && !records.some((row) => row.profile.target_issue)
      ? note('Resolve the findings below before saving this group as a Draft.', 'warn') : '';
    const recordFindings = records.length ? records.map((row) => findings(row, true)).join('')
      : note('Add a Regulatory records row with the same Import reference as these clauses.', 'warn');
    const source = record?.profile.source_attachment || record?.profile.source_document;
    const family = group.family_link;
    const proposal = group.family_proposal;
    const relationship = family ? `<p class="small"><strong>Notification relationship</strong> · ${esc(title(family.relationship_type))} ${esc(family.parent_reference)} · Effective ${date(family.effective_from)}</p>` : '';
    const proposalLink = proposal ? `<p>${link('notification-families/' + encodeURIComponent(proposal.instrument_id) + '?proposal=' + encodeURIComponent(proposal.id), 'Open notification proposal', 'text-link')}</p>` : '';
    const saved = record ? savedEditionActions(record, data.is_upload_owner) : '';
    const familyAction = !proposal && data.is_upload_owner && record?.target_entity_id && family?.parent_id
      ? link(`notification-families/${encodeURIComponent(family.parent_id)}?${new URLSearchParams({
          link_child: record.target_entity_id, link_relationship: family.relationship_type, link_effective_from: family.effective_from,
        })}`, 'Link notification', 'btn small') : '';
    const rows = orderedClauses(clauses).map(({row, depth}) => {
      const p = row.profile, values = p.normalised || {};
      if (p.generated_heading) {
        return `<li style="--clause-depth:${Math.min(depth, 10)}"><span class="import-source-number">${esc(values.source_clause_reference || 'Heading')}</span><div><strong>${esc(values.heading)}</strong><small>${p.existing_heading_id ? 'Uses existing Draft parent' : 'Generated document heading'}</small>${findings(row)}${row.target_entity_id ? link(importedClausePath(row), 'Open parent →', 'text-link') : ''}</div></li>`;
      }
      const workbookRefs = p.hierarchy_path ? '' : `${esc(p.clause_reference)}${p.parent_reference ? ` · Parent: ${esc(p.parent_reference)}` : ' · Top level'} · `;
      return `<li style="--clause-depth:${Math.min(depth, 10)}"><span class="import-source-number">${esc(values.source_clause_reference || 'Unnumbered')}</span><div><strong>${esc(values.heading || p.clause_reference || 'Clause')}</strong><small>${workbookRefs}Source page reference ${esc(values.source_page_reference || 'not supplied')} · ${esc(row.sheet_name)} row ${esc(row.row_number)}</small>${findings(row)}<details class="import-wording"><summary>Review wording</summary><div><strong>Original regulatory text</strong><p>${esc(values.clause_text || 'Missing')}</p><strong>Bank’s internal interpretation</strong><p>${esc(values.internal_interpretation || 'Not supplied')}</p></div></details>${row.target_entity_id ? link(importedClausePath(row), 'Open clause →', 'text-link') : ''}</div></li>`;
    }).join('');
    return `<details class="import-group" ${visible.length === 1 ? 'open' : ''}><summary><span><strong>${esc(group.title)}</strong><small>${esc(group.reference)} · Edition ${esc(group.edition_number || 'unresolved')} · ${esc(target)} · ${clauseCount} ${clauseCount === 1 ? 'clause' : 'clauses'}</small></span>${importStageBadge(group.status, Boolean(data.replacement))}</summary><div class="import-group-body">${correction}${recordFindings}${source ? `<p class="small">Source: ${esc(source.file_name)}</p>` : ''}${relationship}${proposalLink}${saved || familyAction ? `<div class="actions">${saved}${familyAction}</div>` : ''}${rows ? `<ol class="import-clause-preview" aria-label="Clause hierarchy for ${esc(group.reference)}">${rows}</ol>` : '<p class="small muted">No clauses in this group.</p>'}</div></details>`;
  });
  const headings = data.rows.filter((row) => row.profile.generated_heading).length;
  const canCorrect = canUploadCorrection(data);
  const canReplace = data.permissions.can_replace;
  const actions = [canCorrect ? button('stage', 'Upload corrected workbook', 'data-correction="true"', 'primary', 'upload') : '',
    canReplace ? button('stage', 'Replace this upload', 'data-replacement="true"') : ''].filter(Boolean).join('');
  return panel('Validation preview',
    `<p class="small muted">Regulatory records: ${data.entity_counts.instrument || 0} · Clauses: ${(data.entity_counts.clause || 0) - headings}${headings ? ` · Generated headings: ${headings}` : ''} · Sources: ${data.sources.length}. Parent clauses stay within their record and edition. Save eligible record groups together with their clauses.</p>
    ${importHandoffs(data, query, true)}${sources}${pagedCollection(groups,{pageKey:'import-groups',label:'regulatory record groups',empty:'<p>No groups match these filters.</p>'})}`,
    {cls: 'import-preview', action: actions ? `<div class="actions">${actions}</div>` : ''});
}
