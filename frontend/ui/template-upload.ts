import { esc } from './components.ts';
import { modal } from './dialog.ts';
import { note } from './widgets.ts';

type TemplateUploadOptions = {
  formId: string;
  submitLabel: string;
  excelTemplate: string;
  csvTemplate?: string;
  subtitle?: string;
  templateDescription?: string;
  correctionWorkbook?: string;
};

export function templateUploadModal(title: string, fields: string, options: TemplateUploadOptions) {
  const { formId, submitLabel, excelTemplate, csvTemplate, subtitle, correctionWorkbook,
    templateDescription = 'Download a fresh template before each upload. The Excel template includes the current dropdown choices and selectable values.',
  } = options;
  const notice = note(`
    <strong>${correctionWorkbook ? 'Use the workbook for correction' : 'Use the latest template'}</strong>
    <p>${esc(templateDescription)}</p>
    ${csvTemplate ? '<p>Use the CSV template for the current column headings.</p>' : ''}
    <div class="actions mt8">
      <a class="btn small" href="${esc(correctionWorkbook || excelTemplate)}" download>${correctionWorkbook ? 'Download workbook for correction' : 'Download latest Excel template'}</a>
      ${csvTemplate ? `<a class="btn small" href="${esc(csvTemplate)}" download>Download latest CSV template</a>` : ''}
    </div>`);
  modal(title, `${notice}${fields}
    <label class="check-label mt16">
      <input type="checkbox" required>
      ${correctionWorkbook ? 'I confirm I kept the references on the rows I corrected.' : 'I confirm I used the latest template for this upload.'}
    </label>`, formId, submitLabel, subtitle);
}
