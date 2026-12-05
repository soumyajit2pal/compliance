"""Transactional notification jobs, current recipient checks and SMTP delivery."""
from datetime import datetime, timedelta
from email.headerregistry import Address
from email.message import EmailMessage
import logging
import smtplib
import ssl
from urllib.parse import urlsplit
from .bank_time import IST, to_ist

from fastapi import HTTPException
import sqlalchemy as sa

from . import controls, mail_settings, migration_work, models as m, repository as repo
from .access import actor_for
from .employee_identity import blocked
from .events import new_id, now
from .mail_content import MailContent, bodies
from .mail_diagnostics import SMTPFailure, error_code
from .notification_context import CORRECTION_ASSIGNED, OBLIGATION_OUTCOMES, OBLIGATION_RETURNS, resolve_notification
from .task_queue import list_tasks

LOG = logging.getLogger('cbd.mail')
JOBS = m.email_job.c
MAX_ATTEMPTS = 5
CLAIM_TIMEOUT = timedelta(minutes=15)
EVENT_LIFETIME = timedelta(days=2)
TEST_LIFETIME = timedelta(hours=1)
STATUSES = ('PENDING', 'SENDING', 'RETRY', 'SENT', 'FAILED', 'SKIPPED')
EVENT_LABELS = {
    **OBLIGATION_OUTCOMES,
    'REVIEW_ASSIGNED': 'Compliance review assigned', 'APPROVAL_ASSIGNED': 'Final approval assigned',
    'OBLIGATION_OWNER_VALIDATION': 'Obligation ownership confirmation needed',
    'CONTROL_REVIEW': 'Check or obligation link decision assigned',
    'CONTROL_APPROVE': 'Check or obligation link approved',
    'CONTROL_RETURN': 'Check or obligation link returned',
    'CONTROL_REJECT': 'Check or obligation link rejected',
    'ACTION_CCO_ESCALATION': 'Overdue work escalated', 'ACTION_UPCOMING': 'Work due soon',
    'ACTION_ASSIGNED': 'New compliance work assigned', 'ACTION_REVIEW_REQUIRED': 'Compliance work ready for review',
    'ACTION_ASSIGNMENT_UPDATED': 'Compliance work assignment updated',
    'ACTION_ASSIGNMENT_REMOVED': 'Your responsibility for compliance work ended',
    'ACTION_CANCELLATION_REQUESTED': 'Work cancellation request assigned',
    'ACTION_CANCELLATION_REVIEW': 'Work cancellation review assigned',
    'ACTION_EARLY_REVIEW_REQUESTED': 'Early work review assigned',
    'ACTION_COMPLETE': 'Compliance work completed', 'ACTION_RETURN': 'Compliance work returned',
    'EVIDENCE_ACCEPT': 'Evidence accepted', 'EVIDENCE_REJECT': 'Evidence returned',
    'ACCESS_APPROVAL_REQUIRED': 'Employee access review required',
    'FAMILY_APPROVE': 'Notification family proposal approved', 'FAMILY_RETURN': 'Notification family proposal returned',
    'FAMILY_REJECT': 'Notification family proposal rejected', 'FAMILY_WITHDRAW': 'Notification family proposal withdrawn',
    'CHECK_REVIEW_DUE': 'Check review due',
    migration_work.REVIEW_EVENT: 'Import content review required',
    migration_work.READY_EVENT: 'Validated import ready to load',
}
PENDING_EVENTS = {
    'REVIEW_ASSIGNED', 'APPROVAL_ASSIGNED', 'TASK_DELEGATED', 'OBLIGATION_REVIEW_ASSIGNED',
    'OBLIGATION_OWNER_VALIDATION', 'OBLIGATION_DECISION_ASSIGNED', 'OWNERSHIP_REVIEW_ASSIGNED',
    'OWNERSHIP_DECISION_ASSIGNED', 'LEAVE_COVER_REVIEW', 'LEAVE_COVER_REVIEWED',
    'CONTROL_REVIEW', 'EXTENSION_REVIEW', 'EXTENSION_APPROVAL', 'ACTION_REVIEW_REQUIRED', 'ACTION_CANCELLATION_REQUESTED',
    'ACTION_CANCELLATION_REVIEW',
    'ACTION_EARLY_REVIEW_REQUESTED',
}
ACTION_REMINDERS = {
    'ACTION_ASSIGNED', 'ACTION_PERIOD_STARTED', 'ACTION_UPCOMING', 'ACTION_OVERDUE',
    'ACTION_CCO_ESCALATION', 'EVIDENCE_REVIEW_OVERDUE', 'REGULATORY_DELAY',
}
WORK_SUMMARY_EVENTS = {
    'ACTION_ASSIGNED', 'ACTION_PERIOD_STARTED', 'ACTION_UPCOMING', 'ACTION_OVERDUE',
    'ACTION_CCO_ESCALATION', 'ACTION_REVIEW_REQUIRED', 'EVIDENCE_REVIEW_OVERDUE', 'REGULATORY_DELAY',
}
EVENT_COPY = {
    'ACTION_PERIOD_STARTED': MailContent('Reporting period started', 'Reminder',
        'The reporting period is open. Check the work instructions and proof requirements.', 'Open work item'),
    'ACTION_UPCOMING': MailContent('Compliance work due soon', 'Reminder',
        'Check your progress and upload the required proof in the portal before the internal target date.', 'Open work item'),
    'ACTION_OVERDUE': MailContent('Compliance work overdue', 'Reminder',
        'The internal target date has passed. Open the work item to check progress and follow up.',
        'Open work item', 'Overdue'),
    'ACTION_CCO_ESCALATION': MailContent('Overdue compliance work escalated', 'Reminder',
        'This work remains overdue. Open the assignment to check progress and follow up.', 'Open work item', 'Overdue'),
    'REGULATORY_DELAY': MailContent('Regulatory deadline passed', 'Reminder',
        'Open the work item to check the regulatory deadline and the current delivery status.', 'Open work item'),
    'ACTION_REVIEW_REQUIRED': MailContent('Review submitted proof', 'Action required',
        'The work owner has submitted the outcome and proof. Review the submission and decide whether to accept it or return it for correction.',
        'Review submission', 'Awaiting independent review'),
    'EVIDENCE_REVIEW_OVERDUE': MailContent('Proof review overdue', 'Reminder',
        'The submission has been waiting for independent review. Open the work item to check the review and follow up.',
        'Open work item'),
    'ACTION_RETURN': MailContent('Compliance work returned for correction', 'Action required',
        'Read the reviewer’s reason in the portal. Update the outcome or proof and send the work back for independent review.',
        'Open work item'),
    'ACTION_COMPLETE': MailContent('Compliance work completed', 'Workflow update',
        'Open the work item to see the recorded outcome and independent decision.', 'Open work item'),
    'ACTION_EARLY_REVIEW_REQUESTED': MailContent('Early review requested', 'Action required',
        'Review the outcome and proof submitted so far and record the early review decision in the portal.', 'Open early review'),
    'ACTION_CANCELLATION_REQUESTED': MailContent('Work cancellation requested', 'Action required',
        'Read the cancellation reason and record your decision in the portal.', 'Open cancellation request'),
    'ACTION_CANCELLATION_REVIEW': MailContent('Review a work cancellation request', 'Action required',
        'Review the cancellation reason and record your decision before final approval.', 'Open cancellation review'),
    'ACTION_PROOF_REQUESTED': MailContent('Proof requested for compliance work', 'Action required',
        'Open the proof request. If it is still open, follow the instructions and send the requested records to the work owner.', 'Provide proof'),
    'ACTION_PROOF_READY': MailContent('Requested proof is ready', 'Action required',
        'Open the work item to check the proof sent by the contributor.', 'Check uploaded proof'),
    'REVIEW_ASSIGNED': MailContent('Compliance review assigned', 'Action required',
        'Open the record to review the submission and record your decision.', 'Open Compliance review'),
    'OBLIGATION_REVIEW_ASSIGNED': MailContent('Obligation review assigned', 'Action required',
        'Review the proposed requirement, department assessments and named owners.', 'Review obligation'),
    'OBLIGATION_OWNER_VALIDATION': MailContent('Confirm obligation ownership', 'Action required',
        'Review your responsibilities and department scope, then record your response.', 'Open obligation'),
    'APPROVAL_ASSIGNED': MailContent('Final approval assigned', 'Action required',
        'Open the record to review the submission and the earlier decision before giving final approval.', 'Open final approval'),
}


def india_time(timestamp):
    return to_ist(timestamp)


def event_label(kind):
    return EVENT_LABELS.get(kind, kind.replace('_', ' ').capitalize())


def decisions(db, actor):
    return [task for task in list_tasks(db, actor) if task['kind'] == 'DECISION' and not task.get('shared')]


def queue_daily_digest(db, cfg, timestamp):
    local = india_time(timestamp)
    day = local.date()
    if not cfg['enabled'] or cfg['problem'] or not cfg['digest_enabled'] or local.strftime('%H:%M') < cfg['digest_time']:
        return 0
    counter = m.id_counter.c
    today_key = int(day.strftime('%Y%m%d'))
    receipt = db.execute(sa.select(counter.id, counter.next_value)
        .where(counter.entity_type == 'mail-digest', counter.next_value < today_key)
        .with_for_update(skip_locked=True)).first()
    if not receipt:
        return 0
    wf, task = m.workflow_instance.c, m.workflow_action.c
    action = m.action.c
    grant = m.user_role.c
    current_task = sa.and_(wf.record_status == 'OPEN', wf.current_stage == task.stage, task.decision.is_(None))
    selects = [
        sa.select(task.assignee_user_id).join(m.workflow_instance, wf.id == task.instance_id).where(
            current_task, task.assignee_user_id.is_not(None)),
        sa.select(grant.user_id).select_from(m.workflow_instance).join(m.workflow_action, task.instance_id == wf.id)
            .join(m.role, m.role.c.code == task.required_role).join(m.user_role, grant.role_id == m.role.c.id)
            .where(current_task, m.role.c.active_flag == 1, grant.effective_from <= day,
                sa.or_(grant.effective_to.is_(None), grant.effective_to > day)),
        sa.select(action.reviewer_user_id).where(action.record_status == 'PENDING_VALIDATION'),
    ]
    for table in (*controls.KINDS.values(), m.leave_delegation):
        c = table.c
        selects.append(sa.select(c.reviewer_user_id).where(c.approval_status == 'IN_REVIEW'))
        selects.append(sa.select(c.approver_user_id).where(c.approval_status == 'REVIEWED'))
    candidates = sa.union(*selects).subquery()
    user = m.user.c
    rows = db.execute(sa.select(user.id, user.email).where(user.active_flag == 1,
        user.must_change_password_flag == 0, user.needs_email_confirmation_flag == 0,
        user.needs_department_selection_flag == 0, user.email.is_not(None),
        user.id.in_(sa.select(list(candidates.c)[0])))).all()
    count = 0
    for user_id, address in rows:
        if not mail_settings.mailbox(address.strip()):
            continue
        try:
            actor = actor_for(db, user_id)
        except HTTPException:
            continue
        if blocked(actor.user) or not decisions(db, actor):
            continue
        db.execute(m.email_job.insert().values(id=new_id(), kind='DIGEST', recipient_user_id=user_id,
            dedupe_key=f'DIGEST:{day}:{user_id}', digest_day=day, created_at=timestamp))
        count += 1
    db.execute(m.id_counter.update().where(counter.id == receipt.id).values(next_value=today_key))
    return count


def task_path(task):
    path = task.get('action_path')
    if path:
        return path
    if task.get('ownership_change_id'):
        return f"obligations/{task['obligation_id']}?tab=owners&ownership_change={task['ownership_change_id']}"
    if task.get('obligation_id'):
        return f"obligations/{task['obligation_id']}?tab=workflow"
    if task.get('proposal_id'):
        return f"notification-families/{task['instrument_id']}?proposal={task['proposal_id']}"
    if task.get('correction_id'):
        return f"repository/{task['instrument_id']}?tab=workflow&correction={task['correction_id']}"
    if task.get('version_id'):
        return f"repository/{task['instrument_id']}?version={task['version_id']}&tab=workflow"
    return 'approvals'


def event_path(item):
    if item.get('action_path'):
        return item['action_path']
    if item['entity_type'] == 'version' and item.get('instrument_id'):
        return f"repository/{item['instrument_id']}?version={item['entity_id']}&tab=workflow"
    if item['entity_type'] == 'metadata_correction' and item.get('instrument_id'):
        return f"repository/{item['instrument_id']}?tab=workflow&correction={item['entity_id']}"
    return 'notifications'


def still_pending(db, actor, item):
    identifier = item['entity_id']
    entity = item['entity_type']
    key = {'version': 'version_id', 'metadata_correction': 'correction_id', 'obligation': 'obligation_id',
           'clause_interpretation': 'interpretation_id',
           'action': 'action_id', 'action_extension': 'extension_id'}.get(entity, 'proposal_id' if entity.startswith('family_') else 'id')
    stage = {'REVIEW_ASSIGNED': 'COMPLIANCE_REVIEW', 'APPROVAL_ASSIGNED': 'FINAL_APPROVAL',
             'OBLIGATION_REVIEW_ASSIGNED': 'COMPLIANCE_REVIEW', 'OBLIGATION_OWNER_VALIDATION': 'BUSINESS_VALIDATION',
             'OWNERSHIP_REVIEW_ASSIGNED': 'COMPLIANCE_REVIEW', 'EXTENSION_REVIEW': 'COMPLIANCE_REVIEW',
             'EXTENSION_APPROVAL': 'FINAL_APPROVAL', 'ACTION_REVIEW_REQUIRED': 'EVIDENCE_REVIEW',
             'ACTION_CANCELLATION_REQUESTED': 'FINAL_APPROVAL', 'ACTION_CANCELLATION_REVIEW': 'COMPLIANCE_REVIEW',
             'ACTION_EARLY_REVIEW_REQUESTED': 'COMPLIANCE_REVIEW'}.get(item['notification_type'])
    workflow = item['trigger_key'].split(':', 1)[0] if entity in {'version', 'metadata_correction', 'obligation', 'clause_interpretation'} or entity.startswith('family_') or item['notification_type'] in {'ACTION_CANCELLATION_REQUESTED','ACTION_CANCELLATION_REVIEW','ACTION_EARLY_REVIEW_REQUESTED'} else None
    return any(task.get(key) == identifier and (not stage or task.get('stage') == stage)
               and (not workflow or task.get('instance_id') == workflow)
               for task in decisions(db, actor))


def reminder_applies(db, actor, item):
    from . import delivery
    from .delivery_reminders import review_overdue
    action, obligation = delivery.read(db, actor, item['entity_id'])
    if action['record_status'] not in delivery.OPEN:
        return False
    kind = item['notification_type']
    day = delivery.today()
    delta = (action['current_due_date'] - day).days
    if kind in {'ACTION_ASSIGNED', 'ACTION_PERIOD_STARTED', 'ACTION_UPCOMING'}:
        return actor.id == action['owner_user_id'] and (kind != 'ACTION_UPCOMING' or 0 <= delta <= 3)
    if kind == 'ACTION_OVERDUE':
        return delta < 0 and actor.id in {action['owner_user_id'], action['escalation_user_id']}
    cco = actor.covers(obligation['regulatory_owner_unit_id'], {'CCO'})
    if kind == 'ACTION_CCO_ESCALATION':
        return delta <= -7 and cco
    if kind == 'EVIDENCE_REVIEW_OVERDUE':
        sub = delivery.latest(db, action)
        return (action['record_status'] == 'PENDING_VALIDATION' and sub and review_overdue(sub)
                and actor.id in {action['reviewer_user_id'], action['escalation_user_id']})
    deadline = delivery.effective_deadline(db, actor, obligation, action['period_from'], action=action)
    return (deadline and deadline['due_date'] < day
            and (cco or actor.id in {action['owner_user_id'], action['escalation_user_id']}))


class SkipMail(Exception):
    """A bounded status code displayed in Notification jobs."""


def event_content(kind, item):
    if kind in OBLIGATION_OUTCOMES:
        title = event_label(kind)
        if item.get('correction_action_required'):
            return MailContent(title, 'Action required',
                'Read the reason in the portal, coordinate the correction, and submit the Draft when ready.', 'Open returned Draft')
        if kind in OBLIGATION_RETURNS:
            return MailContent(title, 'Workflow update',
                'Open the obligation to see the reason for the return and the current correction assignment.', item['action_label'])
        return MailContent(title, 'Workflow update',
            'Open the obligation to see the recorded decision.', item['action_label'])
    if kind == 'OBLIGATION_CLAUSE_SUPERSESSION':
        effective_from = item['effective_from']
        return MailContent('Obligation reassessment required', 'Action required',
            f'A clause replacement takes effect on {effective_from:%d %b %Y}. Open the portal to review the affected obligations.',
            'Open affected obligations')
    if kind == 'ACTION_ASSIGNED':
        title = event_label(kind)
        if item.get('mail_can_start_work'):
            return MailContent(title, 'Action required',
                'Review the instructions and proof needed, then select Start work in the portal.',
                'Start work', 'Ready to start')
        return MailContent(title, 'Action required',
            'Open the assignment to see the reporting period, instructions and current stage.', 'Open work item')
    if kind in EVENT_COPY:
        return EVENT_COPY[kind]
    category = 'Action required' if kind in PENDING_EVENTS else 'Workflow update'
    return MailContent(event_label(kind), category,
        'Open the portal to see the update and any next steps.', item.get('action_label') or 'Open notification')


def work_facts(summary):
    if not summary:
        return []
    facts = [('Work reference', summary['code'])]
    start, end, target = (summary[key] for key in ('period_from', 'period_to', 'current_due_date'))
    if start and end:
        period = f'{start:%d %b %Y}' if start == end else f'{start:%d %b %Y} to {end:%d %b %Y}'
        facts.append(('Reporting period', period))
    if target:
        facts.append(('Internal target date', f'{target:%d %b %Y}'))
    return facts


def message_for(db, job, cfg, timestamp):
    """Resolve current access and pending decisions. Record content lives in the portal."""
    items = []
    details = []
    panel_title = 'Details'
    if job['kind'] == 'TEST':
        if timestamp - job['created_at'] > TEST_LIFETIME:
            raise SkipMail('EXPIRED')
        address = job['recipient_address']
        content = MailContent('Test email delivery', 'Delivery test',
            'If you received this message, your mailbox accepted the SMTP test. Open Notification jobs to see the delivery attempt.',
            'View notification jobs')
        path = 'email-settings?tab=jobs'
    else:
        try:
            actor = actor_for(db, job['recipient_user_id'])
        except HTTPException:
            raise SkipMail('ACCOUNT_UNAVAILABLE') from None
        user = actor.user
        address = (user.get('email') or '').strip()
        if user.get('needs_email_confirmation_flag') or not mail_settings.mailbox(address):
            raise SkipMail('NO_CONFIRMED_EMAIL')
        if job['kind'] == 'DIGEST':
            if not cfg['digest_enabled'] or job['digest_day'] != india_time(timestamp).date():
                raise SkipMail('DIGEST_OUTDATED')
            tasks = [] if blocked(user) or user['must_change_password_flag'] or user['needs_department_selection_flag'] else decisions(db, actor)
            if not tasks:
                raise SkipMail('NO_PENDING_DECISIONS')
            count = len(tasks)
            summary = 'Open My decisions to review the items waiting for you.'
            if count > 50:
                summary += f' The list below shows the first 50. Open the queue to see the remaining {count - 50}.'
            content = MailContent('Daily approval reminder', 'Reminder', summary, 'Open My decisions')
            details = [('Pending decisions', str(count)), ('As of (IST)', f'{job["digest_day"]:%d %b %Y}')]
            panel_title = 'Decision summary'
            path = 'approvals'
            # Include links and categories. Titles, comments and attachments stay in the application.
            items = [(event_label(task.get('stage') or 'Decision'), task_path(task))
                     for task in sorted(tasks, key=lambda task: str(task.get('due_at') or '9999'))[:50]]
        else:
            if timestamp - job['created_at'] > EVENT_LIFETIME:
                raise SkipMail('EXPIRED')
            source = repo.one(db, m.notification, job['notification_id'])
            if source['entity_type'] == 'migration' and source['notification_type'] in migration_work.RETIRED_EVENTS:
                raise SkipMail('EVENT_OUTDATED')
            own_access_notice = source['entity_type'] == 'user' and source['entity_id'] == actor.id
            if (blocked(user) or user['must_change_password_flag'] or user['needs_department_selection_flag']) and not own_access_notice:
                raise SkipMail('ACCOUNT_UNAVAILABLE')
            item = resolve_notification(db, actor, source, strict=True,
                include_mail_details=source['notification_type'] in WORK_SUMMARY_EVENTS)
            if not item:
                raise SkipMail('ACCESS_CHANGED')
            kind = item['notification_type']
            if ((kind in PENDING_EVENTS and not still_pending(db, actor, item))
                    or (kind in ACTION_REMINDERS and not reminder_applies(db, actor, item))):
                raise SkipMail('EVENT_OUTDATED')
            if kind == CORRECTION_ASSIGNED and not item.get('correction_action_required'):
                raise SkipMail('EVENT_OUTDATED')
            if kind == 'CHECK_REVIEW_DUE':
                check = controls.read(db, actor, 'controls', item['entity_id'])
                if (not controls.current(check) or check['owner_user_id'] != actor.id
                        or not check['review_date'] or check['review_date'] > controls.today() + timedelta(days=7)):
                    raise SkipMail('EVENT_OUTDATED')
            if kind == 'OBLIGATION_REVIEW_DUE':
                from .obligations import read
                obligation = read(db, actor, item['entity_id'])
                if (obligation['record_status'] != 'ACTIVE' or not obligation['next_review_date']
                        or obligation['next_review_date'] > controls.today() + timedelta(days=7)):
                    raise SkipMail('EVENT_OUTDATED')
            content = event_content(kind, item)
            details = work_facts(item.get('mail_work_summary'))
            if details:
                panel_title = 'Work details'
            path = event_path(item)

    base = cfg['portal_url'].rstrip('/') + '/#'
    url = base + path
    msg = EmailMessage()
    msg['From'] = Address(display_name=cfg['from_name'], addr_spec=cfg['from_address'])
    msg['To'] = address
    msg['Subject'] = f'[Compliance by Design] {content.category}: {content.title}'
    msg['Message-ID'] = f'<{job["id"]}@{cfg["from_address"].rsplit("@", 1)[1]}>'
    plain, html = bodies(content, url, details=details,
        items=[(label, base + link) for label, link in items], panel_title=panel_title)
    msg.set_content(plain)
    msg.add_alternative(html, subtype='html')
    return address, msg


def smtp_send(message, cfg):
    transport = cfg['transport']
    context = None
    stage = 'TRUST'
    client = None
    try:
        if transport != 'PLAIN':
            if cfg.get('verify_tls', True) is False:
                context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                context.check_hostname = False
                context.verify_mode = ssl.CERT_NONE
            else:
                context = ssl.create_default_context(cafile=cfg['ca_file'])
            context.minimum_version = ssl.TLSVersion.TLSv1_2
        stage = 'CONNECT'
        args = (cfg['host'], cfg['port'])
        extra = {'timeout': cfg['timeout_seconds']}
        client = smtplib.SMTP_SSL(*args, context=context, **extra) if transport == 'TLS' else smtplib.SMTP(*args, **extra)
        if transport == 'STARTTLS':
            stage = 'TLS'
            client.starttls(context=context)
        if cfg['username']:
            stage = 'AUTH'
            client.login(cfg['username'], cfg['password'])
        stage = 'MESSAGE'
        client.send_message(message)
    except OSError as exc:
        raise SMTPFailure(*error_code(exc, stage)) from None
    finally:
        # DATA acceptance is the decision. A disconnect during teardown must not retry an accepted message.
        if client is not None:
            try:
                client.close()
            except OSError:
                pass


def eligible(timestamp):
    return sa.or_(JOBS.status == 'PENDING',
                  sa.and_(JOBS.status == 'RETRY', JOBS.next_attempt_at <= timestamp),
                  sa.and_(JOBS.status == 'SENDING', JOBS.last_attempt_at < timestamp - CLAIM_TIMEOUT))


def deliver_one(engine, runtime, identifier, timestamp):
    token = new_id()
    with engine.begin() as db:
        cfg = mail_settings.load(db, runtime)
        if mail_settings.test_problem(cfg, runtime.environment):
            return False
        scope = sa.true() if cfg['enabled'] else JOBS.kind == 'TEST'
        claimed = db.execute(m.email_job.update().where(JOBS.id == identifier, scope, eligible(timestamp))
            .values(status='SENDING', claim_token=token, last_attempt_at=timestamp, attempts=JOBS.attempts + 1))
        if not claimed.rowcount:
            return False
        job = db.execute(sa.select(m.email_job).where(JOBS.id == identifier)).mappings().one()
    values = dict(claim_token=None, next_attempt_at=None, last_error=None)
    try:
        if job['attempts'] > MAX_ATTEMPTS:
            values.update(status='FAILED', last_error='CLAIM_EXPIRED')
        else:
            with engine.connect() as db:
                address, message = message_for(db, job, cfg, timestamp)
            values['recipient_address'] = address
            smtp_send(message, cfg)
            values.update(status='SENT', sent_at=now())
    except SkipMail as exc:
        values.update(status='SKIPPED', last_error=str(exc))
    except HTTPException:
        values.update(status='SKIPPED', last_error='RECORD_UNAVAILABLE')
    except Exception as exc:
        code, transient = error_code(exc)
        retry = transient and job['attempts'] < MAX_ATTEMPTS
        values.update(status='RETRY' if retry else 'FAILED', last_error=code,
                      next_attempt_at=now() + timedelta(minutes=2 ** job['attempts']) if retry else None)
        LOG.warning('Email job delivery unsuccessful job=%s state=%s reason=%s', identifier, values['status'], code)
    with engine.begin() as db:
        result = db.execute(m.email_job.update().where(JOBS.id == identifier, JOBS.claim_token == token).values(**values))
    return bool(result.rowcount and values['status'] == 'SENT')


def deliver_pending(engine, runtime, *, limit=50, stopping=lambda: False):
    timestamp = now()
    with engine.begin() as db:
        cfg = mail_settings.load(db, runtime)
        if mail_settings.test_problem(cfg, runtime.environment):
            return 0
        scope = sa.true() if cfg['enabled'] else JOBS.kind == 'TEST'
        # Retain the job receipt, including notifications that aged out during a pause.
        db.execute(m.email_job.update().where(scope, JOBS.status.in_(('PENDING', 'RETRY')),
            sa.or_(sa.and_(JOBS.kind == 'EVENT', JOBS.created_at < timestamp - EVENT_LIFETIME),
                   sa.and_(JOBS.kind == 'TEST', JOBS.created_at < timestamp - TEST_LIFETIME),
                   sa.and_(JOBS.kind == 'DIGEST', JOBS.digest_day < india_time(timestamp).date())))
            .values(status='SKIPPED', next_attempt_at=None, last_error='EXPIRED'))
        ids = db.execute(sa.select(JOBS.id).where(scope, eligible(timestamp))
            .order_by(sa.case((JOBS.kind == 'TEST', 0), else_=1), JOBS.created_at, JOBS.id).limit(limit)).scalars().all()
    sent = 0
    for identifier in ids:
        if stopping():
            break
        try:
            sent += deliver_one(engine, runtime, identifier, now())
        except sa.exc.SQLAlchemyError:
            LOG.warning('Oracle could not persist email job state job=%s', identifier)
    return sent
