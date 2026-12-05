import { canPreviewDocument } from '../core/upload-policy.ts';
import { dialog, setDialogMarkup } from '../core/dom.ts';
import { esc, button } from './components.ts';
import { icon } from './icons.ts';
import { clearMessage } from './feedback.ts';
import { beginActivity } from './loading.ts';
import { sourceDocumentUrl, sourceDocumentDownload } from './source-document.ts';
let lastFocus: HTMLElement | null = null;
function restoreFocus() {
  const target = lastFocus;
  lastFocus = null;
  if (target?.isConnected) target.focus();
}
dialog.addEventListener('close', restoreFocus);
type SubmitAppearance = {label: string; className: string; icon: string};
type DialogAppearance = {className?: string; fullscreen?: boolean; headerActions?: string};

dialog.addEventListener('click', event => {
  const toggle = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-dialog-fullscreen]');
  if (!toggle) return;
  const expanded = dialog.classList.toggle('runtime-dialog-fullscreen');
  toggle.setAttribute('aria-pressed', String(expanded));
  toggle.textContent = expanded ? 'Exit full screen' : 'Full screen';
});

export function modal(name, contents, form = '', save: string | SubmitAppearance = 'Save', sub = '', trigger?: HTMLElement,
                      appearance: DialogAppearance = {}) {
  clearMessage();
  if (!dialog.open) lastFocus = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  dialog.className = 'modal wide runtime-dialog' + (appearance.className ? ' ' + appearance.className : '');
  const submit = typeof save === 'string' ? `<button class="btn primary" type="submit">${esc(save)}</button>`
    : `<button class="btn ${esc(save.className)}" type="submit">${icon(save.icon)}<span>${esc(save.label)}</span></button>`;
  const footer = `<div class="modal-footer"><span class="keyboard-hint">Esc to close</span><div class="row">${button('close', 'Cancel')}${submit}</div></div>`;
  const body = form
    ? `<form id="${esc(form)}" class="dialog-form"><div class="modal-body"><p class="inline-error dialog-feedback" id="form-error" role="alert" aria-atomic="true" tabindex="-1"></p>${contents}</div>${footer}</form>`
    : `<div class="modal-body">${contents}</div>`;
  const viewActions = appearance.fullscreen || appearance.headerActions ? `<div class="dialog-view-actions">${appearance.fullscreen
    ? '<button type="button" class="btn small" data-dialog-fullscreen aria-pressed="false">Full screen</button>' : ''}${appearance.headerActions ?? ''}</div>` : '';
  setDialogMarkup(`<div class="modal-header"><div><h2 id="dialog-title">${esc(name)}</h2>${sub ? `<p>${esc(sub)}</p>` : ''}${viewActions}</div><button type="button" class="icon-button" data-action="close" aria-label="Close">${icon('x')}</button></div>${body}`);
  dialog.showModal();
  dialog.querySelector<HTMLElement>('input:not([type=hidden]),select,textarea,button')?.focus();
}
export function sourceDocumentPreview(identifier: string, fileName: string) {
  clearMessage();
  lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const preview = canPreviewDocument(fileName)
    ? `<iframe class="source-preview-frame" title="Preview of ${esc(fileName)}" src="${esc(sourceDocumentUrl(identifier,true))}" tabindex="-1"></iframe>
      <div class="source-preview-placeholder" aria-hidden="true">
        <span class="loading-shimmer"></span><span class="loading-shimmer"></span><span class="loading-shimmer"></span>
      </div>`
    : `<div class="source-preview-unavailable"><div class="source-preview-file-icon">${icon('file')}</div><h3>Preview is not available for this file type</h3><p>Download the original source to review its contents.</p></div>`;
  dialog.className = 'modal wide runtime-dialog source-document-dialog';
  setDialogMarkup(`<div class="modal-header source-preview-header"><div><h2 id="dialog-title">${esc(fileName)}</h2><p>Document preview · Read-only source file</p></div><button type="button" class="icon-button source-preview-close" data-action="close" aria-label="Close document preview">${icon('x')}</button></div><div class="source-preview-body" aria-labelledby="dialog-title">${preview}</div><div class="modal-footer source-preview-footer"><span class="keyboard-hint">Source document · Read-only preview</span><div class="actions">${sourceDocumentDownload(identifier,fileName,'Download original','btn primary')}<button type="button" class="btn" data-action="close">Close</button></div></div>`);
  dialog.showModal();
  const frame = dialog.querySelector<HTMLIFrameElement>('.source-preview-frame');
  if (frame) {
    const body = frame.parentElement;
    const placeholder = body.querySelector('.source-preview-placeholder');
    const finish = beginActivity('Loading document…', { scope: body });
    const completed = () => {
      placeholder.remove();
      frame.removeAttribute('tabindex');
      finish(); dialog.removeEventListener('close', completed);
      frame.removeEventListener('load', completed); frame.removeEventListener('error', completed);
    };
    frame.addEventListener('load', completed, { once: true });
    frame.addEventListener('error', completed, { once: true });
    dialog.addEventListener('close', completed, { once: true });
  }
}
export function close() {
  if (dialog.open) dialog.close();
  else restoreFocus();
}
