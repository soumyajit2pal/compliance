"""Retain and apply approved obligation lead department changes."""
from importlib import import_module

from alembic import op
import sqlalchemy as sa

revision = '20261128_0048'
down_revision = '20261128_0047'
branch_labels = None
depends_on = None

FOREIGN_KEY = 'fk_foreignkey_cbd_obl_62dc45a9'
INDEX = 'ix_obligation_own_500ce1f4'
TABLE = 'cbd_obligation_owner_change'


def previous_guards():
    migration = import_module('backend.alembic.versions.20261102_0021_ownership_changes')
    return tuple(next(sql for sql in migration.TRIGGERS if sql.splitlines()[0].endswith(name))
                 for name in ('cbd_guard_008', 'cbd_owner_change_parent_guard', 'cbd_owner_change_retain'))


def execute_guard(sql):
    if op.get_context().as_sql:
        op.execute(sql.replace(':', r'\:'))
    else:
        op.get_bind().exec_driver_sql(sql)


def upgrade():
    # Oracle commits DDL independently. A failed deployment can resume at guards.
    inspector = None if op.get_context().as_sql else sa.inspect(op.get_bind())
    if not inspector or 'proposed_lead_unit_id' not in {c['name'] for c in inspector.get_columns(TABLE)}:
        op.add_column(TABLE, sa.Column('proposed_lead_unit_id', sa.String(36), nullable=True))
    if not inspector or FOREIGN_KEY not in {fk['name'] for fk in inspector.get_foreign_keys(TABLE)}:
        op.create_foreign_key(FOREIGN_KEY, TABLE, 'cbd_organisational_unit', ['proposed_lead_unit_id'], ['id'])
    if not inspector or INDEX not in {index['name'] for index in inspector.get_indexes(TABLE)}:
        op.create_index(INDEX, TABLE, ['proposed_lead_unit_id'])
    content, parent, request = previous_guards()
    guard_line = next(line for line in content.splitlines() if ':OLD.regulatory_owner_unit_id' in line)
    execute_guard(parent.replace(
        '(:OLD.business_owner_unit_id <> :NEW.business_owner_unit_id',
        '(:OLD.regulatory_owner_unit_id <> :NEW.regulatory_owner_unit_id OR :OLD.business_owner_unit_id <> :NEW.business_owner_unit_id',
    ).replace(
        'AND business_owner_unit_id=:NEW.business_owner_unit_id',
        'AND NVL(proposed_lead_unit_id,:OLD.regulatory_owner_unit_id)=:NEW.regulatory_owner_unit_id\n'
        '      AND business_owner_unit_id=:NEW.business_owner_unit_id',
    ))
    execute_guard(request.replace(
        'OR :OLD.business_owner_unit_id<>:NEW.business_owner_unit_id',
        "OR NVL(:OLD.proposed_lead_unit_id,'-')<>NVL(:NEW.proposed_lead_unit_id,'-')\n"
        '    OR :OLD.business_owner_unit_id<>:NEW.business_owner_unit_id',
    ))
    execute_guard(content.replace(guard_line + '\n', ''))


def downgrade():
    for guard in previous_guards():
        execute_guard(guard)
    op.drop_index(INDEX, table_name='cbd_obligation_owner_change')
    op.drop_constraint(FOREIGN_KEY, 'cbd_obligation_owner_change', type_='foreignkey')
    op.drop_column('cbd_obligation_owner_change', 'proposed_lead_unit_id')
