import { api } from '../core/api.ts';
import { state } from '../core/state.ts';
import { area, badge, button, date, dateTime, esc, input, field, link, message, select, statusTag, title } from '../ui/components.ts';
import { close, modal } from '../ui/dialog.ts';
import { canNavigate, heading } from '../ui/layout.ts';
import { detailFields, note, panel, table } from '../ui/widgets.ts';

const endpoint = '/workflow-administration';
const page = 'workflow-administration';
const kinds = [
  {id: 'work', name: 'Work assignment'},
  {id: 'obligation', name: 'Obligation'},
  {id: 'instrument', name: 'Regulatory source'},
];

const operations = {
  period: ['Correct reporting period', 'Correct the dates before work starts. The work reference and internal target date stay with the assignment.'],
  owner: ['Reassign work owner', 'Choose the person who will carry out this assignment. The dates, progress and proof stay with the work item.'],
  reviewer: ['Reassign independent reviewer', 'The new reviewer will receive the work. If any final evidence or check decisions are already recorded, the owner will resubmit for a fresh review and the previous decisions will stay in history.'],
  return: ['Return for correction', 'Send the submission back to the work owner with instructions. The owner can update the outcome or proof and submit again.'],
  target: ['Request internal target date change', 'The assigned reviewer checks the request before it goes to the independent final approver. The target changes after approval.'],
  cancel: ['Request cancellation', 'The original assignment is paused until the approver decides. To link a replacement, first create it through Assign work or Copy as new assignment.'],
  decision: ['Reassign pending decision', 'Choose a new person with the required role. The decision stays at the same stage with the original due date.'],
  retry: ['Retry email notification', 'Queue the failed email again. Before sending, the portal checks whether the recipient still has access and the notification is still relevant.'],
};

const searchPath = (kind, reference) => page + '?' + new URLSearchParams({kind, reference});
const trigger = (operation, label = operations[operation][0], extra = '') =>
  button('workflow-admin-operation', label, `data-operation="${esc(operation)}" ${extra}`, 'small');
const person = data => data ? `<strong>${esc(data.name)}</strong>${data.problem ? `<div class="muted small">${esc(data.problem)}</div>` : ''}` : '—';
const stageTone = {'Cancellation pending':'amber', 'Waiting for proof':'amber', 'Ready to start':'blue',
  'Independent review':'purple', 'Early review':'purple', 'In progress':'blue', 'Upcoming':'blue',
  'Completed':'green', 'Cancelled':'neutral'};

function pendingDecisions(tasks) {
  if (!tasks?.length) return '';
  return panel('Pending decisions', table(['Decision', 'Waiting on', 'Due', 'Action'], tasks.map(task => [
    esc(task.label), person(task.person), dateTime(task.due_at),
    task.paused ? 'Paused pending cancellation' : task.can_reassign ? trigger('decision', 'Reassign decision', `data-id="${esc(task.id)}"`) : '—',
  ])));
}

function workDetail(work) {
  const actions = Object.entries(work.operations).filter(([, available]) => available).map(([name]) => trigger(name));
  const linked = [
    ['Original assignment', work.original],
    ['Replacement assignment', work.replacement],
  ].filter(([, record]) => record).map(([label, record]: [string, any]) => [
    label, link(searchPath('work', record.code), record.code) + ' ' + badge(record.cancellation_pending ? 'CANCELLATION_PENDING' : record.status),
  ]);
  const activityLabels = {
    WORK_REVIEWER_REASSIGNED: 'Independent reviewer reassigned', WORK_REASSIGNED: 'Work owner reassigned',
    WORK_DECISION_REASSIGNED: 'Decision reassigned', WORK_REPLACEMENT_SELECTED: 'Replacement linked',
    ASSIGNMENT_REPLACEMENT_LINKED: 'Original assignment linked', NOTIFICATION_REQUEUED: 'Email queued again',
    ASSIGNMENT_UPDATED: 'Assignment corrected', ADMIN_REVIEW_RETURNED: 'Returned for correction',
    CANCELLATION_REQUESTED: 'Cancellation requested', EXTENSION_REQUESTED: 'Internal target change requested',
  };
  return panel('Work status',
    detailFields([
      ['Current stage', statusTag(work.stage, stageTone[work.stage])], ['Waiting on', person(work.waiting)], ['Next step', esc(work.next_step), true],
      ['Accountable department', esc(work.department)], ['Lead regulatory department', esc(work.regulatory_department)],
      ['Work owner', person(work.owner)], ['Independent reviewer', person(work.reviewer)],
      ['Reporting period', date(work.period_from) + ' – ' + date(work.period_to)], ['Internal target date', date(work.current_due_date)],
      ...linked,
    ]) +
    (work.blockers.length ? `<h3>What needs attention</h3><ul>${work.blockers.map(text => `<li>${esc(text)}</li>`).join('')}</ul>` : '') +
    (work.work_path || work.obligation_path ? '<div class="actions">' +
      (work.work_path ? link(work.work_path, 'Open work', 'btn small') : '') +
      (work.obligation_path ? link(work.obligation_path, 'Open obligation', 'btn small') : '') + '</div>' : '')) +
    pendingDecisions(work.tasks) +
    (actions.length ? panel('Workflow actions', `<div class="actions">${actions.join('')}</div>`) : '') +
    (work.jobs.length ? panel('Failed email notifications', table(['Notification', 'Status', 'Last error', 'Action'],
      work.jobs.map(job => [esc(title(job.notification_type)), badge(job.status), esc(title(job.last_error || 'Delivery failed')),
        trigger('retry', 'Queue again', `data-id="${esc(job.id)}"`)]))) : '') +
    (work.interventions.length ? panel('Intervention history', table(['When', 'Action', 'By', 'Reason'], work.interventions.map(event => [
      dateTime(event.event_at), esc(activityLabels[event.action] || title(event.action)), esc(event.actor_name), esc(event.reason),
    ]))) : '');
}

export async function workflowAdministrationPage(_id, query) {
  const kind = query.get('kind') || 'work';
  const reference = query.get('reference') || '';
  const search = panel('Find a record', `<form id="workflow-admin-search"><div class="form-grid">
    ${field('Record type', select('kind', kinds, kind, 'name', 'required'))}
    ${field('Record reference', input('reference', reference, 'text', 'required maxlength="240"'), 'Enter the reference shown in the work tracker, obligation register or regulatory library.')}
    </div><div class="actions"><button class="btn primary" type="submit">Find record</button>
    ${reference ? link(page, 'Clear', 'btn') : ''}</div></form>`);
  const intro = heading('Workflow Administration', 'Find who needs to act, resolve blocked handovers and route corrections through the existing approvals.',
    canNavigate('users') ? link('users', 'Open Users & access', 'btn') : '');
  if (!reference) return intro + search;
  let record;
  try {
    record = await api(endpoint + '?' + new URLSearchParams({kind, reference}));
  } catch (error) {
    if (![404, 422].includes(error.status)) throw error;
    return intro + search + note(esc(error.message), 'warn');
  }
  state.view.workflowAdministration = {kind, record};
  const accessIssue = record.waiting?.problem || record.owner?.problem || record.reviewer?.problem || record.tasks.some(task => task.person.problem);
  const accessGuidance = accessIssue ? note(canNavigate('users')
    ? 'Check the account in Users & access or route the task to an eligible person.'
    : 'Ask the Users & access administrator to check the person’s role, department scope and onboarding status.') : '';
  return intro + search + `<div class="section-heading"><h2>${esc(record.code)}</h2>${record.title ? `<p>${esc(record.title)}</p>` : ''}</div>` +
    accessGuidance + (kind === 'work' ? workDetail(record) :
      panel('Record status', detailFields([['Current stage', badge(record.stage)], ['Next step', esc(record.next_step), true]]) +
        (record.record_path ? link(record.record_path, 'Open record', 'btn small') : '')) +
      pendingDecisions(record.tasks));
}

export function workflowAdministrationHandlers({render}) {
  return {
    actions: {
      'workflow-admin-operation': async ({operation, id}, clicked) => {
        const {kind, record} = state.view.workflowAdministration;
        const [label, description] = operations[operation];
        const base = endpoint + '/work/' + record.id;
        const taskPath = kind === 'work' ? base + '/tasks/' + id : endpoint + '/decisions/' + id;
        const post = operation === 'decision' ? taskPath : operation === 'retry' ? base + '/notifications/' + id : base + '/' + operation;
        const needsPerson = ['owner', 'reviewer', 'target', 'cancel', 'decision'].includes(operation);
        let fields = '';
        if (needsPerson) {
          const peoplePath = kind !== 'work' ? taskPath + '/people' :
            base + '/people?' + new URLSearchParams({operation, task_id: id || ''});
          const people = await api(peoplePath);
          if (!people.length) {
            modal(label, note('There are no other eligible people for this action. Ask the Users & access administrator to review role, scope and onboarding.', 'warn'), '', '', '', clicked);
            return;
          }
          const [name, caption] = operation === 'owner' ? ['owner_user_id', 'New work owner'] :
            ['target', 'cancel'].includes(operation) ? ['approver_id', 'Final approver'] : ['recipient_id', 'New recipient'];
          fields += field(caption, select(name, people, '', 'label', 'required'));
        }
        if (operation === 'period') fields += field('Period starts', input('period_from', record.period_from || '', 'date', 'required')) +
          field('Period ends', input('period_to', record.period_to || '', 'date', 'required'));
        if (operation === 'target') fields += field('Proposed internal target date', input('due_date', '', 'date', 'required'));
        if (operation === 'cancel') fields += field('Replacement work reference (optional)',
          input('replacement_reference', '', 'text', 'maxlength="240"'), 'Enter the reference of the new assignment to link it to this one.');
        fields += field('Reason', area('reason', '', 'required minlength="10" maxlength="10000"'), 'The reason is saved in the audit history.');
        modal(label, `<input type="hidden" name="operation_path" value="${esc(post)}"><input type="hidden" name="expected_revision" value="${esc(record.edit_revision || 1)}">
          <p>${esc(description)}</p><div class="form-grid">${fields}</div>`, 'workflow-admin-change', label, record.code, clicked);
      },
    },
    forms: {
      'workflow-admin-search': form => {
        const data = new FormData(form);
        location.hash = searchPath(data.get('kind'), String(data.get('reference') || '').trim());
      },
      'workflow-admin-change': async form => {
        const {operation_path, expected_revision, ...fields} = Object.fromEntries(new FormData(form));
        const result = await api(String(operation_path), 'POST', {...fields, expected_revision: Number(expected_revision)});
        close();
        await render();
        message(result.returned ? 'Reviewer reassigned. The owner has been asked to resubmit.' : 'Workflow action recorded.');
      },
    },
  };
}
