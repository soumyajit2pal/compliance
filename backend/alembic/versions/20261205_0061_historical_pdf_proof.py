"""Retain uploaded PDFs as proof of independently verified historical compliance."""

from alembic import context, op
import sqlalchemy as sa


revision = '20261205_0061'
down_revision = '20261205_0060'
branch_labels = None
depends_on = None

ROWS = 'cbd_migration_row'
HISTORY = 'cbd_historical_compliance'
DOCUMENT = 'cbd_document'
PROOF_COLUMN = 'proof_document_id'
PROOF_SOURCE = (
    "(evidence_id IS NULL OR repository_uri IS NULL) AND "
    "(proof_document_id IS NULL OR (disposition = 'VERIFIED' AND evidence_id IS NULL AND repository_uri IS NULL)) AND "
    "((repository_uri IS NULL AND proof_document_id IS NULL) OR file_hash IS NOT NULL)"
)
VERIFIED_PROOF = (
    "disposition <> 'VERIFIED' OR "
    "(completed_on IS NOT NULL AND completed_on >= period_to AND "
    "(evidence_id IS NOT NULL OR repository_uri IS NOT NULL OR proof_document_id IS NOT NULL))"
)

HISTORY_TRIGGER = """
CREATE OR REPLACE TRIGGER cbd_historical_compliance_keep
BEFORE INSERT OR UPDATE OR DELETE ON cbd_historical_compliance FOR EACH ROW
DECLARE
    workbook_author VARCHAR2(36);
    workbook_status VARCHAR2(40);
    staged_proof VARCHAR2(36);
    proof_author VARCHAR2(36);
    proof_hash VARCHAR2(256);
BEGIN
    IF UPDATING OR DELETING THEN
        RAISE_APPLICATION_ERROR(-20290, 'Historical compliance decisions are immutable.');
    END IF;
    SELECT b.uploaded_by, b.record_status INTO workbook_author, workbook_status
      FROM cbd_migration_batch b JOIN cbd_migration_row r ON r.batch_id = b.id
     WHERE r.id = :NEW.migration_row_id;
    IF SUBSTR(workbook_status, 1, 5) <> 'HIST_' OR :NEW.verified_by = workbook_author THEN
        RAISE_APPLICATION_ERROR(-20291, 'Historical compliance requires independent workbook verification.');
    END IF;
    IF :NEW.proof_document_id IS NOT NULL THEN
        SELECT proof_document_id INTO staged_proof FROM cbd_migration_row
         WHERE id = :NEW.migration_row_id FOR UPDATE;
        IF staged_proof IS NULL OR staged_proof <> :NEW.proof_document_id THEN
            RAISE_APPLICATION_ERROR(-20292, 'Verified proof must match the staged historical proof.');
        END IF;
        SELECT uploaded_by, file_hash INTO proof_author, proof_hash FROM cbd_document
         WHERE id = :NEW.proof_document_id;
        IF :NEW.verified_by = proof_author THEN
            RAISE_APPLICATION_ERROR(-20293, 'Historical compliance requires independent PDF proof verification.');
        END IF;
        IF :NEW.file_hash IS NULL OR LOWER(:NEW.file_hash) <> LOWER(proof_hash) THEN
            RAISE_APPLICATION_ERROR(-20294, 'Verified proof hash must match the uploaded document.');
        END IF;
    END IF;
END;"""

STAGED_TRIGGER = """
CREATE OR REPLACE TRIGGER cbd_hist_proof_stage_keep
BEFORE UPDATE OF proof_document_id ON cbd_migration_row FOR EACH ROW
DECLARE
    retained INTEGER;
BEGIN
    IF :OLD.proof_document_id <> :NEW.proof_document_id OR
       (:OLD.proof_document_id IS NULL AND :NEW.proof_document_id IS NOT NULL) OR
       (:OLD.proof_document_id IS NOT NULL AND :NEW.proof_document_id IS NULL) THEN
        SELECT COUNT(*) INTO retained FROM cbd_historical_compliance WHERE migration_row_id = :OLD.id;
        IF retained <> 0 THEN
            RAISE_APPLICATION_ERROR(-20295, 'Staged proof cannot change after the historical decision is retained.');
        END IF;
    END IF;
END;"""


def _ensure_reference(bind, table, constraint):
    if bind is None:
        column, foreign_key = None, None
    else:
        inspector = sa.inspect(bind)
        column = next((item for item in inspector.get_columns(table) if item['name'] == PROOF_COLUMN), None)
        foreign_key = next((item for item in inspector.get_foreign_keys(table) if item['name'] == constraint), None)
    if column is None:
        op.add_column(table, sa.Column(PROOF_COLUMN, sa.String(36)))
    elif not (isinstance(column['type'], sa.String) and column['type'].length == 36 and column['nullable']):
        raise RuntimeError(f'Unexpected {table}.{PROOF_COLUMN} definition. Review it before retrying this upgrade.')
    if foreign_key is None:
        op.create_foreign_key(constraint, table, DOCUMENT, [PROOF_COLUMN], ['id'])
    elif (foreign_key['constrained_columns'], foreign_key['referred_table'], foreign_key['referred_columns']) != (
        [PROOF_COLUMN], DOCUMENT, ['id'],
    ):
        raise RuntimeError(f'Unexpected foreign key {constraint}. Review it before retrying this upgrade.')


def _replace_proof_checks(bind):
    checks = {} if bind is None else {
        item['name']: item['sqltext'] for item in sa.inspect(bind).get_check_constraints(HISTORY)
    }
    for name, condition in [('ck_history_proof_source', PROOF_SOURCE), ('ck_history_verified_proof', VERIFIED_PROOF)]:
        if name not in checks:
            op.create_check_constraint(name, HISTORY, condition)
        elif ' '.join(checks[name].split()) != ' '.join(condition.split()):
            raise RuntimeError(f'Unexpected check constraint {name}. Review it before retrying this upgrade.')
    for name in ('ck_history_proof', 'ck_verified_history_proof'):
        if bind is None or name in checks:
            op.drop_constraint(name, HISTORY, type_='check')


def upgrade():
    bind = None if context.is_offline_mode() else op.get_bind()
    _ensure_reference(bind, ROWS, 'fk_foreignkey_cbd_mig_384ad5a3')
    _ensure_reference(bind, HISTORY, 'fk_foreignkey_cbd_his_22cc243c')
    _replace_proof_checks(bind)
    op.execute(sa.DDL(HISTORY_TRIGGER.strip()))
    op.execute(sa.DDL(STAGED_TRIGGER.strip()))
    if bind is not None:
        statuses = bind.execute(sa.text(
            "SELECT status FROM user_objects WHERE object_type = 'TRIGGER' "
            "AND object_name IN ('CBD_HISTORICAL_COMPLIANCE_KEEP', 'CBD_HIST_PROOF_STAGE_KEEP')"
        )).scalars().all()
        if statuses != ['VALID', 'VALID']:
            raise RuntimeError('Both historical PDF proof triggers must compile before the upgrade completes.')


def downgrade():
    raise RuntimeError('Use a reviewed forward migration to preserve uploaded historical compliance proof.')
