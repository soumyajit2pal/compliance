"""Scoped workflow recovery. Business actions still use their own decision services."""
import json
from datetime import date

import sqlalchemy as sa
from fastapi import Depends, HTTPException, Query
from pydantic import Field

from . import delivery as d, delivery_early_review as early, delivery_proof_requests as proof
from . import business_ids, models as m, obligations as obl, repository as repo, team_workflow
from .access import WORKFLOW_ADMIN_ROLES, actor_for, workflow_admin_covers
from .delivery_schemas import AssignmentEdit, CancellationRequest, Extension, Mutation, WorkReassignment
from .events import audit, history, notify, now
from .mail_admin import requeue_job
from .mail_queue import EVENT_LIFETIME
from .schemas import Decision
from .obligation_schemas import ObligationDecision
from .organisation_labels import unit_label

PATH = '/api/workflow-administration'
CLOSED = {'COMPLETED', 'CANCELLED'}
EXTENSION_STATUSES = ('IN_REVIEW', 'REVIEWED')


class Reason(Mutation):
    reason: str = Field(min_length=10, max_length=10000)


class PeriodCorrection(Reason):
    period_from: date
    period_to: date


class Handover(Reason):
    recipient_id: str = Field(min_length=1, max_length=36)


class Cancellation(CancellationRequest):
    replacement_reference: str | None = Field(default=None, max_length=240)


def require_role(actor):
    d.fail(not actor.delegation, 'Switch to your own account to use Workflow Administration.', 403)
    actor.require(WORKFLOW_ADMIN_ROLES)


def work_id(db, reference):
    action = m.action.c
    identifier = db.execute(sa.select(action.id).where(sa.or_(
        action.id == reference, action.code == reference.upper()))).scalar_one_or_none()
    d.fail(identifier, 'Work assignment not found in your workflow administration scope.', 404)
    return identifier


def require_lead(actor, obligation):
    d.fail(workflow_admin_covers(actor, obligation['regulatory_owner_unit_id']),
           'Routing an independent decision requires Workflow Administrator scope for the lead regulatory department.', 403)


def eligible_decider(db, identifier, role, action, obligation, excluded=()):
    candidate = obl.eligible(db, identifier, role, obligation['regulatory_owner_unit_id'], excluded)
    d.read(db, candidate, action['id'])
    obl.require_citations(db, candidate, obligation['id'])
    return candidate


def extensions(db, action):
    c = m.due_date_history.c
    return d.allrows(db, m.due_date_history, sa.and_(c.action_id == action['id'], c.approval_status.in_(EXTENSION_STATUSES)))


def decision_tasks(db, action):
    workflow, task = m.workflow_instance.c, m.workflow_action.c
    ext = {row['id']: row for row in extensions(db, action)}
    match = sa.and_(workflow.entity_type == 'action_cancellation', workflow.entity_id == action['id'])
    if ext:
        match = sa.or_(match, sa.and_(workflow.entity_type == 'action_extension', workflow.entity_id.in_(ext)))
    rows = db.execute(sa.select(m.workflow_action, workflow.entity_type, workflow.entity_id, workflow.started_by)
        .join(m.workflow_instance, workflow.id == task.instance_id)
        .where(match, workflow.record_status == 'OPEN', workflow.current_stage == task.stage, task.decision.is_(None))
        .order_by(task.due_at, task.id)).mappings()
    return [(dict(row), ext.get(row['entity_id'])) for row in rows]


def participants(action, actor):
    return actor.parties | {action['created_by'], action['owner_user_id']}


def review_participants(db, actor, action, *, exclude_admin=True):
    # The replacement must be able to review the existing proof and any pending result.
    proof_item, link = m.evidence_item.c, m.evidence_link.c
    uploads = db.execute(sa.select(proof_item.uploaded_by).join(m.evidence_link, link.evidence_id == proof_item.id)
        .where(link.action_id == action['id'], proof_item.evidence_status.in_(['SUBMITTED', 'ACCEPTED']))).scalars()
    v = m.action_validation.c
    recorders = db.execute(sa.select(v.recorded_by).where(v.action_id == action['id'], v.decision == 'PENDING')).scalars()
    execution, check, mapping = m.control_execution.c, m.action_control_result.c, m.action_control_link.c
    performers = db.execute(sa.select(execution.performed_by)
        .join(m.action_control_result, check.execution_id == execution.id)
        .join(m.action_control_link, mapping.id == check.link_id)
        .where(mapping.action_id == action['id'], check.decision == 'PENDING')).scalars()
    active_early = early.pending(db, action['id'])
    contributors = {request['assignee_user_id'] for request in proof.pending(db, action['id'])}
    excluded = {action['created_by'], action['owner_user_id'], *contributors, *uploads, *recorders, *performers}
    if active_early:
        excluded.update([active_early['started_by'], active_early['requester_id']])
    return excluded | (actor.parties if exclude_admin else set())


def decision_exclusions(db, actor, action, task, request, *, exclude_admin=True):
    excluded = {action['created_by'], action['owner_user_id'], task['started_by'],
                *team_workflow.other_assignees(db, task)}
    if request:
        excluded.update([request['requested_by'], request['reviewed_by']])
    if exclude_admin:
        excluded.update(actor.parties)
    return excluded


def reassign_decision(db, actor, identifier, task_id, payload):
    action, obligation = d.read(db, actor, identifier, True, administrative=True)
    d.revision(action, payload)
    require_lead(actor, obligation)
    d.fail(action['record_status'] in d.OPEN, 'This assignment has closed.', 409)
    pair = next(((task, request) for task, request in decision_tasks(db, action) if task['id'] == task_id), None)
    d.fail(pair, 'This decision is no longer waiting for a recipient.', 409)
    task, request = pair
    if request:
        d.require_work_not_on_hold(db, action)
    d.fail(not task.get('required_role'), 'This decision belongs to a role queue. Manage eligibility in Users & access.', 409)
    role = team_workflow.decision_role(task['stage'])
    d.fail(role, 'This stage has its own decision process.', 409)
    excluded = decision_exclusions(db, actor, action, task, request) | {task['assignee_user_id']}
    candidate = eligible_decider(db, payload.recipient_id, role, action, obligation, excluded)
    event = ('action_extension', task['entity_id'],
             'EXTENSION_REVIEW' if role == 'REVIEWER' else 'EXTENSION_APPROVAL') if request else (
                 'action', identifier, 'ACTION_CANCELLATION_REQUESTED')
    team_workflow.reassign(db, actor, task['entity_type'], task['entity_id'] if request else task['instance_id'],
                           task, candidate.id, payload.reason, notification=event)
    d.update(db, actor, action, {}, 'WORK_DECISION_REASSIGNED', payload.reason)
    return {'ok': True}


def partial_review(db, action):
    submission = d.latest(db, action)
    if not submission:
        return False
    evidence, check = m.action_evidence_decision.c, m.action_control_result.c
    return bool(db.execute(sa.select(sa.literal(1)).where(sa.or_(
        sa.exists().where(evidence.submission_id == submission['id']),
        sa.exists().where(check.submission_id == submission['id'], check.decision != 'PENDING')))).first())


def reviewer_recovery(db, actor, identifier, payload, *, return_only=False):
    action, obligation = d.read(db, actor, identifier, True, administrative=True)
    d.revision(action, payload)
    require_lead(actor, obligation)
    d.fail(not actor.parties & {action['created_by'], action['owner_user_id']},
           'Request help from a Workflow Administrator independent of the maker and work owner.', 403)
    d.fail(action['record_status'] in d.OPEN, 'This assignment has closed.', 409)
    d.fail(not d.pending_cancellation(db, identifier), 'Resolve the cancellation decision first.', 409)
    old_reviewer = action['reviewer_user_id']
    active_early = early.pending(db, identifier)
    if return_only:
        d.fail(action['record_status'] == 'PENDING_VALIDATION' or active_early,
               'There is no submission waiting for review.', 409)
        if active_early:
            early.finish(db, actor, active_early, 'RETURNED', payload.reason)
            d.update(db, actor, action, {}, 'EARLY_REVIEW_RETURNED', payload.reason)
            notify(db, 'action', identifier, action['owner_user_id'], 'ACTION_EARLY_REVIEW_RETURNED',
                   active_early['id'] + ':RETURNED')
        else:
            d.update(db, actor, action, {'record_status': 'IN_PROGRESS', 'evidence_status': 'CHANGES_REQUIRED'},
                     'RETURN', payload.reason)
            notify(db, 'action', identifier, action['owner_user_id'], 'ACTION_RETURN',
                   identifier + ':admin-return:' + str(action['edit_revision']))
        audit(db, actor, 'action', identifier, 'ADMIN_REVIEW_RETURNED', reason=payload.reason)
        return {'ok': True}

    d.fail(not any(req['approval_status'] == 'IN_REVIEW' for req in extensions(db, action)),
           'Route or resolve the pending internal target review before changing the work reviewer.', 409)
    excluded = review_participants(db, actor, action) | {old_reviewer}
    recipient = eligible_decider(db, payload.recipient_id, 'REVIEWER', action, obligation, excluded)
    returned = action['record_status'] == 'PENDING_VALIDATION' and partial_review(db, action)
    values = {'reviewer_user_id': recipient.id, 'edit_revision': action['edit_revision'] + 1}
    if returned:
        values.update(record_status='IN_PROGRESS', evidence_status='CHANGES_REQUIRED')
    old = {key: action[key] for key in values}
    audit(db, actor, 'action', identifier, 'WORK_REVIEWER_REASSIGNED', old=old, new=values, reason=payload.reason)
    db.execute(m.action.update().where(m.action.c.id == identifier).values(**values))
    if returned:
        history(db, actor, 'action', identifier, action['record_status'], 'IN_PROGRESS', payload.reason)
        audit(db, actor, 'action', identifier, 'RETURN', old=old, new=values, reason=payload.reason)
        notify(db, 'action', identifier, action['owner_user_id'], 'ACTION_RETURN',
               f"{identifier}:review-handover:{values['edit_revision']}:return")
    if active_early:
        task = repo.one(db, m.workflow_action, active_early['task_id'])
        team_workflow.reassign(db, actor, early.KIND, active_early['id'], task, recipient.id, payload.reason,
                               notification=('action', identifier, 'ACTION_EARLY_REVIEW_REQUESTED'))
    else:
        event = 'ACTION_REVIEW_REQUIRED' if action['record_status'] == 'PENDING_VALIDATION' and not returned else 'ACTION_ASSIGNMENT_UPDATED'
        notify(db, 'action', identifier, recipient.id, event, f"{identifier}:review-handover:{values['edit_revision']}")
    if old_reviewer:
        notify(db, 'action', identifier, old_reviewer, 'ACTION_ASSIGNMENT_REMOVED',
               f"{identifier}:review-handover:{values['edit_revision']}:previous")
    return {'ok': True, 'returned': returned}


def linked_reference(db, actor, identifier, events, key):
    for event in events:
        linked_id = json.loads(event['new_value'] or '{}').get(key)
        if not linked_id or linked_id == identifier:
            continue
        try:
            record, _ = d.read(db, actor, linked_id, administrative=True)
        except HTTPException as error:
            if error.status_code not in {403, 404}:
                raise
            continue
        return {'id': linked_id, 'code': record['code'], 'status': record['record_status'],
                'cancellation_pending': bool(d.pending_cancellation(db, linked_id))}
    return None


def replacement_events(db, identifier):
    event = m.audit_log.c
    return d.allrows(db, m.audit_log, sa.and_(event.entity_type == 'action', event.entity_id == identifier,
        event.action.in_(['ASSIGNED', 'ASSIGNMENT_REPLACEMENT_LINKED', 'WORK_REPLACEMENT_SELECTED'])))


def cancel(db, actor, identifier, payload):
    action, _ = d.read(db, actor, identifier, administrative=True)
    replacement_id = None
    if payload.replacement_reference:
        replacement_id = work_id(db, payload.replacement_reference)
        d.fail(identifier != replacement_id, 'Choose a different work assignment as the replacement.')
        replacement, _ = d.read(db, actor, replacement_id, administrative=True)
        # Use one root/action lock order for the pair, including assignments on different obligations.
        originals = [obl.record(db, row['obligation_id']) for row in (action, replacement)]
        for row in sorted(originals, key=lambda x: (x['code'], x['id'])):
            obl.record(db, row['id'], True)
        for item in sorted((identifier, replacement_id)):
            repo.one(db, m.action, item, True)
        replacement, replacement_obligation = d.read(db, actor, replacement_id, administrative=True)
        d.fail(replacement['record_status'] in d.OPEN and not d.pending_cancellation(db, replacement_id),
               'Choose a replacement that is active and free of a cancellation hold.', 409)
        action, obligation = d.read(db, actor, identifier, administrative=True)
        d.require_cutover_replacement(db, actor, action, obligation, replacement_obligation,
            replacement['owner_unit_id'], replacement['period_from'], replacement['period_to'], existing_id=replacement_id)
        replacements = replacement_events(db, replacement_id)
        linked = [json.loads(event['new_value'] or '{}') for event in replacements]
        existing = [json.loads(event['new_value'] or '{}') for event in replacement_events(db, identifier)]
        d.fail(not any(row.get('replaces_assignment_id') not in {None, identifier}
                       or row.get('replacement_assignment_id') for row in linked)
               and not any(row.get('replacement_assignment_id') not in {None, replacement_id}
                           or row.get('replaces_assignment_id') == replacement_id for row in existing),
               'The assignments already have a different replacement link.', 409)
    result = d.request_cancellation(db, actor, identifier, payload, administrative=True, replacement_id=replacement_id)
    if replacement_id:
        audit(db, actor, 'action', identifier, 'WORK_REPLACEMENT_SELECTED',
              new={'replacement_assignment_id': replacement_id}, reason=payload.reason)
        if not any(row.get('replaces_assignment_id') == identifier for row in linked):
            audit(db, actor, 'action', replacement_id, 'ASSIGNMENT_REPLACEMENT_LINKED',
                  new={'replaces_assignment_id': identifier}, reason=payload.reason)
    return result


def mail_jobs(db, action, *, identifier=None):
    job, notice, ext = m.email_job.c, m.notification.c, m.due_date_history.c
    request = m.action_proof_request.c
    ids = sa.or_(
        sa.and_(notice.entity_type == 'action', notice.entity_id == action['id']),
        sa.and_(notice.entity_type == 'action_extension', notice.entity_id.in_(
            sa.select(ext.id).where(ext.action_id == action['id']))),
        sa.and_(notice.entity_type == 'action_proof_request', notice.entity_id.in_(
            sa.select(request.id).where(request.action_id == action['id']))))
    query = (sa.select(job.id, job.status, job.last_error, job.created_at, notice.notification_type)
        .join(m.notification, notice.id == job.notification_id)
        .where(ids, job.kind == 'EVENT', job.created_at >= now() - EVENT_LIFETIME, job.status.in_(['FAILED', 'RETRY']))
        .order_by(job.created_at.desc()).limit(20))
    if identifier:
        query = query.where(job.id == identifier)
    return [dict(row) for row in db.execute(query).mappings()]


def user_status(db, identifier, validate):
    if not identifier:
        return {'name': 'Nobody assigned', 'problem': 'Assign an eligible person to continue.'}
    person = repo.one(db, m.user, identifier)
    result = {'id': identifier, 'name': person['full_name']}
    if not person['active_flag']:
        result['problem'] = 'The account is inactive.'
    elif any(person.get(flag) for flag in ('must_change_password_flag', 'needs_email_confirmation_flag',
                                           'needs_department_selection_flag')):
        result['problem'] = 'The account still needs to complete sign-in or onboarding.'
    else:
        try:
            validate()
        except HTTPException as error:
            if error.status_code not in {401, 403, 404, 409, 422}:
                raise
            result['problem'] = 'This person lacks effective access or cannot act independently at this stage.'
    return result


def role_queue_status(db, unit, role, excluded, visible):
    name = team_workflow.role_name(role)
    waiting = {'name': f'{name} queue'}
    if not team_workflow.role_candidates(db, unit, role, excluded, visible):
        waiting['problem'] = f'No independent {name} currently has access. Check Users & access.'
    return waiting


def role_choices(db, actor, role, action, obligation, exclude):
    options = []
    for person in d.assignee_choices(db, obligation, role, action['owner_unit_id']):
        if person['id'] in exclude:
            continue
        if role != 'OWNER':
            try:
                d.read(db, actor_for(db, person['id']), action['id'])
            except HTTPException:
                continue
        options.append({'id': person['id'], 'label': person.get('option_label', person['full_name'])})
    return options


def can_open(validate):
    try:
        validate()
    except HTTPException as error:
        if error.status_code not in {401, 403, 404, 422}:
            raise
        return False
    return True


def work_summary(db, actor, identifier):
    action, obligation = d.read(db, actor, identifier, administrative=True)
    role_for_lead = workflow_admin_covers(actor, obligation['regulatory_owner_unit_id'])
    cancellation = d.pending_cancellation(db, identifier)
    active_early = early.pending(db, identifier)
    waiting_for_proof = proof.pending(db, identifier)
    pending_extensions = extensions(db, action)
    owner_id, reviewer_id = action['owner_user_id'], action['reviewer_user_id']

    def owner_eligible():
        candidate = d.eligible_owner(db, owner_id, action['owner_unit_id'])
        d.check_owner_sources(db, candidate, obligation, action['owner_unit_id'])

    owner = user_status(db, owner_id, owner_eligible)
    reviewer = user_status(db, reviewer_id, lambda: eligible_decider(db, reviewer_id, 'REVIEWER', action,
        obligation, review_participants(db, actor, action, exclude_admin=False)))
    current = action['record_status']
    stage, next_step, waiting = {
        'OPEN': ('Ready to start', 'The work owner starts this assignment and records the outcome and proof.', owner),
        'IN_PROGRESS': ('In progress', 'The work owner records the outcome, attaches proof and submits for independent review.', owner),
        'PENDING_VALIDATION': ('Independent review', 'The reviewer checks the submission and records the decision.', reviewer),
        'COMPLETED': ('Completed', 'Open the linked obligation for a governed revision if the underlying requirement needs correcting.', None),
        'CANCELLED': ('Cancelled', 'Use Assign work to create a new assignment when needed.', None),
    }.get(current, ('Unknown stage', 'Check the work record before taking action.', None))
    tasks = []
    for task, request in decision_tasks(db, action):
        queue_role = task.get('required_role')
        role = queue_role or team_workflow.decision_role(task['stage'])
        excluded = decision_exclusions(db, actor, action, task, request, exclude_admin=False)
        if queue_role and cancellation:
            status = role_queue_status(db, obligation['regulatory_owner_unit_id'], queue_role,
                d.cancellation_exclusions(db, action, cancellation),
                lambda candidate: d.cancellation_visibility(db, candidate, identifier, obligation['id']))
        else:
            status = user_status(db, task['assignee_user_id'],
                lambda: eligible_decider(db, task['assignee_user_id'], role, action, obligation, excluded))
        label = (('Cancellation review' if task['stage'] == 'COMPLIANCE_REVIEW' else 'Cancellation approval') if not request else
                 'Internal target date review' if role == 'REVIEWER' else 'Internal target date approval')
        paused = bool(request and cancellation)
        tasks.append({'id': task['id'], 'label': label, 'person': status, 'due_at': task['due_at'], 'paused': paused,
                      'role': role, 'can_reassign': bool(role and not queue_role and role_for_lead and current in d.OPEN and not paused)})
    if cancellation:
        pending_task = next((task for task in tasks if task['id'] == cancellation['task_id']), None)
        stage, next_step = 'Cancellation pending', 'Work is paused while the cancellation follows its approval route.'
        waiting = pending_task['person'] if pending_task else None
    elif current == 'OPEN' and action['period_from'] and action['period_from'] > d.today():
        stage, next_step = 'Upcoming', 'The work owner can start on ' + action['period_from'].strftime('%d %b %Y') + '.'
    elif active_early and current == 'IN_PROGRESS':
        stage, next_step, waiting = 'Early review', 'The reviewer checks the proof to date. Final review follows period end.', reviewer
    elif waiting_for_proof and current == 'IN_PROGRESS':
        contributors = []
        for request in waiting_for_proof:
            user_id = request['assignee_user_id']
            contributors.append(user_status(db, user_id,
                lambda user_id=user_id, request_id=request['id']:
                    proof.contributor_context(db, actor_for(db, user_id), request_id)))
        waiting = contributors[0] if len(contributors)==1 else {'name': ', '.join(person['name'] for person in contributors)}
        problems = [f"{person['name']}. {person['problem']}" for person in contributors if person.get('problem')]
        if len(contributors)>1 and problems:
            waiting['problem'] = ' '.join(problems)
        stage = 'Waiting for proof'
        next_step = ('The assigned contributor provides the proof. The work owner submits it for review.' if len(contributors)==1
                     else 'Each pending Evidence Owner sends proof. The work owner then submits it for review.')

    blockers = []
    if current in d.OPEN:
        if action['current_due_date'] < d.today():
            blockers.append('The internal target date has passed.')
        if not action['period_from'] or not action['period_to']:
            blockers.append('The reporting period is incomplete.')
        if current in {'OPEN', 'IN_PROGRESS'}:
            try:
                d.current_obligation(db, actor, obligation, action['owner_unit_id'], administrative=True)
            except HTTPException as error:
                if error.status_code not in {403, 409, 422}:
                    raise
                blockers.append(error.detail)
        if current == 'IN_PROGRESS' and not cancellation:
            if waiting_for_proof:
                blockers.append(proof.waiting_message(waiting_for_proof))
            if not action['result_notes'] or len(action['result_notes'].strip()) < 10:
                blockers.append('The work owner needs to record an outcome before final submission.')
            try:
                d.snapshot(db, action)
            except HTTPException as error:
                if error.status_code != 422:
                    raise
                blockers.append(error.detail)
            check, link = m.action_control_result.c, m.action_control_link.c
            if db.execute(sa.select(link.id).where(link.action_id == identifier, ~sa.exists().where(
                    check.link_id == link.id, check.submission_id.is_(None), check.decision == 'PENDING'))).first():
                blockers.append('At least one linked check needs a result for this submission.')
            if action['period_to'] and action['period_to'] > d.today():
                blockers.append(f"Final submission opens at period end on {action['period_to']:%d %b %Y}.")
        if current == 'PENDING_VALIDATION' and not d.latest(db, action):
            blockers.append('The retained submission is missing. Return the work for a new submission.')
        if current == 'PENDING_VALIDATION' and action['retained_validation_required_flag']:
            validations, _ = d.ordered_validations(db, identifier)
            if not validations or (validations[-1]['decision'], validations[-1]['result']) != ('ACCEPT', 'PASS'):
                blockers.append('Completion requires an independently accepted passing testing or certification result.')

    active = current in d.OPEN and not cancellation
    can_route_review = role_for_lead and not actor.parties & {action['created_by'], owner_id}
    lead_department = unit_label(obligation['regulatory_owner_unit_id'], actor.units)
    if current in d.OPEN and not role_for_lead and (tasks or active_early or current == 'PENDING_VALIDATION'):
        blockers.append(f'Ask a Workflow Administrator scoped to {lead_department} to route the independent review or decision.')
    if active and can_route_review and any(req['approval_status'] == 'IN_REVIEW' for req in pending_extensions):
        blockers.append('Resolve the pending internal target review before replacing the work reviewer. You can reassign the target review separately.')
    operations = {
        'period': active and not pending_extensions and obligation['record_status']=='ACTIVE'
                  and d.untouched_assignment(db, action) and not d.retains_cutover_period(db, identifier),
        'owner': active and bool(reviewer_id) and current in d.REASSIGNABLE and reviewer_id not in actor.parties,
        'target': active and current in d.REASSIGNABLE and not pending_extensions and not reviewer.get('problem')
                  and reviewer_id not in actor.parties,
        'reviewer': active and can_route_review and not any(req['approval_status'] == 'IN_REVIEW' for req in pending_extensions),
        'return': active and can_route_review and (current == 'PENDING_VALIDATION' or bool(active_early)),
        'cancel': active,
    }
    events = replacement_events(db, identifier)
    audit_events = record_interventions(db, identifier)
    return {
        **{key: action[key] for key in ('id', 'code', 'edit_revision', 'period_from', 'period_to', 'current_due_date')},
        'title': obligation['title'],
        'stage': stage, 'next_step': next_step, 'waiting': waiting, 'owner': owner, 'reviewer': reviewer,
        'department': unit_label(action['owner_unit_id'], actor.units),
        'regulatory_department': lead_department,
        'blockers': blockers, 'tasks': tasks, 'operations': operations, 'jobs': mail_jobs(db, action),
        'work_path': f'actions/{identifier}' if can_open(lambda: d.read(db, actor, identifier)) else None,
        'obligation_path': f"obligations/{obligation['id']}" if can_open(lambda: obl.read(db, actor, obligation['id'])) else None,
        'replacement': linked_reference(db, actor, identifier, events, 'replacement_assignment_id'),
        'original': linked_reference(db, actor, identifier, events, 'replaces_assignment_id'),
        'interventions': audit_events,
    }


def record_interventions(db, identifier):
    event = m.audit_log.c
    interventions = ('WORK_REVIEWER_REASSIGNED', 'WORK_REASSIGNED', 'WORK_DECISION_REASSIGNED',
                     'WORK_REPLACEMENT_SELECTED', 'ASSIGNMENT_REPLACEMENT_LINKED', 'NOTIFICATION_REQUEUED',
                     'ASSIGNMENT_UPDATED', 'ADMIN_REVIEW_RETURNED', 'CANCELLATION_REQUESTED', 'EXTENSION_REQUESTED')
    rows = db.execute(sa.select(event.action, event.event_at, event.reason, event.actor_name)
        .where(event.entity_type == 'action', event.entity_id == identifier, event.action.in_(interventions))
        .order_by(event.event_at.desc(), event.id.desc()).limit(20)).mappings()
    return [dict(row) for row in rows]


def correct_period(db, actor, identifier, payload):
    action, _ = d.read(db, actor, identifier, True, administrative=True)
    d.fail(not extensions(db, action), 'Resolve the pending internal target request before changing the period.', 409)
    details = {key: action[key] for key in ('description', 'evidence_requirement', 'priority', 'owner_user_id', 'reviewer_user_id')}
    edit = AssignmentEdit(expected_revision=payload.expected_revision, period_from=payload.period_from,
                          period_to=payload.period_to, **details)
    return d.edit_assignment(db, actor, identifier, edit, administrative_reason=payload.reason)


def work_options(db, actor, identifier, operation, task_id):
    action, obligation = d.read(db, actor, identifier, administrative=True)
    excluded = participants(action, actor)
    if operation == 'owner':
        d.require_reassignable(db, actor, action, obligation, administrative=True)
        role = 'OWNER'
        excluded = actor.parties | d.unavailable_reassignment_owners(db, action)
    elif operation == 'reviewer':
        require_lead(actor, obligation)
        d.fail(not actor.parties & {action['created_by'], action['owner_user_id']},
               'Request help from a Workflow Administrator independent of the maker and work owner.', 403)
        role = 'REVIEWER'
        excluded = review_participants(db, actor, action) | {action['reviewer_user_id']}
    elif operation == 'decision':
        require_lead(actor, obligation)
        pair = next(((task, request) for task, request in decision_tasks(db, action) if task['id'] == task_id), None)
        d.fail(pair, 'The assignment has changed. Refresh this record.', 409)
        task, request = pair
        d.fail(not task.get('required_role'), 'This decision belongs to a role queue. Manage eligibility in Users & access.', 409)
        if request:
            d.require_work_not_on_hold(db, action)
        role = team_workflow.decision_role(task['stage'])
        excluded = decision_exclusions(db, actor, action, task, request) | {task['assignee_user_id']}
    elif operation in {'target', 'cancel'}:
        role = 'APPROVER'
        if operation == 'target':
            excluded.add(action['reviewer_user_id'])
    else:
        raise HTTPException(422, 'Choose an available workflow action.')
    return role_choices(db, actor, role, action, obligation, excluded)


def regulatory_tasks(db, kind, identifier):
    workflow, task = m.workflow_instance.c, m.workflow_action.c
    if kind == 'obligation':
        scope = sa.and_(workflow.entity_type == 'obligation', workflow.entity_id == identifier)
    else:
        versions = sa.select(m.instrument_version.c.id).where(m.instrument_version.c.instrument_id == identifier)
        corrections = sa.select(m.metadata_correction.c.id).where(m.metadata_correction.c.instrument_id == identifier)
        scope = sa.or_(sa.and_(workflow.entity_type == 'version', workflow.entity_id.in_(versions)),
                       sa.and_(workflow.entity_type == 'metadata_correction', workflow.entity_id.in_(corrections)))
    return [dict(row) for row in db.execute(sa.select(m.workflow_action, workflow.entity_type, workflow.entity_id, workflow.started_by)
        .join(m.workflow_instance, workflow.id == task.instance_id)
        .where(scope, workflow.record_status == 'OPEN', workflow.current_stage == task.stage, task.decision.is_(None))
        .order_by(task.due_at, task.id)).mappings()]


def regulatory_decision(db, actor, task):
    kind, identifier = task['entity_type'], task['entity_id']
    if kind == 'obligation':
        record = obl.workflow_admin_obligation(db, actor, identifier)
        unit = record['regulatory_owner_unit_id']
        excluded = obl.decision_exclusions(db, record, team_workflow.contributors(db, kind, record) | {task['started_by']})

        def visible(candidate):
            obl.read(db, candidate, identifier)
            obl.require_citations(db, candidate, identifier)

        label = 'Obligation'
    else:
        record = repo.one(db, m.instrument_version if kind == 'version' else m.metadata_correction, identifier)
        instrument = repo.workflow_admin_instrument(db, actor, record['instrument_id'])
        unit = instrument['regulatory_owner_unit_id']
        excluded = {record['created_by'], record['reviewed_by']}
        if kind == 'version':
            excluded |= team_workflow.contributors(db, kind, record) | {task['started_by']}
        label = 'Source edition ' + repo.source_version_label(record['version_number']) if kind == 'version' else 'Metadata correction'

        def visible(candidate):
            repo.read_instrument(db, candidate, instrument['id'])

    return unit, excluded, visible, label


def regulatory_summary(db, actor, kind, reference):
    if kind == 'obligation':
        obligation = m.compliance_obligation.c
        identifier = db.execute(sa.select(obligation.id)
            .where(sa.or_(obligation.id == reference, sa.func.upper(obligation.code) == reference.upper()))
            .order_by(obligation.version_number.desc()).limit(1)).scalar_one_or_none()
        identifier = identifier or business_ids.resolve(db, 'obligation', reference)
        d.fail(identifier, 'Obligation not found in your workflow administration scope.', 404)
        record = obl.workflow_admin_obligation(db, actor, identifier)
        path = f'obligations/{identifier}' if can_open(lambda: obl.read(db, actor, identifier)) else None
        guidance = 'Use a governed revision to change the approved requirement, scope or ownership.'
    elif kind == 'instrument':
        identifier = business_ids.resolve(db, kind, reference)
        d.fail(identifier, 'Regulatory source not found in your workflow administration scope.', 404)
        record = repo.workflow_admin_instrument(db, actor, identifier)
        path = f'repository/{identifier}?tab=workflow' if can_open(lambda: repo.read_instrument(db, actor, identifier)) else None
        guidance = 'Use a metadata correction for approved metadata or a new source edition for a change to approved source content.'
    else:
        raise HTTPException(422, 'Choose work, obligation or regulatory source.')
    tasks = []
    for task in regulatory_tasks(db, kind, identifier):
        unit, excluded, visible, label = regulatory_decision(db, actor, task)
        queue_role = task.get('required_role')
        role = queue_role or team_workflow.decision_role(task['stage'])
        if queue_role:
            excluded |= team_workflow.recorded_deciders(db,task['instance_id'],('COMPLIANCE_REVIEW','BUSINESS_VALIDATION'))
            status = role_queue_status(db,unit,queue_role,excluded,visible)
        elif role:
            def validate():
                visible(obl.eligible(db, task['assignee_user_id'], role, unit, excluded))
            status = user_status(db, task['assignee_user_id'], validate)
        else:
            def validate():
                owner = next((row for row in obl.rows(db, m.obligation_owner, task['entity_id'])
                              if row['user_id'] == task['assignee_user_id']
                              and can_open(lambda: obl.eligible(db, row['user_id'], obl.ROLE[row['owner_role']], row['org_unit_id']))), None)
                d.fail(owner, 'The assigned person lacks effective ownership access.', 403)
                visible(actor_for(db, task['assignee_user_id']))
            status = user_status(db, task['assignee_user_id'], validate)
        stage = {'COMPLIANCE_REVIEW': 'Compliance review', 'BUSINESS_VALIDATION': 'Owner acceptance',
                 'FINAL_APPROVAL': 'Final approval'}.get(task['stage'], task['stage'])
        tasks.append({'id': task['id'], 'label': f'{label} · {stage}', 'person': status, 'due_at': task['due_at'],
                      'can_reassign': bool(role and not queue_role and not actor.parties & excluded)})
    return {'id': identifier, 'code': record['code'], 'title': record['title'],
            'stage': 'Pending decisions' if tasks else (record.get('approval_status') or record.get('record_status') or 'Registered'),
            'next_step': 'Each pending decision below shows who acts next.' if tasks else guidance,
            'tasks': tasks, 'record_path': path}


def regulatory_task(db, actor, task_id):
    task = repo.one(db, m.workflow_action, task_id)
    workflow = repo.one(db, m.workflow_instance, task['instance_id'])
    d.fail(workflow['entity_type'] in {'version', 'metadata_correction', 'obligation'},
           'Decision not found in your workflow administration scope.', 404)
    task.update(entity_id=workflow['entity_id'], entity_type=workflow['entity_type'], started_by=workflow['started_by'])
    unit, excluded, visible, _ = regulatory_decision(db, actor, task)
    d.fail(not task.get('required_role'), 'This decision belongs to a role queue. Manage eligibility in Users & access.', 409)
    role = team_workflow.decision_role(task['stage'])
    d.fail(workflow['record_status'] == 'OPEN' and workflow['current_stage'] == task['stage']
           and task['decision'] is None and role, 'This decision is no longer available to route.', 409)
    d.fail(not actor.parties & excluded, 'Decision routing must be independent of the preparation and prior decision.', 403)
    excluded |= actor.parties | team_workflow.other_assignees(db, task) | {task['assignee_user_id']}
    return task, unit, role, excluded, visible


def install(app, get_db, current):
    @app.get(PATH)
    def inspect(reference: str = Query(min_length=1, max_length=240), kind: str = 'work',
                db=Depends(get_db), actor=Depends(current)):
        require_role(actor)
        reference = reference.strip()
        return work_summary(db, actor, work_id(db, reference)) if kind == 'work' else regulatory_summary(db, actor, kind, reference)

    @app.get(PATH + '/decisions/{task_id}/people')
    def decision_people(task_id: str, db=Depends(get_db), actor=Depends(current)):
        require_role(actor)
        _, unit, role, excluded, visible = regulatory_task(db, actor, task_id)
        options = []
        for person in d.allrows(db, m.user, m.user.c.active_flag == 1):
            if can_open(lambda: visible(obl.eligible(db, person['id'], role, unit, excluded))):
                options.append({'id': person['id'], 'label': person['full_name']})
        return sorted(options, key=lambda person: (person['label'].casefold(), person['id']))

    @app.post(PATH + '/decisions/{task_id}')
    def route_regulatory_decision(task_id: str, payload: Handover, db=Depends(get_db), actor=Depends(current)):
        require_role(actor)
        task, unit, role, excluded, visible = regulatory_task(db, actor, task_id)
        visible(obl.eligible(db, payload.recipient_id, role, unit, excluded))
        details = dict(decision='DELEGATE', comments=payload.reason, task_id=task_id, delegate_user_id=payload.recipient_id)
        if task['entity_type'] == 'obligation':
            return obl.decide(db, actor, task['entity_id'], ObligationDecision(**details), administrative=True)
        operation = repo.decide if task['entity_type'] == 'version' else repo.decide_metadata_correction
        return operation(db, actor, task['entity_id'], Decision(**details), administrative=True)

    @app.get(PATH + '/work/{identifier}/people')
    def people(identifier: str, operation: str, task_id: str = '', db=Depends(get_db), actor=Depends(current)):
        require_role(actor)
        return work_options(db, actor, identifier, operation, task_id)

    @app.post(PATH + '/work/{identifier}/period')
    def period(identifier: str, payload: PeriodCorrection, db=Depends(get_db), actor=Depends(current)):
        require_role(actor)
        return correct_period(db, actor, identifier, payload)

    @app.post(PATH + '/work/{identifier}/owner')
    def owner(identifier: str, payload: WorkReassignment, db=Depends(get_db), actor=Depends(current)):
        require_role(actor)
        return d.reassign_work(db, actor, identifier, payload, administrative=True)

    @app.post(PATH + '/work/{identifier}/reviewer')
    def reviewer(identifier: str, payload: Handover, db=Depends(get_db), actor=Depends(current)):
        require_role(actor)
        return reviewer_recovery(db, actor, identifier, payload)

    @app.post(PATH + '/work/{identifier}/return')
    def return_work(identifier: str, payload: Reason, db=Depends(get_db), actor=Depends(current)):
        require_role(actor)
        return reviewer_recovery(db, actor, identifier, payload, return_only=True)

    @app.post(PATH + '/work/{identifier}/target')
    def target(identifier: str, payload: Extension, db=Depends(get_db), actor=Depends(current)):
        require_role(actor)
        return d.extend(db, actor, identifier, payload, administrative=True)

    @app.post(PATH + '/work/{identifier}/cancel')
    def cancel_work(identifier: str, payload: Cancellation, db=Depends(get_db), actor=Depends(current)):
        require_role(actor)
        return cancel(db, actor, identifier, payload)

    @app.post(PATH + '/work/{identifier}/tasks/{task_id}')
    def decision(identifier: str, task_id: str, payload: Handover, db=Depends(get_db), actor=Depends(current)):
        require_role(actor)
        return reassign_decision(db, actor, identifier, task_id, payload)

    @app.post(PATH + '/work/{identifier}/notifications/{job_id}')
    def retry(identifier: str, job_id: str, payload: Reason, db=Depends(get_db), actor=Depends(current)):
        require_role(actor)
        action, _ = d.read(db, actor, identifier, True, administrative=True)
        d.revision(action, payload)
        d.fail(mail_jobs(db, action, identifier=job_id), 'This failed notification is no longer available to retry.', 409)
        result = requeue_job(db, job_id, event_only=True)
        audit(db, actor, 'action', identifier, 'NOTIFICATION_REQUEUED', new={'job_id': job_id}, reason=payload.reason)
        return result
