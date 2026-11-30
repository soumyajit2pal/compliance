"""Allow optional interpretation contacts and independently approved metadata corrections."""
from alembic import op
import sqlalchemy as sa


revision = '20261128_0047'
down_revision = '20261128_0046'
branch_labels = depends_on = None


PROTECTED = (
    'id', 'created_at', 'code', 'regulator_id', 'instrument_type_id', 'primary_domain_id',
    'issue_date', 'effective_date', 'source_document_id', 'confidentiality_class_id',
    'approval_status', 'created_by', 'reviewed_by', 'reviewed_at', 'approved_by', 'approved_at',
)
CORRECTABLE = (
    'official_reference_number', 'title', 'short_title', 'applicability_date', 'materiality',
    'regulatory_owner_unit_id', 'interpretation_owner_user_id', 'keywords',
)


def changed(column):
    old, new = f':OLD.{column}', f':NEW.{column}'
    comparison = f'DBMS_LOB.COMPARE({old}, {new}) <> 0' if column == 'keywords' else f'{old} <> {new}'
    return (f'(({old} IS NULL AND {new} IS NOT NULL) OR ({old} IS NOT NULL AND {new} IS NULL) OR '
            f'({old} IS NOT NULL AND {new} IS NOT NULL AND {comparison}))')


def matches_snapshot(column, side, snapshot):
    value = f':{side}.{column}'
    if column == 'applicability_date':
        value = f"TO_CHAR({value}, 'YYYY-MM-DD')"
    return (f"JSON_EQUAL(JSON_QUERY(c.{snapshot}, '$.{column}' RETURNING CLOB WITH WRAPPER), "
            f'JSON_ARRAY({value} NULL ON NULL RETURNING CLOB))')


def upgrade():
    offline = op.get_context().as_sql
    if offline or not next(column['nullable'] for column in
            sa.inspect(op.get_bind()).get_columns('cbd_regulatory_instrument')
            if column['name'] == 'interpretation_owner_user_id'):
        op.alter_column('cbd_regulatory_instrument', 'interpretation_owner_user_id',
                        existing_type=sa.String(36), nullable=True)
    protected = ' OR\n                    '.join(map(changed, PROTECTED))
    correctable = ' OR\n                    '.join(map(changed, CORRECTABLE))
    reviewed_values = '\n                AND '.join(
        f'(NOT {changed(col)} OR ({matches_snapshot(col, "OLD", "before_values_json")}\n'
        f'                    AND {matches_snapshot(col, "NEW", "proposed_values_json")}))'
        for col in CORRECTABLE
    )
    op.execute(sa.DDL(f"""
        CREATE OR REPLACE TRIGGER cbd_guard_004
        BEFORE UPDATE OR DELETE ON cbd_regulatory_instrument FOR EACH ROW
        DECLARE
            matching_approvals NUMBER;
        BEGIN
            IF UPDATING AND :OLD.id <> :NEW.id THEN
                RAISE_APPLICATION_ERROR(-20001, 'Record identifiers are immutable.');
            END IF;
            IF UPDATING AND :OLD.code <> :NEW.code THEN
                RAISE_APPLICATION_ERROR(-20003, 'Business codes are immutable.');
            END IF;
            IF DELETING AND :OLD.approval_status = 'APPROVED' THEN
                RAISE_APPLICATION_ERROR(-20005, 'Approved records must be retained.');
            END IF;
            IF UPDATING AND :OLD.approval_status = 'APPROVED' THEN
                IF {protected} THEN
                    RAISE_APPLICATION_ERROR(-20006, 'Approved content is immutable; create a new version.');
                END IF;
                IF {correctable} THEN
                    SELECT COUNT(*) INTO matching_approvals
                    FROM cbd_metadata_correction c
                    JOIN cbd_workflow_instance w ON w.entity_id = c.id
                        AND w.entity_type = 'metadata_correction' AND w.record_status = 'OPEN'
                        AND w.current_stage = 'FINAL_APPROVAL'
                    JOIN cbd_workflow_action a ON a.instance_id = w.id AND a.stage = 'FINAL_APPROVAL'
                        AND a.decision = 'APPROVE' AND a.acted_by = a.assignee_user_id
                        AND a.acted_at IS NOT NULL
                    WHERE c.instrument_id = :OLD.id AND c.correction_status = 'REVIEWED'
                        AND c.reviewed_by <> c.created_by AND a.acted_by <> c.created_by
                        AND a.acted_by <> c.reviewed_by AND c.reviewed_at IS NOT NULL
                        AND {reviewed_values};
                    IF matching_approvals <> 1 THEN
                        RAISE_APPLICATION_ERROR(-20006, 'An approved metadata correction is required.');
                    END IF;
                END IF;
            END IF;
        END;
    """))
    if not offline:
        errors = op.get_bind().execute(sa.text(
            "SELECT text FROM user_errors WHERE name = 'CBD_GUARD_004' AND type = 'TRIGGER' ORDER BY sequence"
        )).scalars().all()
        if errors:
            raise RuntimeError('Regulatory source guard did not compile: ' + ' '.join(errors))


def downgrade():
    raise RuntimeError('Use a reviewed forward migration to preserve corrections and optional contacts.')
