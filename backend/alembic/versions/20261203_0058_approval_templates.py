"""Publish append-only approval routes and pin submitted workflows to a version."""
from alembic import context, op
import sqlalchemy as sa


revision = '20261203_0058'
down_revision = '20261202_0057'
branch_labels = depends_on = None

SLOT = 'cbd_approval_template_slot'
VERSION = 'cbd_approval_template_version'
WORKFLOW = 'cbd_workflow_instance'
ACTION = 'cbd_workflow_action'
PIN_FK = 'fk_foreignkey_cbd_wor_43717818'
ASSIGNMENT_CHECK = 'ck_wf_action_owner_or_role'
INDEXES = (
    ('ix_cbd_appr_tpl_publisher', VERSION, ['published_by']),
    ('ix_workflow_insta_714ccfbf', WORKFLOW, ['approval_template_version_id']),
    ('ix_cbd_wf_role_open', ACTION, ['required_role', 'decision']),
)
SLOTS = (
    ('SOURCE_EDITION', 'DEFAULT'), ('ACTION_CANCELLATION', 'DEFAULT'), ('OBLIGATION', 'DEFAULT'),
    ('OBLIGATION', 'LOW'), ('OBLIGATION', 'MEDIUM'), ('OBLIGATION', 'HIGH'), ('OBLIGATION', 'CRITICAL'),
)
TRIGGERS = {
    'CBD_APPROVAL_TPL_SLOT_KEEP': """
CREATE OR REPLACE TRIGGER cbd_approval_tpl_slot_keep
BEFORE UPDATE OR DELETE ON cbd_approval_template_slot
BEGIN
    RAISE_APPLICATION_ERROR(-20242, 'Approval template routing scopes are immutable.');
END;""",
    'CBD_APPROVAL_TEMPLATE_HISTORY': """
CREATE OR REPLACE TRIGGER cbd_approval_template_history
BEFORE INSERT OR UPDATE OR DELETE ON cbd_approval_template_version FOR EACH ROW
DECLARE
    route_type VARCHAR2(30);
BEGIN
    IF UPDATING OR DELETING THEN
        RAISE_APPLICATION_ERROR(-20243, 'Publish a new version to change an approval template.');
    END IF;
    SELECT workflow_type INTO route_type FROM cbd_approval_template_slot WHERE id = :NEW.slot_id;
    IF route_type <> 'ACTION_CANCELLATION' AND :NEW.review_required_flag <> 1 THEN
        RAISE_APPLICATION_ERROR(-20244, 'This approval template requires independent Compliance review.');
    END IF;
END;""",
    'CBD_WORKFLOW_TEMPLATE_PIN': """
CREATE OR REPLACE TRIGGER cbd_workflow_template_pin
BEFORE UPDATE OF approval_template_version_id ON cbd_workflow_instance FOR EACH ROW
BEGIN
    IF NVL(:OLD.approval_template_version_id, '-') <> NVL(:NEW.approval_template_version_id, '-') THEN
        RAISE_APPLICATION_ERROR(-20245, 'Submitted workflows retain their approval template version.');
    END IF;
END;""",
    'CBD_RETAIN_WORKFLOW_ACTION': """
CREATE OR REPLACE TRIGGER cbd_retain_workflow_action
BEFORE INSERT OR UPDATE OR DELETE ON cbd_workflow_action FOR EACH ROW
DECLARE
    expected_role VARCHAR2(20);
    review_required INTEGER;
BEGIN
    IF DELETING THEN
        RAISE_APPLICATION_ERROR(-20080, 'Source and workflow history must be retained.');
    END IF;
    IF UPDATING THEN
        IF :OLD.id <> :NEW.id OR :OLD.instance_id <> :NEW.instance_id
           OR :OLD.stage <> :NEW.stage OR :OLD.due_at <> :NEW.due_at
           OR NVL(:OLD.assignee_user_id, '-') <> NVL(:NEW.assignee_user_id, '-')
           OR NVL(:OLD.required_role, '-') <> NVL(:NEW.required_role, '-') THEN
            RAISE_APPLICATION_ERROR(-20080, 'Original source/assignment metadata is immutable.');
        END IF;
        IF :OLD.decision IS NOT NULL THEN
            RAISE_APPLICATION_ERROR(-20081, 'A recorded workflow decision is immutable.');
        END IF;
    END IF;
    IF INSERTING AND :NEW.required_role IS NOT NULL THEN
        BEGIN
            SELECT t.final_role, t.review_required_flag INTO expected_role, review_required
            FROM cbd_workflow_instance w JOIN cbd_approval_template_version t
              ON t.id = w.approval_template_version_id
            WHERE w.id = :NEW.instance_id;
        EXCEPTION
            WHEN NO_DATA_FOUND THEN
                RAISE_APPLICATION_ERROR(-20246, 'A role-based decision requires a published approval template.');
        END;
        IF NOT ((:NEW.stage = 'COMPLIANCE_REVIEW' AND :NEW.required_role = 'REVIEWER' AND review_required = 1)
                OR (:NEW.stage = 'FINAL_APPROVAL' AND :NEW.required_role = expected_role)) THEN
            RAISE_APPLICATION_ERROR(-20247, 'The decision stage and role must match the published approval template.');
        END IF;
    END IF;
END;""",
}


def identifiers():
    return (
        sa.Column('id', sa.String(36), server_default=sa.text('LOWER(RAWTOHEX(SYS_GUID()))'), nullable=False),
        sa.Column('created_at', sa.DateTime(), server_default=sa.text('SYSTIMESTAMP'), nullable=False),
    )


def upgrade():
    bind = None if context.is_offline_mode() else op.get_bind()
    schema = sa.inspect(bind) if bind is not None else None
    if schema is None or not schema.has_table(SLOT):
        op.create_table(
            SLOT, *identifiers(),
            sa.Column('workflow_type', sa.String(30), nullable=False),
            sa.Column('criticality', sa.String(10), nullable=False),
            sa.PrimaryKeyConstraint('id', name=op.f('pk_primarykey_cbd_app_fdaaef2d')),
            sa.UniqueConstraint('workflow_type', 'criticality', name=op.f('uq_unique_cbd_approva_78885525')),
            sa.CheckConstraint("workflow_type IN ('SOURCE_EDITION','OBLIGATION','ACTION_CANCELLATION')",
                               name='ck_appr_tpl_slot_type'),
            sa.CheckConstraint("criticality = 'DEFAULT' OR (workflow_type = 'OBLIGATION' "
                               "AND criticality IN ('LOW','MEDIUM','HIGH','CRITICAL'))",
                               name='ck_appr_tpl_slot_scope'),
        )
    if schema is None or not schema.has_table(VERSION):
        op.create_table(
            VERSION, *identifiers(),
            sa.Column('slot_id', sa.String(36), nullable=False),
            sa.Column('version_number', sa.Integer(), nullable=False),
            sa.Column('review_required_flag', sa.Integer(), nullable=False, server_default=sa.text('1')),
            sa.Column('final_role', sa.String(20), nullable=False),
            sa.Column('published_by', sa.String(36), nullable=False),
            sa.Column('reason', sa.Text(), nullable=False),
            sa.PrimaryKeyConstraint('id', name=op.f('pk_primarykey_cbd_app_a5bd65cc')),
            sa.UniqueConstraint('slot_id', 'version_number', name=op.f('uq_unique_cbd_approva_744d20ad')),
            sa.ForeignKeyConstraint(['slot_id'], [SLOT + '.id'], name=op.f('fk_foreignkey_cbd_app_547ce98e')),
            sa.ForeignKeyConstraint(['published_by'], ['cbd_user.id'], name=op.f('fk_foreignkey_cbd_app_a948550b')),
            sa.CheckConstraint('version_number > 0', name='ck_appr_tpl_version_number'),
            sa.CheckConstraint('review_required_flag IN (0,1)', name='ck_approval_tem_review_req'),
            sa.CheckConstraint("final_role IN ('APPROVER','CCO')", name='ck_appr_tpl_final_role'),
        )
    workflow_columns = {} if schema is None else {c['name']: c for c in schema.get_columns(WORKFLOW)}
    if 'approval_template_version_id' not in workflow_columns:
        op.add_column(WORKFLOW, sa.Column('approval_template_version_id', sa.String(36), nullable=True))
    if schema is None or PIN_FK not in {key['name'] for key in schema.get_foreign_keys(WORKFLOW)}:
        op.create_foreign_key(op.f(PIN_FK), WORKFLOW, VERSION, ['approval_template_version_id'], ['id'])

    action_columns = {} if schema is None else {c['name']: c for c in schema.get_columns(ACTION)}
    if 'required_role' not in action_columns:
        op.add_column(ACTION, sa.Column('required_role', sa.String(20), nullable=True))
    if not action_columns.get('assignee_user_id', {}).get('nullable'):
        op.alter_column(ACTION, 'assignee_user_id', existing_type=sa.String(36), nullable=True)
    if schema is None or ASSIGNMENT_CHECK not in {check['name'] for check in schema.get_check_constraints(ACTION)}:
        op.create_check_constraint(ASSIGNMENT_CHECK, ACTION,
            "(assignee_user_id IS NOT NULL AND required_role IS NULL) OR (assignee_user_id IS NULL "
            "AND required_role IS NOT NULL AND required_role IN ('REVIEWER','APPROVER','CCO'))")

    for name, table, columns in INDEXES:
        if schema is None or name not in {index['name'] for index in schema.get_indexes(table)}:
            op.create_index(name, table, columns)
    for workflow_type, criticality in SLOTS:
        op.execute(f"""
            INSERT INTO {SLOT} (workflow_type, criticality)
            SELECT '{workflow_type}', '{criticality}' FROM dual
            WHERE NOT EXISTS (SELECT 1 FROM {SLOT}
                              WHERE workflow_type = '{workflow_type}' AND criticality = '{criticality}')
        """)

    for sql in TRIGGERS.values():
        if bind is None:
            op.execute(sa.DDL(sql))
        else:
            bind.exec_driver_sql(sql)
    # The approved source metadata guard reads workflow assignments.
    op.execute('ALTER TRIGGER CBD_GUARD_004 COMPILE')
    if bind is not None:
        for name in (*TRIGGERS, 'CBD_GUARD_004'):
            errors = bind.execute(sa.text("""
                SELECT text FROM user_errors WHERE name = :name AND type = 'TRIGGER' AND attribute = 'ERROR'
                ORDER BY sequence
            """), {'name': name}).scalars().all()
            if errors:
                raise RuntimeError(f'{name} did not compile: {errors}')


def downgrade():
    raise RuntimeError('Use a reviewed forward migration to retain published approval and decision history.')
