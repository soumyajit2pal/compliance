import { loadingMarkup } from '../ui/loading.ts';
export const initialMarkup = `<div class="loading portal-startup">
  ${loadingMarkup('Opening Compliance by Design…')}
  <span class="portal-startup-lines" aria-hidden="true"><span class="loading-shimmer"></span><span class="loading-shimmer"></span></span>
</div>`;
let renderRoot = null;
let lastMarkup = initialMarkup;
let mountDialogCollections: (scope: HTMLElement) => () => void = () => () => {};
let disposeDialogCollections = () => {};
export function bindDialogCollections(mount: (scope: HTMLElement) => () => void) {
  mountDialogCollections = mount;
}
export function setDialogMarkup(markup: string) {
  disposeDialogCollections();
  dialog.innerHTML = markup;
  disposeDialogCollections = mountDialogCollections(dialog);
}

export function bindReactRoot(render) {
  renderRoot = render;
  renderRoot(lastMarkup);
}

export const root = {
  get innerHTML() {
    return lastMarkup;
  },
  set innerHTML(markup) {
    lastMarkup = String(markup);
    renderRoot?.(lastMarkup);
  },
};
export const dialog = document.querySelector<HTMLDialogElement>('#dialog');
dialog.addEventListener('close', () => { disposeDialogCollections(); disposeDialogCollections = () => {}; });
