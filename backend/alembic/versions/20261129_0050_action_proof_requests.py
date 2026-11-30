"""Retain proof requests and link the evidence supplied for each request."""
from alembic import op
import sqlalchemy as sa

revision = '20261129_0050'
down_revision = '20261128_0049'
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        'cbd_action_proof_request',
        sa.Column('id', sa.String(36), primary_key=True, server_default=sa.text('LOWER(RAWTOHEX(SYS_GUID()))')),
        sa.Column('created_at', sa.DateTime(), nullable=False, server_default=sa.text('SYSTIMESTAMP')),
        sa.Column('action_id', sa.String(36), sa.ForeignKey('cbd_action.id'), nullable=False),
        sa.Column('requested_by', sa.String(36), sa.ForeignKey('cbd_user.id'), nullable=False),
        sa.Column('assignee_user_id', sa.String(36), sa.ForeignKey('cbd_user.id'), nullable=False),
        sa.Column('requested_revision', sa.Integer(), nullable=False),
        sa.Column('instructions', sa.String(1000)),
        sa.Column('record_status', sa.String(12), nullable=False),
        sa.Column('closed_at', sa.DateTime()),
        sa.Column('closed_by', sa.String(36), sa.ForeignKey('cbd_user.id')),
        sa.UniqueConstraint('action_id', 'requested_revision'),
        sa.CheckConstraint("record_status IN ('OPEN','READY','WITHDRAWN')", name='ck_proof_request_status'),
        sa.CheckConstraint("(record_status='OPEN' AND closed_at IS NULL AND closed_by IS NULL) OR "
                           "(record_status<>'OPEN' AND closed_at IS NOT NULL AND closed_by IS NOT NULL)",
                           name='ck_proof_request_closed'),
    )
    op.create_index('ix_cbd_proof_request_queue', 'cbd_action_proof_request', ['assignee_user_id', 'record_status'])
    op.execute(sa.DDL("""CREATE UNIQUE INDEX ux_cbd_proof_request_open ON cbd_action_proof_request
        (CASE WHEN record_status='OPEN' THEN action_id END)"""))
    op.add_column('cbd_evidence_link', sa.Column('proof_request_id', sa.String(36)))
    op.create_foreign_key(None, 'cbd_evidence_link', 'cbd_action_proof_request',
                          ['proof_request_id'], ['id'])
    op.create_check_constraint('ck_evidence_proof_target', 'cbd_evidence_link',
                               'proof_request_id IS NULL OR action_id IS NOT NULL')


def downgrade():
    raise RuntimeError('Use a reviewed forward migration to preserve proof request history.')
