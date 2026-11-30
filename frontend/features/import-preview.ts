import { esc, badge, link, button, date, title } from '../ui/components.ts';
import { panel, note, pagedCollection } from '../ui/widgets.ts';
import { compareSourceClauses } from '../core/clause-order.ts';
import { clauseWorkspacePath, instrumentWorkspacePath } from '../core/source-navigation.ts';

export function importedClausePath(row) {
  return clauseWorkspacePath(row.target_entity_id, new URLSearchParams({
    instrument: row.profile.target_instrument_id || 'all',
    edition: row.profile.target_version_id || 'all',
  }));
}

export function hasReadyFamilyLinks(data) {
  return data.groups?.some(group => group.status === 'MIGRATION_READY' && group.family_link) ?? false;
}

export function draftLoadingInstructions(data) {
  if (data.permissions.can_load) {
    if (hasReadyFamilyLinks(data)) {
      return 'Choose a Compliance Reviewer and Final Approver when you load the Drafts. The import will submit the notification proposals for their decisions. Then submit the Draft source editions for separate approval.';
    }
    return 'Load the validated rows as Drafts in the Regulatory Library, then submit the Draft editions for review and approval.';
  }
  const author = data.combined
    ? data.uploader_name ? `${data.uploader_name}, the uploading Regulatory Author,` : 'The uploading Regulatory Author'
    : 'A global Regulatory Author';
  return `${author} needs to load the validated rows as Drafts in the Regulatory Library. The Author can then submit the Draft editions for review and approval.`;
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
  const status = query.get('status'), entity = query.get('entity');
  const byId = new Map(data.rows.map((row) => [row.id, row]));
  const visible = data.groups.filter((group) => group.row_ids.some((id) => {
    const row: any = byId.get(id);
    return (!status || row.validation_status === status) &&
      (!entity || row.profile.entity_type === entity) && JSON.stringify(row).toLowerCase().includes(q);
  }));
  const sources = data.sources.length ? pagedCollection(data.sources.map((source) =>
    `<div><a class="btn small" href="/api/migration/${esc(data.batch.id)}/sources/${esc(source.id)}" download>Download ${esc(source.file_name)}</a><details><summary>Source integrity</summary><small>${esc(source.file_size)} bytes</small><code>${esc(source.file_hash)}</code></details></div>`),{pageKey:'import-sources',className:'import-sources',label:'source files',summary:false}) : '';
  const ready = data.populations.MIGRATION_READY || 0;
  const nextStep = ready ? `<section id="import-draft-loading" aria-labelledby="import-draft-loading-title" tabindex="-1">${note(`
    <h3 id="import-draft-loading-title">Next step · Load validated rows as Drafts</h3>
    <p>${esc(draftLoadingInstructions(data))}</p>
    ${data.permissions.can_load ? `<div class="actions mt8">${button('load-batch', 'Load ready rows as Drafts', '', 'primary')}</div>` : ''}`)}</section>` : '';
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
      ? note('This group is on hold. Review the findings below. If an Excel value needs to change, upload the corrected workbook. If only the target edition’s status changed, the uploading Author can refresh the validation preview.', 'warn') : '';
    const recordFindings = records.length ? records.map((row) => findings(row, true)).join('')
      : note('Add a Regulatory records row with the same Import reference as these clauses.', 'warn');
    const source = record?.profile.source_attachment || record?.profile.source_document;
    const family = group.family_link;
    const proposal = group.family_proposal;
    const relationship = family ? `<p class="small"><strong>Notification relationship</strong> · ${esc(title(family.relationship_type))} ${esc(family.parent_reference)} · Effective ${date(family.effective_from)}</p>` : '';
    const proposalLink = proposal ? `<p>${link('notification-families/' + encodeURIComponent(proposal.instrument_id) + '?proposal=' + encodeURIComponent(proposal.id), 'Open notification proposal', 'text-link')}</p>` : '';
    const rows = orderedClauses(clauses).map(({row, depth}) => {
      const p = row.profile, values = p.normalised || {};
      if (p.generated_heading) {
        return `<li style="--clause-depth:${Math.min(depth, 10)}"><span class="import-source-number">${esc(values.source_clause_reference || 'Heading')}</span><div><strong>${esc(values.heading)}</strong><small>${p.existing_heading_id ? 'Uses existing Draft parent' : 'Generated document heading'}</small>${findings(row)}${row.target_entity_id ? link(importedClausePath(row), 'Open parent →', 'text-link') : ''}</div></li>`;
      }
      const workbookRefs = p.hierarchy_path ? '' : `${esc(p.clause_reference)}${p.parent_reference ? ` · Parent: ${esc(p.parent_reference)}` : ' · Top level'} · `;
      return `<li style="--clause-depth:${Math.min(depth, 10)}"><span class="import-source-number">${esc(values.source_clause_reference || 'Unnumbered')}</span><div><strong>${esc(values.heading || p.clause_reference || 'Clause')}</strong><small>${workbookRefs}Source page reference ${esc(values.source_page_reference || 'not supplied')} · ${esc(row.sheet_name)} row ${esc(row.row_number)}</small>${findings(row)}<details class="import-wording"><summary>Review wording</summary><div><strong>Original regulatory text</strong><p>${esc(values.clause_text || 'Missing')}</p><strong>Bank’s internal interpretation</strong><p>${esc(values.internal_interpretation || 'Not supplied')}</p></div></details>${row.target_entity_id ? link(importedClausePath(row), 'Open clause →', 'text-link') : ''}</div></li>`;
    }).join('');
    return `<details class="import-group" ${visible.length === 1 ? 'open' : ''}><summary><span><strong>${esc(group.title)}</strong><small>${esc(group.reference)} · Edition ${esc(group.edition_number || 'unresolved')} · ${esc(target)} · ${clauseCount} ${clauseCount === 1 ? 'clause' : 'clauses'}</small></span>${badge(group.status)}</summary><div class="import-group-body">${correction}${recordFindings}${source ? `<p class="small">Source: ${esc(source.file_name)}</p>` : ''}${relationship}${proposalLink}${record?.target_entity_id ? `<p>${link(instrumentWorkspacePath(record.target_entity_id, record.profile.target_version_id), 'Open regulatory record →', 'text-link')}</p>` : ''}${rows ? `<ol class="import-clause-preview" aria-label="Clause hierarchy for ${esc(group.reference)}">${rows}</ol>` : '<p class="small muted">No clauses in this group.</p>'}</div></details>`;
  });
  const headings = data.rows.filter((row) => row.profile.generated_heading).length;
  return panel('Validation preview',
    `<p class="small muted">Regulatory records: ${data.entity_counts.instrument || 0} · Clauses: ${(data.entity_counts.clause || 0) - headings}${headings ? ` · Generated headings: ${headings}` : ''} · Sources: ${data.sources.length}. Parent clauses stay within their record and edition. Validation and Draft loading apply to the complete batch.</p>${sources}${nextStep}${pagedCollection(groups,{pageKey:'import-groups',label:'regulatory record groups',empty:'<p>No groups match these filters.</p>'})}`,
    {cls: 'import-preview'});
}
