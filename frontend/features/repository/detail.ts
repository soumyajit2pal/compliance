import { businessDepartmentNames } from '../../ui/components.ts';
import {customDetails} from '../../ui/dropdown-fields.ts';
import { state } from '../../core/state.ts';
import { renderInstrumentSummary } from './summary.ts';
import { libraryReturnPath } from '../../core/library-navigation.ts';
import { selectSourceEdition, sourceEditionStatus } from '../../core/source-editions.ts';
import { instrumentWorkspacePath } from '../../core/source-navigation.ts';
import { covered, has } from '../../core/access.ts';
import { approvalRoleLabel } from '../../core/approval-routing.ts';
import { dateTime, esc,
  title,
  badge,
  date,
  localDate,
  versionLabel,
  ref,
  link,
  button,
  area,
  field,
  empty,
} from '../../ui/components.ts';
import { icon } from '../../ui/icons.ts';
import { clauseActions, recordClauseRows, renderClauseWorkingView } from '../clause-workspace.ts';
import { childClauseEditor } from '../clause-child-editor.ts';
import { clauseAncestors } from '../clause-source-location.ts';
import { editionNextStep, renderEditionHeaderNextStep, renderEditionNextStep } from './workflow.ts';
import { interpretationPanel } from './interpretations.ts';
import { renderImplementationProgress } from './implementation-progress.ts';
import { workflowActionGroup, workflowButton } from '../../ui/workflow-actions.ts';
import { activityChanges, activityDate, activityLabel, activityReference, activityReferenceList, activityStatus, recordActivity, type ActivityFields } from '../../ui/record-activity.ts';
import {
  panel,
  table,
  tablePanel,
  tabs,
  note,
  stepFlow,
  person,
  recordCell,
} from '../../ui/widgets.ts';

function recordPath(i, v, tab, extra = {}) {
  return instrumentWorkspacePath(i.id, v.id, new URLSearchParams({ tab, ...extra }));
}
function correctionPath(i, v, correctionId, tab = 'workflow') {
  return recordPath(i, v, tab, { correction: correctionId });
}
const metadataFields: ActivityFields = {
  regulatory_owner_unit_id: activityReference('Regulatory owner department', 'organisational_unit'),
  interpretation_owner_user_id: activityReference('Interpretation contact', 'user'),
  official_reference_number: ['Official reference number'], title: ['Title'], short_title: ['Short title'],
  applicability_date: activityDate('Applicability date'), materiality: activityStatus('Materiality'),
  secondary_domain_ids: activityReferenceList('Additional affected domains', 'regulatory_domain'), keywords: ['Keywords'],
};

function correctionSummary(row) {
  const changes = activityChanges({old_value: row.before_values_json, new_value: row.proposed_values_json}, metadataFields);
  return `<div class="metadata-correction-values">${changes.map(({label, from, to}) =>
    `<div><strong>${esc(label)}</strong><span>${esc(from)} <span aria-label="changes to">→</span> ${esc(to)}</span></div>`).join('')}</div>`;
}

function sourceActivity(events, versions, pageKey = 'record-activity') {
  const edition = id => {
    const match = versions.find(v => v.id === id);
    return match ? 'Edition ' + versionLabel(match.version_number) : undefined;
  };
  return recordActivity(events, {
    pageKey,
    fields: {
      ...metadataFields, version_id: ['Current source edition', value => edition(value) || 'Edition unavailable'],
      status: activityStatus('Status'), approval_status: activityStatus('Approval status'),
      primary_domain_id: activityReference('Primary regulatory domain', 'regulatory_domain'),
      instrument_type_id: activityReference('Instrument type', 'instrument_type'),
      regulator_id: activityReference('Regulator', 'regulator'),
      issue_date: activityDate('Issue date'), effective_date: activityDate('Effective date'),
      heading: ['Heading'], source_clause_reference: ['Clause / Para reference'],
      source_version_id: ['Carried from', value => edition(value) || 'Edition unavailable'],
      clause_count: ['Clauses carried forward'],
    },
    label: event => ({
      REGISTERED: 'Instrument registered', CURRENT_VERSION_CHANGED: 'Current source edition changed',
      VERSION_CREATED: 'Source edition created', DRAFT_UPDATED: 'Instrument draft updated',
      DRAFT_VERSION_UPDATED: 'Source edition draft updated', DRAFT_CANCELLED: 'Draft cancelled',
      CLAUSE_SAVED: 'Clause / Para saved', CLAUSES_CARRIED_FORWARD: 'Clauses carried forward',
      CLAUSE_SET_CONFIRMED: 'Applicable clause set verified', CORRECTION_SUBMITTED: 'Correction submitted',
      METADATA_CORRECTION_APPLIED: 'Metadata correction applied',
    })[event.action] || (event.action === 'APPROVE' && event.entity_type === 'metadata_correction'
      ? 'Correction approved' : activityLabel(event)),
    context: event => event.entity_type === 'version' ? edition(event.entity_id) :
      event.entity_type === 'metadata_correction' ? 'Metadata correction' : undefined,
    requestKey: (event, after) => event.entity_type === 'metadata_correction' ? event.entity_id :
      event.action === 'METADATA_CORRECTION_APPLIED' && typeof after.correction_id === 'string' ? after.correction_id : undefined,
  });
}
function regulatoryPositionDescription(status) {
  return {
    DRAFT: 'Not yet in force as the bank’s regulatory position.',
    CURRENT: 'The active regulatory position.',
    SUPERSEDED: 'Replaced by a later regulatory source.',
    WITHDRAWN: 'Withdrawn from the regulatory register.',
  }[status] || 'Regulatory position recorded for this instrument.';
}
function versionApprovalDescription(status, current) {
  return {
    DRAFT: 'Not submitted for independent Compliance review; this version is not active.',
    IN_REVIEW: 'Under independent Compliance review.',
    REVIEWED: 'Compliance review is complete; awaiting final approval.',
    APPROVED: current
      ? 'Approved and active as the current source.'
      : 'Approved, but not active as the current source.',
    REJECTED: 'Rejected and retained in the version history.',
    CANCELLED: 'Draft cancelled by its maker; its source, clauses, reason and history are retained. This edition cannot be reopened.',
    WITHDRAWN: 'Withdrawn from the approval workflow.',
  }[status] || 'Approval status recorded for this source version.';
}
function clauseView(i, v, editable, q) {
  const allRows = recordClauseRows(state.record);
  const rows = allRows.filter((clause) => clause.instrument_version_id === v.id);
  const selected = rows.find((clause) => clause.id === q.get('clause')) || rows[0];
  const pathFor = (row) => recordPath(i, { id: row.instrument_version_id }, 'clauses', { clause: row.id });
  const canAddChild = editable && selected?.approval_status === 'DRAFT' && selected.clause_status !== 'DELETED';
  const parentPath = canAddChild ? pathFor(selected) : '';
  const documentId = v.source_document_id;
  const toolbar = `<div class="clause-workspace-toolbar"><div><h2>Clause workspace</h2><p>Choose a clause to compare source wording with the bank’s interpretation.</p></div><div class="clause-list-actions">${editable ? button('clause', 'Add clause', '', canAddChild ? '' : 'primary', 'plus') : ''}</div></div>`;
  return toolbar + renderClauseWorkingView({
    rows,
    allRows,
    editionId: v.id,
    provenance: state.record.clause_carry_forward||[],
    selectedId: selected?.id,
    interpretationPanel: selected && state.record.interpretation_requests?.clause_id === selected.id
      ? interpretationPanel(selected, state.record.interpretation_requests, q.get('interpretation')) : '',
    pathFor,
    childEditor: canAddChild && q.get('clause') === selected.id && q.get('add_child') === '1'
      ? childClauseEditor(selected, parentPath, clauseAncestors(selected, rows)) : '',
    editAction: clauseActions(selected, parentPath, editable && selected?.approval_status === 'DRAFT' ? 'clause' : '',
      selected && !selected.heading_only_flag && (editable || v.approval_status === 'APPROVED') && covered(i.regulatory_owner_unit_id, ['AUTHOR'])),
    sourceDocument: documentId ? { id: documentId, name: state.record.source_documents[documentId] || i.title } : undefined,
  });
}
function obligationView(i, versions, clauses, obligations, registerPath) {
  const clausesById = new Map<string, { id: string; instrument_version_id: string; source_clause_reference?: string; code: string }>(
    clauses.map((clause) => [clause.id, clause]),
  );
  const versionsById = new Map<string, { id: string; version_number: string }>(
    versions.map((version) => [version.id, version]),
  );
  let body = note('Linked obligations are unavailable. Open the obligation register or refresh the page to try again.', 'warn');
  if (obligations?.length) {
    body = table(
      ['Obligation', 'Source citations', 'Accountable department', 'Record status', 'Approval'],
      obligations.map((obligation) => [
        recordCell(obligation.code, obligation.title, 'obligations/' + encodeURIComponent(obligation.id), 'Revision ' + obligation.version_number),
        obligation.citations.map(({ clause_id, role }) => {
          const clause = clausesById.get(clause_id);
          const version = versionsById.get(clause.instrument_version_id);
          return link(
            recordPath(i, version, 'clauses', { clause: clause.id }),
            (clause.source_clause_reference || clause.code) + ' · Edition ' + versionLabel(version.version_number),
            'text-link',
          ) + '<small>' + esc(title(role)) + ' citation</small>';
        }).join(''),
        esc(businessDepartmentNames(obligation).join(', ')||'—'),
        badge(obligation.record_status),
        badge(obligation.approval_status),
      ]),
      { caption: 'Linked obligation revisions', pageKey: 'instrument-obligations' },
    );
  } else if (obligations) {
    body = empty('No linked obligations', 'There are no linked obligation revisions available to you for this instrument.');
  }
  return panel('Linked obligations', body, {
    sub: 'Obligation revisions with primary or supporting citations to any edition of this instrument.',
    action: link(registerPath, 'View primary obligations in register', 'btn small'),
  });
}
export function renderRecord(q) {
  const {
    instrument: i,
    versions,
    secondary_domains = [],
    source_documents = {},
    clauses,
    linked_obligations,
    tasks,
    audit,
    history,
    comments,
    metadata_corrections = [],
  } = state.record;
  const selection = selectSourceEdition(versions, i.current_version_id, q.get('version'), localDate());
  const v = selection.selected;
  if (!v) return note('No source editions are available for this instrument.');
  // Keep all workspace links pinned to the edition currently displayed.
  q = new URLSearchParams(q);
  q.set('version', v.id);
  state.view.version = v;
  const editable =
    v.approval_status === 'DRAFT' &&
    covered(i.regulatory_owner_unit_id, ['AUTHOR']);
  const active = tasks.find(
    (t) =>
      t.entity_id === v.id &&
      t.workflow_status === 'OPEN' &&
      t.stage === t.current_stage &&
      !t.decision,
  );
  const correction = metadata_corrections.find((r) => r.id === q.get('correction')) ||
    metadata_corrections.find((r) => ['IN_REVIEW', 'REVIEWED'].includes(r.correction_status));
  const correctionTask = correction && tasks.find((t) => t.entity_id === correction.id &&
    t.workflow_status === 'OPEN' && t.stage === t.current_stage && !t.decision);
  const sourceClauses = clauses.filter(clause => !clause.heading_only_flag);
  const editionClauses = sourceClauses.filter(clause => clause.instrument_version_id === v.id);
  const selectedClauseCount = editionClauses.length;
  const carriedIds = new Set((state.record.clause_carry_forward || [])
    .filter(link => link.target_version_id === v.id).map(link => link.target_clause_id));
  const carriedCount = editionClauses.filter(clause => carriedIds.has(clause.id)).length;
  const tab = q.get('tab') || 'overview';
  const workflowPath = recordPath(i, v, 'workflow');
  const nextStep = editionNextStep(state.record, v, active, editable, recordPath(i, v, 'clauses'));
  const headerNextStep = tab !== 'workflow' ? renderEditionHeaderNextStep(nextStep, workflowPath) : '';
  const obligationRegisterPath = 'obligations?' + new URLSearchParams({ instrument: i.id });
  let actions = headerNextStep + (editable ? button('edit-version', 'Edit draft version', '', nextStep.shortcut ? '' : 'primary', 'pen') : '');
  actions += link(obligationRegisterPath, 'Linked obligations', 'btn quiet', 'link');
  if (has('AUTHOR') && state.identity.menu.some(item => item.id === 'obligations') &&
      v.approval_status === 'APPROVED' && editionClauses.some(clause => clause.approval_status === 'APPROVED' && clause.clause_status !== 'DELETED')) {
    const newObligationPath = 'obligations/new?' + new URLSearchParams({ instrument: i.id, edition: v.id });
    actions += link(newObligationPath, 'Add obligation', 'btn', 'plus');
  }
  if (editable && !active && v.created_by === state.identity.user.id) actions += button('cancel-draft', 'Cancel draft', '', 'danger', 'x');
  const otherPending = selection.pending.find(pending => pending.id !== v.id);
  if (otherPending)
    actions += link(recordPath(i, otherPending, 'overview'), 'Open pending edition', 'btn');
  const openCorrection = metadata_corrections.find((r) => ['IN_REVIEW', 'REVIEWED'].includes(r.correction_status));
  if (
    editable && i.approval_status === 'DRAFT' &&
    covered(i.regulatory_owner_unit_id, ['AUTHOR'])
  )
    actions += button('edit-instrument', 'Edit draft instrument', '', '', 'pen');
  if (i.approval_status === 'APPROVED' && covered(i.regulatory_owner_unit_id, ['AUTHOR']))
    actions += (selection.pending.length ? '' : button('version', 'New version', '', 'primary', 'plus')) + (openCorrection
      ? link(correctionPath(i, v, openCorrection.id), 'View pending metadata correction', 'btn')
      : button('request-metadata-correction', 'Request metadata correction'));
  const mainTitle = i.short_title || i.title;
  const subtitle = i.short_title && i.short_title !== i.title ? i.title : '';
  const summaryCard = renderInstrumentSummary(state.record, v);
  const statusClassification = `<div class="record-classifications" aria-label="Regulatory and approval status"><div class="record-classification record-classification--position"><span class="record-classification-label">Regulatory position</span>${badge(i.regulatory_status)}<small>${esc(regulatoryPositionDescription(i.regulatory_status))}</small></div><div class="record-classification record-classification--approval"><span class="record-classification-label">Version approval</span>${badge(sourceEditionStatus(v))}<small>${esc(versionApprovalDescription(sourceEditionStatus(v), Boolean(v.current_version_flag)))}</small></div></div>`;
  const hero = `<div class="record-detail-header"><div class="record-detail-heading"><nav class="record-breadcrumb" aria-label="Breadcrumb"><a href="#${esc(libraryReturnPath(i.id))}">Regulatory library</a><span aria-hidden="true">/</span><code>${esc(i.code)}</code></nav><div class="record-title-line"><h1>${esc(mainTitle)}</h1></div>${subtitle ? `<p class="record-subtitle">${esc(subtitle)}</p>` : ''}${statusClassification}</div><nav class="record-shortcuts" aria-label="Related record views">${link(recordPath(i, v, 'versions'), `Source editions (${versions.length})`, 'btn')}${link(recordPath(i, v, 'clauses'), `Clauses (${selectedClauseCount})`, 'btn')}</nav>${actions ? `<div class="record-primary-actions">${actions}</div>` : ''}</div>${summaryCard}`;
  const strip = `<div class="source-edition-strip"><label for="selected-source">Source edition</label><select id="selected-source" name="selected_source_version" aria-label="Source edition">${versions.map((r) => `<option value="${r.id}" ${v.id === r.id ? 'selected' : ''}>Version ${esc(versionLabel(r.version_number))} · ${esc(title(sourceEditionStatus(r)))}${r.current_version_flag ? ' · Current' : ''}</option>`).join('')}</select><span class="small muted">Effective from ${date(v.effective_from)}${v.effective_to ? ' until ' + date(v.effective_to) + ' (exclusive)' : ''}</span>${v.effective_from > localDate() ? '<span class="tag amber">Future effective</span>' : ''}</div>`;
  const approved = selection.approvedEffective;
  let editionNotice = '';
  if (selection.invalidRequest)
    editionNotice += note('The requested edition is unavailable. The source edition shown below was selected from this record’s available editions.', 'warn');
  if (!selection.approved.length) {
    editionNotice += note('No approved source edition is available yet. You are viewing version ' + esc(versionLabel(v.version_number)) + ' · ' + esc(title(sourceEditionStatus(v))) + '.', 'warn');
  } else if (!approved) {
    editionNotice += note('No approved source edition is effective today. This edition is displayed for reference; its approval status and effective dates are shown above.', 'warn');
  } else if (v.id !== approved.id) {
    editionNotice += note('Viewing version ' + esc(versionLabel(v.version_number)) + ' · ' + esc(title(sourceEditionStatus(v))) + '. Approved version ' + esc(versionLabel(approved.version_number)) + ' remains the effective source. ' + link(recordPath(i, approved, tab), 'View approved edition', 'text-link'), v.approval_status === 'DRAFT' ? 'warn' : 'info');
  }
  if (selection.pending.length)
    editionNotice += note(selection.pending.map((pending) => 'Version ' + esc(versionLabel(pending.version_number)) + ' is pending (' + esc(title(pending.approval_status)) + '). ' +
      (pending.id === v.id ? '' : link(recordPath(i, pending, tab), 'Open pending edition ' + versionLabel(pending.version_number), 'text-link'))).join(' ') +
      ' Complete approval or cancel the Draft before creating another edition. Withdrawing to Draft keeps it pending.' +
      (selection.pending.length > 1 ? ' Multiple pending editions were retained from earlier data. Their makers must cancel the extra Drafts before another edition can be submitted.' : ''), 'warn');
  if (v.cancelled_draft)
    editionNotice += note('<strong>Draft cancelled.</strong> ' + esc(v.cancellation_reason) +
      '<br>Cancelled by ' + esc(ref('user', v.cancelled_by)) + ' · ' + dateTime(v.cancelled_at) +
      '. This edition is retained read-only with its source, clauses and earlier workflow history.');
  if (['IN_REVIEW', 'REVIEWED'].includes(v.approval_status)) {
    editionNotice += note('This edition is locked during review. The creator or submitter can withdraw it to Draft. The assigned reviewer or approver can return it for correction.');
  }
  let body = '';
  if (tab === 'versions')
    body = tablePanel(
      table(
        [
          'Version',
          'Version date',
          'Effective',
          'Current',
          'Approval',
          'Clauses',
          'Change summary',
          'Approved by',
        ],
        versions.map((r) => [
          `${link(recordPath(i, r, 'overview'), esc(versionLabel(r.version_number)), 'version-row-link')}${r.id === v.id ? '<span class="version-selected-marker" aria-label="Selected version">◂</span>' : ''}`,
          date(r.version_date),
          `<span class="version-effective-range">${date(r.effective_from)} <span aria-hidden="true">→</span> ${r.effective_to ? date(r.effective_to) : 'open'}</span>`,
          r.current_version_flag ? badge('CURRENT') : '—',
          badge(sourceEditionStatus(r)),
          String(sourceClauses.filter(clause => clause.instrument_version_id === r.id).length),
          esc(r.change_summary || '—'),
          esc(r.approved_by ? ref('user', r.approved_by) : '—'),
        ]),
        { tableClass: 'version-history-table' },
      ),
    );
  else if (tab === 'clauses') body = clauseView(i, v, editable, q);
  else if (tab === 'obligations') body = obligationView(i, versions, clauses, linked_obligations, obligationRegisterPath);
  else if (tab === 'workflow')
    body = panel(
      'Review & approval lifecycle',
      (['DRAFT', 'IN_REVIEW', 'REVIEWED', 'APPROVED'].includes(sourceEditionStatus(v)) ? stepFlow(v.approval_status) : '') +
        renderEditionNextStep(nextStep, v) +
        (v.supersedes_version_id || carriedCount
          ? `<div class="mt16"><h3>Clauses in this edition</h3><p><strong>${carriedCount} carried forward · ${selectedClauseCount - carriedCount} added</strong></p>${['DRAFT', 'IN_REVIEW'].includes(v.approval_status) ? '<p class="small muted">Check the full applicable clause set against the source, including any additions, changes and removals.</p>' : ''}${link(recordPath(i, v, 'clauses'), 'Review clauses', 'text-link')}</div>` : '') +
        '<div class="mt16">' +
        note(
          'The Compliance reviewer and final approver must be different people and independent of the draft contributors.',
        ) + '</div>' +
        `<div class="mt24">${table(
          ['Stage', 'Decision maker', 'Decision', 'Comments'],
          tasks
            .filter((t) => t.entity_id === v.id)
            .map((t) => [
              esc(title(t.stage)),
              esc(t.acted_by || t.assignee_user_id ? ref('user', t.acted_by || t.assignee_user_id) :
                t.required_role ? approvalRoleLabel(t.required_role) + ' role queue' : '—'),
              esc(t.decision || 'Awaiting stage'),
              esc(t.comments || ''),
            ]),
          { summary: false },
        )}</div>`,
      { action: state.identity.menu.some(item => item.id === 'approvals') ? link('approvals', 'My decisions', 'btn small') : '' },
    );
  if (tab === 'workflow' && correction) {
    const canWithdraw = correction.created_by === state.identity.user.id &&
      ['IN_REVIEW', 'REVIEWED'].includes(correction.correction_status) && covered(i.regulatory_owner_unit_id, ['AUTHOR']);
    const eligible = correctionTask && ![correction.created_by,correction.reviewed_by].includes(state.identity.user.id) &&
      covered(i.regulatory_owner_unit_id,[correctionTask.stage === 'COMPLIANCE_REVIEW' ? 'REVIEWER' : 'APPROVER']);
    const canDecide = eligible && correctionTask.assignee_user_id === state.identity.user.id;
    const canReassign = eligible && !state.identity.acting_for;
    const decide = (decision,label) => workflowButton('correction-decision',label,decision,`data-id="${esc(correction.id)}" data-decision="${decision}"`);
    const review = correctionTask?.stage === 'COMPLIANCE_REVIEW';
    const correctionActions = (canWithdraw ? decide('WITHDRAW','Withdraw request') : '') +
      (canDecide ? workflowActionGroup(decide(review?'REVIEW':'APPROVE',review?'Record review':'Approve correction')+
        decide('RETURN','Return for correction')+decide('REJECT','Reject')) : '') + (canReassign ? decide('DELEGATE','Reassign decision') : '');
    body += `<div class="mt24" id="metadata-correction-panel" tabindex="-1">${panel('Metadata correction · ' + title(correction.correction_status),
      `<p><strong>Requested by</strong> ${esc(ref('user', correction.created_by))} · ${dateTime(correction.created_at)}</p>${correctionSummary(correction)}<p><strong>Reason</strong><br>${esc(correction.reason)}</p>${correction.reviewer_id ? `<p class="small muted">Reviewer: ${esc(ref('user', correction.reviewer_id))}${correction.reviewed_by ? ' · Review recorded by ' + esc(ref('user', correction.reviewed_by)) : ''}${correction.approved_by ? ' · Approved by ' + esc(ref('user', correction.approved_by)) : ''}</p>` : ''}<div class="record-actions actions">${correctionActions || '<span class="small muted">This request is retained here with its review history.</span>'}</div>`,
      { action: metadata_corrections.length > 1 ? link(correctionPath(i, v, correction.id, 'history'), 'View request history', 'btn small') : '' })}</div>`;
  }
  if (tab === 'history')
    body =
      panel('Version & activity history', sourceActivity(audit, versions)) +
      (metadata_corrections.length ? `<div class="mt24">${tablePanel(table(
        ['Requested', 'Requested by', 'Changes', 'Reason', 'Status', 'Review'],
        metadata_corrections.map((r) => [dateTime(r.created_at), esc(ref('user', r.created_by)), correctionSummary(r), esc(r.reason), badge(r.correction_status), link(correctionPath(i, v, r.id), 'Open workflow', 'btn small')]),
        { summary: false },
      ), 'Metadata correction history')}</div>` : '') +
      `<div class="mt24">${panel('Status history', sourceActivity(history, versions, 'record-status-history'))}</div>`;
  else if (!['versions', 'clauses', 'obligations', 'workflow'].includes(tab))
    body = `<div class="detail-layout"><div class="stack">${panel('Source integrity', `<div class="stack-sm"><div class="row gap8">${icon('shield')}<span class="small">Source document preserved</span></div><p class="small muted">Regulatory wording and internal interpretation are maintained separately.</p><div class="divider"></div>${link(recordPath(i, v, 'clauses'), selectedClauseCount + ' source Clauses / Para', 'text-link')}${link(recordPath(i, v, 'versions'), versions.length + ' source editions', 'text-link')}${link(workflowPath, 'Review & approval lifecycle', 'text-link')}</div>`)}${panel('Latest activity', sourceActivity(audit.slice(0, 2), versions))}${customDetails(i.custom_answers)}</div></div>`;
  const discussion = panel(
    'Discussion',
    comments
      .map(
        (c) =>
          `<div class="runtime-audit-event">${icon('message')}<div><strong>${esc(ref('user', c.created_by))}</strong><small> · ${dateTime(c.created_at)}</small><p>${esc(c.comment_text)}</p></div></div>`,
      )
      .join('') +
      (covered(i.regulatory_owner_unit_id, [
        'AUTHOR',
        'REVIEWER',
        'APPROVER',
        'CCO',
        'BUSINESS_OWNER',
        'CONTROL_OWNER',
        'EVIDENCE_OWNER',
      ])
        ? `<form id="comment" class="mt16">${field('Add a comment', area('text', '', 'required minlength="3"'))}<button class="btn primary mt16" type="submit">Add comment</button></form>`
        : '<p class="small muted mt16">Your access to this scope is read-only.</p>'),
  );
  return (
    hero +
    `<div id="record-sections" class="record-sections">` +
      (tab === 'overview' ? renderImplementationProgress(state.record.implementation_progress) : '') +
      tabs(
      [
        ['overview', 'Overview'],
        ['versions', 'Versions', versions.length],
        ['clauses', 'Clauses', selectedClauseCount],
        ['obligations', 'Obligations', linked_obligations?.length],
        ['workflow', 'Workflow'],
        ['history', 'History', audit.length + metadata_corrections.length],
      ],
      tab,
      'repository/' + i.id,
      q,
      ) +
      strip +
      `<div class="source-edition-notices">${editionNotice}</div>` +
      body +
      `<div class="mt24">${discussion}</div></div>`
  );
}
