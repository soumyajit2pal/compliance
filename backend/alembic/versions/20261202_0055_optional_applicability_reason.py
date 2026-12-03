"""Allow fully applicable department assessments without a reason."""
from alembic import context, op
import sqlalchemy as sa

revision = '20261202_0055'
down_revision = '20261202_0054'
branch_labels = depends_on = None

TABLE = 'cbd_obligation_applicability'
CONSTRAINT = 'ck_app_basis'
REQUIRED_BASIS = "applicability_status = 'APPLICABLE' OR basis IS NOT NULL"


def upgrade():
    if context.is_offline_mode():
        op.create_check_constraint(CONSTRAINT, TABLE, REQUIRED_BASIS)
        op.alter_column(TABLE, 'basis', existing_type=sa.CLOB(), nullable=True)
        return

    schema = sa.inspect(op.get_bind())
    # Oracle commits DDL between statements. Read the current schema to support retry.
    constraints = schema.get_check_constraints(TABLE, include_all=True)
    if not any(item['name'] == CONSTRAINT for item in constraints):
        op.create_check_constraint(CONSTRAINT, TABLE, REQUIRED_BASIS)
    basis = next(column for column in schema.get_columns(TABLE) if column['name'] == 'basis')
    if not basis['nullable']:
        op.alter_column(TABLE, 'basis', existing_type=sa.CLOB(), nullable=True)


def downgrade():
    raise RuntimeError('Earlier versions require a reason on every assessment. Restore the pre-upgrade backup to downgrade.')
