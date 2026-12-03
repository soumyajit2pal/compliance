import { api, downloadProtected } from '../core/api.ts';
import { dialog } from '../core/dom.ts';
import { fileLimitHint } from '../core/upload-policy.ts';
import { area, badge, button, esc, input, message } from '../ui/components.ts';
import { guidedField } from '../ui/field-guidance.ts';
import { close, modal } from '../ui/dialog.ts';
import { templateUploadModal } from '../ui/template-upload.ts';
import { note, table } from '../ui/widgets.ts';

type MasterImportDefinition = { key: string; label: string; can_import?: boolean };
type ImportPreview = {
  total: number;
  ready: number;
  imported: number;
  file_hash: string;
  errors: { row: number; code: string; message: string }[];
  rows: {
    row: number;
    code: string;
    name: string;
    active_flag: boolean;
    custom_fields: { field_label: string; label: string }[];
  }[];
};

const importPath = (key: string) => '/admin/master-import/' + encodeURIComponent(key);
const templateUrl = (key: string) => '/api' + importPath(key) + '/template';

export function masterImportButtons(definition: MasterImportDefinition) {
  if (!definition.can_import) return '';
  const attributes = `data-key="${esc(definition.key)}" data-label="${esc(definition.label)}"`;
  return button('master-import-upload', 'Upload Excel', attributes, '', 'upload') +
    button('master-import-template', 'Download Excel template', attributes, 'quiet', 'download');
}

export function masterImportHandlers({ render }) {
  const pending = new WeakMap<HTMLFormElement, { file: File; hash: string; key: string; label: string }>();

  function showPreview(result: ImportPreview, file: File, key: string, label: string) {
    const replace = button('master-import-upload', 'Choose another workbook',
      `data-key="${esc(key)}" data-label="${esc(label)}"`);
    if (result.errors.length) {
      const findings = table(['Excel row', 'Code', 'Finding'],
        result.errors.map(row => [esc(row.row), esc(row.code || '—'), esc(row.message)]),
        { pageKey: 'master-import-errors', caption: 'Workbook findings' });
      modal('Master data import preview', note('Correct the flagged rows in Excel and preview the workbook again.', 'warn') +
        `<div class="organisation-import-findings">${findings}</div><div class="mt16">${replace}</div>`);
      return;
    }
    const hasCustomFields = result.rows.some(row => row.custom_fields.length);
    const headings = ['Excel row', 'Code', 'Name', 'Status'];
    if (hasCustomFields) headings.push('Additional fields');
    const rows = result.rows.map(row => {
      const cells = [esc(row.row), esc(row.code), esc(row.name), badge(row.active_flag ? 'ACTIVE' : 'INACTIVE')];
      if (hasCustomFields) cells.push(row.custom_fields.map(option =>
        `<strong>${esc(option.field_label)}</strong> ${esc(option.label)}`).join('<br>') || '—');
      return cells;
    });
    const review = table(headings, rows, { pageKey: 'master-import-preview', caption: 'New reference records' });
    const reason = guidedField('Reason for import', area('reason', '', 'required minlength="5" maxlength="2000"'),
      'Record why these new master data records are being added. The reason is retained for audit.',
      'Add the regulatory domains approved for the next circular classification review.');
    const count = result.ready === 1 ? '1 record' : result.ready + ' records';
    modal('Master data import preview', `<div class="organisation-import-findings">${review}</div><div class="mt16">${reason}${replace}</div>`,
      'master-import-confirm', 'Import ' + count, 'Ready to add ' + count + '.');
    pending.set(dialog.querySelector<HTMLFormElement>('#master-import-confirm')!, { file, hash: result.file_hash, key, label });
  }

  return {
    actions: {
      'master-import-template': ({ key }) => downloadProtected(templateUrl(key)),
      'master-import-upload': ({ key, label }) => templateUploadModal('Upload Excel',
        input('key', key, 'hidden') + input('label', label, 'hidden') +
        guidedField('Excel workbook', input('file', '', 'file', 'accept=".xlsx" required'),
          'Use the template for the selected master data category. The preview checks codes, required values and any custom columns before you import.',
          'For new regulatory domains, use the domain template and include a distinct code for each row.',
          'Up to 2,000 rows. ' + fileLimitHint('workbook_mib')), {
          formId: 'master-import-upload',
          submitLabel: 'Preview import',
          excelTemplate: templateUrl(key),
          subtitle: 'Add new ' + label.toLowerCase() + ' records.',
        }),
    },
    forms: {
      'master-import-upload': async (form: HTMLFormElement) => {
        const data = new FormData(form);
        const file = data.get('file');
        const key = String(data.get('key'));
        const label = String(data.get('label'));
        if (!(file instanceof File) || !file.size) throw new Error('Choose a populated Excel workbook.');
        data.delete('key');
        data.delete('label');
        const result = await api<ImportPreview>(importPath(key) + '/preview', 'POST', data);
        if (form.isConnected && dialog.open) showPreview(result, file, key, label);
      },
      'master-import-confirm': async (form: HTMLFormElement) => {
        const upload = pending.get(form);
        if (!upload) throw new Error('Preview the workbook again.');
        const data = new FormData(form);
        data.set('file', upload.file);
        data.set('file_hash', upload.hash);
        const result = await api<ImportPreview>(importPath(upload.key), 'POST', data);
        if (result.errors.length) {
          if (form.isConnected && dialog.open) showPreview(result, upload.file, upload.key, upload.label);
          return;
        }
        pending.delete(form);
        if (form.isConnected && dialog.open) close();
        message(result.imported === 1 ? '1 record imported.' : result.imported + ' records imported.');
        await render();
      },
    },
  };
}
