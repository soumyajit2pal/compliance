"""Permit guarded removal of explicitly selected, unloaded regulatory import rows."""
from alembic import context, op
import sqlalchemy as sa

revision = '20261202_0054'
down_revision = '20261130_0053'
branch_labels = depends_on = None


def changed(field):
    old, new = f':OLD.{field}', f':NEW.{field}'
    comparison = f'DBMS_LOB.COMPARE({old}, {new}) <> 0' if field == 'source_payload' else f'{old} <> {new}'
    return f'({comparison} OR ({old} IS NULL AND {new} IS NOT NULL) OR ({old} IS NOT NULL AND {new} IS NULL))'


def upgrade():
    source_changed = ' OR\n                '.join(map(changed, (
        'id', 'batch_id', 'sheet_name', 'row_number', 'source_system', 'legacy_id', 'source_payload')))
    lineage_changed = ' OR\n                '.join(map(changed, (
        'validation_status', 'target_entity_type', 'target_entity_id', 'loaded_at')))
    op.execute(sa.DDL(f"""
    CREATE OR REPLACE TRIGGER cbd_retain_migration_row
    BEFORE INSERT OR UPDATE OR DELETE ON cbd_migration_row FOR EACH ROW
    DECLARE
        PROCEDURE require_discard_context IS
            matching_batch INTEGER;
        BEGIN
            SELECT COUNT(*) INTO matching_batch FROM cbd_migration_batch
            WHERE id = :OLD.batch_id AND record_status = 'DISCARD_IN_PROGRESS'
              AND JSON_VALUE(reconciliation_notes, '$.format') = 'regulatory-clauses-v1';
            IF matching_batch <> 1 OR :OLD.target_entity_type IS NOT NULL OR
               :OLD.target_entity_id IS NOT NULL OR :OLD.loaded_at IS NOT NULL THEN
                RAISE_APPLICATION_ERROR(-20080, 'Only unloaded regulatory import rows explicitly marked for discard can be removed.');
            END IF;
        END;
    BEGIN
        IF INSERTING THEN
            IF :NEW.validation_status = 'DISCARD_PENDING' THEN
                RAISE_APPLICATION_ERROR(-20080, 'A new import row cannot be marked for discard.');
            END IF;
        ELSIF DELETING THEN
            IF :OLD.validation_status <> 'DISCARD_PENDING' THEN
                RAISE_APPLICATION_ERROR(-20080, 'Source and workflow history must be retained.');
            END IF;
            require_discard_context;
        ELSE
            IF {source_changed} THEN
                RAISE_APPLICATION_ERROR(-20080, 'Original source/assignment metadata is immutable.');
            END IF;
            IF (:OLD.validation_status = 'LOADED' OR :OLD.target_entity_type IS NOT NULL OR
                :OLD.target_entity_id IS NOT NULL OR :OLD.loaded_at IS NOT NULL) AND
               ({lineage_changed}) THEN
                RAISE_APPLICATION_ERROR(-20080, 'Loaded import lineage is immutable.');
            END IF;
            IF :NEW.validation_status = 'DISCARD_PENDING' THEN
                IF :OLD.validation_status NOT IN ('CONTENT_VALIDATION_PENDING', 'MIGRATION_READY', 'CORRECTION_REQUIRED') OR
                   :NEW.target_entity_type IS NOT NULL OR :NEW.target_entity_id IS NOT NULL OR :NEW.loaded_at IS NOT NULL THEN
                    RAISE_APPLICATION_ERROR(-20080, 'Only unloaded regulatory import rows can be marked for discard.');
                END IF;
                require_discard_context;
            END IF;
        END IF;
    END;
    """))
    if not context.is_offline_mode():
        errors = op.get_bind().execute(sa.text(
            "SELECT text FROM user_errors WHERE type = 'TRIGGER' AND attribute = 'ERROR' "
            "AND name = 'CBD_RETAIN_MIGRATION_ROW' ORDER BY sequence"
        )).scalars().all()
        if errors:
            raise RuntimeError(f'Import row retention trigger compilation failed: {errors}')


def downgrade():
    raise RuntimeError('Restore the pre-upgrade backup to downgrade. Discarded import rows cannot be reconstructed.')
