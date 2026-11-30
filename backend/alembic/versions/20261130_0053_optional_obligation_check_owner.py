"""Allow obligation activation with optional Check ownership."""
from alembic import context, op
import sqlalchemy as sa

revision = '20261130_0053'
down_revision = '20261130_0052'
branch_labels = depends_on = None


def upgrade():
    op.execute(sa.DDL("""
    CREATE OR REPLACE TRIGGER cbd_active_obligation_guard
    BEFORE INSERT OR UPDATE ON cbd_compliance_obligation
    FOR EACH ROW
    DECLARE
        found_count INTEGER;
        business_day DATE := TRUNC(CAST(SYSTIMESTAMP AT TIME ZONE 'Asia/Kolkata' AS DATE));
    BEGIN
        IF :NEW.record_status = 'ACTIVE' THEN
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
            FOR r IN (SELECT 'REGULATORY' role_name FROM dual UNION ALL SELECT 'BUSINESS' FROM dual
                      UNION ALL SELECT 'COMPLIANCE_REVIEWER' FROM dual) LOOP
                SELECT COUNT(*) INTO found_count FROM cbd_obligation_owner WHERE obligation_id = :NEW.id
                    AND ended_by_change_id IS NULL AND owner_role = r.role_name AND approval_status = 'APPROVED'
                    AND (r.role_name = 'COMPLIANCE_REVIEWER' OR primary_owner_flag = 1)
                    AND effective_from <= GREATEST(:NEW.effective_from, business_day)
                    AND (effective_to IS NULL OR effective_to > GREATEST(:NEW.effective_from, business_day));
                IF found_count = 0 OR (r.role_name IN ('REGULATORY','BUSINESS') AND found_count <> 1) THEN
                    RAISE_APPLICATION_ERROR(-20015, 'Active obligations require approved regulatory, business and reviewer ownership.');
                END IF;
            END LOOP;
        END IF;
    END;
    """))
    if not context.is_offline_mode():
        errors = op.get_bind().execute(sa.text(
            "SELECT text FROM user_errors WHERE type = 'TRIGGER' AND attribute = 'ERROR' "
            "AND name = 'CBD_ACTIVE_OBLIGATION_GUARD' ORDER BY sequence"
        )).scalars().all()
        if errors:
            raise RuntimeError(f'Obligation activation trigger compilation failed: {errors}')


def downgrade():
    raise RuntimeError('Earlier versions require a Check owner on every Active obligation. Restore the pre-upgrade backup to downgrade.')
