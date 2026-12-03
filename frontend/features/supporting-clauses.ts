import { badge, button, esc, versionLabel } from '../ui/components.ts';
import { orderClausesByEdition as supportingClausesInSourceOrder } from '../core/clause-order.ts';

export { supportingClausesInSourceOrder };

export type SourceClause = {
  id: string;
  code: string;
  instrument_id: string;
  instrument_version_id: string;
  sequence_number?: number;
  source_clause_reference?: string;
  heading?: string;
  instrument_title: string;
  version_number: string;
  clause_text?: string;
  internal_interpretation?: string;
  interpretation_status: string;
};

export const clauseTitle = (clause: SourceClause) =>
  [clause.source_clause_reference || clause.code, clause.heading].filter(Boolean).join(' · ');
export const sourceLabel = (clause: SourceClause) => `${clause.instrument_title} · Edition ${versionLabel(clause.version_number)}`;

export function supportingClauseIds(editor: HTMLFormElement): string[] {
  return [...editor.querySelectorAll<HTMLInputElement>('[data-obl-row=citations] [data-obl-field=clause_id]')]
    .map(control => control.value);
}

export function selectedSupportingClauses(identifiers: string[], clauses: SourceClause[]) {
  if (!identifiers.length) return '';
  const selected = new Set(identifiers);
  const ordered = supportingClausesInSourceOrder(clauses);
  const byId = new Map(ordered.map(clause => [clause.id, clause]));
  const orderedIds = [...byId.keys()].filter(id => selected.has(id));
  return [...orderedIds, ...[...selected].filter(id => !byId.has(id))].map(identifier => {
    const clause = byId.get(identifier);
    const title = clause ? clauseTitle(clause) : 'Unavailable supporting clause';
    return `<li class="supporting-clause-selection" data-obl-row="citations">
      <input type="hidden" name="citations.clause_id" data-obl-field="clause_id" value="${esc(identifier)}">
      <div><strong>${esc(title)}</strong>
        ${clause ? `<small>${esc(sourceLabel(clause))}</small>${clause.interpretation_status === 'APPROVED' ? '' : badge('INTERPRETATION_PENDING')}` : ''}
      </div>
      ${button('obl-remove-supporting-clause', 'Remove', `aria-label="${esc('Remove ' + title)}"`, 'small')}
    </li>`;
  }).join('');
}
