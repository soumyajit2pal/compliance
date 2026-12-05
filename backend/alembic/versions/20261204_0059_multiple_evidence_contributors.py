"""Allow independent proof requests for several Evidence Owners on the same work item."""

from types import SimpleNamespace

from alembic import context, op
import sqlalchemy as sa

from backend.alembic.oracle_compare import equivalent_case_indexes


revision = '20261204_0059'
down_revision = '20261203_0058'
branch_labels = None
depends_on = None

TABLE = 'cbd_action_proof_request'
OLD_KEY = 'uq_unique_cbd_action__1d9a61c6'
NEW_KEY = 'uq_unique_cbd_action__2350ff93'
OLD_KEY_COLUMNS = ('action_id', 'requested_revision')
NEW_KEY_COLUMNS = (*OLD_KEY_COLUMNS, 'assignee_user_id')
OLD_INDEX = 'ux_cbd_proof_request_open'
NEW_INDEX = 'ux_cbd_proof_req_open_owner'
OLD_OPEN_COLUMNS = ('action_id',)
NEW_OPEN_COLUMNS = (*OLD_OPEN_COLUMNS, 'assignee_user_id')


def _case(column):
    return f"CASE WHEN record_status='OPEN' THEN {column} END"


def _existing_key(bind, name, columns):
    params = {'name': name.upper()}
    key = bind.execute(sa.text(
        'SELECT table_name, constraint_type, status, validated FROM user_constraints WHERE constraint_name = :name'
    ), params).mappings().one_or_none()
    if key is None:
        return False
    actual_columns = tuple(bind.execute(sa.text(
        'SELECT column_name FROM user_cons_columns WHERE constraint_name = :name ORDER BY position'
    ), params).scalars())
    if (key['table_name'], key['constraint_type'], key['status'], key['validated'], actual_columns) != (
        TABLE.upper(), 'U', 'ENABLED', 'VALIDATED', tuple(column.upper() for column in columns),
    ):
        raise RuntimeError(f'Unexpected proof request constraint {name}. Inspect its definition before retrying.')
    return True


def _existing_index(bind, name, columns):
    params = {'name': name.upper()}
    index = bind.execute(sa.text(
        'SELECT table_name, index_type, uniqueness, status FROM user_indexes WHERE index_name = :name'
    ), params).mappings().one_or_none()
    if index is None:
        return False
    expressions = bind.execute(sa.text(
        'SELECT column_expression FROM user_ind_expressions WHERE index_name = :name ORDER BY column_position'
    ), params).scalars()
    reflected = SimpleNamespace(name=name, unique=index['uniqueness']=='UNIQUE', expressions=[sa.text(sql) for sql in expressions])
    expected = SimpleNamespace(name=name, unique=True, expressions=[sa.text(_case(column)) for column in columns])
    if (index['table_name'], index['index_type'], index['status']) != (TABLE.upper(), 'FUNCTION-BASED NORMAL', 'VALID') or not equivalent_case_indexes(reflected, expected):
        raise RuntimeError(f'Unexpected proof request index {name}. Inspect its definition before retrying.')
    return True


def upgrade():
    # Keep both old protections until their replacements are ready. Online retries validate
    # every surviving object because Oracle commits each successful DDL operation independently.
    bind = None if context.is_offline_mode() else op.get_bind()
    old_key = bind is None or _existing_key(bind, OLD_KEY, OLD_KEY_COLUMNS)
    old_index = bind is None or _existing_index(bind, OLD_INDEX, OLD_OPEN_COLUMNS)
    new_key = bind is not None and _existing_key(bind, NEW_KEY, NEW_KEY_COLUMNS)
    new_index = bind is not None and _existing_index(bind, NEW_INDEX, NEW_OPEN_COLUMNS)
    if not (old_key or new_key) or not (old_index or new_index):
        raise RuntimeError('Proof request uniqueness is missing. Check the installed schema before retrying this upgrade.')

    if not new_key:
        op.create_unique_constraint(NEW_KEY, TABLE, list(NEW_KEY_COLUMNS))
    if not new_index:
        expressions = ', '.join(map(_case, NEW_OPEN_COLUMNS))
        op.execute(sa.DDL(f'CREATE UNIQUE INDEX {NEW_INDEX} ON {TABLE} ({expressions})'))
    if bind is not None and not (_existing_key(bind, NEW_KEY, NEW_KEY_COLUMNS) and _existing_index(bind, NEW_INDEX, NEW_OPEN_COLUMNS)):
        raise RuntimeError('Both new proof request protections must be valid before retiring the earlier limits.')

    if old_index:
        op.drop_index(OLD_INDEX, table_name=TABLE)
    if old_key:
        op.execute(sa.DDL(f'ALTER TABLE {TABLE} DROP CONSTRAINT {OLD_KEY} DROP INDEX'))


def downgrade():
    raise RuntimeError('Use a reviewed forward migration to preserve proof requests for all Evidence Owners.')
