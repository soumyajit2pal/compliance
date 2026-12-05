"""Retain independently verified historical compliance and outstanding work."""

from alembic import context, op
import sqlalchemy as sa


revision = '20261205_0060'
down_revision = '20261204_0059'
branch_labels = None
depends_on = None

TABLE = 'cbd_historical_compliance'
INDEX = 'ix_cbd_hist_comp_scope'
TRIGGER = """
CREATE OR REPLACE TRIGGER cbd_historical_compliance_keep
BEFORE INSERT OR UPDATE OR DELETE ON cbd_historical_compliance FOR EACH ROW
DECLARE
    workbook_author VARCHAR2(36);
    workbook_status VARCHAR2(40);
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
END;"""


def upgrade():
    bind = None if context.is_offline_mode() else op.get_bind()
    if bind is None or not sa.inspect(bind).has_table(TABLE):
        op.create_table(
            TABLE,
            sa.Column('id', sa.String(36), server_default=sa.text('LOWER(RAWTOHEX(SYS_GUID()))'), nullable=False),
            sa.Column('created_at', sa.DateTime(), server_default=sa.text('SYSTIMESTAMP'), nullable=False),
            sa.Column('migration_row_id', sa.String(36), nullable=False),
            sa.Column('source_system', sa.String(100), nullable=False),
            sa.Column('legacy_reference', sa.String(250), nullable=False),
            sa.Column('obligation_id', sa.String(36), nullable=False),
            sa.Column('org_unit_id', sa.String(36), nullable=False),
            sa.Column('period_from', sa.Date(), nullable=False),
            sa.Column('period_to', sa.Date(), nullable=False),
            sa.Column('disposition', sa.String(20), nullable=False),
            sa.Column('completed_on', sa.Date()),
            sa.Column('original_signoff', sa.String(500)),
            sa.Column('original_result', sa.Text(), nullable=False),
            sa.Column('evidence_id', sa.String(36)),
            sa.Column('repository_uri', sa.String(1000)),
            sa.Column('file_hash', sa.String(256)),
            sa.Column('verified_by', sa.String(36), nullable=False),
            sa.Column('verified_at', sa.DateTime(), nullable=False),
            sa.Column('review_reason', sa.Text(), nullable=False),
            sa.PrimaryKeyConstraint('id', name='pk_primarykey_cbd_his_b17bebf2'),
            sa.UniqueConstraint('migration_row_id', name='uq_unique_cbd_histori_7c315263'),
            sa.UniqueConstraint('source_system', 'legacy_reference', name='uq_unique_cbd_histori_621bbff8'),
            sa.UniqueConstraint('obligation_id', 'org_unit_id', 'period_from', 'period_to',
                                name='uq_unique_cbd_histori_457c993d'),
            sa.CheckConstraint("disposition IN ('VERIFIED','OUTSTANDING')", name='ck_history_disposition'),
            sa.CheckConstraint('(evidence_id IS NULL OR repository_uri IS NULL) AND '
                               '(repository_uri IS NULL OR file_hash IS NOT NULL)', name='ck_history_proof'),
            sa.CheckConstraint("disposition <> 'VERIFIED' OR (completed_on IS NOT NULL AND completed_on >= period_to "
                               'AND (evidence_id IS NOT NULL OR repository_uri IS NOT NULL))',
                               name='ck_verified_history_proof'),
            sa.CheckConstraint('period_to IS NULL OR period_to >= period_from', name='ck_historical_compl_perio'),
            sa.ForeignKeyConstraint(['migration_row_id'], ['cbd_migration_row.id'],
                                    name='fk_foreignkey_cbd_his_d4aedacb'),
            sa.ForeignKeyConstraint(['obligation_id'], ['cbd_compliance_obligation.id'],
                                    name='fk_foreignkey_cbd_his_77f34a0d'),
            sa.ForeignKeyConstraint(['org_unit_id'], ['cbd_organisational_unit.id'],
                                    name='fk_foreignkey_cbd_his_cfb62d08'),
            sa.ForeignKeyConstraint(['evidence_id'], ['cbd_evidence_item.id'], name='fk_foreignkey_cbd_his_550c82cd'),
            sa.ForeignKeyConstraint(['verified_by'], ['cbd_user.id'], name='fk_foreignkey_cbd_his_7a2328c5'),
        )
    if bind is None or INDEX not in {index['name'] for index in sa.inspect(bind).get_indexes(TABLE)}:
        op.create_index(INDEX, TABLE, ['org_unit_id', 'obligation_id'])
    op.execute(sa.DDL(TRIGGER.strip()))
    if bind is not None:
        status = bind.scalar(sa.text(
            "SELECT status FROM user_objects WHERE object_type = 'TRIGGER' "
            "AND object_name = 'CBD_HISTORICAL_COMPLIANCE_KEEP'"))
        if status != 'VALID':
            raise RuntimeError('The historical compliance retention trigger did not compile.')


def downgrade():
    raise RuntimeError('Use a reviewed forward migration to preserve verified historical compliance.')
