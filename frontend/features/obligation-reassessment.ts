import { date, esc, link, statusTag } from '../ui/components.ts';

export const clauseSupersessionFinding = 'CLAUSE_SUPERSESSION_REASSESSMENT';
export const clauseSupersessionLabel = 'Source change — reassessment required';

function sourceClause(clause) {
  const label = [clause.reference, clause.heading].filter(Boolean).join(' · ');
  return link(esc(clause.path), label, 'text-link');
}

export function renderClauseReassessments(changes = []) {
  if (!changes.length) return '';
  const items = changes.map(change => {
    if (change.restricted) return '<li>Access to the related source clauses is restricted.</li>';
    const tag = change.overdue ? statusTag('Reassessment overdue', 'red') : statusTag('Upcoming change', 'amber');
    return `<li>
      <div class="obligation-source-change-date"><strong>Effective ${date(change.effective_from)}</strong>${tag}</div>
      <dl><div><dt>Earlier clause</dt><dd>${sourceClause(change.earlier_clause)}</dd></div>
      <div><dt>Replacement clause</dt><dd>${sourceClause(change.replacement_clause)}</dd></div></dl>
    </li>`;
  }).join('');
  return `<section class="obligation-source-changes" aria-label="${clauseSupersessionLabel}">
    <h2>${clauseSupersessionLabel}</h2>
    <p>Review the replacement clause and update the obligation through a revision.</p>
    <ul>${items}</ul>
  </section>`;
}
