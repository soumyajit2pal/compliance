import { esc } from '../ui/components.ts';

export function clauseDocumentHierarchy({ chapter, sourcePageReference, clauseNumber }: {
  chapter?: string;
  sourcePageReference?: string;
  clauseNumber?: string;
} = {}) {
  return `<section class="clause-document-hierarchy" aria-label="Document hierarchy">
    <h3>Document hierarchy</h3>
    <dl>
      <div><dt>Chapter</dt><dd data-document-hierarchy="chapter">${esc(chapter || 'No chapter')}</dd></div>
      <div><dt>Source page reference</dt><dd data-document-hierarchy="source">${esc(sourcePageReference || 'Not recorded')}</dd></div>
      <div><dt>Source clause / para number</dt><dd data-document-hierarchy="number">${esc(clauseNumber || 'Unnumbered')}</dd></div>
    </dl>
  </section>`;
}
