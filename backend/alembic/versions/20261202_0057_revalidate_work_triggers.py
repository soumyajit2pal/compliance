"""Revalidate work triggers before checking readiness after an upgrade."""
from alembic import context, op
import sqlalchemy as sa

revision = '20261202_0057'
down_revision = '20261202_0056'
branch_labels = depends_on = None

TRIGGERS = ('CBD_DELIVERY_CLOSE_GUARD', 'CBD_GUARD_022')


def upgrade():
    for name in TRIGGERS:
        op.execute(f'ALTER TRIGGER {name} COMPILE')
    if not context.is_offline_mode():
        statuses = dict(op.get_bind().execute(sa.text("""
            SELECT object_name, status
            FROM user_objects
            WHERE object_type = 'TRIGGER' AND object_name IN (:close_guard, :record_guard)
        """), {'close_guard': TRIGGERS[0], 'record_guard': TRIGGERS[1]}).all())
        failed = [name for name in TRIGGERS if statuses.get(name) != 'VALID']
        if failed:
            raise RuntimeError('Work trigger validation failed: ' + ', '.join(failed))


def downgrade():
    pass
