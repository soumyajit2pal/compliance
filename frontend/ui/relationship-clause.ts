import { esc, versionLabel } from './components.ts';

export type RelationshipClause = {
  id: string;
  heading?: string;
  heading_only_flag?: boolean | number;
  clause_text?: string;
  wording_excerpt?: string;
  source_clause_reference?: string;
  source_page_reference?: string;
  instrument_short_title?: string;
  instrument_title?: string;
  instrument_code?: string;
  official_reference_number?: string;
  version_number?: string;
  code?: string;
  legacy_codes?: string[];
};

export function relationshipClauseOption(row: RelationshipClause) {
  const wording = row.wording_excerpt || row.clause_text?.replace(/\s+/g, ' ').trim() || '';
  const excerpt = wording.length > 96 ? wording.slice(0, 95).trimEnd() + '…' : wording;
  const reference = row.source_clause_reference?.trim() || 'Unnumbered';
  const caption = [reference, row.heading?.trim() || excerpt].filter(Boolean).join(' · ');
  const document = row.instrument_short_title?.trim() || row.instrument_title?.trim() || row.instrument_code;
  const documentReference = row.official_reference_number?.trim() || row.instrument_code;
  const detail = [document, row.version_number && 'Edition ' + versionLabel(row.version_number), row.source_page_reference,
    documentReference !== document && documentReference]
    .filter(Boolean).join(' · ');
  const search = [row.instrument_title, row.instrument_code, row.official_reference_number, row.code, ...(row.legacy_codes || [])]
    .filter(Boolean).join(' ');
  return `<option value="${esc(row.id)}" data-option-title="${esc(caption)}" data-option-detail="${esc(detail)}"
    data-search="${esc(search)}">${esc([caption, detail].filter(Boolean).join(' · '))}</option>`;
}

export function showSelectedClauseDocument(form: HTMLFormElement, name: string) {
  const target = form.elements.namedItem(name) as HTMLSelectElement;
  const selection = form.querySelector<HTMLElement>('.related-clause-selection');
  target.addEventListener('change', () => {
    const detail = target.selectedOptions[0]?.dataset.optionDetail || '';
    selection.textContent = detail;
    selection.hidden = !detail;
  });
}
