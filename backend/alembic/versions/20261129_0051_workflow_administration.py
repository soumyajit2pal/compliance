"""Add scoped workflow recovery with an audited independent reviewer handover."""
from alembic import op
import sqlalchemy as sa

revision = '20261129_0051'
down_revision = '20261129_0050'
branch_labels = None
depends_on = None


def changed(column, lob=False):
    old, new = f':OLD.{column}', f':NEW.{column}'
    difference = f'DBMS_LOB.COMPARE({old}, {new}) <> 0' if lob else f'{old} <> {new}'
    return (f'(({old} IS NOT NULL AND {new} IS NOT NULL AND {difference}) OR '
            f'({old} IS NULL AND {new} IS NOT NULL) OR ({old} IS NOT NULL AND {new} IS NULL))')

def upgrade():
    op.execute("""
        INSERT INTO cbd_role (id, code, name, active_flag)
        SELECT 'b26bb867-47a2-4086-a839-10ec5b6a283f', 'WORKFLOW_ADMIN', 'Workflow Administrator', 1
        FROM dual WHERE NOT EXISTS (SELECT 1 FROM cbd_role WHERE code='WORKFLOW_ADMIN')
    """)
    fixed = ('id', 'code', 'obligation_id', 'owner_unit_id', 'applicability_id', 'original_due_date',
             'action_type', 'escalation_user_id', 'evidence_type_id')
    period = ' OR '.join(changed(column) for column in ('period_from', 'period_to'))
    owner = changed('owner_user_id')
    reviewer = changed('reviewer_user_id')
    other_edits = ' OR '.join((reviewer, period, changed('priority'), changed('description', lob=True),
                              changed('evidence_requirement', lob=True)))
    review_protected = ' OR '.join((owner, period,
        *(changed(column) for column in ('priority', 'current_due_date', 'completed_at', 'completed_by',
                                         'created_by', 'extension_count', 'retained_validation_required_flag')),
        *(changed(column, lob=True) for column in ('description', 'evidence_requirement', 'result_notes', 'extension_reason')),
    ))
    protected = ' OR '.join((
        other_edits,
        *(changed(column) for column in ('current_due_date', 'evidence_status', 'completed_at', 'completed_by',
                                         'created_by', 'extension_count', 'retained_validation_required_flag')),
        changed('result_notes', lob=True), changed('extension_reason', lob=True),
    ))
    op.execute(sa.DDL(f"""
        CREATE OR REPLACE TRIGGER cbd_delivery_action_guard BEFORE UPDATE OR DELETE ON cbd_action FOR EACH ROW
        DECLARE
            started INTEGER;
            pending_target INTEGER;
            handover INTEGER := 0;
            review_handover INTEGER := 0;
        BEGIN
            IF DELETING THEN RAISE_APPLICATION_ERROR(-20161,'Assigned actions must be retained.'); END IF;
            IF :OLD.reviewer_user_id IS NOT NULL OR :NEW.reviewer_user_id IS NOT NULL THEN
                IF {' OR '.join(map(changed, fixed))} THEN
                    RAISE_APPLICATION_ERROR(-20162,'The work reference and assignment scope are immutable.');
                END IF;
                IF {owner} AND NOT ({protected}) AND :OLD.record_status IN ('OPEN','IN_PROGRESS')
                    AND :NEW.record_status=:OLD.record_status AND :NEW.owner_user_id<>:OLD.reviewer_user_id
                    AND :NEW.edit_revision=:OLD.edit_revision+1 THEN
                    SELECT COUNT(*) INTO handover FROM cbd_audit_log
                        WHERE entity_type='action' AND entity_id=:OLD.id AND action='WORK_REASSIGNED'
                            AND LENGTH(TRIM(reason))>=10
                            AND JSON_VALUE(old_value,'$.owner_user_id')=:OLD.owner_user_id
                            AND JSON_VALUE(new_value,'$.owner_user_id')=:NEW.owner_user_id
                            AND JSON_VALUE(old_value,'$.edit_revision' RETURNING NUMBER)=:OLD.edit_revision
                            AND JSON_VALUE(new_value,'$.edit_revision' RETURNING NUMBER)=:NEW.edit_revision;
                END IF;
                IF {reviewer} AND NOT ({review_protected})
                    AND :OLD.record_status IN ('OPEN','IN_PROGRESS','PENDING_VALIDATION')
                    AND ((:NEW.record_status=:OLD.record_status AND NOT ({changed('evidence_status')}))
                        OR (:OLD.record_status='PENDING_VALIDATION' AND :NEW.record_status='IN_PROGRESS'
                            AND :NEW.evidence_status='CHANGES_REQUIRED'))
                    AND :NEW.reviewer_user_id IS NOT NULL
                    AND :NEW.reviewer_user_id<>:OLD.created_by AND :NEW.reviewer_user_id<>:OLD.owner_user_id
                    AND :NEW.edit_revision=:OLD.edit_revision+1 THEN
                    SELECT COUNT(*) INTO review_handover FROM cbd_audit_log
                        WHERE entity_type='action' AND entity_id=:OLD.id AND action='WORK_REVIEWER_REASSIGNED'
                            AND LENGTH(TRIM(reason))>=10
                            AND NVL(JSON_VALUE(old_value,'$.reviewer_user_id'),'#')=NVL(:OLD.reviewer_user_id,'#')
                            AND JSON_VALUE(new_value,'$.reviewer_user_id')=:NEW.reviewer_user_id
                            AND JSON_VALUE(old_value,'$.edit_revision' RETURNING NUMBER)=:OLD.edit_revision
                            AND JSON_VALUE(new_value,'$.edit_revision' RETURNING NUMBER)=:NEW.edit_revision;
                END IF;
                IF ({owner} OR {other_edits}) AND handover<>1 AND review_handover<>1 THEN
                    SELECT COUNT(*) INTO started FROM dual WHERE
                        EXISTS (SELECT 1 FROM cbd_evidence_link WHERE action_id=:OLD.id)
                        OR EXISTS (SELECT 1 FROM cbd_action_submission WHERE action_id=:OLD.id)
                        OR EXISTS (SELECT 1 FROM cbd_action_validation WHERE action_id=:OLD.id)
                        OR EXISTS (SELECT 1 FROM cbd_action_control_link l JOIN cbd_action_control_result r
                                   ON r.link_id=l.id WHERE l.action_id=:OLD.id);
                    IF :OLD.record_status<>'OPEN' OR :NEW.record_status<>'OPEN' OR :OLD.result_notes IS NOT NULL
                        OR started>0 THEN
                        RAISE_APPLICATION_ERROR(-20162,'Only untouched work assignments can be edited. Use an audited reassignment to change the owner.');
                    END IF;
                    IF {period} THEN
                        IF :NEW.period_from IS NULL OR :NEW.period_to IS NULL
                            OR :NEW.period_to<:NEW.period_from OR :NEW.period_to>:NEW.current_due_date THEN
                            RAISE_APPLICATION_ERROR(-20162,'The reporting period must end on or before the internal target date.');
                        END IF;
                    END IF;
                    IF {owner} OR {reviewer} THEN
                        IF :NEW.reviewer_user_id IS NULL OR :NEW.reviewer_user_id=:NEW.owner_user_id
                            OR :NEW.reviewer_user_id=:OLD.created_by THEN
                            RAISE_APPLICATION_ERROR(-20162,'An independent reviewer is required.');
                        END IF;
                        SELECT COUNT(*) INTO pending_target FROM cbd_due_date_history
                            WHERE action_id=:OLD.id AND approval_status IN ('DRAFT','IN_REVIEW','REVIEWED');
                        IF pending_target>0 THEN
                            RAISE_APPLICATION_ERROR(-20162,'Complete the pending target change before editing assignment owners or reviewers.');
                        END IF;
                    END IF;
                END IF;
            END IF;
        END;
    """))


def downgrade():
    raise RuntimeError('Use a reviewed forward migration to preserve workflow recovery and handover history.')
