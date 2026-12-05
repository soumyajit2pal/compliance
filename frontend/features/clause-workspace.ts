import { badge, button, esc, link, preservedText, title, versionLabel, localDate } from '../ui/components.ts';
import { icon } from '../ui/icons.ts';
import { pagedCollection } from '../ui/widgets.ts';
import { compareSourceClauses } from '../core/clause-order.ts';
import { selectSourceEdition, sourceEditionStatus } from '../core/source-editions.ts';
import { state } from '../core/state.ts';
import { covered, has } from '../core/access.ts';
import { clauseExplorerLayout } from './clause-explorer.ts';
import { clauseDocumentHierarchy } from './clause-document-hierarchy.ts';
import { clauseAncestors, isClauseChapter } from './clause-source-location.ts';

type ClauseRow = Record<string, any> & { id: string };
interface WorkingViewOptions {
  rows: ClauseRow[];
  allRows: ClauseRow[];
  editionId?: string;
  allEditions?: boolean;
  navigationControls?: string;
  selectedId?: string;
  pathFor: (row: ClauseRow) => string;
  editAction?: string;
  childEditor?: string;
  sourceDocument?: { id: string; name: string };
  emptyAction?: string;
  provenance?: ClauseRow[];
  interpretationPanel?: string;
}

export function recordClauseRows(record): ClauseRow[] {
  const versions = new Map<string, any>(record.versions.map((version) => [version.id, version]));
  const parents = new Map<string, any>(record.clauses.map((clause) => [clause.id, clause]));
  const instrument = record.instrument;
  const current = selectSourceEdition(record.versions, instrument.current_version_id, null, localDate()).approvedEffective;
  return record.clauses.map((clause) => {
    const version = versions.get(clause.instrument_version_id);
    return {
      ...clause,
      instrument_id: instrument.id,
      instrument_code: instrument.code,
      instrument_title: instrument.title,
      instrument_short_title: instrument.short_title,
      regulatory_owner_unit_id: instrument.regulatory_owner_unit_id,
      regulator_code: instrument.regulator_code,
      regulator_name: instrument.regulator_name,
      official_reference_number: instrument.official_reference_number,
      domain_name: instrument.domain_name,
      version_number: version?.version_number,
      version_approval_status: version?.approval_status,
      version_current_flag: version?.current_version_flag,
      version_is_effective_current: version?.id === current?.id,
      version_cancelled_draft: version?.cancelled_draft,
      version_effective_from: version?.effective_from,
      version_effective_to: version?.effective_to,
      parent_code: parents.get(clause.parent_clause_id)?.code,
    };
  });
}

export function clauseEditionBadges(row) {
  const status = sourceEditionStatus({ approval_status: row.version_approval_status, cancelled_draft: row.version_cancelled_draft });
  const position = row.version_is_effective_current ? 'CURRENT_APPROVED' : status === 'APPROVED' && row.version_effective_from > localDate()
    ? 'FUTURE_EFFECTIVE' : status === 'APPROVED' && row.version_effective_to && row.version_effective_to <= localDate() ? 'HISTORICAL' : '';
  return `<span class="clause-edition-badges"><span class="clause-edition-label">v${esc(versionLabel(row.version_number))}</span>${badge(position === 'CURRENT_APPROVED' ? position : status || 'DRAFT')}${position && position !== 'CURRENT_APPROVED' ? badge(position) : ''}</span>`;
}

export function clauseTreeContent(row: Record<string, any>, parentContext = false) {
  if (row.heading_only_flag) return `<span><strong>${esc(row.heading || 'Document heading')}</strong></span>`;
  const number = row.source_clause_reference
    ? `<span class="clause-source-number">${esc(row.source_clause_reference)}</span> · ` : '';
  return `${icon(row.parent_clause_id ? 'file' : 'layers')}<span><strong>${number}${esc(row.heading || 'Source clause / para')}</strong>
    ${clauseEditionBadges(row)}${parentContext ? '<small>Parent context</small>' : ''}</span>`;
}

export function clauseActions(row: ClauseRow, childPath: string, edit: string, canLinkEarlier: boolean) {
  if (!row) return '';
  const target = `data-id="${esc(row.id)}" data-instrument="${esc(row.instrument_id)}"`;
  return (childPath ? link(esc(childPath + '&add_child=1'), 'Add child clause', 'btn primary', 'plus') : '') +
    (edit ? button(edit, row.heading_only_flag ? 'Edit document heading' : 'Edit Draft clause', target, '', 'pen') : '') +
    (canLinkEarlier ? button('link-earlier-clause', 'Link earlier clause', target, edit ? 'quiet' : '', 'link') : '');
}

function hierarchy(rows: ClauseRow[], allRows: ClauseRow[], selected: ClauseRow, pathFor, controls: string) {
  const clauseCount = rows.filter(row => !row.heading_only_flag).length;
  const matches = new Set(rows.map((row) => row.id));
  const byId = new Map(allRows.map((row) => [row.id, row]));
  const included = new Map(rows.map((row) => [row.id, row]));
  for (const row of rows) {
    const seen = new Set([row.id]);
    let parent = byId.get(row.parent_clause_id);
    while (parent && parent.instrument_id === row.instrument_id && parent.instrument_version_id === row.instrument_version_id && !seen.has(parent.id)) {
      seen.add(parent.id);
      included.set(parent.id, parent);
      parent = byId.get(parent.parent_clause_id);
    }
  }
  const instruments = new Map<string, ClauseRow[]>();
  for (const row of included.values()) {
    if (!instruments.has(row.instrument_id)) instruments.set(row.instrument_id, []);
    instruments.get(row.instrument_id).push(row);
  }
  const ordered = [...instruments.values()].sort((a, b) => String(a[0].instrument_title).localeCompare(String(b[0].instrument_title)) || a[0].instrument_id.localeCompare(b[0].instrument_id));
  const groups = ordered.map((instrumentRows) => {
    const instrument = instrumentRows[0];
    const ids = new Set(instrumentRows.map((row) => row.id));
    const byParent = new Map<string | null, ClauseRow[]>();
    for (const row of instrumentRows) {
      const candidate = byId.get(row.parent_clause_id);
      const parent = ids.has(row.parent_clause_id) && candidate?.instrument_id === row.instrument_id &&
        candidate?.instrument_version_id === row.instrument_version_id ? row.parent_clause_id : null;
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent).push(row);
    }
    for (const children of byParent.values()) children.sort((a, b) => compareSourceClauses(a, b) ||
      String(b.version_number).localeCompare(String(a.version_number), undefined, { numeric: true }) || String(a.id).localeCompare(String(b.id)));
    const renderNodes = (parentId: string | null, ancestors = new Set<string>()): string => {
      const children = byParent.get(parentId) || [];
      if (!children.length) return '';
      return `<ul class="clause-hierarchy-list">${children.filter((row) => !ancestors.has(row.id)).map((row) => {
        const next = new Set(ancestors).add(row.id);
        const node = `<a class="clause-tree-node ${row.id === selected?.id ? 'active' : ''} ${matches.has(row.id) ? '' : 'context-node'}" data-edition="${esc(row.instrument_version_id)}" data-instrument="${esc(row.instrument_id)}" href="#${esc(pathFor(row))}" ${row.id === selected?.id ? 'aria-current="true"' : ''}>${clauseTreeContent(row, !matches.has(row.id))}</a>`;
        const descendants = renderNodes(row.id, next);
        return `<li>${descendants ? `<details class="clause-branch" open><summary>${node}${icon('down')}</summary>${descendants}</details>` : node}</li>`;
      }).join('')}</ul>`;
    };
    return `<details class="clause-instrument-group" open><summary><span><strong>${esc(instrument.instrument_short_title || instrument.instrument_title)}</strong><code>${esc(instrument.instrument_code)}</code></span>${icon('down')}</summary>${renderNodes(null)}</details>`;
  });
  return `${controls}<details class="clause-hierarchy-disclosure" ${window.matchMedia('(max-width: 900px)').matches ? '' : 'open'}><summary><span><strong>Instrument &amp; clause hierarchy</strong><small>${clauseCount} matching ${clauseCount === 1 ? 'clause / para' : 'Clauses / Para'}</small></span>${icon('down')}</summary><nav class="clause-hierarchy" aria-label="Instrument and clause hierarchy">${pagedCollection(groups,{pageKey:'clause-tree',label:'instruments',summary:false,revealIndex:ordered.findIndex(group=>group[0].instrument_id===selected?.instrument_id),empty:'<p class="clause-hierarchy-empty">No clauses match this selection.</p>'})}</nav></details>`;
}

export function renderClauseWorkingView({ rows, allRows, editionId, allEditions = false, navigationControls = '', selectedId, pathFor, editAction = '', childEditor = '', sourceDocument, emptyAction = '', provenance = [], interpretationPanel = '' }: WorkingViewOptions) {
  // Record tabs stay pinned to one edition; the global workspace opts into all editions.
  if (!allEditions) rows = rows.filter((row) => row.instrument_version_id === editionId);
  const selected = rows.find((row) => row.id === selectedId) || rows[0];
  const navigation = hierarchy(rows, allRows, selected, pathFor, navigationControls);
  if (!selected) return clauseExplorerLayout(navigation, `<section class="panel clause-workspace-empty"><span>${icon('layers')}</span><h2>No clauses to display</h2><p>Adjust the search or filters, or add a clause to a Draft source edition.</p>${emptyAction}</section>`, true);
  const editionRows = allRows.filter(row => row.instrument_id === selected.instrument_id && row.instrument_version_id === selected.instrument_version_id);
  const ancestors = clauseAncestors(selected, editionRows);
  const carry=provenance.find(row=>row.target_clause_id===selected.id);
  const original=carry&&allRows.find(row=>row.id===carry.source_clause_id);
  return clauseExplorerLayout(navigation, childEditor || renderClauseDetail({ selected, parent: ancestors.at(-1), ancestors, carry, original, pathFor, editAction, sourceDocument, interpretationPanel }), true);
}

export function renderClauseDetail({ selected, parent, carry, original, pathFor, editAction, sourceDocument, ancestors = [], interpretationPanel = '' }) {
  const flags = ['mandatory', 'conditional', 'reporting', 'disclosure', 'retention'].filter((flag) => selected[flag + '_flag']);
  const headingOnly = Boolean(selected.heading_only_flag);
  const root = ancestors[0] || selected;
  const parentLabel = parent?.heading_only_flag ? parent.heading || 'Document heading' : selected.parent_code || 'Parent clause';
  const versionQuery = new URLSearchParams({ version: selected.instrument_version_id, tab: 'versions' });
  const workflowQuery = new URLSearchParams({ version: selected.instrument_version_id, tab: 'workflow' });
  const sourceApproved = selected.approval_status === 'APPROVED' && selected.version_approval_status === 'APPROVED';
  const interpretationQuery = new URLSearchParams({ tab: 'clauses', version: selected.instrument_version_id, clause: selected.id, interpretation: 'history' });
  const interpretationLink = sourceApproved && !interpretationPanel && covered(selected.regulatory_owner_unit_id, ['AUTHOR', 'REVIEWER', 'APPROVER', 'CCO'])
    ? `<a class="text-link" href="#repository/${esc(selected.instrument_id)}?${esc(interpretationQuery.toString())}">Open bank interpretation review ${icon('arrow')}</a>` : '';
  return `<div class="clause-working-content">
    <article class="panel clause-working-detail" id="working-clause-detail" aria-labelledby="working-clause-heading">
      ${ancestors.length ? `<nav class="clause-reader-path" aria-label="Clause path"><ol>
        ${ancestors.map(row => `<li><a class="text-link" href="#${esc(pathFor(row))}">${esc(row.source_clause_reference || row.heading || row.code)}</a></li>`).join('')}
        <li aria-current="location">${esc(selected.source_clause_reference || selected.heading || selected.code)}</li>
      </ol></nav>` : ''}
      <div class="clause-working-heading"><h2 id="working-clause-heading" tabindex="-1">${esc(selected.heading || 'Source clause / para')}</h2></div>
      <div class="clause-working-meta">${headingOnly ? '' : `<span>Clause code <code class="clause-reference-chip">${esc(selected.code)}</code></span>`}${clauseEditionBadges(selected)}<span class="clause-approval-label">Clause approval ${badge(selected.approval_status || 'DRAFT')}</span></div>
      ${!headingOnly && selected.legacy_codes?.length ? `<p class="clause-working-meta">Legacy references: ${selected.legacy_codes.map(esc).join(', ')}</p>` : ''}
      ${!headingOnly || selected.source_page_reference || selected.source_clause_reference
        ? clauseDocumentHierarchy({ chapter: isClauseChapter(root) ? root.heading : undefined,
          sourcePageReference: selected.source_page_reference, clauseNumber: selected.source_clause_reference }) : ''}
      ${editAction ? `<div class="clause-heading-actions actions" role="group" aria-label="Clause actions">${editAction}</div>` : ''}
      ${headingOnly ? '<p class="clause-wording-note">Document heading. Expand this branch to read its source clauses.</p>' : `<div class="clause-wording-columns">
        ${carry?`<div class="carry-provenance full">Carried forward from ${original?`<a class="text-link" href="#${esc(pathFor(original))}">${esc(original.source_clause_reference || original.heading || 'Source clause')} · Edition ${esc(versionLabel(original.version_number))}</a>`:'an earlier source clause'}. ${esc(carry.basis)}</div>`:''}
        <section class="clause-wording-panel original"><h3>Original regulatory text</h3>${preservedText('clause-working-text original-wording', selected.clause_text)}<p class="clause-wording-note">Source wording is retained as supplied by the regulator.</p></section>
        <section class="clause-wording-panel bank-interpretation"><h3>Bank’s internal interpretation</h3>
          <p class="clause-wording-note">Interpretation ${badge(selected.interpretation_status || 'PENDING')}</p>
          ${preservedText('clause-working-text', selected.internal_interpretation || 'The bank’s interpretation has yet to be recorded for this clause.')}${interpretationLink}</section>
      </div>`}
      <dl class="clause-working-facts"><div><dt>Instrument</dt><dd><a class="text-link" href="#repository/${esc(selected.instrument_id)}">${esc(selected.instrument_code)} ${icon('arrow')}</a><small>${esc(selected.instrument_short_title || selected.instrument_title)}</small></dd></div><div><dt>Clause requirements</dt><dd>${flags.length ? flags.map((flag) => `<span class="clause-control-chip">${esc(title(flag))}</span>`).join('') : 'No clause requirements marked'}</dd></div><div><dt>Parent clause</dt><dd>${parent ? `<a class="text-link" href="#${esc(pathFor(parent))}">${esc(parentLabel)}${icon('arrow')}</a>` : 'Top-level clause'}</dd></div><div><dt>Source edition approval</dt><dd>${badge(sourceEditionStatus({ approval_status: selected.version_approval_status, cancelled_draft: selected.version_cancelled_draft }))}${selected.version_is_effective_current ? '<span class="clause-current-note">Current source</span>' : ''}</dd></div></dl>
      <div class="clause-working-links">${sourceDocument ? `<button type="button" class="btn small" data-action="source-document-preview" data-id="${esc(sourceDocument.id)}" data-name="${esc(sourceDocument.name)}">${icon('file')}<span>Source document</span></button>` : ''}<a class="btn small" href="#repository/${esc(selected.instrument_id)}?${esc(versionQuery.toString())}">${icon('book')}<span>Source edition</span></a><a class="text-link" href="#repository/${esc(selected.instrument_id)}?${esc(workflowQuery.toString())}">Review workflow ${icon('arrow')}</a></div>
      ${!selected.heading_only_flag&&state.identity?.menu.some(item=>item.id==='obligations')?`<div class="clause-working-actions"><a class="btn small" href="#obligations?clause=${esc(selected.id)}">View linked obligations</a>${has('AUTHOR')&&selected.clause_status!=='DELETED'&&selected.approval_status==='APPROVED'&&selected.version_approval_status==='APPROVED'?`<a class="btn small primary" href="#obligations/new?clause=${esc(selected.id)}">Create obligation from this clause</a>`:''}</div>`:''}
    </article>
    ${interpretationPanel}
  </div>`;
}
