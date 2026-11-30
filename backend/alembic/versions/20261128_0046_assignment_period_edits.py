"""Allow reporting period corrections on untouched compliance work assignments."""
from alembic import op
import sqlalchemy as sa

revision = '20261128_0046'
down_revision = '20261127_0045'
branch_labels = depends_on = None


def changed(column, lob=False):
    old, new = f':OLD.{column}', f':NEW.{column}'
    difference = f'DBMS_LOB.COMPARE({old}, {new}) <> 0' if lob else f'{old} <> {new}'
    return f'({difference} OR ({old} IS NULL AND {new} IS NOT NULL) OR ({old} IS NOT NULL AND {new} IS NULL))'


def upgrade():
    fixed = ('id', 'code', 'obligation_id', 'owner_unit_id', 'applicability_id', 'original_due_date',
             'action_type', 'escalation_user_id', 'evidence_type_id')
    people = ' OR '.join(changed(column) for column in ('owner_user_id', 'reviewer_user_id'))
    period = ' OR '.join(changed(column) for column in ('period_from', 'period_to'))
    editable = ' OR '.join((people, period, changed('priority'), changed('description', lob=True),
                            changed('evidence_requirement', lob=True)))
    fixed_changes = ' OR '.join(map(changed, fixed))
    op.execute(sa.DDL(f"""
        CREATE OR REPLACE TRIGGER cbd_delivery_action_guard BEFORE UPDATE OR DELETE ON cbd_action FOR EACH ROW
        DECLARE
            started NUMBER;
            pending_target NUMBER;
        BEGIN
            IF DELETING THEN RAISE_APPLICATION_ERROR(-20161,'Assigned actions must be retained.'); END IF;
            IF :OLD.reviewer_user_id IS NOT NULL THEN
                IF {fixed_changes} THEN
                    RAISE_APPLICATION_ERROR(-20162,'The work reference and assignment scope are immutable.');
                END IF;
                IF {editable} THEN
                    SELECT COUNT(*) INTO started FROM dual WHERE
                        EXISTS (SELECT 1 FROM cbd_evidence_link WHERE action_id = :OLD.id)
                        OR EXISTS (SELECT 1 FROM cbd_action_submission WHERE action_id = :OLD.id)
                        OR EXISTS (SELECT 1 FROM cbd_action_validation WHERE action_id = :OLD.id)
                        OR EXISTS (SELECT 1 FROM cbd_action_control_link l JOIN cbd_action_control_result r
                                   ON r.link_id = l.id WHERE l.action_id = :OLD.id);
                    IF :OLD.record_status <> 'OPEN' OR :NEW.record_status <> 'OPEN' OR :OLD.result_notes IS NOT NULL
                        OR started > 0 THEN
                        RAISE_APPLICATION_ERROR(-20162,'Only untouched work assignments can be edited.');
                    END IF;
                    IF {period} THEN
                        IF :NEW.period_from IS NULL OR :NEW.period_to IS NULL
                            OR :NEW.period_to < :NEW.period_from OR :NEW.period_to > :NEW.current_due_date THEN
                            RAISE_APPLICATION_ERROR(-20162,'The reporting period must end on or before the internal target date.');
                        END IF;
                    END IF;
                    IF {people} THEN
                        IF :NEW.reviewer_user_id IS NULL OR :NEW.reviewer_user_id = :NEW.owner_user_id
                            OR :NEW.reviewer_user_id = :OLD.created_by THEN
                            RAISE_APPLICATION_ERROR(-20162,'An independent reviewer is required.');
                        END IF;
                        SELECT COUNT(*) INTO pending_target FROM cbd_due_date_history
                            WHERE action_id = :OLD.id AND approval_status IN ('DRAFT','IN_REVIEW','REVIEWED');
                        IF pending_target > 0 THEN
                            RAISE_APPLICATION_ERROR(-20162,'Complete the pending target change before reassigning work.');
                        END IF;
                    END IF;
                END IF;
            END IF;
        END;
    """))


def downgrade():
    raise RuntimeError('Use a reviewed forward migration to change the work assignment guard.')
