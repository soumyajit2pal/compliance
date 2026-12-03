import { api } from '../core/api.ts';
import { approvalRoleLabel, type ApprovalRoute, type ApprovalStage, type ApprovalWorkflow, type FinalApprovalRole } from '../core/approval-routing.ts';
import { area, dateTime, esc, input, message, ref, select, statusTag, title } from '../ui/components.ts';
import { guidedField } from '../ui/field-guidance.ts';
import { panel, table } from '../ui/widgets.ts';

const endpoint = '/workflow-administration/approval-templates';

interface WorkflowType {
  workflow_type: ApprovalWorkflow;
  label: string;
  criticalities: string[];
  stages: { key: ApprovalStage; label: string; required: boolean }[];
}

interface PublishedTemplate extends ApprovalRoute {
  reason: string;
  published_at: string;
  published_by: string;
  published_by_name?: string;
  stages: ApprovalStage[];
}

interface TemplateCatalogue {
  can_publish: boolean;
  workflows: WorkflowType[];
  templates: PublishedTemplate[];
}

const roleOptions: {id: FinalApprovalRole; name: string}[] = [
  { id: 'APPROVER', name: 'Approver' }, { id: 'CCO', name: 'CCO' },
];
const routePath = (type: ApprovalWorkflow, criticality = '') =>
  'workflow-administration?' + new URLSearchParams({ tab: 'templates', workflow_type: type, ...(criticality ? { criticality } : {}) });

function routeText(stages: WorkflowType['stages'], review: boolean, role: FinalApprovalRole) {
  return stages.filter(stage => stage.key !== 'COMPLIANCE_REVIEW' || review)
    .map(stage => stage.key === 'FINAL_APPROVAL' ? approvalRoleLabel(role) : stage.label)
    .join(' → ');
}

export async function approvalTemplatesPage(query: URLSearchParams) {
  const catalogue: TemplateCatalogue = await api(endpoint);
  const {workflows, templates, can_publish: canPublish} = catalogue;
  const selectedType = workflows.find(workflow => workflow.workflow_type === query.get('workflow_type')) || workflows[0];
  const criticality = selectedType.criticalities.find(value => value === query.get('criticality')) || '';
  const active = (priority: string) => templates.filter(row => row.workflow_type === selectedType.workflow_type &&
    (row.criticality || '') === priority).sort((a, b) => b.version - a.version);
  const history = active(criticality);
  const current = history[0];
  const inherited = criticality ? active('')[0] : undefined;
  const settings = current || inherited;
  const reviewer = selectedType.stages.find(stage => stage.key === 'COMPLIANCE_REVIEW');
  const review = settings?.review_required ?? Boolean(reviewer?.required);
  const role = settings?.final_role ?? 'APPROVER';
  const workflowsNav = `<nav class="actions" aria-label="Workflow type">${workflows.map(workflow =>
    `<a class="btn small${workflow === selectedType ? ' primary' : ''}" href="#${esc(routePath(workflow.workflow_type))}"${workflow === selectedType ? ' aria-current="page"' : ''}>${esc(workflow.label)}</a>`
  ).join('')}</nav>`;
  const criticalityNav = selectedType.criticalities.length ? `<nav class="actions" aria-label="Obligation criticality">${['', ...selectedType.criticalities].map(value =>
    `<a class="btn small${value === criticality ? ' primary' : ''}" href="#${esc(routePath(selectedType.workflow_type, value))}"${value === criticality ? ' aria-current="true"' : ''}>${esc(value ? title(value) : 'All criticalities')}</a>`
  ).join('')}</nav>` : '';
  const currentLabel = current ? 'Published version ' + current.version :
    inherited ? 'Uses default version ' + inherited.version : 'Uses the existing approval route';
  const preview = `<p class="mt16" id="approval-template-route"><strong>Approval route</strong><br><output name="approval_route_preview" aria-live="polite">${esc(routeText(selectedType.stages, review, role))}</output></p>`;
  const settingsPanel = canPublish ? `<form id="approval-template-publish" data-stages="${esc(JSON.stringify(selectedType.stages))}">
    ${input('workflow_type', selectedType.workflow_type, 'hidden')}${input('criticality', criticality, 'hidden')}${input('expected_version', String(current?.version ?? 0), 'hidden')}
    <div class="form-grid">
      <fieldset class="full"><legend>Review stages</legend>
        ${reviewer?.required ? `${input('review_required', '1', 'hidden')}<p>Compliance review is required for this workflow.</p>` :
          `<label class="check-label"><input type="checkbox" name="review_required" value="1"${review ? ' checked' : ''}> Include Compliance review before final approval</label>`}
        ${selectedType.workflow_type === 'OBLIGATION' ? '<p>Business Owners must accept wherever the obligation requires owner validation.</p>' : ''}
      </fieldset>
      ${guidedField('Final approval role', select('final_role', roleOptions, role, 'name', 'required'),
        'One eligible, independent person in the record’s scope can make the final decision.',
        'Choose CCO to send the final decision to eligible people who hold the CCO role.')}
      ${guidedField('Reason for publication', area('reason', '', 'required minlength="10" maxlength="10000"'),
        'Record why this route applies to future submissions.',
        'Critical obligations require CCO sign-off under the approved governance policy.')}
    </div>
    ${preview}
    <p class="muted">New submissions use the published template. The portal records the version used for each submission.</p>
    <div class="actions"><button type="submit" class="btn primary">Publish template</button></div>
  </form>` : preview;
  return panel('Choose a workflow', workflowsNav + criticalityNav, {
    sub: 'Criticality-specific templates take priority over the default for obligations.',
  }) + panel(selectedType.label + (criticality ? ' · ' + title(criticality) : ''), settingsPanel, {sub: currentLabel}) +
    (history.length ? panel('Publication history', table(['Version', 'Route', 'Published', 'Published by', 'Reason'], history.map(row => [
      (row.version === current.version ? statusTag('Published', 'green') : statusTag('Earlier version')) + ' ' + esc(row.version),
      esc(routeText(selectedType.stages, row.review_required, row.final_role)), dateTime(row.published_at),
      esc(row.published_by_name || ref('user', row.published_by) || '—'), esc(row.reason),
    ]))) : '');
}

export function updateApprovalTemplatePreview(event: Event) {
  const target = event.target as HTMLInputElement | HTMLSelectElement;
  const form = target.form;
  if (form?.id !== 'approval-template-publish' || !['review_required', 'final_role'].includes(target.name)) return;
  const values = new FormData(form);
  const stages = JSON.parse(form.dataset.stages) as WorkflowType['stages'];
  form.querySelector('output').textContent = routeText(stages, values.has('review_required'), values.get('final_role') as FinalApprovalRole);
}

export async function publishApprovalTemplate(form: HTMLFormElement, render: () => Promise<unknown>) {
  const values = new FormData(form);
  const created: PublishedTemplate = await api(endpoint, 'POST', {
    workflow_type: values.get('workflow_type'),
    criticality: values.get('criticality') || null,
    expected_version: Number(values.get('expected_version')),
    review_required: values.has('review_required'),
    final_role: values.get('final_role'),
    reason: String(values.get('reason') || '').trim(),
  });
  if (!form.isConnected) return;
  await render();
  message(`Approval template version ${created.version} published.`);
}
