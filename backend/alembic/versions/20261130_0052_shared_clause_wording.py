"""Reuse approved wording across edition occurrences while retaining exact citations."""
from alembic import op
import sqlalchemy as sa

revision = '20261130_0052'
down_revision = '20261129_0051'
branch_labels = None
depends_on = None


def upgrade():
    op.add_column('cbd_regulatory_clause', sa.Column('wording_revision_id', sa.String(36), nullable=True))
    op.create_foreign_key(None, 'cbd_regulatory_clause', 'cbd_regulatory_clause', ['wording_revision_id'], ['id'])
    op.create_index('ix_cbd_clause_wording_revision', 'cbd_regulatory_clause', ['wording_revision_id'])
    op.alter_column('cbd_regulatory_clause', 'clause_text', existing_type=sa.Text(), nullable=True)
    op.create_check_constraint('ck_clause_wording', 'cbd_regulatory_clause',
        '(wording_revision_id IS NULL AND clause_text IS NOT NULL) OR '
        '(wording_revision_id <> id AND wording_revision_id IS NOT NULL AND clause_text IS NULL)')
    op.execute(sa.DDL("""
        CREATE OR REPLACE TRIGGER cbd_clause_wording_guard
        BEFORE UPDATE OF wording_revision_id ON cbd_regulatory_clause FOR EACH ROW
        BEGIN
            IF :OLD.approval_status = 'APPROVED' AND (
                :OLD.wording_revision_id <> :NEW.wording_revision_id OR
                (:OLD.wording_revision_id IS NULL AND :NEW.wording_revision_id IS NOT NULL) OR
                (:OLD.wording_revision_id IS NOT NULL AND :NEW.wording_revision_id IS NULL)
            ) THEN
                RAISE_APPLICATION_ERROR(-20006, 'Approved wording revisions are immutable.');
            END IF;
        END;
    """))


def downgrade():
    raise RuntimeError('Restore the migration backup to remove edition wording mappings.')
