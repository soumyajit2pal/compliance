"""Use covered departments for business ownership and retain legacy lead history."""
from alembic import context, op
import sqlalchemy as sa

revision = '20261202_0056'
down_revision = '20261202_0055'
branch_labels = depends_on = None

GUARDS = {
    'CBD_ACTIVE_OBLIGATION_GUARD': """
CREATE OR REPLACE TRIGGER cbd_active_obligation_guard
BEFORE INSERT OR UPDATE ON cbd_compliance_obligation FOR EACH ROW
DECLARE
    found_count INTEGER;
    business_day DATE := TRUNC(CAST(SYSTIMESTAMP AT TIME ZONE 'Asia/Kolkata' AS DATE));
    owner_day DATE;
BEGIN
    IF :NEW.record_status = 'ACTIVE' THEN
        owner_day := GREATEST(:NEW.effective_from, business_day);
        SELECT COUNT(*) INTO found_count FROM cbd_obligation_clause_map
        WHERE obligation_id = :NEW.id AND clause_id = :NEW.primary_clause_id AND link_type = 'PRIMARY'
          AND effective_from <= :NEW.effective_from AND (effective_to IS NULL OR effective_to > :NEW.effective_from);
        IF found_count = 0 THEN RAISE_APPLICATION_ERROR(-20012, 'Active obligations require a primary source mapping.'); END IF;
        SELECT COUNT(*) INTO found_count FROM cbd_regulatory_clause
        WHERE id = :NEW.primary_clause_id AND interpretation_status = 'APPROVED' AND approval_status = 'APPROVED';
        IF found_count = 0 THEN RAISE_APPLICATION_ERROR(-20013, 'Active obligations require approved source interpretation.'); END IF;
        SELECT COUNT(*) INTO found_count FROM cbd_obligation_applicability
        WHERE obligation_id = :NEW.id AND approval_status = 'APPROVED' AND effective_from <= :NEW.effective_from
          AND (effective_to IS NULL OR effective_to > :NEW.effective_from);
        IF found_count = 0 THEN RAISE_APPLICATION_ERROR(-20014, 'Active obligations require approved applicability.'); END IF;

        FOR r IN (SELECT 'REGULATORY' role_name FROM dual UNION ALL SELECT 'COMPLIANCE_REVIEWER' FROM dual
                  UNION ALL SELECT 'BUSINESS' FROM dual WHERE :NEW.business_owner_unit_id IS NOT NULL) LOOP
            SELECT COUNT(*) INTO found_count FROM cbd_obligation_owner
            WHERE obligation_id = :NEW.id AND ended_by_change_id IS NULL AND owner_role = r.role_name
              AND user_id IS NOT NULL AND approval_status = 'APPROVED'
              AND (r.role_name = 'COMPLIANCE_REVIEWER' OR primary_owner_flag = 1)
              AND effective_from <= owner_day AND (effective_to IS NULL OR effective_to > owner_day);
            IF found_count = 0 OR (r.role_name <> 'COMPLIANCE_REVIEWER' AND found_count <> 1) THEN
                RAISE_APPLICATION_ERROR(-20015, 'Active obligations require approved ownership.');
            END IF;
        END LOOP;
        IF :NEW.business_owner_unit_id IS NULL THEN
            FOR department IN (SELECT DISTINCT org_unit_id FROM cbd_obligation_applicability
                WHERE obligation_id = :NEW.id AND approval_status = 'APPROVED'
                  AND applicability_status IN ('APPLICABLE', 'PARTIALLY_APPLICABLE')
                  AND effective_from <= :NEW.effective_from AND (effective_to IS NULL OR effective_to > :NEW.effective_from)) LOOP
                SELECT COUNT(*) INTO found_count FROM cbd_obligation_owner
                WHERE obligation_id = :NEW.id AND org_unit_id = department.org_unit_id
                  AND owner_role = 'BUSINESS' AND user_id IS NOT NULL AND approval_status = 'APPROVED'
                  AND ended_by_change_id IS NULL AND effective_from <= owner_day
                  AND (effective_to IS NULL OR effective_to > owner_day);
                IF found_count <> 1 THEN
                    RAISE_APPLICATION_ERROR(-20015, 'Each covered department requires one approved Business owner.');
                END IF;
            END LOOP;
        END IF;
    END IF;
END;""",
    'CBD_OWNER_CHANGE_PARENT_GUARD': """
CREATE OR REPLACE TRIGGER cbd_owner_change_parent_guard
BEFORE UPDATE ON cbd_compliance_obligation FOR EACH ROW
DECLARE permitted INTEGER;
BEGIN
    IF :OLD.approval_status = 'APPROVED' AND (
        :OLD.regulatory_owner_unit_id <> :NEW.regulatory_owner_unit_id OR
        NVL(:OLD.business_owner_unit_id, '-') <> NVL(:NEW.business_owner_unit_id, '-') OR
        :OLD.compliance_reviewer_user_id <> :NEW.compliance_reviewer_user_id) THEN
        SELECT COUNT(*) INTO permitted FROM cbd_obligation_owner_change
        WHERE obligation_id = :OLD.id AND approval_status = 'APPROVED' AND applied_at IS NULL
          AND baseline_revision = :OLD.edit_revision AND :NEW.edit_revision = :OLD.edit_revision + 1
          AND NVL(proposed_lead_unit_id, :OLD.regulatory_owner_unit_id) = :NEW.regulatory_owner_unit_id
          AND NVL(business_owner_unit_id, '-') = NVL(:NEW.business_owner_unit_id, '-')
          AND compliance_reviewer_user_id = :NEW.compliance_reviewer_user_id;
        IF permitted <> 1 THEN
            RAISE_APPLICATION_ERROR(-20082, 'Approved ownership fields require an independently approved ownership request.');
        END IF;
    END IF;
END;""",
    'CBD_OWNER_CHANGE_RETAIN': """
CREATE OR REPLACE TRIGGER cbd_owner_change_retain
BEFORE UPDATE OR DELETE ON cbd_obligation_owner_change FOR EACH ROW
BEGIN
    IF DELETING THEN RAISE_APPLICATION_ERROR(-20084, 'Ownership request history must be retained.'); END IF;
    IF :OLD.id <> :NEW.id OR :OLD.obligation_id <> :NEW.obligation_id OR :OLD.baseline_revision <> :NEW.baseline_revision
       OR NVL(:OLD.proposed_lead_unit_id, '-') <> NVL(:NEW.proposed_lead_unit_id, '-')
       OR NVL(:OLD.business_owner_unit_id, '-') <> NVL(:NEW.business_owner_unit_id, '-')
       OR :OLD.compliance_reviewer_user_id <> :NEW.compliance_reviewer_user_id
       OR :OLD.approver_user_id <> :NEW.approver_user_id OR :OLD.created_by <> :NEW.created_by
       OR DBMS_LOB.COMPARE(:OLD.reason, :NEW.reason) <> 0 THEN
        RAISE_APPLICATION_ERROR(-20084, 'Submitted ownership proposals are immutable. Withdraw and submit a new request.');
    END IF;
    IF :OLD.applied_at IS NOT NULL THEN RAISE_APPLICATION_ERROR(-20084, 'Applied ownership requests are immutable.'); END IF;
END;""",
}


def upgrade():
    schema = None if context.is_offline_mode() else sa.inspect(op.get_bind())
    for table in ('cbd_compliance_obligation', 'cbd_obligation_owner_change'):
        if schema is None or not next(c['nullable'] for c in schema.get_columns(table) if c['name'] == 'business_owner_unit_id'):
            op.alter_column(table, 'business_owner_unit_id', existing_type=sa.String(36), nullable=True)
    for sql in GUARDS.values():
        if schema is None:
            op.execute(sa.DDL(sql))
        else:
            op.get_bind().exec_driver_sql(sql)
    if schema is not None:
        for trigger in GUARDS:
            errors = op.get_bind().execute(sa.text(
                "SELECT text FROM user_errors WHERE name = :trigger AND type = 'TRIGGER' AND attribute = 'ERROR' ORDER BY sequence"
            ), {'trigger': trigger}).scalars().all()
            if errors:
                raise RuntimeError(f'{trigger} compilation failed: {errors}')


def downgrade():
    raise RuntimeError('Restore the pre-upgrade backup to return to a release requiring a lead business department.')
