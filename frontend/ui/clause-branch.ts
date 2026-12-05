import { esc } from './components.ts';
import { icon } from './icons.ts';

type ClauseBranchToggle = {
  label: string;
  controls: string;
  expanded: boolean;
  action?: string;
  parent?: string;
  edition?: string;
};

function branchLabel(label: string, expanded: boolean) {
  return `${expanded ? 'Collapse' : 'Expand'} children of ${label}`;
}

export function clauseBranchToggle({ label, controls, expanded, action, parent, edition }: ClauseBranchToggle) {
  return `<button type="button" class="icon-button clause-branch-toggle"
    aria-label="${esc(branchLabel(label, expanded))}" aria-expanded="${expanded}" aria-controls="${esc(controls)}"
    data-label="${esc(label)}"${action ? ` data-action="${esc(action)}"` : ''}${parent ? ` data-parent="${esc(parent)}"` : ''}${edition ? ` data-edition="${esc(edition)}"` : ''}>${icon('down')}</button>`;
}

export function setClauseBranchExpanded(trigger: HTMLButtonElement, container: HTMLElement, expanded: boolean) {
  container.hidden = !expanded;
  trigger.setAttribute('aria-expanded', String(expanded));
  trigger.setAttribute('aria-label', branchLabel(trigger.dataset.label, expanded));
}
