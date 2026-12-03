"""Append-only approval routes. A submitted workflow pins the resolved version."""
from typing import Annotated, Literal

from fastapi import Depends, HTTPException
from pydantic import BaseModel, Field, StringConstraints
import sqlalchemy as sa

from . import models as m
from .access import WORKFLOW_ADMIN_ROLES, workflow_admin_covers
from .bank_time import today
from .events import audit, new_id, now


WorkflowType = Literal['SOURCE_EDITION', 'OBLIGATION', 'ACTION_CANCELLATION']
Criticality = Literal['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']
FinalRole = Literal['APPROVER', 'CCO']
CRITICALITIES = ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')
DEFAULT = 'DEFAULT'
PATH = '/api/workflow-administration/approval-templates'
LABELS = {
    'SOURCE_EDITION': 'Regulatory source edition',
    'OBLIGATION': 'Obligation',
    'ACTION_CANCELLATION': 'Work cancellation',
}
STAGE_LABELS = {
    'AUTHOR': 'Author submits',
    'COMPLIANCE_REVIEW': 'Compliance review',
    'BUSINESS_VALIDATION': 'Business Owner acceptance',
    'FINAL_APPROVAL': 'Final approval',
}


class Publication(BaseModel):
    workflow_type: WorkflowType
    criticality: Criticality | None = None
    review_required: bool
    final_role: FinalRole
    reason: Annotated[str, StringConstraints(strip_whitespace=True, min_length=10, max_length=10000)]
    expected_version: int = Field(ge=0)


def stages(workflow_type, review_required):
    middle = ['COMPLIANCE_REVIEW'] if review_required else []
    if workflow_type == 'OBLIGATION':
        middle.append('BUSINESS_VALIDATION')
    return ['AUTHOR', *middle, 'FINAL_APPROVAL']


def can_manage(actor):
    if actor.delegation or not actor.roles.intersection(WORKFLOW_ADMIN_ROLES):
        return False
    day = today()
    banks = [identifier for identifier, unit in actor.units.items()
             if unit.get('unit_type') == 'BANK' and unit.get('active_flag')
             and (not unit.get('effective_from') or unit['effective_from'] <= day)
             and (not unit.get('effective_to') or unit['effective_to'] > day)]
    return bool(banks) and all(workflow_admin_covers(actor, bank) for bank in banks)


def require_manager(actor):
    if not can_manage(actor):
        raise HTTPException(403, 'Approval templates require an active Workflow Administrator grant covering every bank.')


def version_query():
    slot, version = m.approval_template_slot, m.approval_template_version
    return sa.select(
        version.c.id, slot.c.workflow_type, slot.c.criticality,
        version.c.version_number.label('version'), version.c.review_required_flag,
        version.c.final_role, version.c.created_at.label('published_at'),
        version.c.published_by, version.c.reason,
    ).select_from(slot.join(version, version.c.slot_id == slot.c.id))


def route_values(row):
    return {
        'id': row['id'],
        'workflow_type': row['workflow_type'],
        'criticality': None if row['criticality'] == DEFAULT else row['criticality'],
        'version': row['version'],
        'review_required': bool(row['review_required_flag']),
        'final_role': row['final_role'],
    }


def admin_values(row):
    values = route_values(row)
    return {
        **values,
        'stages': stages(values['workflow_type'], values['review_required']),
        'reason': row['reason'],
        'published_by': row['published_by'],
        'published_by_name': row.get('published_by_name'),
        'published_at': row['published_at'],
    }


def resolve(db, workflow_type, criticality=None):
    slot = m.approval_template_slot.c
    version = m.approval_template_version.c
    criticality = criticality if workflow_type == 'OBLIGATION' and criticality in CRITICALITIES else DEFAULT
    row = db.execute(version_query().where(
        slot.workflow_type == workflow_type,
        slot.criticality.in_({criticality, DEFAULT}),
    ).order_by(sa.case((slot.criticality == criticality, 0), else_=1),
               version.version_number.desc()).limit(1)).mappings().first()
    return route_values(row) if row else None


def for_submission(db, workflow_type, expected_template_id, criticality=None):
    template = resolve(db, workflow_type, criticality)
    if (template['id'] if template else None) != expected_template_id:
        raise HTTPException(409, 'The approval route changed. Refresh approval options and review the route before submitting.')
    return template


def pinned(db, workflow):
    identifier = workflow.get('approval_template_version_id')
    if not identifier:
        return None
    row = db.execute(version_query().where(m.approval_template_version.c.id == identifier)).mappings().one()
    return route_values(row)


def final_role(db, workflow):
    template = pinned(db, workflow)
    return template['final_role'] if template else 'APPROVER'


def current_templates(db):
    version = m.approval_template_version.c
    ranked = version_query().add_columns(sa.func.row_number().over(
        partition_by=version.slot_id, order_by=version.version_number.desc(),
    ).label('version_rank')).subquery()
    return db.execute(sa.select(ranked).where(ranked.c.version_rank == 1).order_by(
        ranked.c.workflow_type, ranked.c.criticality,
    )).mappings().all()


def routes(db):
    return [route_values(row) for row in current_templates(db)]


def routing_revision(db):
    # Every publication appends exactly one version. Versions cannot be deleted.
    return db.execute(sa.select(sa.func.count()).select_from(m.approval_template_version)).scalar_one()


def publish(db, actor, payload):
    require_manager(actor)
    if payload.criticality and payload.workflow_type != 'OBLIGATION':
        raise HTTPException(422, 'Criticality overrides apply to obligations.')
    if not payload.review_required and payload.workflow_type != 'ACTION_CANCELLATION':
        raise HTTPException(422, 'This workflow requires independent Compliance review.')

    slot = m.approval_template_slot.c
    version = m.approval_template_version.c
    # Lock a stable slot, including before its first publication.
    slot_id = db.execute(sa.select(slot.id).where(
        slot.workflow_type == payload.workflow_type,
        slot.criticality == (payload.criticality or DEFAULT),
    ).with_for_update()).scalar_one()
    previous = db.execute(version_query().where(version.slot_id == slot_id)
        .order_by(version.version_number.desc()).limit(1)).mappings().first()
    current_version = previous['version'] if previous else 0
    if current_version != payload.expected_version:
        raise HTTPException(409, 'Another version was published. Refresh templates and review the latest version before publishing.')

    identifier = new_id()
    db.execute(m.approval_template_version.insert().values(
        id=identifier, slot_id=slot_id, version_number=current_version + 1,
        review_required_flag=int(payload.review_required), final_role=payload.final_role,
        created_at=now(), published_by=actor.id, reason=payload.reason,
    ))
    row = db.execute(version_query().where(version.id == identifier)).mappings().one()
    result = admin_values(row)
    audit(db, actor, 'approval_template', slot_id, 'APPROVAL_TEMPLATE_PUBLISHED',
          old=route_values(previous) if previous else None, new=route_values(row), reason=payload.reason)
    return result


def catalogue(db, actor):
    require_manager(actor)
    slot, version = m.approval_template_slot.c, m.approval_template_version.c
    history = db.execute(version_query().add_columns(m.user.c.full_name.label('published_by_name'))
        .outerjoin(m.user, m.user.c.id == version.published_by)
        .order_by(slot.workflow_type, slot.criticality, version.version_number.desc())).mappings()
    return {
        'can_publish': True,
        'workflows': [
            {
                'workflow_type': key,
                'label': name,
                'criticalities': list(CRITICALITIES) if key == 'OBLIGATION' else [],
                'stages': [
                    {'key': stage, 'label': 'Requester submits' if key == 'ACTION_CANCELLATION' and stage == 'AUTHOR'
                                           else STAGE_LABELS[stage],
                     'required': key != 'ACTION_CANCELLATION' or stage != 'COMPLIANCE_REVIEW'}
                    for stage in stages(key, True)
                ],
            }
            for key, name in LABELS.items()
        ],
        'templates': [admin_values(row) for row in history],
    }


def install(app, get_db, current):
    @app.get(PATH)
    def list_approval_templates(db=Depends(get_db), actor=Depends(current)):
        return catalogue(db, actor)

    @app.post(PATH, status_code=201)
    def publish_approval_template(payload: Publication, db=Depends(get_db), actor=Depends(current)):
        return publish(db, actor, payload)
