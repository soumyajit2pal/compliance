import { api, downloadProtected } from '../core/api.ts';
import { hasOwnGlobalRole } from '../core/access.ts';
import { dialog } from '../core/dom.ts';
import { state } from '../core/state.ts';
import { esc, options } from '../ui/components.ts';
import { clauseBranchToggle, setClauseBranchExpanded } from '../ui/clause-branch.ts';
import { close, modal } from '../ui/dialog.ts';
import { clearFormError, message, reportError } from '../ui/feedback.ts';
import { beginInteraction, loadingMarkup } from '../ui/loading.ts';
import { clauseExplorerDivider, mountClauseExplorer } from './clause-explorer.ts';

type Edition = { id: string; label: string };
type ClauseAncestor = { id: string; label: string };
type Clause = {
  id: string;
  code?: string;
  reference?: string;
  heading?: string;
  chapter?: string;
  ancestors?: ClauseAncestor[];
  source_reference?: string;
  original_text?: string;
  interpretation?: string;
};

const endpoint = '/obligation-import-template';
const maxClauses = 1000;
const maxSupportingClauses = 100;
export const workbookTitle = 'Generate Excel from approved document';
const workbookHint = 'Choose the clauses to prefill. Complete the highlighted fields in Excel, then use Upload obligations.';
const workbookRoute = '#obligations/imports?generate=1';
const selectionKey = 'portal.obligation-workbook-selection';

type WorkbookSelection = {
  userId: string;
  editionId: string;
  primaryIds: string[];
  supportingEntries: [string, string[]][];
  includeHistoricalCompliance: boolean;
  historicalClauseIds?: string[];
};

function takeWorkbookSelection(): WorkbookSelection | undefined {
  try {
    const serialized = sessionStorage.getItem(selectionKey);
    if (!serialized) return;
    sessionStorage.removeItem(selectionKey);
    const selection = JSON.parse(serialized) as WorkbookSelection;
    if (!selection || selection.userId !== state.identity?.user.id || typeof selection.editionId !== 'string' ||
        !Array.isArray(selection.primaryIds) || !Array.isArray(selection.supportingEntries)) return;
    return selection;
  } catch {
    // A fresh form is still usable if the browser blocks storage or the transfer is unreadable.
  }
}

const clauseTitle = (clause: Clause) => `${clause.reference || 'Unnumbered'} · ${clause.heading || 'Clause'}`;
const chapterTitle = (clause: Clause) => clause.chapter || 'No chapter';
const normal = (value: string) => value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase();
const matchesSearch = (clause: Clause, terms: string[]) => {
  const text = normal([clauseTitle(clause), clause.code, clause.chapter, clause.source_reference,
    ...(clause.ancestors ?? []).map(ancestor => ancestor.label)].filter(Boolean).join(' '));
  return terms.every(term => text.includes(term));
};

const comparableLabel = (label?: string) => normal((label ?? '').trim().replace(/[–—]/g, '-').replace(/\s+/g, ' '));

function clauseAncestors(clause: Clause): ClauseAncestor[] {
  const ancestors = clause.ancestors ?? [];
  const chapter = clause.chapter?.trim();
  return chapter && !ancestors.some(ancestor => comparableLabel(ancestor.label) === comparableLabel(chapter))
    ? [{id: `chapter:${chapter}`, label: chapter}, ...ancestors]
    : ancestors;
}

function distinctSourceReference(clause: Clause, ancestors: ClauseAncestor[]) {
  const represented = new Set([clause.heading, clause.reference, clauseTitle(clause), ...ancestors.map(ancestor => ancestor.label)]
    .map(comparableLabel));
  return (clause.source_reference ?? '').split('›').map(label => label.trim())
    .filter(label => label && !represented.has(comparableLabel(label))).join(' › ');
}

type ClauseBranch = ClauseAncestor & { clause?: Clause; children: Map<string, ClauseBranch> };

function renderClauseTree(listId: string, clauses: Clause[], parentIds: Set<string>, collapsed: Set<string>,
                          renderRow: (clause: Clause) => string) {
  const roots = new Map<string, ClauseBranch>();
  for (const clause of clauses) {
    const ancestors = clauseAncestors(clause);
    const hasSection = ancestors.some(ancestor => comparableLabel(ancestor.label) !== comparableLabel(clause.chapter));
    const source = !hasSection && !parentIds.has(clause.id) ? distinctSourceReference(clause, ancestors) : '';
    const path = [...ancestors, ...(source ? [{id: `source:${source}`, label: source}] : []),
      {id: clause.id, label: clauseTitle(clause)}];
    let branches = roots;
    for (const entry of path) {
      const branch = branches.get(entry.id) ?? {...entry, children: new Map<string, ClauseBranch>()};
      if (entry.id === clause.id) branch.clause = clause;
      branches.set(entry.id, branch);
      branches = branch.children;
    }
  }
  let nextChildList = 0;
  const renderBranches = (branches: Map<string, ClauseBranch>, parents: string[] = []): string => [...branches.values()].map(branch => {
    const path = [...parents, branch.id];
    const key = JSON.stringify(path);
    const childrenId = `${listId}-children-${nextChildList++}`;
    const hasChildren = branch.children.size > 0;
    const expanded = !collapsed.has(key);
    const row = branch.clause ? renderRow(branch.clause)
      : `<div class="obligation-workbook-clause-context" data-workbook-clause-context>${esc(branch.label)}</div>`;
    return `<li data-workbook-clause-branch="${esc(branch.id)}" data-workbook-branch-path="${esc(key)}">
      ${hasChildren ? `<div class="obligation-workbook-branch-heading">${row}${clauseBranchToggle({
        label: branch.label, controls: childrenId, expanded,
      })}</div><ul id="${childrenId}" role="list" class="obligation-workbook-clause-children" data-workbook-clause-children
        aria-label="${esc(branch.label)}"${parents.length >= 4 ? ' data-workbook-clause-deep' : ''}${expanded ? '' : ' hidden'}>${
        renderBranches(branch.children, path)}</ul>` : row}
    </li>`;
  }).join('');
  return renderBranches(roots);
}

function toggleClauseBranch(target: Element, collapsed: Set<string>) {
  const button = target.closest<HTMLButtonElement>('.clause-branch-toggle');
  const branch = button?.closest<HTMLElement>('[data-workbook-branch-path]');
  const children = branch?.querySelector<HTMLElement>(':scope > [data-workbook-clause-children]');
  if (!children) return false;
  const key = branch.dataset.workbookBranchPath;
  const expand = Boolean(children.hidden);
  if (expand) collapsed.delete(key);
  else collapsed.add(key);
  setClauseBranchExpanded(button, children, expand);
  return true;
}

function clauseWording(clause?: Clause) {
  if (!clause) return '<p class="muted">Choose a clause to read its wording.</p>';
  const ancestors = clauseAncestors(clause);
  const source = distinctSourceReference(clause, ancestors);
  const labels = [...ancestors.map(ancestor => ancestor.label), ...(source ? [source] : [])];
  return `<h3>${esc(clauseTitle(clause))}</h3>
    ${labels.length ? `<ol class="obligation-workbook-clause-path" role="list" aria-label="Clause hierarchy">${labels.map(label => `<li>${esc(label)}</li>`).join('')}</ol>` : ''}
    ${clause.code ? `<p class="field-hint obligation-workbook-clause-code">Clause code <code>${esc(clause.code)}</code></p>` : ''}
    <h4>Original regulatory text</h4><div class="source-wording">${esc(clause.original_text || 'Original wording unavailable.')}</div>
    <h4>Approved bank interpretation</h4><div class="source-wording">${esc(clause.interpretation || 'No approved interpretation available.')}</div>`;
}

const workbookFields = `
    <fieldset class="obligation-workbook-fields" aria-label="Workbook source">
      <div class="field">
        <label for="obligation-workbook-edition">Approved document and edition<span aria-hidden="true">*</span></label>
        <select id="obligation-workbook-edition" name="edition_id" data-choice-key="obligation-workbook-edition" required disabled><option value="">Select an edition…</option></select>
      </div>
      <div class="obligation-workbook-history">
        <label class="check-label"><input type="checkbox" name="include_historical_compliance" aria-describedby="obligation-workbook-history-hint"> Include historical compliance</label>
        <p class="field-hint" id="obligation-workbook-history-hint">Include work already completed in earlier periods when you have existing proof.</p>
      </div>
      <div data-workbook-status></div>
      <button type="button" class="btn small" data-workbook-retry hidden>Retry</button>
      <section aria-label="Primary clauses for the workbook" data-workbook-clauses hidden>
        <p class="field-hint">Select a primary clause for each obligation row, then add supporting clauses where needed.</p>
        <div class="supporting-clause-tools obligation-workbook-filters">
          <div class="field" data-workbook-chapter-field hidden><label for="obligation-workbook-chapter">Chapter</label>
            <select id="obligation-workbook-chapter"></select></div>
          <div class="field"><label for="obligation-workbook-clause-search">Search approved clauses</label>
            <input type="search" id="obligation-workbook-clause-search" placeholder="Clause code, number, heading or section"></div>
        </div>
        <div class="obligation-workbook-selection">
          <button type="button" class="btn small" data-workbook-select-visible>Select shown clauses</button>
          <button type="button" class="btn small" data-workbook-clear>Clear selection</button>
          <button type="button" class="btn small" data-workbook-show-linked aria-controls="obligation-workbook-primary-results" aria-expanded="false" hidden>Show linked supporting clauses</button>
          <p role="status" data-clause-selection-count></p>
        </div>
        <section class="obligation-workbook-history-selection" aria-label="Earlier work options" data-workbook-history-selection hidden>
          <p role="status" data-workbook-history-empty>Select the clauses you want to include in Excel first.</p>
          <p role="status" aria-atomic="true" data-workbook-history-count hidden></p>
          <p class="field-hint" data-workbook-history-selection-hint hidden>Choose <strong>Add earlier work</strong> beside a clause if you have proof for completed periods.</p>
          <details data-workbook-history-bulk hidden>
            <summary>Select several at once</summary>
            <div class="obligation-workbook-history-tools">
              <div class="obligation-workbook-history-actions">
                <button type="button" class="btn small" data-workbook-history-all>Select all for history</button>
                <button type="button" class="btn small" data-workbook-history-shown>Select shown for history</button>
                <button type="button" class="btn small" data-workbook-history-clear>Clear history selection</button>
              </div>
              <details data-workbook-history-paste>
                <summary>Paste clause codes</summary>
                <div class="field">
                  <label for="obligation-workbook-history-codes">Clause codes</label>
                  <textarea id="obligation-workbook-history-codes" rows="3" spellcheck="false" aria-describedby="obligation-workbook-history-codes-hint"></textarea>
                  <p class="field-hint" id="obligation-workbook-history-codes-hint">If you already have a list of codes, paste it here. Use the codes from the clause preview or copy a column from Excel.</p>
                </div>
                <button type="button" class="btn small" data-workbook-history-add>Add matching codes</button>
                <p role="status" aria-atomic="true" data-workbook-history-paste-result></p>
                <div data-workbook-history-unmatched hidden>
                  <h4 id="obligation-workbook-history-unmatched-heading">Unmatched codes</h4>
                  <ul tabindex="0" aria-labelledby="obligation-workbook-history-unmatched-heading" data-workbook-history-unmatched-list></ul>
                </div>
              </details>
            </div>
          </details>
        </section>
        <div class="supporting-clause-explorer" data-workbook-split>
          <ul class="supporting-clause-results" id="obligation-workbook-primary-results" role="list" aria-label="Approved primary clauses" data-clause-results></ul>
          ${clauseExplorerDivider('obligation-workbook-primary-results')}
          <section class="supporting-clause-preview" aria-label="Clause preview" id="obligation-workbook-clause-preview" tabindex="0"></section>
        </div>
      </section>
      <section id="obligation-workbook-supporting" aria-labelledby="obligation-workbook-supporting-heading" data-workbook-supporting hidden>
        <div class="obligation-workbook-supporting-heading">
          <div>
            <h3 id="obligation-workbook-supporting-heading">Supporting clauses</h3>
            <p class="field-hint"><strong>Primary clause</strong> <span data-workbook-supporting-primary></span></p>
          </div>
          <button type="button" class="btn small" data-workbook-done-supporting>Done</button>
        </div>
        <div class="supporting-clause-tools obligation-workbook-filters">
          <div class="field"><label for="obligation-workbook-supporting-search">Search supporting clauses</label>
            <input type="search" id="obligation-workbook-supporting-search" placeholder="Clause number, heading or section"></div>
          <p role="status" data-workbook-supporting-count></p>
        </div>
        <div class="supporting-clause-explorer" data-workbook-split>
          <ul class="supporting-clause-results" id="obligation-workbook-supporting-results" role="list" aria-label="Approved supporting clauses" data-workbook-supporting-results></ul>
          ${clauseExplorerDivider('obligation-workbook-supporting-results')}
          <section class="supporting-clause-preview" aria-label="Supporting clause preview" id="obligation-workbook-supporting-preview" tabindex="0"></section>
        </div>
      </section>
      <section class="domain-guidance pending obligation-workbook-overlaps" aria-labelledby="obligation-workbook-overlap-heading" data-workbook-review-overlaps hidden>
        <h3 id="obligation-workbook-overlap-heading">Review overlapping clauses</h3>
        <p>Keep both roles only if the clause has a separate requirement to track.</p>
        <ul data-workbook-overlap-items></ul>
        <label class="obligation-workbook-acknowledgement"><input type="checkbox" data-workbook-acknowledge-overlap> Keep these clauses in both roles</label>
        <p role="status" data-workbook-overlap-required hidden>Confirm the listed overlaps before generating Excel.</p>
      </section>
    </fieldset>`;

export function obligationWorkbookPage() {
  return `<section class="obligation-workbook-page" aria-labelledby="obligation-workbook-page-title">
    <header class="obligation-workbook-page-header">
      <a class="back-link" href="#obligations/imports">← Back to obligation imports</a>
      <h1 id="obligation-workbook-page-title">${workbookTitle}</h1>
      <p>${workbookHint}</p>
    </header>
    <form id="obligation-workbook-generator" class="obligation-workbook-page-form">
      <div class="obligation-workbook-page-body">
        <p class="inline-error" data-dialog-feedback="error" role="alert" aria-atomic="true" tabindex="-1"></p>
        ${workbookFields}
      </div>
      <div class="obligation-workbook-page-actions"><button type="submit" class="btn primary" disabled>Generate Excel</button></div>
    </form>
  </section>`;
}

export function mountObligationWorkbookPage() {
  const form = document.querySelector<HTMLFormElement>('.obligation-workbook-page #obligation-workbook-generator');
  if (!form || !hasOwnGlobalRole('AUTHOR')) return;
  return bindObligationWorkbook(form, { selection: takeWorkbookSelection() }).cleanup;
}

export async function openObligationWorkbook(trigger: HTMLElement) {
  if (!hasOwnGlobalRole('AUTHOR')) throw new Error('A global Author role is required to generate this workbook.');
  modal(workbookTitle, workbookFields, 'obligation-workbook-generator', 'Generate Excel', workbookHint, trigger, {
    className: 'obligation-workbook-dialog', fullscreen: true,
    headerActions: '<button type="button" class="btn small" data-workbook-new-tab>Open in new tab</button>',
  });
  const form = dialog.querySelector<HTMLFormElement>('#obligation-workbook-generator');
  await bindObligationWorkbook(form, { modalElement: dialog }).ready;
}

function bindObligationWorkbook(form: HTMLFormElement, { modalElement, selection }: {
  modalElement?: HTMLDialogElement;
  selection?: WorkbookSelection;
}) {
  const identity = state.identity;
  const hash = location.hash;
  const lifetime = new AbortController();
  const listeners = { signal: lifetime.signal };
  for (const layout of form.querySelectorAll<HTMLElement>('[data-workbook-split]')) {
    lifetime.signal.addEventListener('abort', mountClauseExplorer(layout), { once: true });
  }
  const fields = form.querySelector<HTMLFieldSetElement>('fieldset');
  const edition = form.querySelector<HTMLSelectElement>('#obligation-workbook-edition');
  const includeHistoricalCompliance = form.querySelector<HTMLInputElement>('[name=include_historical_compliance]');
  includeHistoricalCompliance.checked = selection?.includeHistoricalCompliance === true;
  const chapter = form.querySelector<HTMLSelectElement>('#obligation-workbook-chapter');
  const search = form.querySelector<HTMLInputElement>('#obligation-workbook-clause-search');
  const status = form.querySelector<HTMLElement>('[data-workbook-status]');
  const retry = form.querySelector<HTMLButtonElement>('[data-workbook-retry]');
  const explorer = form.querySelector<HTMLElement>('[data-workbook-clauses]');
  const historyPanel = form.querySelector<HTMLElement>('[data-workbook-history-selection]');
  const historyEmpty = form.querySelector<HTMLElement>('[data-workbook-history-empty]');
  const historyCount = form.querySelector<HTMLElement>('[data-workbook-history-count]');
  const historyHint = form.querySelector<HTMLElement>('[data-workbook-history-selection-hint]');
  const historyBulk = form.querySelector<HTMLDetailsElement>('[data-workbook-history-bulk]');
  const historyAll = form.querySelector<HTMLButtonElement>('[data-workbook-history-all]');
  const historyShown = form.querySelector<HTMLButtonElement>('[data-workbook-history-shown]');
  const historyClear = form.querySelector<HTMLButtonElement>('[data-workbook-history-clear]');
  const historyCodes = form.querySelector<HTMLTextAreaElement>('#obligation-workbook-history-codes');
  const historyAdd = form.querySelector<HTMLButtonElement>('[data-workbook-history-add]');
  const historyPasteResult = form.querySelector<HTMLElement>('[data-workbook-history-paste-result]');
  const historyUnmatched = form.querySelector<HTMLElement>('[data-workbook-history-unmatched]');
  const historyUnmatchedList = form.querySelector<HTMLElement>('[data-workbook-history-unmatched-list]');
  const count = form.querySelector<HTMLElement>('[data-clause-selection-count]');
  const results = form.querySelector<HTMLElement>('[data-clause-results]');
  const preview = form.querySelector<HTMLElement>('#obligation-workbook-clause-preview');
  const submit = form.querySelector<HTMLButtonElement>('button[type=submit]');
  const selectVisible = form.querySelector<HTMLButtonElement>('[data-workbook-select-visible]');
  const clear = form.querySelector<HTMLButtonElement>('[data-workbook-clear]');
  const linkedToggle = form.querySelector<HTMLButtonElement>('[data-workbook-show-linked]');
  const overlapReview = form.querySelector<HTMLElement>('[data-workbook-review-overlaps]');
  const overlapItems = form.querySelector<HTMLElement>('[data-workbook-overlap-items]');
  const overlapRequired = form.querySelector<HTMLElement>('[data-workbook-overlap-required]');
  const acknowledge = form.querySelector<HTMLInputElement>('[data-workbook-acknowledge-overlap]');
  const supportPanel = form.querySelector<HTMLElement>('[data-workbook-supporting]');
  const supportPrimary = form.querySelector<HTMLElement>('[data-workbook-supporting-primary]');
  const supportSearch = form.querySelector<HTMLInputElement>('#obligation-workbook-supporting-search');
  const supportResults = form.querySelector<HTMLElement>('[data-workbook-supporting-results]');
  const supportPreview = form.querySelector<HTMLElement>('#obligation-workbook-supporting-preview');
  const supportCount = form.querySelector<HTMLElement>('[data-workbook-supporting-count]');
  const doneSupporting = form.querySelector<HTMLButtonElement>('[data-workbook-done-supporting]');

  const selected = new Set<string>();
  const historicalClauseIds = new Set<string>();
  const supportingByPrimary = new Map<string, Set<string>>();
  const parentsBySupporting = new Map<string, string[]>();
  const clausesById = new Map<string, Clause>();
  const clauseParentIds = new Set<string>();
  const collapsedPrimary = new Set<string>();
  const collapsedSupporting = new Set<string>();
  let clauses: Clause[] = [];
  let showLinked = false;
  let previewId: string;
  let supportingPrimaryId: string;
  let supportPreviewId: string;
  let clauseRequest = 0;
  let retryLoad: () => Promise<void>;
  let downloading = false;

  const active = () => !lifetime.signal.aborted && form.isConnected && (!modalElement || modalElement.open) &&
    identity === state.identity && location.hash === hash;
  const cleanup = () => lifetime.abort();
  const leave = () => {
    if (form.isConnected && modalElement?.open) close();
    cleanup();
  };
  window.addEventListener('hashchange', leave, listeners);
  window.addEventListener('pagehide', event => { if (!event.persisted) cleanup(); }, listeners);
  window.addEventListener('portal:session-expired', cleanup, { ...listeners, once: true });
  modalElement?.addEventListener('close', cleanup, { ...listeners, once: true });

  const supportingEntries = (): [string, string[]][] => [...supportingByPrimary]
    .filter(([id, supports]) => selected.has(id) && supports.size)
    .map(([id, supports]) => [id, [...supports]]);

  if (modalElement) {
    modalElement.querySelector('[data-workbook-new-tab]').addEventListener('click', () => {
      if (!active()) return;
      clearFormError(form);
      let tab: Window | null = null;
      try {
        tab = window.open('about:blank', '_blank');
        if (!tab) throw new Error('The browser blocked the new tab.');
        // Add the draft to the new tab only. Release the opener before loading the app.
        tab.opener = null;
        if (edition.value || includeHistoricalCompliance.checked) {
          const draft: WorkbookSelection = {
            userId: identity.user.id, editionId: edition.value, primaryIds: [...selected], supportingEntries: supportingEntries(),
            includeHistoricalCompliance: includeHistoricalCompliance.checked, historicalClauseIds: [...historicalClauseIds],
          };
          tab.sessionStorage.setItem(selectionKey, JSON.stringify(draft));
        }
        tab.location.replace(new URL(workbookRoute, window.location.href).href);
      } catch {
        tab?.close();
        reportError('The workbook could not open in a new tab. Allow pop-ups for this site or use Full screen.', form);
      }
    }, listeners);
  }

  const describe = (value: string) => {
    status.innerHTML = value ? `<p class="field-hint" role="status">${esc(value)}</p>` : '';
    retry.hidden = true;
  };
  const loading = (label: string) => {
    status.innerHTML = loadingMarkup(label);
    retry.hidden = true;
  };
  const failed = (error: unknown, load: () => Promise<void>) => {
    describe('');
    retryLoad = load;
    retry.hidden = false;
    reportError(error, form);
  };

  const refreshReview = () => {
    parentsBySupporting.clear();
    for (const [primary, supports] of supportingByPrimary) {
      for (const id of supports) {
        if (!parentsBySupporting.has(id)) parentsBySupporting.set(id, []);
        parentsBySupporting.get(id).push(primary);
      }
    }
    if (!parentsBySupporting.size) showLinked = false;
    overlapItems.innerHTML = [...selected].filter(id => parentsBySupporting.has(id)).map(id => {
      const title = clauseTitle(clausesById.get(id));
      const parents = parentsBySupporting.get(id).map(primary => clauseTitle(clausesById.get(primary)));
      return `<li><div><strong>${esc(title)}</strong><p>Supports ${esc(parents.join(' / '))}</p></div>
        <button type="button" class="btn small" data-workbook-remove-separate="${esc(id)}" aria-label="${esc('Remove separate obligation for ' + title)}">Remove separate obligation</button></li>`;
    }).join('');
    overlapReview.hidden = !overlapItems.childElementCount;
    acknowledge.checked = false;
    overlapRequired.hidden = true;
  };
  const showPreview = () => {
    results.querySelectorAll<HTMLButtonElement>('[data-workbook-preview]').forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.workbookPreview === previewId));
    });
    preview.innerHTML = clauseWording(clausesById.get(previewId));
  };
  const visiblePrimaryChoices = () => [...results.querySelectorAll<HTMLInputElement>('[data-workbook-primary-choice]')]
    .filter(choice => !choice.closest('[data-workbook-clause-children][hidden]'));
  const shownHistoryChoices = () => [...results.querySelectorAll<HTMLInputElement>('[data-workbook-historical-choice]')]
    .filter(choice => !choice.closest('[data-workbook-clause-children][hidden]'));
  const refreshBulkSelection = () => {
    selectVisible.disabled = selected.size >= maxClauses || !visiblePrimaryChoices().some(choice => !choice.checked);
    historyShown.disabled = !shownHistoryChoices().length;
  };
  const refreshHistory = () => {
    historyPanel.hidden = !includeHistoricalCompliance.checked;
    for (const choice of results.querySelectorAll<HTMLInputElement>('[data-workbook-historical-choice]')) {
      choice.checked = historicalClauseIds.has(choice.value);
    }
    const hasSelection = selected.size > 0;
    historyEmpty.hidden = hasSelection;
    historyCount.hidden = !hasSelection;
    historyHint.hidden = !hasSelection;
    historyBulk.hidden = selected.size < 2;
    historyCount.textContent = `${historicalClauseIds.size} of ${selected.size} selected for earlier work`;
    if (historyPanel.hidden || historyBulk.hidden) historyBulk.open = false;
    historyClear.disabled = !historicalClauseIds.size;
    historyAdd.disabled = !historyCodes.value.trim();
  };
  const resetPasteResult = () => {
    historyPasteResult.textContent = '';
    historyUnmatchedList.replaceChildren();
    historyUnmatched.hidden = true;
  };
  const showResults = () => {
    const terms = normal(search.value.trim()).split(/\s+/);
    const filtered = clauses.filter(clause => (!chapter.value || chapterTitle(clause) === chapter.value) && matchesSearch(clause, terms));
    const matches = filtered.filter(clause => showLinked || !parentsBySupporting.has(clause.id));
    if (!matches.some(clause => clause.id === previewId)) previewId = matches[0]?.id;
    const full = selected.size >= maxClauses;
    results.innerHTML = renderClauseTree(results.id, matches, clauseParentIds, collapsedPrimary, clause => {
      const id = esc(clause.id);
      const title = clauseTitle(clause);
      const linked = parentsBySupporting.has(clause.id);
      const chosen = selected.has(clause.id);
      const quantity = supportingByPrimary.get(clause.id)?.size || 0;
      return `<div class="obligation-workbook-clause-row" data-workbook-clause-row="${id}"${chosen ? ' data-workbook-primary-selected' : ''}${linked ? ' data-workbook-linked-clause' : ''}>
        ${linked ? '' : `<input type="checkbox" data-workbook-primary-choice value="${id}" aria-label="${esc('Select ' + title)}" ${chosen ? 'checked' : full ? 'disabled' : ''}>`}
        <button type="button" data-workbook-preview="${id}" aria-controls="obligation-workbook-clause-preview">
          <strong>${esc(title)}</strong>
          ${linked ? '<small>Already linked as supporting</small>' : ''}
        </button>
        ${linked || chosen ? `<div class="obligation-workbook-row-actions">
          ${linked && !chosen ? `<button type="button" class="btn small" data-workbook-add-separate="${id}" aria-label="${esc('Add as separate obligation for ' + title)}" ${full ? 'disabled' : ''}>Add as separate obligation</button>` : ''}
          ${linked && chosen ? `<button type="button" class="btn small" data-workbook-remove-linked-primary="${id}" aria-label="${esc('Remove separate obligation for ' + title)}">Remove separate obligation</button>` : ''}
          ${chosen ? `<button type="button" class="btn small" data-workbook-edit-supporting="${id}" aria-controls="obligation-workbook-supporting" aria-label="${esc(`${quantity ? 'Edit' : 'Add'} supporting clauses for ${title}`)}">${quantity ? `Supporting clauses (${quantity})` : 'Add supporting clauses'}</button>` : ''}
          ${chosen && includeHistoricalCompliance.checked ? `<label class="obligation-workbook-history-choice">
            <input type="checkbox" data-workbook-historical-choice="${id}" value="${id}" aria-label="${esc('Add earlier work for ' + title)}">
            Add earlier work</label>` : ''}
        </div>` : ''}
      </div>`;
    }) || `<li class="muted obligation-workbook-clause-empty">${filtered.length ? 'Matching clauses are already linked as supporting.' : 'No approved clauses match these filters.'}</li>`;
    showPreview();
    count.textContent = `${selected.size} selected${full ? ' · Selection limit reached' : ''}`;
    submit.disabled = !selected.size;
    clear.disabled = !selected.size;
    refreshHistory();
    refreshBulkSelection();
    linkedToggle.hidden = !parentsBySupporting.size;
    linkedToggle.textContent = `${showLinked ? 'Hide' : 'Show'} linked supporting clauses (${parentsBySupporting.size})`;
    linkedToggle.setAttribute('aria-expanded', String(showLinked));
  };
  const showSupportingCount = () => {
    const supports = supportingByPrimary.get(supportingPrimaryId);
    if (!supports) return;
    const full = supports.size >= maxSupportingClauses;
    supportCount.textContent = `${supports.size} selected${full ? ' · Selection limit reached' : ''}`;
    supportResults.querySelectorAll<HTMLInputElement>('[data-workbook-supporting-choice]').forEach(checkbox => {
      checkbox.checked = supports.has(checkbox.value);
      checkbox.disabled = full && !checkbox.checked;
    });
  };
  const showSupportingPreview = () => {
    supportResults.querySelectorAll<HTMLButtonElement>('[data-workbook-supporting-preview]').forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.workbookSupportingPreview === supportPreviewId));
    });
    supportPreview.innerHTML = clauseWording(clausesById.get(supportPreviewId));
  };
  const showSupportingResults = () => {
    const terms = normal(supportSearch.value.trim()).split(/\s+/);
    const matching = clauses.filter(clause => clause.id !== supportingPrimaryId && matchesSearch(clause, terms));
    if (!matching.some(clause => clause.id === supportPreviewId)) supportPreviewId = matching[0]?.id;
    supportResults.innerHTML = renderClauseTree('obligation-workbook-supporting-results', matching, clauseParentIds, collapsedSupporting, clause => `<div class="obligation-workbook-clause-row" data-workbook-clause-row="${esc(clause.id)}">
      <input type="checkbox" value="${esc(clause.id)}" data-workbook-supporting-choice aria-label="${esc('Select supporting clause ' + clauseTitle(clause))}">
      <button type="button" data-workbook-supporting-preview="${esc(clause.id)}" aria-controls="obligation-workbook-supporting-preview">
        <strong>${esc(clauseTitle(clause))}</strong>
      </button>
    </div>`) || `<li class="muted obligation-workbook-clause-empty">${clauses.length > 1 ? 'No supporting clauses match this search.' : 'No other approved clauses are available in this edition.'}</li>`;
    showSupportingPreview();
    showSupportingCount();
  };
  const openSupporting = (button: HTMLButtonElement) => {
    supportingPrimaryId = button.dataset.workbookEditSupporting;
    if (!selected.has(supportingPrimaryId)) return;
    if (!supportingByPrimary.has(supportingPrimaryId)) supportingByPrimary.set(supportingPrimaryId, new Set());
    supportPrimary.textContent = clauseTitle(clausesById.get(supportingPrimaryId));
    supportSearch.value = '';
    supportPreviewId = supportingByPrimary.get(supportingPrimaryId).values().next().value;
    explorer.hidden = true;
    supportPanel.hidden = false;
    showSupportingResults();
    supportSearch.focus();
  };
  const restoreSelection = () => {
    if (!selection) return false;
    const draft = selection;
    selection = undefined;
    for (const id of draft.primaryIds.slice(0, maxClauses)) if (clausesById.has(id)) selected.add(id);
    let changed = selected.size !== draft.primaryIds.length;
    if (Array.isArray(draft.historicalClauseIds)) {
      for (const id of draft.historicalClauseIds.slice(0, maxClauses)) if (selected.has(id)) historicalClauseIds.add(id);
      changed ||= historicalClauseIds.size !== draft.historicalClauseIds.length;
    }
    for (const entry of draft.supportingEntries.slice(0, maxClauses)) {
      if (!Array.isArray(entry) || !selected.has(entry[0]) || !Array.isArray(entry[1])) {
        changed = true;
        continue;
      }
      const [primary, ids] = entry;
      const supports = new Set(ids.slice(0, maxSupportingClauses).filter(id => id !== primary && clausesById.has(id)));
      if (supports.size) supportingByPrimary.set(primary, supports);
      changed ||= supports.size !== ids.length;
    }
    refreshReview();
    return changed;
  };
  const loadClauses = async () => {
    const editionId = edition.value;
    if (selection?.editionId !== editionId) selection = undefined;
    const request = ++clauseRequest;
    selected.clear();
    historicalClauseIds.clear();
    historyCodes.value = '';
    resetPasteResult();
    supportingByPrimary.clear();
    refreshReview();
    clausesById.clear();
    clauseParentIds.clear();
    collapsedPrimary.clear();
    collapsedSupporting.clear();
    clauses = [];
    previewId = undefined;
    explorer.hidden = true;
    supportPanel.hidden = true;
    submit.disabled = true;
    clearFormError(form);
    if (!editionId) return describe('Choose a source edition to browse its clauses.');
    loading('Loading approved clauses…');
    try {
      const records = await api<Clause[]>(`${endpoint}/editions/${encodeURIComponent(editionId)}/clauses`, 'GET', undefined, listeners);
      if (!active() || request !== clauseRequest) return;
      clauses = records;
      for (const clause of clauses) {
        clausesById.set(clause.id, clause);
        for (const ancestor of clause.ancestors ?? []) clauseParentIds.add(ancestor.id);
      }
      if (!clauses.length) return describe('This edition has no approved clauses available for obligation import.');
      const chapters = [...new Set(clauses.map(chapterTitle))];
      chapter.innerHTML = options(chapters.map(label => ({id: label, name: label})), '', 'name', 'All chapters');
      chapter.value = '';
      chapter.closest<HTMLElement>('[data-workbook-chapter-field]').hidden = !clauses.some(clause => clause.chapter);
      search.value = '';
      describe(restoreSelection() ? 'Some copied clauses are no longer available. Review the remaining selection before generating.' : '');
      explorer.hidden = false;
      showResults();
    } catch (error) {
      if (active() && request === clauseRequest) failed(error, loadClauses);
    }
  };
  const loadEditions = async () => {
    clearFormError(form);
    loading('Loading approved document editions…');
    try {
      const editions = await api<Edition[]>(`${endpoint}/editions`, 'GET', undefined, listeners);
      if (!active()) return;
      edition.innerHTML = options(editions, '', 'label', 'Select an edition…');
      edition.disabled = !editions.length;
      if (selection && editions.some(item => item.id === selection.editionId)) {
        edition.value = selection.editionId;
        return loadClauses();
      }
      if (selection) {
        selection = undefined;
        return describe('The copied source edition is no longer available. Choose an approved edition to continue.');
      }
      describe(editions.length ? 'Choose a source edition to browse its clauses.' : 'No approved document editions are available for obligation import.');
    } catch (error) {
      if (active()) failed(error, loadEditions);
    }
  };

  edition.addEventListener('change', loadClauses, listeners);
  const revealPrimaryMatches = () => { collapsedPrimary.clear(); showResults(); };
  chapter.addEventListener('change', revealPrimaryMatches, listeners);
  search.addEventListener('input', revealPrimaryMatches, listeners);
  search.addEventListener('keydown', event => { if (event.key === 'Enter') event.preventDefault(); }, listeners);
  retry.addEventListener('click', () => { void retryLoad?.(); }, listeners);
  linkedToggle.addEventListener('click', () => { showLinked = !showLinked; showResults(); }, listeners);
  includeHistoricalCompliance.addEventListener('change', showResults, listeners);
  historyAll.addEventListener('click', () => {
    for (const id of selected) historicalClauseIds.add(id);
    refreshHistory();
  }, listeners);
  historyShown.addEventListener('click', () => {
    for (const choice of shownHistoryChoices()) historicalClauseIds.add(choice.value);
    refreshHistory();
  }, listeners);
  historyClear.addEventListener('click', () => {
    historicalClauseIds.clear();
    resetPasteResult();
    refreshHistory();
    historyAll.focus();
  }, listeners);
  historyCodes.addEventListener('input', () => {
    resetPasteResult();
    historyAdd.disabled = !historyCodes.value.trim();
  }, listeners);
  historyAdd.addEventListener('click', () => {
    const clausesByCode = new Map<string, Clause | null>();
    for (const clause of clauses) {
      if (!clause.code) continue;
      const key = clause.code.toUpperCase();
      clausesByCode.set(key, clausesByCode.has(key) ? null : clause);
    }
    const pastedCodes = new Map<string, string>();
    for (const entry of historyCodes.value.split(/[\r\n\t,;]+/)) {
      const code = entry.trim();
      if (code && !pastedCodes.has(code.toUpperCase())) pastedCodes.set(code.toUpperCase(), code);
    }
    resetPasteResult();
    let matched = 0;
    for (const [key, code] of pastedCodes) {
      const clause = clausesByCode.get(key);
      if (clause && selected.has(clause.id)) {
        historicalClauseIds.add(clause.id);
        matched++;
        continue;
      }
      const item = document.createElement('li');
      const label = document.createElement('code');
      label.textContent = code;
      const reason = clause === null ? 'More than one clause matches this code. Use Add earlier work on the intended clause.'
        : clause ? 'Select this clause as a primary clause first.' : 'No approved clause in this edition has this code.';
      item.append(label, ' · ', reason);
      historyUnmatchedList.append(item);
    }
    const unmatched = pastedCodes.size - matched;
    historyUnmatched.hidden = !unmatched;
    historyPasteResult.textContent = pastedCodes.size ? `${matched} matched · ${unmatched} unmatched` : 'Enter at least one clause code.';
    refreshHistory();
  }, listeners);
  const removePrimary = (id: string) => {
    selected.delete(id);
    historicalClauseIds.delete(id);
    supportingByPrimary.delete(id);
    if (!supportPanel.hidden && id === supportingPrimaryId) {
      supportPanel.hidden = true;
      explorer.hidden = false;
      supportingPrimaryId = undefined;
    }
    refreshReview();
    showResults();
  };
  overlapItems.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-workbook-remove-separate]');
    if (!button) return;
    removePrimary(button.dataset.workbookRemoveSeparate);
    const next = overlapItems.querySelector<HTMLButtonElement>('[data-workbook-remove-separate]');
    if (next) next.focus();
    else if (!supportPanel.hidden) supportSearch.focus();
    else (linkedToggle.hidden ? search : linkedToggle).focus();
  }, listeners);
  acknowledge.addEventListener('change', () => { overlapRequired.hidden = true; }, listeners);
  selectVisible.addEventListener('click', () => {
    for (const choice of visiblePrimaryChoices()) {
      if (selected.size >= maxClauses) break;
      selected.add(choice.value);
    }
    refreshReview();
    showResults();
    if (selectVisible.disabled) clear.focus();
  }, listeners);
  clear.addEventListener('click', () => {
    selected.clear();
    historicalClauseIds.clear();
    resetPasteResult();
    supportingByPrimary.clear();
    refreshReview();
    showResults();
    search.focus();
  }, listeners);
  results.addEventListener('change', event => {
    const checkbox = event.target as HTMLInputElement;
    if (checkbox.matches('[data-workbook-historical-choice]')) {
      if (checkbox.checked) historicalClauseIds.add(checkbox.value);
      else historicalClauseIds.delete(checkbox.value);
      return refreshHistory();
    }
    if (!checkbox.matches('[data-workbook-primary-choice]')) return;
    if (checkbox.checked && selected.size < maxClauses) {
      selected.add(checkbox.value);
      refreshReview();
      showResults();
    } else {
      removePrimary(checkbox.value);
    }
    results.querySelector<HTMLElement>(`[data-workbook-primary-choice][value="${CSS.escape(checkbox.value)}"]`)?.focus({ preventScroll: true });
  }, listeners);
  results.addEventListener('click', event => {
    const target = event.target as HTMLElement;
    if (toggleClauseBranch(target, collapsedPrimary)) return refreshBulkSelection();
    const add = target.closest<HTMLButtonElement>('[data-workbook-add-separate]');
    if (add && selected.size < maxClauses) {
      const id = add.dataset.workbookAddSeparate;
      selected.add(id);
      refreshReview();
      showResults();
      results.querySelector<HTMLButtonElement>(`[data-workbook-edit-supporting="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
      return;
    }
    const remove = target.closest<HTMLButtonElement>('[data-workbook-remove-linked-primary]');
    if (remove) {
      const id = remove.dataset.workbookRemoveLinkedPrimary;
      removePrimary(id);
      const next = results.querySelector<HTMLButtonElement>(`[data-workbook-add-separate="${CSS.escape(id)}"]`);
      (next || search).focus({ preventScroll: true });
      return;
    }
    const edit = target.closest<HTMLButtonElement>('[data-workbook-edit-supporting]');
    if (edit) return openSupporting(edit);
    const button = target.closest<HTMLButtonElement>('[data-workbook-preview]');
    if (!button) return;
    previewId = button.dataset.workbookPreview;
    showPreview();
    if (window.matchMedia('(max-width: 680px)').matches) preview.scrollIntoView({block: 'nearest'});
  }, listeners);
  supportSearch.addEventListener('input', () => { collapsedSupporting.clear(); showSupportingResults(); }, listeners);
  supportSearch.addEventListener('keydown', event => { if (event.key === 'Enter') event.preventDefault(); }, listeners);
  supportResults.addEventListener('click', event => {
    const target = event.target as HTMLElement;
    if (toggleClauseBranch(target, collapsedSupporting)) return;
    const button = target.closest<HTMLButtonElement>('[data-workbook-supporting-preview]');
    if (!button) return;
    supportPreviewId = button.dataset.workbookSupportingPreview;
    showSupportingPreview();
    if (window.matchMedia('(max-width: 680px)').matches) supportPreview.scrollIntoView({block: 'nearest'});
  }, listeners);
  supportResults.addEventListener('change', event => {
    const checkbox = event.target as HTMLInputElement;
    const supports = supportingByPrimary.get(supportingPrimaryId);
    if (!supports) return;
    if (checkbox.checked && supports.size < maxSupportingClauses) supports.add(checkbox.value);
    else supports.delete(checkbox.value);
    showSupportingCount();
    refreshReview();
  }, listeners);
  doneSupporting.addEventListener('click', () => {
    supportPanel.hidden = true;
    explorer.hidden = false;
    showResults();
    const edit = results.querySelector<HTMLButtonElement>(`[data-workbook-edit-supporting="${CSS.escape(supportingPrimaryId)}"]`);
    (edit || search).focus();
  }, listeners);

  submit.disabled = true;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!active() || !selected.size || !edition.value || downloading) return;
    clearFormError(form);
    if (!overlapReview.hidden && !acknowledge.checked) {
      overlapRequired.hidden = false;
      acknowledge.focus();
      return;
    }
    const supportEntries = supportingEntries();
    const body = {edition_id: edition.value, clause_ids: [...selected],
      ...(supportEntries.length ? {supporting_clause_ids_by_primary: Object.fromEntries(supportEntries)} : {}),
      ...(includeHistoricalCompliance.checked ? {
        include_historical_compliance: true,
        historical_clause_ids: [...historicalClauseIds],
      } : {}),
    };
    downloading = true;
    const finish = beginInteraction(submit, 'Generating Excel…');
    fields.disabled = true;
    try {
      await downloadProtected(`/api${endpoint}/generate`, {
        body, signal: lifetime.signal, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      if (!active()) return;
      if (modalElement) close();
      message('Excel downloaded. Complete the highlighted fields, then upload the workbook.', 'success');
    } catch (error) {
      if (active()) reportError(error, form);
    } finally {
      downloading = false;
      fields.disabled = false;
      finish();
    }
  }, listeners);
  return { cleanup, ready: loadEditions() };
}
