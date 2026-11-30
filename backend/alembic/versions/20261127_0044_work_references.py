"""Allow compliance work references to contain the full obligation reference."""
from alembic import op
import sqlalchemy as sa

revision = '20261127_0044'
down_revision = '20261127_0043'
branch_labels = depends_on = None


def upgrade():
    op.execute(sa.DDL("""
        DECLARE
            code_length NUMBER;
        BEGIN
            SELECT char_length INTO code_length FROM user_tab_columns
                WHERE table_name = 'CBD_ACTION' AND column_name = 'CODE';
            IF code_length < 240 THEN
                EXECUTE IMMEDIATE 'ALTER TABLE cbd_action MODIFY (code VARCHAR2(240 CHAR))';
            END IF;
        END;
    """))


def downgrade():
    raise RuntimeError('Compliance work references are permanent. Use a reviewed forward migration.')
