"""Allow audited handovers and retain the outgoing owner's check results."""
from alembic import op
import sqlalchemy as sa

revision = '20261128_0049'
down_revision = '20261128_0048'
branch_labels = None
depends_on = None

def changed(column, lob=False):
    old, new = f':OLD.{column}', f':NEW.{column}'
    difference = f'DBMS_LOB.COMPARE({old}, {new}) <> 0' if lob else f'{old} <> {new}'
    return (f'(({old} IS NOT NULL AND {new} IS NOT NULL AND {difference}) OR '
            f'({old} IS NULL AND {new} IS NOT NULL) OR ({old} IS NOT NULL AND {new} IS NULL))')


def upgrade():
    op.execute(sa.DDL("""
        CREATE OR REPLACE TRIGGER cbd_cm_close_guard BEFORE UPDATE ON cbd_action FOR EACH ROW
        DECLARE missing_results INTEGER; mapped INTEGER; sid VARCHAR2(36);
        BEGIN
            IF :NEW.record_status='COMPLETED' AND :OLD.record_status<>'COMPLETED' THEN
                SELECT COUNT(*) INTO mapped FROM cbd_action_control_link WHERE action_id=:NEW.id;
                IF mapped>0 THEN
                    SELECT id INTO sid FROM cbd_action_submission WHERE action_id=:NEW.id
                        AND submission_number=(SELECT MAX(submission_number) FROM cbd_action_submission WHERE action_id=:NEW.id);
                    SELECT COUNT(*) INTO missing_results
                    FROM cbd_action_control_link l
                    JOIN cbd_obligation_control_map m ON m.id=l.mapping_id
                    JOIN cbd_control c ON c.id=m.control_id
                    WHERE l.action_id=:NEW.id
                        AND (m.superseded_by_id IS NOT NULL OR c.superseded_by_id IS NOT NULL
                            OR m.approval_status<>'APPROVED' OR c.approval_status<>'APPROVED'
                            OR m.mapping_status<>'ACTIVE' OR c.control_status<>'IMPLEMENTED'
                            OR NOT EXISTS (
                                SELECT 1 FROM cbd_action_control_result r
                                JOIN cbd_control_execution e ON e.id=r.execution_id
                                WHERE r.link_id=l.id AND r.submission_id=sid AND r.decision='ACCEPT'
                                    AND e.result='EFFECTIVE' AND e.reviewed_by=:NEW.reviewer_user_id
                                    AND e.performed_by<>e.reviewed_by
                                    AND e.period_from=:NEW.period_from AND e.period_to=:NEW.period_to
                                    AND (e.performed_by=:NEW.owner_user_id OR EXISTS (
                                        SELECT 1 FROM cbd_audit_log h,
                                            JSON_TABLE(h.new_value, '$.retained_check_result_ids[*]'
                                                COLUMNS (result_id VARCHAR2(36) PATH '$')) retained
                                        WHERE h.entity_type='action' AND h.entity_id=:NEW.id AND h.action='WORK_REASSIGNED'
                                            AND JSON_VALUE(h.old_value, '$.owner_user_id')=e.performed_by
                                            AND retained.result_id=r.id
                                    ))
                            ));
                    IF missing_results>0 THEN
                        RAISE_APPLICATION_ERROR(-20191,'Mapped controls need independent effective results for this submission.');
                    END IF;
                END IF;
            END IF;
        END;
    """))

    fixed = ('id', 'code', 'obligation_id', 'owner_unit_id', 'applicability_id', 'original_due_date',
             'action_type', 'escalation_user_id', 'evidence_type_id')
    period = ' OR '.join(changed(column) for column in ('period_from', 'period_to'))
    owner = changed('owner_user_id')
    reviewer = changed('reviewer_user_id')
    other_edits = ' OR '.join((reviewer, period, changed('priority'), changed('description', lob=True),
                              changed('evidence_requirement', lob=True)))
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
        BEGIN
            IF DELETING THEN RAISE_APPLICATION_ERROR(-20161,'Assigned actions must be retained.'); END IF;
            IF :OLD.reviewer_user_id IS NOT NULL THEN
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
                IF ({owner} OR {other_edits}) AND handover<>1 THEN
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
    raise RuntimeError('Use a reviewed forward migration to preserve recorded work handovers and check results.')
