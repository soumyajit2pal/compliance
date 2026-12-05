"""Let the named Business Owner request proof from a scoped contributor."""

import sqlalchemy as sa
from fastapi import HTTPException

from . import delivery as d, models as m, repository as repo
from .events import audit, new_id, notify, now

REQUEST = m.action_proof_request
WAITING = 'Wait for the requested proof or withdraw the request before submitting.'


def pending(db, action_id):
    return db.execute(sa.select(REQUEST).where(REQUEST.c.action_id == action_id,
        REQUEST.c.record_status == 'OPEN').order_by(REQUEST.c.requested_revision, REQUEST.c.id)).mappings().all()


def waiting_message(requests):
    if len(requests)==1:
        return WAITING
    return 'Wait for all requested proof or withdraw the requests still pending before submitting.'


def can_request(actor, action):
    return d.is_work_owner(actor, action, {'BUSINESS_OWNER'}) and action['record_status'] == 'IN_PROGRESS'


def require_requester(db, actor, action):
    d.require_owner(actor, action)
    d.fail(d.is_work_owner(actor, action, {'BUSINESS_OWNER'}),
           'Only the named Business Owner can request proof.', 403)
    d.require_work_not_on_hold(db, action)
    d.fail(can_request(actor, action), 'Start work before requesting proof.', 409)


def eligible(db, user_id, action, obligation):
    d.fail(user_id not in {action['owner_user_id'], action['reviewer_user_id']},
           'Choose an Evidence Owner other than the work owner or independent reviewer.')
    try:
        candidate = d.eligible_owner(db, user_id, action['owner_unit_id'])
    except HTTPException as exc:
        if exc.status_code == 401:
            raise HTTPException(422, 'Choose an active Evidence Owner.') from None
        raise
    candidate.require({'EVIDENCE_OWNER'}, action['owner_unit_id'])
    d.read(db, candidate, action['id'])
    d.obl.require_citations(db, candidate, obligation['id'])
    return candidate


def options(db, actor, action_id):
    action, obligation = d.read(db, actor, action_id)
    require_requester(db, actor, action)
    suggested = {row['user_id'] for row in d.obl.rows(db, m.obligation_owner, obligation['id'])
                 if row['owner_role'] == 'EVIDENCE' and row['approval_status'] == 'APPROVED'}
    people = []
    for user_id in db.execute(sa.select(m.user.c.id).join(m.user_role, m.user.c.id == m.user_role.c.user_id)
            .join(m.role, m.role.c.id == m.user_role.c.role_id)
            .where(m.user.c.active_flag == 1, m.role.c.code == 'EVIDENCE_OWNER').distinct()).scalars():
        try:
            person = eligible(db, user_id, action, obligation).user
        except HTTPException as exc:
            if exc.status_code not in {403, 404, 422}:
                raise
            continue
        option = {'id': user_id, 'full_name': person['full_name'], 'suggested': user_id in suggested}
        if person.get('username'):
            option['username'] = person['username']
        people.append(option)
    return sorted(people, key=lambda person: (not person['suggested'], person['full_name'].casefold(), person['id']))


def close_request(db, actor, request, status, reason):
    closed = {'record_status': status, 'closed_by': actor.actual_id, 'closed_at': now()}
    db.execute(REQUEST.update().where(REQUEST.c.id == request['id']).values(**closed))
    audit(db, actor, 'action_proof_request', request['id'], status,
          old=dict(request), new={**request, **closed}, reason=reason)
    recipient = request['assignee_user_id']
    if status == 'WITHDRAWN' and recipient != actor.id:
        notify(db, 'action_proof_request', request['id'], recipient, 'ACTION_PROOF_WITHDRAWN', request['id'] + ':withdrawn')


def request_proof(db, actor, action_id, p):
    action, obligation = d.read(db, actor, action_id, True)
    require_requester(db, actor, action)
    legacy = p.assignee_user_ids is None
    selected = [p.assignee_user_id] if legacy else p.assignee_user_ids
    existing = pending(db, action_id)
    active = {row['assignee_user_id']: row['id'] for row in existing}
    if not legacy and active.keys()==set(selected):
        requested = [active[user_id] for user_id in selected]
        return {'id': requested[0], 'ids': requested}

    d.revision(action, p)
    people = {user_id: eligible(db, user_id, action, obligation) for user_id in selected}
    kept = {} if legacy else {user_id: active[user_id] for user_id in selected if user_id in active}
    removed = [row for row in existing if row['assignee_user_id'] not in kept]
    additions = [people[user_id] for user_id in selected if user_id not in kept]
    removal_reason = p.reason.strip() or ('Replaced by a new proof request.' if legacy
                                          else 'The work owner changed the selected Evidence Owners.')
    for row in removed:
        close_request(db, actor, row, 'WITHDRAWN', removal_reason)

    ids = dict(kept)
    for person in additions:
        identifier = new_id()
        values = {'id': identifier, 'action_id': action_id, 'requested_by': actor.actual_id,
                  'assignee_user_id': person.id, 'instructions': p.instructions or None,
                  'requested_revision': action['edit_revision'] + 1, 'record_status': 'OPEN'}
        db.execute(REQUEST.insert().values(**values))
        audit(db, actor, 'action_proof_request', identifier, 'REQUESTED', new=values)
        notify(db, 'action_proof_request', identifier, person.id, 'ACTION_PROOF_REQUESTED', identifier + ':requested')
        ids[person.id] = identifier
    if additions:
        names = ', '.join(person.user['full_name'] for person in additions)
        d.update(db, actor, action, {}, 'PROOF_REQUESTED', f'Requested proof from {names}.')
    elif removed:
        d.update(db, actor, action, {}, 'PROOF_REQUEST_WITHDRAWN', removal_reason)
    requested = [ids[user_id] for user_id in selected]
    return {'id': requested[0], 'ids': requested}


def withdraw(db, actor, action_id, identifier, p):
    action, _ = d.read(db, actor, action_id, True)
    require_requester(db, actor, action)
    d.revision(action, p)
    request = next((row for row in pending(db, action_id) if row['id'] == identifier), None)
    d.fail(request, 'The proof request is no longer open.', 409)
    d.fail(p.reason.strip(), 'Enter a reason to withdraw this proof request.')
    close_request(db, actor, request, 'WITHDRAWN', p.reason)
    d.update(db, actor, action, {}, 'PROOF_REQUEST_WITHDRAWN', p.reason)
    return {'ok': True}


def contributor_context(db, actor, identifier, *, write=False):
    request = repo.one(db, REQUEST, identifier)
    d.fail(actor.id == request['assignee_user_id'], 'Proof request not found in your assignments.', 404)
    action, _ = d.read(db, actor, request['action_id'], lock=write)
    actor.require({'EVIDENCE_OWNER'}, action['owner_unit_id'])
    if write:
        request = repo.one(db, REQUEST, identifier, True)
        d.fail(request['record_status'] == 'OPEN', 'The proof request is no longer open.', 409)
        d.fail(not actor.parties & {action['owner_user_id'], action['reviewer_user_id']},
               'The proof contributor must be separate from the work owner and independent reviewer.', 403)
        d.fail(action['record_status'] == 'IN_PROGRESS', 'This work is no longer accepting proof.', 409)
        d.require_work_not_on_hold(db, action)
    return request, action


def uploaded(db, request, action):
    return [item for link, item in d.current_links(db, action)
            if link['proof_request_id'] == request['id'] and item['uploaded_by'] == request['assignee_user_id']
            and item['evidence_status'] not in {'EXPIRED', 'REJECTED', 'SUPERSEDED'}]


def task_path(request):
    return 'actions/' + request['action_id'] + '?proof_request=' + request['id']


def detail(db, actor, identifier):
    request, action = contributor_context(db, actor, identifier)
    hold = bool(d.pending_cancellation(db, action['id']))
    can_upload = (not hold and request['record_status'] == 'OPEN' and action['record_status'] == 'IN_PROGRESS'
                  and not actor.parties & {action['owner_user_id'], action['reviewer_user_id']})
    return {'id': identifier, 'status': request['record_status'], 'instructions': request['instructions'],
            'action': {key: action[key] for key in ('id', 'code', 'evidence_requirement', 'evidence_type_id', 'period_from',
                                                   'period_to', 'current_due_date', 'edit_revision')},
            'owner_name': repo.one(db, m.user, action['owner_user_id'])['full_name'],
            'cancellation_pending': hold, 'can_upload': can_upload,
            'uploads': [{key: item[key] for key in ('id', 'title', 'code')} for item in uploaded(db, request, action)]}


def ready(db, actor, identifier, p):
    request, action = contributor_context(db, actor, identifier, write=True)
    d.revision(action, p)
    items = uploaded(db, request, action)
    d.fail(items, 'Upload current proof for this request before sending it to the work owner.')
    for evidence in items:
        d.evidence_valid(action, evidence)
    close_request(db, actor, request, 'READY', '')
    d.update(db, actor, action, {}, 'PROOF_READY')
    notify(db, 'action', action['id'], action['owner_user_id'], 'ACTION_PROOF_READY', identifier + ':ready')
    return {'ok': True}


def summaries(db, action_id):
    requests = db.execute(sa.select(REQUEST, m.user.c.full_name.label('assignee_name'))
        .join(m.user, m.user.c.id == REQUEST.c.assignee_user_id)
        .where(REQUEST.c.action_id == action_id)
        .order_by(REQUEST.c.requested_revision.desc(), REQUEST.c.id)).mappings()
    latest_by_owner = {}
    for request in requests:
        latest_by_owner.setdefault(request['assignee_user_id'], dict(request))
    return list(latest_by_owner.values())


def tasks(db, actor):
    if 'EVIDENCE_OWNER' not in actor.roles:
        return []
    items = []
    for request in db.execute(sa.select(REQUEST).where(
            REQUEST.c.assignee_user_id == actor.id, REQUEST.c.record_status == 'OPEN')).mappings():
        try:
            _, action = contributor_context(db, actor, request['id'])
        except HTTPException as exc:
            if exc.status_code not in {403, 404}:
                raise
            continue
        if action['record_status'] != 'IN_PROGRESS':
            continue
        hold = bool(d.pending_cancellation(db, action['id']))
        items.append({'id': request['id'], 'action_id': action['id'], 'kind': 'WORK', 'workflow_kind': 'ACTION_PROOF',
                      'title': 'Provide proof · ' + action['code'], 'code': action['code'], 'stage': 'CANCELLATION_PENDING' if hold else 'PROVIDE_PROOF',
                      'department_id': action['owner_unit_id'], 'due_at': action['current_due_date'].isoformat(),
                      'action_path': task_path(request)})
    return items
