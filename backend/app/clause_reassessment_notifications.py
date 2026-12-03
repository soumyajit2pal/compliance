"""Route approved clause replacements to the Authors of affected obligations."""
import sqlalchemy as sa
from fastapi import HTTPException

from . import clause_reassessment, models as m, obligations, repository as repo
from .access import actor_for
from .bank_time import today
from .events import notify


ENTITY = 'clause_supersession'
EVENT = 'OBLIGATION_CLAUSE_SUPERSESSION'


def primary_regulatory_owners(db, records):
    ids = [row['id'] for row in records]
    day = today()
    owner = m.obligation_owner.c
    owners = {}
    for start in range(0, len(ids), 900):
        for obligation_id, user_id in db.execute(sa.select(owner.obligation_id, owner.user_id).where(
            owner.obligation_id.in_(ids[start:start + 900]), owner.owner_role == 'REGULATORY',
            owner.primary_owner_flag == 1, owner.approval_status == 'APPROVED',
            owner.user_id.is_not(None), owner.ended_by_change_id.is_(None), owner.effective_from <= day,
            sa.or_(owner.effective_to.is_(None), owner.effective_to > day),
        ).order_by(owner.effective_from.desc(), owner.id)):
            owners.setdefault(obligation_id, user_id)
    return owners


def relationship_sources(db, actor, relationship):
    earlier = clause_reassessment.reference(db, actor, relationship['target_clause_id'])
    replacement = clause_reassessment.reference(db, actor, relationship['source_clause_id'])
    return earlier, replacement


def may_reassess(db, actor, obligation):
    if not actor.covers(obligation['regulatory_owner_unit_id'], {'AUTHOR'}):
        return False
    try:
        obligations.require_visible(db, actor, obligation)
    except HTTPException:
        return False
    return True


def notify_authors(db, relationship):
    if relationship['relationship_type'] != 'SUPERSEDES' or relationship['approval_status'] != 'APPROVED':
        return
    records = clause_reassessment.affected_obligations(db, relationship['target_clause_id'])
    if not records:
        return
    owners = primary_regulatory_owners(db, records)
    key = ENTITY + ':' + relationship['id']
    sent = set(db.execute(sa.select(m.notification.c.recipient_user_id).where(m.notification.c.trigger_key == key)).scalars())
    authors = {}
    for obligation in records:
        candidates = dict.fromkeys((owners.get(obligation['id']), obligation['created_by']))
        for user_id in candidates:
            if not user_id:
                continue
            if user_id not in authors:
                try:
                    author = actor_for(db, user_id)
                    author.require({'AUTHOR'})
                    relationship_sources(db, author, relationship)
                    authors[user_id] = author if not any(author.user.get(flag) for flag in (
                        'must_change_password_flag', 'needs_department_selection_flag', 'needs_email_confirmation_flag')) else None
                except HTTPException:
                    authors[user_id] = None
            author = authors[user_id]
            if not author or not may_reassess(db, author, obligation):
                continue
            if user_id not in sent:
                notify(db, ENTITY, relationship['id'], user_id, EVENT, key)
                sent.add(user_id)
            break


def notification_context(db, actor, item, *, strict=False):
    if item['recipient_user_id'] != actor.id:
        return None
    try:
        actor.require({'AUTHOR'})
        relationship = repo.one(db, m.clause_relationship, item['entity_id'])
        if relationship['relationship_type'] != 'SUPERSEDES' or relationship['approval_status'] != 'APPROVED':
            return None
        if strict and relationship['effective_to'] and relationship['effective_to'] <= today():
            return None
        earlier, replacement = relationship_sources(db, actor, relationship)
    except HTTPException:
        return None
    records = clause_reassessment.affected_obligations(db, relationship['target_clause_id'])
    if strict and not records:
        return None
    if records and not any(may_reassess(db, actor, row) for row in records):
        return None
    effective_from = relationship['effective_from']
    instruction = ('Open the affected obligations and choose Create revision to reassess their requirements.' if records
                   else 'Open the register to see the current reassessment list.')
    return {**item, 'source_title': f"Clause {replacement['reference']} supersedes clause {earlier['reference']}",
            'effective_from': effective_from,
            'message': f'Effective {effective_from:%d %b %Y}. {instruction}',
            'action_path': 'obligations?supersession=' + relationship['id'], 'action_label': 'Open affected obligations'}
