import { documentAccept, documentHint } from '../../core/upload-policy.ts';
import {captureCustom} from '../../ui/dropdown-fields.ts';
import { detailFields } from '../../ui/widgets.ts';
import { wizardActions, validateWizard } from './wizard.ts';
import { state } from '../../core/state.ts';
import { api } from '../../core/api.ts';
import { isPendingEdition } from '../../core/source-editions.ts';
import { orderSourceEdition } from '../../core/clause-order.ts';

import { choosePeople } from '../../core/assignees.ts';
import { uploadSource } from '../../core/documents.ts';
import {
  esc,
  ref,
  title,
  localDate,
  field,
  input,
  select,
  area,
  versionLabel,
  message,
} from '../../ui/components.ts';
import { modal, close, sourceDocumentPreview } from '../../ui/dialog.ts';

import { instrumentForm } from './dialogs.ts';
import { secondaryDomainPicker } from '../../ui/domains.ts';
import { covered } from '../../core/access.ts';
import { approvalRoleLabel, type ApprovalRoute } from '../../core/approval-routing.ts';
import { clausePayload, openClauseDialog } from '../clause-dialog.ts';
import { openImplementationStage } from './implementation-progress.ts';
import { workflowSubmit } from '../../ui/workflow-actions.ts';
import { referenceSelect, referenceAssignee } from '../../ui/reference-options.ts';
import { missingInterpretations, missingInterpretationLinks } from './workflow.ts';
import { interpretationHandlers } from './interpretations.ts';
import { guidedField, guidanceInfo } from '../../ui/field-guidance.ts';
import { instrumentGuidance as guidance } from './guidance.ts';

function nextSourceVersion(versions) {
  const highestMajor = versions.reduce((highest, version) => {
    const major = Number.parseInt(String(version.version_number).split('.')[0], 10);
    return Number.isFinite(major) ? Math.max(highest, major) : highest;
  }, 0);
  return `${highestMajor + 1}.0`;
}

function correctionSummaryForDialog(correction) {
  let before = {}, proposed = {};
  try { before = JSON.parse(correction.before_values_json || '{}'); } catch {}
  try { proposed = JSON.parse(correction.proposed_values_json || '{}'); } catch {}
  const names = {
    official_reference_number: 'Official reference', title: 'Title', short_title: 'Short title',
    applicability_date: 'Applicability date', materiality: 'Materiality',
    regulatory_owner_unit_id: 'Regulatory owner department', interpretation_owner_user_id: 'Interpretation contact',
    keywords: 'Keywords', secondary_domain_ids: 'Additional affected domains',
  };
  return `<div class="metadata-correction-values">${Object.keys(proposed).map((key) => {
    const display = (value) => key === 'secondary_domain_ids'
      ? (value || []).map((id) => state.masters.regulatory_domain.find((domain) => domain.id === id)?.name || id).join(', ') || 'None'
      : key === 'regulatory_owner_unit_id'
        ? ref('organisational_unit', value)
        : key === 'interpretation_owner_user_id'
          ? ref('user', value)
          : value || '—';
    return `<div><strong>${esc(names[key] || title(key))}</strong><span>${esc(display(before[key]))} → ${esc(display(proposed[key]))}</span></div>`;
  }).join('')}</div>`;
}

function openSourceVersionForm(edit = false) {
  const instrument = state.record.instrument;
  const version = edit ? state.view.version : null;
  if (!edit && state.record.versions.some(isPendingEdition))
    throw new Error('An edition is already pending. Open the pending edition and complete approval or cancel the Draft before creating another.');
  if (edit && (!version || version.approval_status !== 'DRAFT' ||
      !covered(instrument.regulatory_owner_unit_id, ['AUTHOR'])))
    throw new Error('Author access to the Draft source edition is required.');
  const initial = edit && !version.supersedes_version_id;
  const approvedVersions = state.record.versions.filter((v) => v.approval_status === 'APPROVED')
    .map((v) => ({...v, name: 'Version ' + versionLabel(v.version_number) + (v.current_version_flag ? ' · Current' : '')}));
  const sourceName = version && state.record.source_documents?.[version.source_document_id];
  modal(edit ? 'Edit draft source version' : 'Add a subsequent source version',
    `<div class="notice">${edit
      ? 'Only this Draft is updated. Existing clauses and uploaded sources are retained. Recheck the clauses against any replacement source before submitting for fresh independent review.'
      : 'The existing approved source and clauses remain available. This edition needs a source, change summary and independent approval.'}</div>
      <div class="grid">
        ${field('Version number', input('version_number', version ? versionLabel(version.version_number) : nextSourceVersion(state.record.versions), 'text', 'required maxlength="30" pattern="[0-9]+\\.[0-9]+"'), 'Use major.minor notation, such as 2.0.')}
        ${guidedField('Version date', input('version_date', version?.version_date || localDate(), 'date', 'required'),
          'Record the publication or revision date printed on this source edition.', 'Use 10 January if the revised edition is dated 10 January and takes effect on 1 February.')}
        ${guidedField('Effective from', input('effective_from', version?.effective_from || localDate(), 'date', 'required'), ...guidance.effective)}
        ${initial ? '<input type="hidden" name="supersedes_version_id" value="">' : guidedField('Supersedes version', select('supersedes_version_id', approvedVersions, version?.supersedes_version_id || instrument.current_version_id, 'name', 'required'),
          'Choose the approved edition this new edition replaces within the same instrument.', 'Select 1.0 when registering its replacement, version 2.0.')}
        ${sourceName ? `<div class="field full"><label>Current source document</label><p>${esc(sourceName)}</p></div>` : ''}
        ${edit ? '' : '<div class="field full"><label class="check-label"><input type="checkbox" name="reuse_source_document"> Use the source document from the selected edition</label><p class="hint" data-predecessor-source></p></div>'}
        ${field(edit ? 'Replacement source document (optional)' : 'New source document', input('source_file', '', 'file', `${edit ? '' : 'required'} ${documentAccept()}`), edit ? 'Leave empty to retain the source document. ' + documentHint() : documentHint(), 'full')}
        ${guidedField('Change summary', area('change_summary', version?.change_summary || '', 'required minlength="5" maxlength="10000"'),
          'Summarise the source changes a reviewer should check against the earlier edition.', 'Version 2.0 replaces the customer notice in Annex A and updates the reporting frequency in paragraph 12.',
          'Explain the source edition and any corrections.', 'full')}
        ${edit ? '' : `<fieldset class="source-version-carry full" aria-labelledby="source-version-carry-title"><legend><span id="source-version-carry-title">Carry forward clauses</span> ${guidanceInfo('Carry forward clauses',
          'Select the earlier clauses you want to copy into this Draft edition. Check the wording and locations in the new source before submitting.',
          'Carry forward an unchanged definitions chapter. For an amended clause, update the copied wording and source page to match the new edition.')}</legend>
          <p class="small muted">Select clauses to bring into this Draft. Clearing a parent also clears its children. Check the wording and page references against the source before submitting. If you upload a replacement source, enter the bank’s interpretation in the new Draft.</p>
          <div data-carry-choices></div><p class="small muted" data-carry-count aria-live="polite"></p></fieldset>`}
      </div>
      ${initial ? '<p class="small muted">For the initial Draft, source and dates also update the draft instrument details. Permanent identifiers remain unchanged.</p>' : ''}`,
    'version', edit ? 'Save draft version' : 'Create Draft version');
  const form = document.querySelector<HTMLFormElement>('#version');
  form.dataset.editVersionId = edit ? version.id : '';
  form.dataset.instrumentId = instrument.id;
  form.dataset.sourceDocumentId = version?.source_document_id || '';
  form.dataset.returnTab = new URLSearchParams(location.hash.split('?')[1]).get('tab') || 'overview';
  if (edit) return;

  const predecessor = form.elements.namedItem('supersedes_version_id') as HTMLSelectElement;
  const reuse = form.elements.namedItem('reuse_source_document') as HTMLInputElement;
  const sourceFile = form.elements.namedItem('source_file') as HTMLInputElement;
  const choices = form.querySelector<HTMLElement>('[data-carry-choices]');
  const count = form.querySelector<HTMLElement>('[data-carry-count]');
  const parents = new Map<string, string>(state.record.clauses.map((clause) => [clause.id, clause.parent_clause_id]));
  const syncSource = () => {
    const selected = approvedVersions.find((entry) => entry.id === predecessor.value);
    const source = selected?.source_document_id || '';
    reuse.disabled = !source;
    sourceFile.required = !(reuse.checked && source);
    sourceFile.disabled = !sourceFile.required;
    form.dataset.sourceDocumentId = sourceFile.disabled ? source : '';
    form.querySelector<HTMLElement>('[data-predecessor-source]').textContent = source
      ? state.record.source_documents?.[source] || 'Use the retained source for a correction to the existing capture.' : '';
  };
  const syncCount = () => {
    const selected = choices.querySelectorAll('input:checked').length;
    count.textContent = selected ? `${selected} ${selected === 1 ? 'clause' : 'clauses'} selected. Parent paths are included.` : '';
  };
  const renderChoices = () => {
    const readyClauses: { id: string; code: string; heading?: string; source_clause_reference?: string; sequence_number?: number }[] =
      state.record.clauses.filter((clause) => clause.instrument_version_id === predecessor.value &&
        clause.approval_status === 'APPROVED' && clause.clause_status !== 'DELETED' && !clause.heading_only_flag);
    const clauses = orderSourceEdition(readyClauses);
    choices.innerHTML = clauses.length ? clauses.map((clause) => `<label class="check-label">
      <input type="checkbox" name="carry_clause_ids" value="${esc(clause.id)}" checked>
      <span>${esc([clause.source_clause_reference, clause.heading || clause.code].filter(Boolean).join(' · '))}</span></label>`).join('')
      : '<p class="small muted">No approved clauses are available in the selected edition.</p>';
    syncCount();
    syncSource();
  };
  predecessor.addEventListener('change', renderChoices);
  reuse.addEventListener('change', syncSource);
  choices.addEventListener('change', (event) => {
    const changed = event.target as HTMLInputElement;
    const controls = Array.from(choices.querySelectorAll<HTMLInputElement>('input'));
    if (changed.checked) {
      const byId = new Map(controls.map((control) => [control.value, control]));
      const visited = new Set<string>();
      for (let id = parents.get(changed.value); id && !visited.has(id); id = parents.get(id)) {
        visited.add(id);
        const parent = byId.get(id);
        if (parent) parent.checked = true;
      }
    } else {
      for (const control of controls) {
        const visited = new Set<string>();
        for (let id = parents.get(control.value); id && !visited.has(id); id = parents.get(id)) {
          if (id === changed.value) {
            control.checked = false;
            break;
          }
          visited.add(id);
        }
      }
    }
    syncCount();
  });
  renderChoices();
}

export function repositoryHandlers({ render, loadIdentity, loginView }) {
  const interpretations = interpretationHandlers(render);
  return {
    actions: {
      ...wizardActions(),
      ...interpretations.actions,
      'implementation-stage': openImplementationStage,
      'clear-repository-filters': async () => {
        if (location.hash === '#repository') await render();
        else location.hash = 'repository';
      },
      instrument: () => {
        location.hash = 'repository/new';
      },
      'source-document-preview': ({ id, name }) => sourceDocumentPreview(id, name),
      'edit-instrument': () => instrumentForm(true),
      'request-metadata-correction': async () => {
        const i = state.record.instrument;
        const authorCandidates = await choosePeople('AUTHOR', i.regulatory_owner_unit_id);
        const reviewers = await choosePeople('REVIEWER', i.regulatory_owner_unit_id, [state.identity.user.id]);
        const approvers = await choosePeople('APPROVER', i.regulatory_owner_unit_id, [state.identity.user.id]);
        modal(
          'Request metadata correction',
          `<div class="notice">The regulator, instrument type and primary domain form the permanent ID. Use a new source edition for source document, issue date or effective date changes. Contact an administrator for confidentiality changes.</div>
            <div class="grid">
              ${field('Title', area('title', i.title || '', 'rows="2" required maxlength="500"'), '', 'full')}
              ${field('Short title', input('short_title', i.short_title || '', 'text', 'maxlength="250"'))}
              ${guidedField('Official reference number', input('official_reference_number', i.official_reference_number || '', 'text', 'maxlength="150"'), ...guidance.reference)}
              ${guidedField('Materiality', select('materiality', ['CRITICAL','HIGH','MEDIUM','LOW'].map((id) => ({id,name:title(id)})), i.materiality, 'name', 'required'), ...guidance.materiality)}
              ${guidedField('Applicability date', input('applicability_date', i.applicability_date || '', 'date'), ...guidance.applicability)}
              ${guidedField('Regulatory owner department', referenceSelect('regulatory_owner_unit_id', 'organisational_unit', i.regulatory_owner_unit_id, 'required', undefined, {format: 'hierarchy', authorScope: true}), ...guidance.owner)}
              ${guidedField('Interpretation contact', select('interpretation_owner_user_id', authorCandidates, i.interpretation_owner_user_id, 'full_name', referenceAssignee('AUTHOR', 'regulatory_owner_unit_id')), ...guidance.contact, 'Optional. Any Author scoped to the department can propose interpretations.')}
              ${field('Keywords', area('keywords', i.keywords || ''), 'Search terms used to find this instrument.', 'full')}
              ${secondaryDomainPicker(state.masters.regulatory_domain, (state.record.secondary_domains || []).map((domain) => domain.id), i.primary_domain_id)}
              ${guidedField('Reason for correction', area('reason', '', 'required minlength="10" maxlength="10000"'),
                'Identify the incorrect register value and cite what supports the correction.', 'The circular header shows reference RBI/2026-27/12. The register entry omitted its final digit.',
                'Explain why the approved register metadata is incorrect.', 'full')}
              ${field('Compliance reviewer', select('reviewer_id', reviewers, '', 'full_name', 'required ' + referenceAssignee('REVIEWER', '', true, i.regulatory_owner_unit_id)))}
              ${field('Final approver', select('approver_id', approvers, '', 'full_name', 'required ' + referenceAssignee('APPROVER', '', true, i.regulatory_owner_unit_id)))}
            </div>
            <p class="small muted">The requester, reviewer and final approver must be different people. Changes take effect on final approval. An optional contact needs Author access in the proposed owner department. To transfer the source, you need Author access in both departments.</p>`,
          'metadata-correction',
          'Submit correction for review',
        );
      },
      version: () => openSourceVersionForm(),
      'edit-version': () => openSourceVersionForm(true),
      'cancel-draft': () => {
        const v = state.view.version, i = state.record.instrument;
        if (v.approval_status !== 'DRAFT' || v.created_by !== state.identity.user.id ||
            !covered(i.regulatory_owner_unit_id, ['AUTHOR']))
          throw new Error('Only the maker with Author access can cancel this Draft.');
        modal('Cancel draft edition',
          `<div class="notice">Cancel version ${esc(versionLabel(v.version_number))} permanently. Its source, clauses, reason and earlier review history remain available. This edition cannot be reopened.${!v.supersedes_version_id ? ' Cancelling the initial Draft also closes this unapproved instrument.' : ' The approved source remains unchanged; another edition can then be created.'}</div>` +
          field('Reason for cancellation', area('reason', '', 'required minlength="10" maxlength="10000"'), 'Explain why this Draft is being abandoned (at least 10 characters).'),
          'cancel-draft', 'Cancel draft');
        document.querySelector<HTMLFormElement>('#cancel-draft').dataset.versionId = v.id;
      },
      clause: ({ id }) => {
        const v = state.view.version,
          c = state.record.clauses.find((c) => c.id === id) || {};
        state.view.editClause = id;
        openClauseDialog([{
          id: v.id,
          instrument_id: state.record.instrument.id,
          name: `${state.record.instrument.code} · Version ${versionLabel(v.version_number)}`,
          clauses: state.record.clauses.filter((row) => row.instrument_version_id === v.id),
        }], 'clause', c);
      },
      'submit-version': async ({ exception }, trigger: HTMLElement) => {
        const i = state.record.instrument,
          v = state.view.version;
        const missing = missingInterpretations(state.record, v);
        if (missing.length && exception !== 'true') throw new Error('Add the bank interpretations or open the exception request.');
        const exceptionFields = missing.length ? `<p>These clauses will require a separate bank interpretation approval.</p>
          ${missingInterpretationLinks(state.record, v, missing)}
          ${guidedField('Reason for requesting an exception', area('interpretation_exception_reason', '', 'required minlength="10" maxlength="10000"'),
            'Explain why the source needs review now while some bank interpretations are incomplete. Identify the affected clauses and follow-up.',
            'The circular’s start date is imminent. Clauses 8 and 9 await input from Legal and will be submitted for interpretation review separately.')}
          <label class="check-label"><input type="checkbox" name="confirm_interpretation_exception" required>I confirm these interpretations are pending and request approval of the source edition with this exception.</label>` : '';
        const preparers = [v.created_by, state.identity.user.id, ...(v.preparer_ids || [])];
        const route: ApprovalRoute | undefined = state.record.approval_template || undefined;
        const [reviewers, approvers] = await Promise.all([
          choosePeople('REVIEWER', i.regulatory_owner_unit_id, preparers),
          route ? Promise.resolve([]) : choosePeople('APPROVER', i.regulatory_owner_unit_id, preparers),
        ]);
        if (!trigger.isConnected) return;
        if (route ? !reviewers.length : !reviewers.some(reviewer => approvers.some(approver => approver.id !== reviewer.id))) {
          modal('Review assignments unavailable',
            route ? '<p>Ask an Admin to arrange an independent Compliance reviewer in the owning department’s scope.</p>' :
              '<p>Submission needs two different eligible people in the owning department’s scope. Ask an Admin to check the Compliance reviewer and final approver role assignments.</p>');
          return;
        }
        const finalApproval = route
          ? input('approval_template_version_id', route.id, 'hidden') +
            `<p><strong>Final approval</strong> · ${esc(approvalRoleLabel(route.final_role))} role queue <small>(template version ${esc(route.version)})</small></p>`
          : guidedField('Final approver', select('approver_id', approvers, '', 'full_name', 'required'),
            'Choose the separate approver who makes the final decision after Compliance review.',
            'If Asha reviews the draft edition, choose another eligible person to decide whether to approve it.',
            'Choose a different person. Their task opens after the reviewer records their review.');
        modal(
          missing.length ? 'Request interpretation exception' : 'Submit for Compliance review',
          `${guidedField('Compliance reviewer', select('reviewer_id', reviewers, '', 'full_name', 'required'),
            'Choose an eligible independent reviewer to check the source and its recorded clauses before approval.',
            'Assign a reviewer who did not prepare this edition to compare the clause wording and references with the original PDF.',
            'This person receives the first task in My decisions.')}
          ${finalApproval}
          ${field('Submission notes', area('comments', '', 'required minlength="3"'))}${exceptionFields}`,
          'submit-version',
          missing.length ? 'Send exception for review' : 'Send to Compliance reviewer',
          'Edition ' + versionLabel(v.version_number) + ' · ' + i.code,
          trigger,
        );
        document.querySelector<HTMLFormElement>('#submit-version').dataset.versionId = v.id;
      },
      decision: async ({ decision }, trigger: HTMLElement) => {
        const v = state.view.version;
        const isReview = decision === 'REVIEW';
        const isApproval = decision === 'APPROVE';
        const confirmClauseSet = isReview && Boolean(v.supersedes_version_id);
        const actionLabel = isReview ? 'Record Compliance review' : isApproval ? 'Approve source edition' : title(decision) + ' version';
        let extra = '';
        const missing = missingInterpretations(state.record, v);
        if ((isReview || isApproval) && missing.length) {
          const active = state.record.tasks.find(task => task.entity_id === v.id && task.workflow_status === 'OPEN');
          if (!active?.interpretation_exception_reason) throw new Error('Return this edition to Draft to resolve the missing interpretations.');
          extra = `<div class="notice"><strong>Interpretation exception</strong><p>${esc(active.interpretation_exception_reason)}</p>
            ${missingInterpretationLinks(state.record, v, missing)}</div>
            <label class="check-label"><input type="checkbox" name="confirm_interpretation_exception" required>I ${isApproval ? 'approve' : 'accept for final approval'} the exception for the listed clauses.</label>`;
        }
        const task = state.record.tasks.find(
              (t) =>
                t.entity_id === v.id &&
                t.workflow_status === 'OPEN' &&
                t.stage === t.current_stage &&
                !t.decision,
        );
        const final = isReview && task && state.record.tasks.find(
          row => row.instance_id === task.instance_id && row.stage === 'FINAL_APPROVAL' && !row.decision);
        if (task?.required_role && decision !== 'WITHDRAW') extra += input('task_id', task.id, 'hidden');
        if (decision === 'DELEGATE') {
          if (!task) throw new Error('The assigned decision is no longer open.');
          if (task.required_role && !task.assignee_user_id)
            throw new Error('This decision is available to eligible users in the role queue.');
          const role = task.stage === 'COMPLIANCE_REVIEW' ? 'REVIEWER' : 'APPROVER';
          const exclude = [
            task.assignee_user_id,
            v.created_by,
            v.reviewed_by,
            task.started_by,
            ...(v.preparer_ids || []),
            ...state.record.tasks
              .filter((t) => t.instance_id === task.instance_id && t.stage !== task.stage && !t.decision)
              .map((t) => t.assignee_user_id),
          ];
          extra = field(
            'Assign to',
            select(
              'delegate_user_id',
              await choosePeople(role, state.record.instrument.regulatory_owner_unit_id, exclude),
              '',
              'full_name',
              'required',
            ),
          ) + input('task_id',task.id,'hidden');
        }
        if (!trigger.isConnected) return;
        modal(
          decision === 'DELEGATE' ? 'Reassign decision' : actionLabel,
          detailFields([
            ['Source', esc(state.record.instrument.title), true],
            ['Version', esc(versionLabel(v.version_number))],
            ['Submitted by', esc(ref('user', task?.started_by || v.created_by))],
            ['Decision maker', esc(state.identity.user.full_name)],
            ['Decision', esc(decision === 'DELEGATE' ? 'Reassign decision' : title(decision))],
          ]) +
            `<div class="divider"></div>${decision === 'WITHDRAW' ? '<div class="notice">Withdraw this submission to Draft for editing. Current review is closed; submitting again starts a fresh independent review.</div>' : ''}${extra}${field(
              'Decision and rationale',
              area('comments', '', 'required minlength="3"'),
            )}${isReview || isApproval ? `<label class="check-label mt24"><input type="checkbox" ${confirmClauseSet ? 'name="confirm_clause_completeness"' : ''} required>I confirm I am independent of the draft contributors${isApproval ? ' and reviewer' : ''} and have ${confirmClauseSet ? 'checked the complete applicable clause set against the source, including additions, changes and removals.' : 'reviewed the source and Clauses / Para.'}</label>` : ''}`,
          'decision',
          workflowSubmit(isReview || isApproval ? actionLabel : decision === 'DELEGATE' ? 'Reassign decision' : 'Record ' + title(decision), decision),
          isReview ? (final?.required_role ? 'Recording this review opens final approval for the ' +
            approvalRoleLabel(final.required_role) + ' role.' : 'Recording this review sends final approval to the named approver’s My decisions queue.') : '',
          trigger,
        );
        const form = document.querySelector<HTMLFormElement>('#decision');
        form.dataset.versionId = v.id;
        form.dataset.decision = decision;
      },
      'correction-decision': async ({ decision, id }, trigger) => {
        const correction = state.record.metadata_corrections.find((row) => row.id === id);
        if (!correction) throw new Error('This metadata correction is no longer available. Refresh the record.');
        state.view.correctionDecision = decision;
        let extra = '';
        if (decision === 'DELEGATE') {
          const task = state.record.tasks.find((row) => row.entity_id === id && row.workflow_status === 'OPEN' && row.stage === row.current_stage && !row.decision);
          if (!task) throw new Error('The assigned decision task is no longer open.');
          const role = task.stage === 'COMPLIANCE_REVIEW' ? 'REVIEWER' : 'APPROVER';
          const exclude = [task.assignee_user_id, correction.created_by, correction.reviewed_by,
            ...state.record.tasks.filter((row) => row.instance_id === task.instance_id && row.stage !== task.stage && !row.decision).map((row) => row.assignee_user_id)];
          extra = field('Assign to', select('delegate_user_id', await choosePeople(role, state.record.instrument.regulatory_owner_unit_id, exclude), '', 'full_name', 'required')) + input('task_id',task.id,'hidden');
        }
        if (!trigger.isConnected) return;
        modal(
          decision === 'DELEGATE' ? 'Reassign decision' : title(decision) + ' metadata correction',
          `<p><strong>Requester</strong> ${esc(ref('user', correction.created_by))}</p>${correctionSummaryForDialog(correction)}<p><strong>Reason for correction</strong><br>${esc(correction.reason)}</p>${extra}${field('Decision and rationale', area('comments', '', 'required minlength="3" maxlength="10000"'), '', 'full')}${['REVIEW', 'APPROVE'].includes(decision) ? '<label class="check-label mt24"><input type="checkbox" required>I confirm that I am independent of the requester and reviewed the proposed register changes.</label>' : ''}`,
          'correction-decision',
          workflowSubmit(decision === 'DELEGATE' ? 'Reassign decision' : 'Record ' + title(decision), decision),
          '',
          trigger,
        );
        const form = document.querySelector<HTMLFormElement>('#correction-decision');
        if (form) form.dataset.correctionId = id;
      },
      activate: async () => {
        await api('/versions/' + state.view.version.id + '/activate', 'POST', {});
        message('Approved effective source is now current. Previous history is retained.');
        await render();
      },
    },
    forms: {
      ...interpretations.forms,
      'cancel-draft': async (form) => {
        const result = await api('/versions/' + form.dataset.versionId + '/cancel', 'POST', Object.fromEntries(new FormData(form)));
        close();
        message(result.message);
        await render();
      },
      filters: async (form: HTMLFormElement) => {
        const query = new URLSearchParams();
        for (const [key, value] of new FormData(form)) {
          if (typeof value === 'string' && value) query.set(key, value);
        }
        const more = form.querySelector<HTMLDetailsElement>('.filter-more');
        if (more?.open) {
          more.open = false;
          more.querySelector('summary')?.focus();
        }
        location.hash = 'repository?' + query;
      },
      instrument: async (form) => {
        if (form.dataset.wizard !== undefined && !validateWizard(form)) return;
        const formData = new FormData(form);
        const values: Record<string, any> = Object.fromEntries(formData);
        values.custom_fields = captureCustom(form,values);
        values.secondary_domain_ids = formData.getAll('secondary_domain_ids');
        delete values.source_file;
        for (const key of [
          'official_reference_number',
          'short_title',
          'applicability_date',
          'keywords',
          'interpretation_owner_user_id',
        ])
          if (!values[key]) values[key] = null;
        if (state.view.editInstrument) {
          for (const key of [
            'regulator_id',
            'regulatory_owner_unit_id',
            'confidentiality_class_id',
          ])
            values[key] = state.record.instrument[key];
          values.primary_domain_id = state.record.instrument.primary_domain_id;
          values.source_document_id = state.record.instrument.source_document_id;
        }
        if (form.elements.source_file.files.length) {
          values.source_document_id = (await uploadSource(form)).id;
        }
        const family=Object.fromEntries(Object.keys(values).filter(key=>key.startsWith('family_')).map(key=>[key,values[key]]));
        for(const key of Object.keys(family))delete values[key];
        const result = await api(
          form.dataset.familyParent?'/notification-families/'+form.dataset.familyParent+'/amendments':state.view.editInstrument ? '/instruments/' + state.record.instrument.id : '/instruments',
          state.view.editInstrument ? 'PUT' : 'POST',
          form.dataset.familyParent?{instrument:values,reviewer_id:family.family_reviewer_id,approver_id:family.family_approver_id,relationship_type:family.family_relationship_type,basis:family.family_basis,effective_from:values.effective_date}:values,
        );
        close();
        message('Draft instrument saved. Add Clauses / Para to its source version next.');
        location.hash = 'repository/' + result.id;
        await render();
      },
      version: async (form) => {
        const fields = new FormData(form);
        const values: Record<string, any> = Object.fromEntries(fields);
        delete values.source_file;
        delete values.reuse_source_document;
        const editId = form.dataset.editVersionId;
        if (!editId) values.carry_clause_ids = fields.getAll('carry_clause_ids');
        values.supersedes_version_id = values.supersedes_version_id || null;
        values.source_document_id = form.dataset.sourceDocumentId;
        if (!form.elements.source_file.disabled && form.elements.source_file.files.length) values.source_document_id = (await uploadSource(form)).id;
        if (!values.source_document_id) throw new Error('Choose a source document for this edition.');
        const result = await api(editId ? '/versions/' + editId : '/instruments/' + form.dataset.instrumentId + '/versions',
          editId ? 'PUT' : 'POST', values);
        const path = 'repository/' + form.dataset.instrumentId + '?' + new URLSearchParams({
          version: result.id, tab: result.carried_clause_count ? 'clauses' : form.dataset.returnTab,
        });
        close();
        location.hash = path;
        message(result.message || (result.carried_clause_count
          ? `Draft created. ${result.carried_clause_count} ${result.carried_clause_count === 1 ? 'clause' : 'clauses'} carried forward.`
          : 'New Draft source version created.'));
        await render();
      },
      clause: async (form) => {
        const values = clausePayload(form);
        const result = await api(
          '/versions/' +
            state.view.version.id +
            '/clauses' +
            (state.view.editClause ? '/' + state.view.editClause : ''),
          state.view.editClause ? 'PUT' : 'POST',
          values,
        );
        close();
        message('Source wording and bank interpretation saved separately.');
        const query = new URLSearchParams({ version: state.view.version.id, tab: 'clauses', clause: result.id });
        location.hash = 'repository/' + state.record.instrument.id + '?' + query;
        await render();
      },
      'submit-version': async (form) => {
        const data = new FormData(form);
        const values = Object.fromEntries(data);
        if (values.reviewer_id === values.approver_id)
          throw new Error('Choose a different person for final approval.');
        await api(
          '/versions/' + form.dataset.versionId + '/submit',
          'POST',
          { ...values, confirm_interpretation_exception: data.has('confirm_interpretation_exception') },
        );
        close();
        if (data.has('confirm_interpretation_exception')) {
          message('Submitted with an interpretation exception for Compliance review.', 'exception');
        } else {
          message('Submitted. The Compliance reviewer can open this edition from My decisions.');
        }
        await render();
      },
      'metadata-correction': async (form) => {
        const formData = new FormData(form);
        const values: Record<string, any> = Object.fromEntries(formData);
        values.secondary_domain_ids = formData.getAll('secondary_domain_ids');
        for (const key of ['official_reference_number','short_title','applicability_date','keywords','interpretation_owner_user_id'])
          if (!values[key]) values[key] = null;
        const result = await api('/instruments/' + state.record.instrument.id + '/metadata-corrections', 'POST', values);
        close();
        location.hash = 'repository/' + state.record.instrument.id + '?tab=workflow&correction=' + result.id;
        message('Metadata correction submitted for independent Compliance review.');
        await render();
      },
      'correction-decision': async (form) => {
        const correctionId = form.dataset.correctionId;
        await api('/metadata-corrections/' + correctionId + '/decision', 'POST', {
          ...Object.fromEntries(new FormData(form)), decision: state.view.correctionDecision,
        });
        close();
        message('Metadata correction decision recorded in the audit history.');
        await render();
      },
      decision: async (form) => {
        const decision = form.dataset.decision;
        const data = new FormData(form);
        await api('/versions/' + form.dataset.versionId + '/decision', 'POST', {
          ...Object.fromEntries(data), decision,
          confirm_interpretation_exception: data.has('confirm_interpretation_exception'),
          confirm_clause_completeness: data.has('confirm_clause_completeness'),
        });
        close();
        const feedback = {
          REVIEW: 'Compliance review recorded. The final approver can now open this edition from My decisions.',
          APPROVE: 'Source edition approved. The decision is recorded in History.',
          WITHDRAW: 'Submission withdrawn to Draft. Edit the edition and submit for fresh review. The earlier workflow history is retained.',
          RETURN: 'Edition returned to Draft for correction and fresh review.',
        };
        message(feedback[decision] || 'Decision recorded with audit history.');
        await render();
      },
      comment: async (form) => {
        await api(
          '/instruments/' + state.record.instrument.id + '/comments',
          'POST',
          Object.fromEntries(new FormData(form)),
        );
        message('Comment added.');
        await render();
      },
    },
  };
}
