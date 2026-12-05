"""Complete relational model from datamodel.pdf §§3–10 and the Release 1 plan.

SQLAlchemy Core metadata is also the autogenerate target. Frozen Alembic
revisions contain explicit operations and never import this evolving module.
Dates use inclusive starts / exclusive ends. Oracle generates UUID keys when
clients omit them. All foreign keys are restrictive (no cascading deletes).
"""
import sqlalchemy as sa
from .db_base import metadata

P = "cbd_"


def col(name, type_, nullable=False, default=None):
    return sa.Column(name, type_, nullable=nullable,
                     server_default=sa.text(default) if default is not None else None)


def text(name, nullable=False):
    return col(name, sa.Text(), nullable)


def string(name, length=100, nullable=False, default=None):
    return col(name, sa.String(length), nullable, default)


def flag(name, default="0"):
    return col(name, sa.Integer(), default=default)


def fk(name, target, nullable=False, use_alter=False):
    return sa.Column(name, sa.String(36), sa.ForeignKey(P + target + ".id", use_alter=use_alter), nullable=nullable)


def date(name, nullable=False):
    return col(name, sa.Date(), nullable)


def time(name, nullable=False):
    return col(name, sa.DateTime(), nullable)


def check(name, condition):
    return sa.CheckConstraint(condition, name="ck_" + name)


def enum(name, *values, default=None, nullable=False):
    return string(name, 40, nullable, repr(default) if default else None), check(
        name + "_" + str(len(metadata.tables)), name + " IN (" + ",".join(repr(v) for v in values) + ")")


def effective():
    return [date("effective_from"), date("effective_to", True)]


def approval():
    return [*enum("approval_status", "DRAFT", "IN_REVIEW", "REVIEWED", "APPROVED", "REJECTED", "WITHDRAWN", default="DRAFT"),
            fk("created_by", "user", True), fk("reviewed_by", "user", True), time("reviewed_at", True),
            fk("approved_by", "user", True), time("approved_at", True)]


def table(name, *items):
    columns = [sa.Column("id", sa.String(36), primary_key=True,
                         server_default=sa.text("LOWER(RAWTOHEX(SYS_GUID()))")),
               time("created_at")]
    columns[1].server_default = sa.DefaultClause(sa.text("SYSTIMESTAMP"))
    columns.extend(items)
    t = sa.Table(P + name, metadata, *columns)
    for c in t.c:
        if c.name.endswith("_flag") or c.name == "active_flag":
            t.append_constraint(check(name[:12] + "_" + c.name[:10], f"{c.name} IN (0,1)"))
    for start, end in (("effective_from", "effective_to"), ("period_from", "period_to"),
                       ("delegated_from", "delegated_to"), ("launch_date", "retirement_date")):
        if start in t.c and end in t.c:
            t.append_constraint(check(name[:16] + "_" + start[:5], f"{end} IS NULL OR {end} >= {start}"))
    if "approval_status" in t.c:
        t.append_constraint(check(name[:19] + "_approve", "approval_status <> 'APPROVED' OR "
            "(created_by IS NOT NULL AND reviewed_by IS NOT NULL AND approved_by IS NOT NULL "
            "AND reviewed_at IS NOT NULL AND approved_at IS NOT NULL "
            "AND created_by <> reviewed_by AND created_by <> approved_by AND reviewed_by <> approved_by)"))
    return t


def unique(*names):
    return sa.UniqueConstraint(*names)


def master(name, code_length=40, *extra):
    return table(name, string("code", code_length), string("name", 250),
                 flag("active_flag", "1"), *extra, unique("code"))


# Supporting masters and access control (§§1, 3, 5, 7 and requirements week 2).
organisational_unit = master("organisational_unit", 30,
    string("unit_type", 40),
    check("org_unit_type", "unit_type IN ('BANK','HO','VERTICAL','DEPARTMENT','SUB_DEPARTMENT','ZONE','REGION','BRANCH')"),
    check("sub_department_parent", "unit_type <> 'SUB_DEPARTMENT' OR parent_org_unit_id IS NOT NULL"),
    fk("parent_org_unit_id", "organisational_unit", True), col("level_number", sa.Integer()), *effective(),
    check("org_level", "level_number >= 0"))
legal_entity = master("legal_entity")
user = table("user", string("username", 100), string("full_name", 250), string("email", 254, True),
    string("login_type", 20, default="'STANDARD'"), string("password_hash", 300, True),
    fk("org_unit_id", "organisational_unit", True), flag("active_flag", "1"), flag("must_change_password_flag", "1"),
    flag("needs_email_confirmation_flag"), flag("needs_department_selection_flag"),
    unique("username"), check("user_login", "login_type IN ('STANDARD','LDAP')"))
role = master("role")
user_role = table("user_role", fk("user_id", "user"), fk("role_id", "role"),
    fk("scope_org_unit_id", "organisational_unit", True), flag("global_scope_flag"), *effective(),
    check("role_scope", "(global_scope_flag = 1 AND scope_org_unit_id IS NULL) OR (global_scope_flag = 0 AND scope_org_unit_id IS NOT NULL)"))
frequency = master("frequency", 30, string("schedule_rule", 250, True))
evidence_type = master("evidence_type")
confidentiality_class = master("confidentiality_class", 30, col("rank_number", sa.Integer()))
risk_category = master("risk_category")
root_cause = master("root_cause")
channel = master("channel")
customer_segment = master("customer_segment")
geography = master("geography", 40, fk("parent_geography_id", "geography", True))
system = master("system", 40, string("url", 1000, True))
taxonomy_scheme = master("taxonomy_scheme", 30, string("source_reference", 250))
status = table("status", string("entity_type", 60), string("code", 40), string("name", 100),
    flag("terminal_flag"), unique("entity_type", "code"))
regulator = master("regulator", 20, string("regulator_type", 40), string("jurisdiction", 100),
    fk("parent_regulator_id", "regulator", True), *effective(), *approval())
regulatory_domain = master("regulatory_domain", 30, text("description"),
    fk("scheme_id", "taxonomy_scheme"), fk("parent_domain_id", "regulatory_domain", True),
    col("domain_level", sa.Integer(), default="1"), col("display_sequence", sa.Integer()),
    fk("domain_owner_unit_id", "organisational_unit", True), *effective(),
    check("domain_active_owner", "active_flag = 0 OR domain_owner_unit_id IS NOT NULL"))
domain_crosswalk = table("domain_crosswalk", fk("source_domain_id", "regulatory_domain"),
    fk("target_domain_id", "regulatory_domain"), text("mapping_basis"), *approval(),
    unique("source_domain_id", "target_domain_id"), check("domain_different", "source_domain_id <> target_domain_id"))
instrument_type = master("instrument_type", 20, col("authority_level", sa.Integer(), True),
    flag("creates_obligation_flag", "1"), flag("impact_assessment_required_flag", "1"))
obligation_category = master("obligation_category", 20)
document = table("document", string("file_name", 255), string("storage_uri", 1000),
    string("content_type", 150), col("file_size", sa.BigInteger()), string("file_hash", 256),
    fk("confidentiality_class_id", "confidentiality_class"), fk("owner_unit_id", "organisational_unit"),
    fk("uploaded_by", "user"), time("uploaded_at"), unique("storage_uri"), check("doc_size", "file_size >= 0"))

# Regulatory source and obligation definitions (§§3–4).
regulatory_instrument = table("regulatory_instrument", string("code", 200),
    fk("regulator_id", "regulator"), fk("instrument_type_id", "instrument_type"),
    fk("primary_domain_id", "regulatory_domain"), string("official_reference_number", 150, True),
    string("title", 500), string("short_title", 250, True), date("issue_date"), date("effective_date"),
    date("applicability_date", True), *enum("regulatory_status", "DRAFT", "CURRENT", "SUPERSEDED", "WITHDRAWN", default="DRAFT"),
    *enum("materiality", "CRITICAL", "HIGH", "MEDIUM", "LOW"),
    fk("regulatory_owner_unit_id", "organisational_unit"), fk("interpretation_owner_user_id", "user", True),
    fk("source_document_id", "document"), fk("confidentiality_class_id", "confidentiality_class"),
    fk("current_version_id", "instrument_version", True, use_alter=True), text("keywords", True), *approval(), unique("code"))
instrument_version = table("instrument_version", fk("instrument_id", "regulatory_instrument"),
    string("version_number", 30), date("version_date"), *effective(), flag("consolidated_flag"),
    flag("current_version_flag"), fk("source_document_id", "document"),
    fk("supersedes_version_id", "instrument_version", True), text("change_summary", True), *approval(),
    unique("instrument_id", "version_number"), unique("id", "instrument_id"),
    check("version_current", "current_version_flag = 0 OR approval_status = 'APPROVED'"),
    check("version_change", "supersedes_version_id IS NULL OR change_summary IS NOT NULL"))
# Composite FK ensures a current-version pointer cannot refer to another instrument.
regulatory_instrument.append_constraint(sa.ForeignKeyConstraint(
    ["current_version_id", "id"], [P + "instrument_version.id", P + "instrument_version.instrument_id"], name="fk_cbd_current_version_owner", use_alter=True))
instrument_domain_map = table("instrument_domain_map", fk("instrument_id", "regulatory_instrument"),
    fk("domain_id", "regulatory_domain"), *enum("domain_role", "PRIMARY", "SECONDARY"), *effective(),
    unique("instrument_id", "domain_id", "effective_from"))
regulatory_clause = table("regulatory_clause", fk("instrument_version_id", "instrument_version"),
    string("code", 200), fk("parent_clause_id", "regulatory_clause", True), col("clause_level", sa.Integer()),
    col("sequence_number", sa.Numeric(12, 4)), string("heading", 500, True), text("clause_text", True),
    fk("wording_revision_id", "regulatory_clause", True),
    text("internal_interpretation", True), flag("mandatory_flag", "1"), flag("conditional_flag"),
    flag("reporting_flag"), flag("disclosure_flag"), flag("retention_flag"), *effective(),
    *enum("clause_status", "CURRENT", "AMENDED", "SUPERSEDED", "DELETED", default="CURRENT"),
    string("source_page_reference", 1200, True), string("source_clause_reference", 100, True),
    *enum("interpretation_status", "PENDING", "REVIEWED", "APPROVED", default="PENDING"),
    *approval(), unique("instrument_version_id", "code"), unique("id", "instrument_version_id"),
    check("clause_level", "clause_level >= 0"), flag("heading_only_flag"),
    check("clause_heading_only", "heading_only_flag IN (0, 1)"),
    check("clause_wording", "(wording_revision_id IS NULL AND clause_text IS NOT NULL) OR "
          "(wording_revision_id <> id AND wording_revision_id IS NOT NULL AND clause_text IS NULL)"))
metadata_correction = table("metadata_correction", fk("instrument_id", "regulatory_instrument"),
    text("before_values_json"), text("proposed_values_json"), text("reason"),
    fk("created_by", "user"), fk("reviewer_id", "user"), fk("approver_id", "user"),
    *enum("correction_status", "IN_REVIEW", "REVIEWED", "APPROVED", "RETURNED", "REJECTED", "WITHDRAWN", default="IN_REVIEW"),
    fk("reviewed_by", "user", True), time("reviewed_at", True),
    fk("approved_by", "user", True), time("approved_at", True),
    check("metadata_correction_approve", "correction_status <> 'APPROVED' OR "
        "(reviewed_by IS NOT NULL AND approved_by IS NOT NULL AND reviewed_at IS NOT NULL "
        "AND approved_at IS NOT NULL AND created_by <> reviewed_by AND created_by <> approved_by "
        "AND reviewed_by <> approved_by)"))
regulatory_clause.append_constraint(sa.ForeignKeyConstraint(
    ["parent_clause_id", "instrument_version_id"], [P+"regulatory_clause.id", P+"regulatory_clause.instrument_version_id"], name="fk_cbd_clause_parent_version"))
sa.Index('ix_cbd_clause_wording_revision', regulatory_clause.c.wording_revision_id)
clause_relationship = table("clause_relationship", fk("source_clause_id", "regulatory_clause"),
    fk("target_clause_id", "regulatory_clause"),
    *enum("relationship_type", "AMENDS", "SUPERSEDES", "REFERS_TO", "DEPENDS_ON", "REPEALS"),
    text("description"), *effective(), *approval(), check("clause_not_self", "source_clause_id <> target_clause_id"),
    unique("source_clause_id", "target_clause_id", "relationship_type", "effective_from"))
compliance_obligation = table("compliance_obligation", string("code", 200),
    fk("primary_clause_id", "regulatory_clause"), string("title", 500), text("statement"), text("internal_interpretation"),
    fk("category_id", "obligation_category"), sa.Column("obligation_nature", sa.String(40), sa.ForeignKey("cbd_obligation_nature.code"), nullable=False),
    fk("frequency_id", "frequency"), string("task_trigger", 500, True), date("task_due_date", True), fk("primary_domain_id", "regulatory_domain"),
    *enum("criticality", "CRITICAL", "HIGH", "MEDIUM", "LOW"), text("breach_consequence"), text("evidence_standard"),
    flag("testing_required_flag"), flag("certification_required_flag"), flag("reporting_required_flag"), flag("retention_required_flag"),
    fk("regulatory_owner_unit_id", "organisational_unit"), fk("business_owner_unit_id", "organisational_unit", True),
    fk("compliance_reviewer_user_id", "user"), *effective(), date("next_review_date"),
    *enum("record_status", "DRAFT", "ACTIVE", "SUPERSEDED", "RETIRED", default="DRAFT"),
    col("version_number", sa.Integer(), default="1"), fk("supersedes_obligation_id", "compliance_obligation", True),
    col("edit_revision", sa.Integer(), default="1"),
    string("content_validation_status", 30, default="'PENDING'"),
    *approval(), unique("code", "version_number"), check("obl_version", "version_number > 0"),
    check("obl_active_approved", "record_status <> 'ACTIVE' OR approval_status = 'APPROVED'"))
obligation_clause_map = table("obligation_clause_map", fk("obligation_id", "compliance_obligation"),
    fk("clause_id", "regulatory_clause"), *enum("link_type", "PRIMARY", "SUPPORTING", "EXCEPTION", "DEFINITION"),
    *effective(), unique("obligation_id", "clause_id", "effective_from"))

# Applicability, accountability and policy/product/process mappings (§§5–6).
process = master("process", 40, fk("parent_process_id", "process", True),
    fk("owner_unit_id", "organisational_unit"), *enum("criticality", "CRITICAL", "HIGH", "MEDIUM", "LOW"))
product = master("product", 40, string("category", 100), fk("owner_unit_id", "organisational_unit"),
    fk("customer_segment_id", "customer_segment", True), fk("channel_id", "channel", True),
    date("launch_date"), date("retirement_date", True))
policy_document = table("policy_document", string("code", 50), string("name", 500), string("policy_type", 40),
    fk("owner_unit_id", "organisational_unit"), string("approval_authority", 250), string("version_number", 30),
    *effective(), date("review_date"), string("record_status", 40), fk("document_id", "document"),
    *approval(), unique("code", "version_number"))
obligation_applicability = table("obligation_applicability", fk("obligation_id", "compliance_obligation"),
    fk("legal_entity_id", "legal_entity"), fk("org_unit_id", "organisational_unit", True),
    fk("product_id", "product", True), fk("process_id", "process", True), fk("channel_id", "channel", True),
    fk("customer_segment_id", "customer_segment", True), fk("geography_id", "geography", True),
    *enum("applicability_status", "APPLICABLE", "PARTIALLY_APPLICABLE", "NOT_APPLICABLE"),
    text("basis", True), text("conditions", True), fk("assessed_by", "user"), date("assessed_date"),
    *approval(), *effective(), date("next_review_date"),
    check("app_basis", "applicability_status = 'APPLICABLE' OR basis IS NOT NULL"),
    check("app_partial", "applicability_status <> 'PARTIALLY_APPLICABLE' OR conditions IS NOT NULL"))
obligation_owner = table("obligation_owner", fk("obligation_id", "compliance_obligation"),
    fk("org_unit_id", "organisational_unit"), fk("user_id", "user", True),
    *enum("owner_role", "REGULATORY", "BUSINESS", "CONTROL", "EVIDENCE", "DATA", "COMPLIANCE_REVIEWER", "APPROVER"),
    flag("primary_owner_flag"), *effective(), fk("delegated_user_id", "user", True),
    date("delegated_from", True), date("delegated_to", True), *approval(),
    check("owner_delegation", "(delegated_user_id IS NULL AND delegated_from IS NULL AND delegated_to IS NULL) OR (delegated_user_id IS NOT NULL AND delegated_from IS NOT NULL AND delegated_to IS NOT NULL)"))
obligation_process_map = table("obligation_process_map", fk("obligation_id", "compliance_obligation"),
    fk("process_id", "process"), *enum("relevance_type", "PRIMARY", "DIRECT", "INDIRECT", "SUPPORTING"),
    *enum("criticality", "CRITICAL", "HIGH", "MEDIUM", "LOW"), *effective(), unique("obligation_id", "process_id", "effective_from"))
obligation_product_map = table("obligation_product_map", fk("obligation_id", "compliance_obligation"),
    fk("product_id", "product"), *enum("applicability_status", "APPLICABLE", "PARTIALLY_APPLICABLE", "NOT_APPLICABLE"),
    text("reason"), *effective(), unique("obligation_id", "product_id", "effective_from"))
obligation_policy_map = table("obligation_policy_map", fk("obligation_id", "compliance_obligation"),
    fk("policy_id", "policy_document"), string("policy_clause_reference", 150),
    *enum("coverage_status", "FULL", "PARTIAL", "GAP"), text("gap_description", True), fk("reviewed_by", "user"),
    *effective(), check("policy_gap", "coverage_status = 'FULL' OR gap_description IS NOT NULL"),
    unique("obligation_id", "policy_id", "policy_clause_reference", "effective_from"))

# Control design, execution and reusable evidence (§7).
control = table("control", string("code", 80), string("title", 500), text("description"), text("objective"),
    sa.Column("control_type", sa.String(40), sa.ForeignKey("cbd_control_type.code"), nullable=False),
    sa.Column("execution_mode", sa.String(40), sa.ForeignKey("cbd_execution_mode.code"), nullable=False), fk("frequency_id", "frequency"),
    fk("owner_unit_id", "organisational_unit"), fk("owner_user_id", "user", True),
    fk("evidence_type_id", "evidence_type"), fk("system_id", "system", True), flag("key_control_flag"),
    *enum("control_status", "DESIGNED", "IMPLEMENTED", "INEFFECTIVE", "RETIRED", default="DESIGNED"),
    *effective(), date("review_date"), *approval(), unique("code"))
obligation_control_map = table("obligation_control_map", fk("obligation_id", "compliance_obligation"),
    fk("control_id", "control"), *enum("coverage_type", "FULL", "PARTIAL", "COMPENSATING"),
    col("coverage_percentage", sa.Numeric(5, 2), True), flag("primary_control_flag"), text("mapping_rationale"),
    *effective(), *approval(), unique("obligation_id", "control_id", "effective_from"),
    check("control_pct", "coverage_percentage BETWEEN 0 AND 100"))
evidence_package = table("evidence_package", string("code", 80), string("title", 500),
    fk("owner_unit_id", "organisational_unit"), unique("code"))
control_execution = table("control_execution", fk("control_id", "control"), date("period_from"), date("period_to"),
    date("due_date"), date("performed_date", True), fk("performed_by", "user", True), fk("reviewed_by", "user", True),
    *enum("result", "PENDING", "EFFECTIVE", "EXCEPTION", "FAILED", "NOT_APPLICABLE", "OVERDUE", default="PENDING"),
    col("exception_count", sa.Integer(), default="0"), fk("evidence_package_id", "evidence_package", True),
    string("certification_status", 40, default="'NOT_REQUIRED'"), text("comments", True),
    check("exec_count", "exception_count >= 0"),
    check("exec_performed", "result IN ('PENDING','OVERDUE') OR (performed_by IS NOT NULL AND reviewed_by IS NOT NULL AND performed_by <> reviewed_by AND performed_date IS NOT NULL)"))
evidence_item = table("evidence_item", string("code", 80), string("title", 500), fk("evidence_type_id", "evidence_type"),
    fk("document_id", "document", True), string("repository_uri", 1000, True), string("source_system", 250, True),
    string("source_record", 250, True), date("period_from", True), date("period_to", True),
    fk("uploaded_by", "user"), time("uploaded_at"),
    *enum("evidence_status", "SUBMITTED", "ACCEPTED", "REJECTED", "EXPIRED", "SUPERSEDED", default="SUBMITTED"),
    fk("verified_by", "user", True), time("verified_at", True), text("rejection_reason", True),
    fk("confidentiality_class_id", "confidentiality_class"), date("retention_end_date"), string("file_hash", 256),
    fk("supersedes_evidence_id", "evidence_item", True), unique("code"),
    check("evidence_repo", "document_id IS NOT NULL OR repository_uri IS NOT NULL"),
    check("evidence_accept", "evidence_status <> 'ACCEPTED' OR (verified_by IS NOT NULL AND verified_at IS NOT NULL AND verified_by <> uploaded_by)"),
    check("evidence_reject", "evidence_status <> 'REJECTED' OR rejection_reason IS NOT NULL"))
evidence_package_item = table("evidence_package_item", fk("package_id", "evidence_package"),
    fk("evidence_id", "evidence_item"), unique("package_id", "evidence_id"))

# Assurance and remediation (§8).
compliance_test = master("compliance_test", 80, string("test_type", 40), text("objective"), fk("frequency_id", "frequency"),
    fk("owner_unit_id", "organisational_unit"), fk("owner_user_id", "user"), fk("reviewer_user_id", "user"),
    text("population"), text("sampling_method"), text("expected_evidence"), text("procedure_text"),
    text("pass_criteria"), text("severity_method"), check("test_independent", "owner_user_id <> reviewer_user_id"))
obligation_test_map = table("obligation_test_map", fk("obligation_id", "compliance_obligation"),
    fk("test_id", "compliance_test"), *effective(), unique("obligation_id", "test_id", "effective_from"))
test_plan = table("test_plan", string("code", 80), string("title", 500), fk("owner_unit_id", "organisational_unit"),
    date("period_from"), date("period_to"), *approval(), unique("code"))
test_execution = table("test_execution", fk("test_id", "compliance_test"), fk("plan_id", "test_plan", True),
    fk("org_unit_id", "organisational_unit"), date("period_from"), date("period_to"), text("population"),
    col("population_count", sa.Integer()), col("sample_size", sa.Integer()), date("started_date", True),
    date("completed_date", True), fk("tester_user_id", "user"), fk("reviewer_user_id", "user"),
    *enum("result", "PENDING", "PASS", "FAIL", "PARTIAL", "NOT_APPLICABLE", default="PENDING"), text("conclusion", True),
    check("test_counts", "population_count >= 0 AND sample_size >= 0 AND sample_size <= population_count"),
    check("test_exec_independent", "tester_user_id <> reviewer_user_id"))
test_sample = table("test_sample", fk("execution_id", "test_execution"), string("sample_reference", 150),
    date("sample_date"), string("attribute_name", 250), text("expected_result"), text("actual_result"),
    flag("exception_flag"), fk("evidence_id", "evidence_item", True),
    unique("execution_id", "sample_reference", "attribute_name"))
observation = table("observation", string("code", 80), string("source_type", 40), string("source_record_id", 36),
    fk("primary_obligation_id", "compliance_obligation"), fk("primary_clause_id", "regulatory_clause", True),
    string("title", 500), text("description"), text("criteria"), text("condition_text"), text("cause"), text("consequence"),
    *enum("severity", "CRITICAL", "HIGH", "MEDIUM", "LOW"), fk("risk_category_id", "risk_category"),
    fk("root_cause_id", "root_cause", True), flag("repeat_flag"), fk("prior_observation_id", "observation", True),
    fk("affected_unit_id", "organisational_unit"), fk("owner_unit_id", "organisational_unit"),
    date("issue_date"), date("original_due_date"), date("current_due_date"),
    *enum("record_status", "OPEN", "IN_PROGRESS", "PENDING_VALIDATION", "CLOSED", "REOPENED", default="OPEN"),
    text("regulatory_impact", True), text("customer_impact", True), text("financial_impact", True),
    *approval(), unique("code"), check("observation_repeat", "repeat_flag = 0 OR prior_observation_id IS NOT NULL"))
observation_obligation_map = table("observation_obligation_map", fk("observation_id", "observation"),
    fk("obligation_id", "compliance_obligation"), unique("observation_id", "obligation_id"))


def delivery_fields(code_length=80):
    return [string("code", code_length), text("description"), fk("owner_unit_id", "organisational_unit"),
        fk("owner_user_id", "user"), date("original_due_date"), date("current_due_date"),
        *enum("record_status", "DRAFT", "OPEN", "IN_PROGRESS", "PENDING_VALIDATION", "COMPLETED", "CANCELLED", default="DRAFT"),
        time("completed_at", True), fk("completed_by", "user", True),
        col("extension_count", sa.Integer(), default="0"), text("extension_reason", True),
        string("evidence_status", 40, default="'PENDING'"), *approval(), unique("code")]


remediation_action = table("remediation_action", fk("observation_id", "observation"),
    *enum("action_type", "CORRECTION", "CORRECTIVE", "PREVENTIVE"), flag("immediate_flag"), flag("preventive_flag"),
    fk("dependency_action_id", "remediation_action", True), string("milestone", 500, True), *delivery_fields())
closure_validation = table("closure_validation", fk("observation_id", "observation"),
    fk("action_id", "remediation_action", True),
    *enum("evidence_adequacy", "ADEQUATE", "PARTIAL", "INADEQUATE"), flag("implementation_verified_flag"),
    flag("sustainability_required_flag"), date("sustainability_test_date", True), string("sustainability_result", 40, True),
    text("procedure_text"), text("conclusion"), fk("validated_by", "user"), date("validated_date"),
    fk("reviewed_by", "user"), date("reviewed_date"),
    *enum("decision", "CLOSE", "REOPEN", "FURTHER_WORK"), text("reopen_reason", True),
    check("validation_independent", "validated_by <> reviewed_by"),
    check("validation_reopen", "decision <> 'REOPEN' OR reopen_reason IS NOT NULL"),
    check("validation_close", "decision <> 'CLOSE' OR (implementation_verified_flag = 1 AND evidence_adequacy = 'ADEQUATE' AND (sustainability_required_flag = 0 OR (sustainability_test_date IS NOT NULL AND sustainability_result = 'PASS')))"))

# Regulatory change, standalone implementation actions and returns (§9).
regulatory_change = table("regulatory_change", string("code", 80), fk("trigger_version_id", "instrument_version"),
    fk("previous_version_id", "instrument_version", True), string("change_type", 40), text("summary"),
    date("issue_date"), date("effective_date"), date("internal_assessment_date"), date("regulatory_implementation_date"),
    *enum("materiality", "CRITICAL", "HIGH", "MEDIUM", "LOW"), fk("owner_unit_id", "organisational_unit"),
    string("record_status", 40, default="'DRAFT'"), string("overall_implementation_status", 40, default="'PENDING'"),
    *approval(), unique("code"))
change_impact_assessment = table("change_impact_assessment", fk("change_id", "regulatory_change"),
    fk("org_unit_id", "organisational_unit"), string("impact_area", 150), text("description"),
    flag("policy_impact_flag"), flag("process_impact_flag"), flag("product_impact_flag"), flag("technology_impact_flag"),
    flag("reporting_impact_flag"), flag("training_impact_flag"), flag("third_party_impact_flag"),
    fk("assessed_by", "user"), date("assessed_date"), *approval(), unique("change_id", "org_unit_id", "impact_area"))
change_action = table("change_action", fk("impact_assessment_id", "change_impact_assessment"),
    fk("dependency_action_id", "change_action", True), fk("evidence_id", "evidence_item", True),
    fk("validated_by", "user", True), date("validated_date", True), text("validation_conclusion", True), *delivery_fields())
action = table("action", fk("obligation_id", "compliance_obligation"),
    fk("applicability_id", "obligation_applicability", True), fk("dependency_action_id", "action", True), *delivery_fields(code_length=240))
due_date_history = table("due_date_history", fk("action_id", "action", True),
    fk("remediation_action_id", "remediation_action", True), fk("change_action_id", "change_action", True),
    fk("observation_id", "observation", True), date("previous_due_date"), date("revised_due_date"),
    text("reason"), fk("requested_by", "user"), time("requested_at"), time("applied_at", True), *approval(),
    check("due_one_target", "CASE WHEN action_id IS NOT NULL THEN 1 ELSE 0 END + CASE WHEN remediation_action_id IS NOT NULL THEN 1 ELSE 0 END + CASE WHEN change_action_id IS NOT NULL THEN 1 ELSE 0 END + CASE WHEN observation_id IS NOT NULL THEN 1 ELSE 0 END = 1"),
    check("due_distinct", "previous_due_date <> revised_due_date"),
    check("due_requester", "approved_by IS NULL OR approved_by <> requested_by"))
regulatory_return = master("regulatory_return", 80, fk("regulator_id", "regulator"),
    fk("instrument_id", "regulatory_instrument"), fk("frequency_id", "frequency"), text("due_rule"),
    fk("owner_unit_id", "organisational_unit"), fk("data_provider_unit_id", "organisational_unit"),
    fk("approver_user_id", "user"), string("submission_platform", 250), text("source_systems"))
obligation_return_map = table("obligation_return_map", fk("obligation_id", "compliance_obligation"),
    fk("return_id", "regulatory_return"), *effective(), unique("obligation_id", "return_id", "effective_from"))
return_submission = table("return_submission", fk("return_id", "regulatory_return"),
    date("period_from"), date("period_to"), date("internal_due_date"), date("regulatory_due_date"),
    time("submitted_at", True), string("submission_reference", 250, True), col("version_number", sa.Integer(), default="1"),
    *enum("record_status", "DRAFT", "REVIEWED", "APPROVED", "SUBMITTED", "REVISED", "REJECTED", default="DRAFT"),
    text("revision_reason", True), fk("supersedes_submission_id", "return_submission", True), *approval(),
    unique("return_id", "period_from", "period_to", "version_number"),
    check("return_version", "version_number > 0 AND (version_number = 1 OR revision_reason IS NOT NULL)"),
    check("return_submitted", "record_status <> 'SUBMITTED' OR (submitted_at IS NOT NULL AND submission_reference IS NOT NULL AND approval_status = 'APPROVED')"))
data_quality_assessment = table("data_quality_assessment", fk("submission_id", "return_submission"),
    string("accuracy_rating", 40), string("completeness_rating", 40), string("timeliness_rating", 40), string("consistency_rating", 40),
    string("reconciliation_status", 40), col("total_exception_count", sa.Integer(), default="0"),
    col("material_exception_count", sa.Integer(), default="0"), fk("certified_by", "user"), date("assessment_date"),
    check("dq_counts", "total_exception_count >= 0 AND material_exception_count >= 0 AND material_exception_count <= total_exception_count"))
certification = table("certification", string("code", 80), fk("obligation_id", "compliance_obligation"),
    fk("org_unit_id", "organisational_unit"), date("period_from"), date("period_to"),
    fk("certified_by", "user"), date("certified_date"), text("statement"), *approval(), unique("code"))

action_proof_request = table("action_proof_request", fk("action_id", "action"),
    fk("requested_by", "user"), fk("assignee_user_id", "user"),
    col("requested_revision", sa.Integer()), string("instructions", 1000, True),
    string("record_status", 12), time("closed_at", True), fk("closed_by", "user", True),
    unique("action_id", "requested_revision", "assignee_user_id"),
    check("proof_request_status", "record_status IN ('OPEN','READY','WITHDRAWN')"),
    check("proof_request_closed", "(record_status='OPEN' AND closed_at IS NULL AND closed_by IS NULL) OR "
          "(record_status<>'OPEN' AND closed_at IS NOT NULL AND closed_by IS NOT NULL)"))
sa.Index("ix_cbd_proof_request_queue", action_proof_request.c.assignee_user_id, action_proof_request.c.record_status)
sa.Index("ux_cbd_proof_req_open_owner",
    sa.case((action_proof_request.c.record_status == sa.literal_column("'OPEN'"), action_proof_request.c.action_id)),
    sa.case((action_proof_request.c.record_status == sa.literal_column("'OPEN'"), action_proof_request.c.assignee_user_id)),
    unique=True)

# Typed evidence targets retain actual FKs instead of unvalidated entity IDs (§7.5).
evidence_link = table("evidence_link", fk("evidence_id", "evidence_item"),
    *[fk(n + "_id", target, True) for n, target in [
        ("obligation", "compliance_obligation"), ("control_execution", "control_execution"),
        ("test_execution", "test_execution"), ("observation", "observation"), ("action", "action"),
        ("remediation_action", "remediation_action"), ("change_action", "change_action"),
        ("certification", "certification"), ("validation", "closure_validation")]],
    *enum("link_purpose", "IMPLEMENTATION", "DESIGN", "EXECUTION", "VALIDATION"),
    flag("primary_evidence_flag"), fk("linked_by", "user"), time("linked_at"),
    fk("proof_request_id", "action_proof_request", True),
    check("evidence_proof_target", "proof_request_id IS NULL OR action_id IS NOT NULL"))
target_cols = [c.name for c in evidence_link.c if c.name.endswith("_id") and c.name not in {"evidence_id", "proof_request_id"}]
evidence_link.append_constraint(check("evidence_one_target", " + ".join(
    f"CASE WHEN {c} IS NOT NULL THEN 1 ELSE 0 END" for c in target_cols) + " = 1"))

# Shared workflow and retained audit (§10).
workflow_instance = table("workflow_instance", string("workflow_type", 60), string("entity_type", 60),
    string("entity_id", 36), string("current_stage", 40), fk("started_by", "user"), time("started_at"),
    time("completed_at", True), *enum("record_status", "OPEN", "APPROVED", "REJECTED", "RETURNED", "WITHDRAWN", default="OPEN"),
    text("interpretation_exception_reason", True), fk("approval_template_version_id", "approval_template_version", True))
workflow_action = table("workflow_action", fk("instance_id", "workflow_instance"),
    string("stage", 40), fk("assignee_user_id", "user", True), time("due_at"), string("decision", 40, True),
    text("comments", True), fk("acted_by", "user", True), time("acted_at", True),
    string("required_role", 20, True),
    check("wf_action_owner_or_role", "(assignee_user_id IS NOT NULL AND required_role IS NULL) OR "
          "(assignee_user_id IS NULL AND required_role IS NOT NULL AND required_role IN ('REVIEWER','APPROVER','CCO'))"))
status_history = table("status_history", string("entity_type", 60), string("entity_id", 36),
    string("previous_status", 40, True), string("new_status", 40), text("reason"),
    fk("changed_by", "user"), time("changed_at"))
audit_log = table("audit_log", string("entity_type", 60), string("entity_id", 36), string("action", 60),
    string("field_name", 150, True), text("old_value", True), text("new_value", True), fk("actor_user_id", "user", True),
    time("event_at"), string("channel", 40), text("reason", True), string("session_id", 128, True))
comment = table("comment", string("entity_type", 60), string("entity_id", 36), string("comment_type", 40),
    text("comment_text"), fk("created_by", "user"), fk("confidentiality_class_id", "confidentiality_class"),
    fk("parent_comment_id", "comment", True))
notification = table("notification", string("entity_type", 60), string("entity_id", 36), string("notification_type", 60),
    fk("recipient_user_id", "user"), string("channel", 40), string("trigger_key", 200),
    time("triggered_at"), time("delivered_at", True), time("escalated_at", True), time("read_at", True),
    string("delivery_status", 40, default="'PENDING'"), unique("recipient_user_id", "trigger_key"))
email_job = table("email_job", string("kind", 12), fk("notification_id", "notification", True),
    fk("recipient_user_id", "user"), string("recipient_address", 254, True),
    string("dedupe_key", 100), string("status", 12, default="'PENDING'"),
    col("attempts", sa.Integer(), default="0"), date("digest_day", True), time("next_attempt_at", True),
    time("last_attempt_at", True), string("claim_token", 36, True), time("sent_at", True),
    string("last_error", 60, True), unique("dedupe_key"),
    check("email_job_kind", "(kind = 'EVENT' AND notification_id IS NOT NULL AND digest_day IS NULL) OR "
          "(kind = 'DIGEST' AND notification_id IS NULL AND digest_day IS NOT NULL) OR "
          "(kind = 'TEST' AND notification_id IS NULL AND digest_day IS NULL AND recipient_address IS NOT NULL)"),
    check("email_job_state", "status IN ('PENDING','SENDING','RETRY','SENT','FAILED','SKIPPED') AND attempts >= 0"))
sa.Index("ix_cbd_email_job_due", email_job.c.status, email_job.c.next_attempt_at, email_job.c.created_at)
sa.Index("ix_cbd_email_job_history", email_job.c.created_at, email_job.c.id)
email_job.c.created_at.server_default = sa.DefaultClause(sa.text('SYS_EXTRACT_UTC(SYSTIMESTAMP)'))

# Migration lineage and reconciliation (requirements weeks 2, 6–8).
migration_batch = table("migration_batch", string("code", 80), string("source_file", 500), string("file_hash", 256),
    fk("uploaded_by", "user"), time("uploaded_at"), col("source_count", sa.Integer()),
    col("loaded_count", sa.Integer(), default="0"), col("rejected_count", sa.Integer(), default="0"),
    col("pending_count", sa.Integer(), default="0"), string("record_status", 40, default="'STAGED'"),
    text("reconciliation_notes", True), unique("code"),
    check("batch_counts", "source_count >= 0 AND loaded_count >= 0 AND rejected_count >= 0 AND pending_count >= 0 AND loaded_count + rejected_count + pending_count <= source_count"))
migration_row = table("migration_row", fk("batch_id", "migration_batch"), string("sheet_name", 250),
    col("row_number", sa.Integer()), string("source_system", 100), string("legacy_id", 250),
    text("source_payload"), string("validation_status", 40, default="'PENDING'"), text("validation_errors", True),
    string("target_entity_type", 60, True), string("target_entity_id", 36, True), time("loaded_at", True),
    fk("proof_document_id", "document", True),
    unique("source_system", "legacy_id"), unique("batch_id", "sheet_name", "row_number"),
    check("migration_row_number", "row_number > 0"))
historical_compliance = table("historical_compliance",
    fk("migration_row_id", "migration_row"), string("source_system", 100), string("legacy_reference", 250),
    fk("obligation_id", "compliance_obligation"), fk("org_unit_id", "organisational_unit"),
    date("period_from"), date("period_to"), string("disposition", 20), date("completed_on", True),
    string("original_signoff", 500, True), text("original_result"), fk("evidence_id", "evidence_item", True),
    string("repository_uri", 1000, True), string("file_hash", 256, True), fk("verified_by", "user"),
    time("verified_at"), text("review_reason"),
    fk("proof_document_id", "document", True),
    unique("migration_row_id"), unique("source_system", "legacy_reference"),
    unique("obligation_id", "org_unit_id", "period_from", "period_to"),
    check("history_disposition", "disposition IN ('VERIFIED','OUTSTANDING')"),
    check("history_proof_source", "(evidence_id IS NULL OR repository_uri IS NULL) AND "
        "(proof_document_id IS NULL OR (disposition = 'VERIFIED' AND evidence_id IS NULL AND repository_uri IS NULL)) AND "
        "((repository_uri IS NULL AND proof_document_id IS NULL) OR file_hash IS NOT NULL)"),
    check("history_verified_proof", "disposition <> 'VERIFIED' OR "
        "(completed_on IS NOT NULL AND completed_on >= period_to AND "
        "(evidence_id IS NOT NULL OR repository_uri IS NOT NULL OR proof_document_id IS NOT NULL))"))
sa.Index("ix_cbd_hist_comp_scope", historical_compliance.c.org_unit_id, historical_compliance.c.obligation_id)
application_link = master("application_link", 40, string("url", 1000, True), text("description"))
id_counter = table("id_counter", string("entity_type", 60), string("prefix", 40),
    col("next_value", sa.BigInteger(), default="1"), unique("entity_type"), check("counter_positive", "next_value > 0"))

# Runtime security state. Created only by revision 0009, never by API startup.
app_session = table("app_session", fk("user_id", "user"), string("token_hash", 64),
    string("csrf_token", 100), time("expires_at"), time("last_seen_at"), flag("revoked_flag"),
    fk("employee_version_id", "employee_profile_version", True, use_alter=True),
    unique("token_hash"))
login_attempt = table("login_attempt", string("identity_hash", 64), string("address_hash", 64),
    flag("succeeded_flag"), time("attempted_at"))
directory_configuration = table("directory_configuration", string("code", 40),
    text("configuration"), text("secret_cipher", True), unique("code"))

# Clause provenance and notification families (revision 0013).
clause_carry_forward = table("clause_carry_forward", fk("source_clause_id", "regulatory_clause"),
    string("target_clause_id", 36), fk("target_version_id", "instrument_version"),
    fk("created_by", "user"), text("basis"), unique("target_version_id", "source_clause_id"),
    unique("target_clause_id"), sa.ForeignKeyConstraint(["target_clause_id", "target_version_id"],
        [P+"regulatory_clause.id", P+"regulatory_clause.instrument_version_id"]))
notification_link = table("notification_link", fk("parent_id", "regulatory_instrument"),
    fk("child_id", "regulatory_instrument"),
    *enum("relationship_type", "AMENDS", "CLARIFIES", "SUPERSEDES", "REPEALS"),
    date("effective_from"), text("basis"), *approval(), check("family_self", "parent_id <> child_id"))
notification_scope = table("notification_scope", fk("instrument_id", "regulatory_instrument"),
    fk("org_unit_id", "organisational_unit"), fk("owner_user_id", "user"),
    fk("created_by", "user"), date("effective_from"), unique("instrument_id", "org_unit_id"))
notification_assessment = table("notification_assessment", fk("scope_id", "notification_scope"),
    fk("source_version_id", "instrument_version"), *enum("outcome", "COMPLETED", "NO_IMPACT"),
    text("rationale"), string("action_snapshot", 64), col("revision", sa.Integer()),
    *approval(), unique("scope_id", "revision"), check("assessment_revision", "revision > 0"))
regulatory_deadline = table("regulatory_deadline", fk("instrument_id", "regulatory_instrument"),
    fk("source_version_id", "instrument_version"), date("due_date"), date("effective_from"),
    text("basis"), *approval())

# Week 5 delivery metadata; nullable additions preserve retained legacy actions.
for column in [date("period_from", True), date("period_to", True), string("action_type", 40, default="'IMPLEMENTATION'"),
    string("priority", 20, default="'MEDIUM'"), fk("reviewer_user_id", "user", True),
    fk("escalation_user_id", "user", True), fk("evidence_type_id", "evidence_type", True),
    text("evidence_requirement", True), text("result_notes", True), col("edit_revision", sa.Integer(), default="1"),
    flag("retained_validation_required_flag")]:
    action.append_column(column)
action.append_constraint(check('dlv_retained_flag','retained_validation_required_flag IN (0,1)'))
action.append_constraint(check("action_period", "period_to IS NULL OR period_from IS NULL OR period_to >= period_from"))
action.append_constraint(check("action_reviewer", "reviewer_user_id IS NULL OR reviewer_user_id <> owner_user_id"))
# FK indexes support parent checks/updates without Oracle child-table scans.
for t in metadata.tables.values():
    for c in t.c:
        if c.foreign_keys and not c.primary_key and not any(list(i.columns)[0] is c for i in t.indexes) and not any(isinstance(key,sa.UniqueConstraint) and list(key.columns)==[c] for key in t.constraints):
            digest = __import__("hashlib").sha1((t.name + c.name).encode()).hexdigest()[:8]
            sa.Index("ix_" + t.name[4:18] + "_" + digest, c)

# Oracle ignores all-NULL function-index entries, enforcing one current version.
sa.Index("uq_cbd_version_current", sa.case(
    (instrument_version.c.current_version_flag == 1, instrument_version.c.instrument_id), else_=None), unique=True)
sa.Index("uq_cbd_family_parent", sa.case((notification_link.c.approval_status.in_(['IN_REVIEW','REVIEWED','APPROVED']),
    notification_link.c.child_id), else_=None), unique=True)
sa.Index("uq_cbd_deadline_effective", sa.case((regulatory_deadline.c.approval_status.in_(['IN_REVIEW','REVIEWED','APPROVED']),
    regulatory_deadline.c.instrument_id), else_=None), sa.case((regulatory_deadline.c.approval_status.in_(['IN_REVIEW','REVIEWED','APPROVED']),
    regulatory_deadline.c.effective_from), else_=None), unique=True)

# Ephemeral replay protection is separate from retained business/audit history.
# Append new tables so existing enum/check names stay stable.
used_login_challenge = table('used_login_challenge', time('expires_at'))
sa.Index('ix_used_login_challenge_expires', used_login_challenge.c.expires_at)

# Retained LDAP identity approvals; independent of home organisation and roles.
# Archived evidence survives cleanup; it is not an active approval workflow.
employee_legacy_record=table('employee_legacy_record',fk('user_id','user'),
    string('record_type',30),string('original_id',36),text('payload'),
    unique('record_type','original_id'))

# Append new tables so earlier frozen check-constraint identities remain stable.
obligation_validation_task = table("obligation_validation_task", fk("owner_id", "obligation_owner"),
    fk("task_id", "workflow_action"), unique("task_id"))
sa.Index('uq_cbd_obligation_active',sa.case((compliance_obligation.c.record_status=='ACTIVE',compliance_obligation.c.code),else_=None),unique=True)
sa.Index('uq_cbd_obligation_pending',sa.case((compliance_obligation.c.approval_status.in_(['DRAFT','IN_REVIEW','REVIEWED']),compliance_obligation.c.code),else_=None),unique=True)

business_code_alias = table('business_code_alias',
    fk('instrument_id','regulatory_instrument',True),fk('clause_id','regulatory_clause',True),fk('obligation_id','compliance_obligation',True),
    string('legacy_code',200),string('canonical_code',200),
    unique('legacy_code','instrument_id','clause_id','obligation_id'),
    check('business_alias_one_target','(CASE WHEN instrument_id IS NULL THEN 0 ELSE 1 END + CASE WHEN clause_id IS NULL THEN 0 ELSE 1 END + CASE WHEN obligation_id IS NULL THEN 0 ELSE 1 END) = 1'))

# Ownership requests are independently reviewed without revising the obligation.
obligation_owner_change = table('obligation_owner_change',fk('obligation_id','compliance_obligation'),
    fk('proposed_lead_unit_id','organisational_unit',True),
    col('baseline_revision',sa.Integer()),fk('business_owner_unit_id','organisational_unit',True),
    fk('compliance_reviewer_user_id','user'),fk('approver_user_id','user'),text('reason'),
    date('effective_from',True),time('applied_at',True),*approval())
obligation_owner.append_column(fk('ended_by_change_id','obligation_owner_change',True))
owner_change_assignment = table('owner_change_assignment',fk('change_id','obligation_owner_change'),
    fk('org_unit_id','organisational_unit'),fk('user_id','user'),
    *enum('owner_role','REGULATORY','BUSINESS','CONTROL','EVIDENCE','DATA'),flag('primary_owner_flag'),
    fk('previous_owner_id','obligation_owner',True),fk('task_id','workflow_action',True),fk('applied_owner_id','obligation_owner',True),
    unique('change_id','owner_role','user_id','org_unit_id'),unique('task_id'))
sa.Index('uq_cbd_owner_change_pending',sa.case((obligation_owner_change.c.approval_status.in_(['IN_REVIEW','REVIEWED']),obligation_owner_change.c.obligation_id),else_=None),unique=True)
for t in [obligation_owner_change,owner_change_assignment]:
    for c in t.c:
        if c.foreign_keys and not any(isinstance(key,sa.UniqueConstraint) and list(key.columns)==[c] for key in t.constraints):
            digest=__import__('hashlib').sha1((t.name+c.name).encode()).hexdigest()[:8]
            sa.Index('ix_'+t.name[4:18]+'_'+digest,c)
sa.Index('ix_cbd_owner_ended_change',obligation_owner.c.ended_by_change_id)

# Oracle Text domain indexes are maintained by the dedicated search revision.
sa.Index('ix_cbd_cls_find_code', sa.func.upper(regulatory_clause.c.code))
sa.Index('ix_cbd_cls_find_number', sa.func.upper(regulatory_clause.c.source_clause_reference))
sa.Index('ix_cbd_cls_find_page', sa.func.upper(regulatory_clause.c.source_page_reference))
sa.Index('ix_cbd_cls_find_legacy', sa.func.upper(business_code_alias.c.legacy_code))
sa.Index('ix_cbd_ins_find_code', sa.func.upper(regulatory_instrument.c.code))
sa.Index('ix_cbd_ins_find_reference', sa.func.upper(regulatory_instrument.c.official_reference_number))

# Week 5 tables append after all frozen earlier enum identities.
for name in ['reviewer_user_id','escalation_user_id','evidence_type_id']:
    next(iter(action.c[name].foreign_keys)).constraint.name='fk_dlv_'+name[:17]
action_submission = table("action_submission", fk("action_id", "action"), col("submission_number", sa.Integer()),
    text("result_notes"), text("evidence_snapshot"), fk("submitted_by", "user"), time("submitted_at"),
    unique("action_id", "submission_number"))
action_evidence_decision = table("action_evidence_decision", fk("submission_id", "action_submission"),
    fk("evidence_link_id", "evidence_link"), *enum("decision", "ACCEPT", "REJECT"), text("reason"),
    fk("reviewed_by", "user"), time("reviewed_at"), unique("submission_id", "evidence_link_id"))
action_validation = table("action_validation", fk("action_id", "action"), string("reference", 250),
    text("procedure_text"), *enum("result", "PASS", "FAIL"), fk("document_id", "document"),
    fk("recorded_by", "user"), time("recorded_at"), fk("reviewed_by", "user", True), time("reviewed_at", True),
    *enum("decision", "PENDING", "ACCEPT", "REJECT", default="PENDING"), text("decision_reason", True),
    check("action_valid_independent", "reviewed_by IS NULL OR reviewed_by <> recorded_by"))
sa.Index("uq_cbd_action_period",*[sa.case((sa.and_(action.c.period_from.is_not(None),action.c.record_status!='CANCELLED'),column),else_=None)
    for column in [action.c.obligation_id,action.c.owner_unit_id,action.c.action_type,action.c.period_from,action.c.period_to]],unique=True)


for t in [action_submission,action_evidence_decision,action_validation]:
    for c in t.c:
        if c.foreign_keys:
            digest=__import__('hashlib').sha1((t.name+c.name).encode()).hexdigest()[:8]
            sa.Index('ix_'+t.name[4:18]+'_'+digest,c)

# Governed control revisions retain exact approved definitions and mapping scope.
for target, additions in [
    (control,[fk('governance_unit_id','organisational_unit',True)]),
    (obligation_control_map,[fk('scope_unit_id','organisational_unit',True),text('gap_description',True),string('mapping_status',20,default="'ACTIVE'")]),
]:
    for column in [*additions,col('version_number',sa.Integer(),default='1'),col('edit_revision',sa.Integer(),default='1'),
        fk('supersedes_id',target.name[4:],True),fk('superseded_by_id',target.name[4:],True),
        fk('reviewer_user_id','user',True),fk('approver_user_id','user',True),text('change_reason',True)]:
        target.append_column(column)
    target.append_constraint(check(target.name[4:16]+'_version','version_number >= 1 AND edit_revision >= 1'))
    for constraint in list(target.constraints):
        if isinstance(constraint,sa.UniqueConstraint):target.constraints.remove(constraint)
control.append_constraint(unique('code','version_number'))
obligation_control_map.append_constraint(unique('obligation_id','control_id','scope_unit_id','version_number'))
obligation_control_map.append_constraint(check('cm_mapping_status',"mapping_status IN ('ACTIVE','RETIRED')"))
action_control_link=table('action_control_link',fk('action_id','action'),fk('mapping_id','obligation_control_map'),
    fk('linked_by','user'),time('linked_at'),unique('action_id','mapping_id'))
action_control_result=table('action_control_result',fk('link_id','action_control_link'),fk('execution_id','control_execution'),
    col('attempt_number',sa.Integer()),fk('submission_id','action_submission',True),
    string('proposed_result',40),string('decision',20,default="'PENDING'"),text('decision_reason',True),
    check('cm_result_proposal',"proposed_result IN ('EFFECTIVE','EXCEPTION','FAILED')"),
    check('cm_result_decision',"decision IN ('PENDING','ACCEPT','REJECT')"),
    unique('link_id','attempt_number'),unique('execution_id'))
action.append_column(text('control_scope_reason',True))
for target in [control,obligation_control_map,action_control_link,action_control_result]:
    for column in target.c:
        if column.foreign_keys and not any(list(i.columns)[0] is column for i in target.indexes) and not any(isinstance(k,sa.UniqueConstraint) and list(k.columns)==[column] for k in target.constraints):
            digest=__import__('hashlib').sha1((target.name+column.name).encode()).hexdigest()[:8]
            sa.Index('ix_'+target.name[4:18]+'_'+digest,column)

# Leave cover supplements named tasks; it never creates a role or access grant.
leave_delegation=table('leave_delegation',fk('principal_user_id','user'),fk('delegate_user_id','user'),
    string('role_code',40),fk('scope_unit_id','organisational_unit'),date('starts_on'),date('ends_on'),text('reason'),
    fk('reviewer_user_id','user'),fk('approver_user_id','user'),*approval(),
    fk('revoked_by','user',True),time('revoked_at',True),text('revocation_reason',True),
    col('edit_revision',sa.Integer(),default='1'),
    check('leave_duration','ends_on >= starts_on AND ends_on - starts_on < 90'),
    check('leave_participants','principal_user_id <> delegate_user_id AND reviewer_user_id <> principal_user_id AND reviewer_user_id <> delegate_user_id AND approver_user_id <> principal_user_id AND approver_user_id <> delegate_user_id AND reviewer_user_id <> approver_user_id'),
    check('leave_revocation',"(revoked_by IS NULL AND revoked_at IS NULL AND revocation_reason IS NULL) OR (revoked_by IS NOT NULL AND revoked_at IS NOT NULL AND revocation_reason IS NOT NULL)"),
    check('leave_principal_maker','created_by = principal_user_id'),
    check('leave_role',"role_code IN ('AUTHOR','REVIEWER','APPROVER','BUSINESS_OWNER','CONTROL_OWNER','EVIDENCE_OWNER','CCO','ZONE_VIEWER')"))
for column in [fk('on_behalf_of_user_id','user',True),fk('delegation_id','leave_delegation',True)]:audit_log.append_column(column)
audit_log.append_column(string('actor_name',250,True))
audit_log.append_column(string('on_behalf_of_name',250,True))
for column in (
    string('client_ip', 45, True), string('request_id', 36, True),
    string('request_method', 12, True), string('request_route', 250, True),
    string('actor_username', 100, True), string('actor_roles', 300, True),
    string('user_agent', 512, True), col('http_status', sa.Integer(), True),
    col('duration_ms', sa.Numeric(12, 2), True),
):
    audit_log.append_column(column)
sa.Index('ix_cbd_audit_timeline', audit_log.c.event_at, audit_log.c.id)
sa.Index('ix_cbd_audit_subject', audit_log.c.entity_type, audit_log.c.entity_id)
sa.Index('ix_cbd_audit_request', audit_log.c.request_id, audit_log.c.entity_type)
for target in [leave_delegation,audit_log]:
    for column in target.c:
        if column.foreign_keys and not any(list(i.columns)[0] is column for i in target.indexes):
            digest=__import__('hashlib').sha1((target.name+column.name).encode()).hexdigest()[:8]
            sa.Index('ix_'+target.name[4:18]+'_'+digest,column)

# One employee profile controller; approved and observed values live in immutable versions.
from sqlalchemy.dialects.oracle import TIMESTAMP as OracleTimestamp
employee_profile=table('employee_profile',fk('user_id','user'),string('pf_no',40,True),
    string('account_name',100),string('status',30,default="'UNVERIFIED'"),
    fk('approved_version_id','employee_profile_version',True,use_alter=True),
    fk('latest_version_id','employee_profile_version',True,use_alter=True),
    string('warning',500,True),time('ldap_checked_at',True),
    string('sync_status',20),string('last_error_code',40,True),text('missing_fields',True),
    time('last_attempt_at'),time('last_success_at',True),
    col('attempt_started_at',sa.DateTime().with_variant(OracleTimestamp(),'oracle')),
    col('retry_count',sa.Integer(),default='0'),time('next_retry_at',True),
    string('lease_token',36,True),time('lease_until',True),
    check('employee_profile_status',"status IN ('UNVERIFIED','PENDING','REJECTED','RECHECK_REQUIRED','VERIFIED','UNAVAILABLE')"),
    check('employee_sync_status',"sync_status IN ('SUCCESS','PARTIAL','FAILED')"),
    check('employee_retry_count','retry_count >= 0'),unique('user_id'))
sa.Index('ix_cbd_employee_retry',employee_profile.c.next_retry_at,employee_profile.c.lease_until)
employee_profile_version=table('employee_profile_version',fk('profile_id','employee_profile'),
    string('fingerprint',64),string('ldap_department_code',100,True),flag('ldap_valid_flag'),flag('api_complete_flag'),
    string('employee_name',250,True),string('designation',250,True),
    string('branch_code',40,True),string('branch_name',250,True),string('current_branch_code',40,True),
    string('zone_code',40,True),string('zone_name',250,True),string('department_code',100,True),
    string('department_name',250,True),string('employee_status',40,True),
    string('observation_source',20),col('observed_at',sa.DateTime().with_variant(OracleTimestamp(),'oracle')),col('api_observed_at',sa.DateTime().with_variant(OracleTimestamp(),'oracle'),True),
    check('employee_version_source',"observation_source IN ('LOGIN','API_RETRY')"),unique('profile_id','fingerprint'))
employee_profile_review=table('employee_profile_review',fk('profile_id','employee_profile'),
    fk('version_id','employee_profile_version'),fk('previous_version_id','employee_profile_version',True),
    fk('requested_by','user'),col('requested_at',sa.DateTime().with_variant(OracleTimestamp(),'oracle')),string('request_reason',1000),
    string('status',20,default="'PENDING'"),fk('decided_by','user',True),col('decided_at',sa.DateTime().with_variant(OracleTimestamp(),'oracle'),True),string('decision_reason',1000,True),
    check('employee_review_status',"status IN ('PENDING','APPROVED','REJECTED','SUPERSEDED','OBSOLETE')"),
    check('employee_review_independent',"status NOT IN ('APPROVED','REJECTED') OR (decided_by IS NOT NULL AND decided_by <> requested_by AND decided_at IS NOT NULL AND decision_reason IS NOT NULL)"))
sa.Index('uq_cbd_employee_pending',sa.case((employee_profile_review.c.status=='PENDING',employee_profile_review.c.profile_id),else_=None),unique=True)

# The configurable classifications retain their original permanent codes on checks.
obligation_nature = master("obligation_nature", 40, col("display_sequence", sa.Integer(), default="100"))
control_type = master("control_type", 40, col("display_sequence", sa.Integer(), default="100"))
execution_mode = master("execution_mode", 40, col("display_sequence", sa.Integer(), default="100"))
dropdown_config = table("dropdown_config", col("revision", sa.Integer()), text("definition"))
dropdown_answer = table("dropdown_answer", string("form_key", 80), string("record_id", 36),
                        text("answers"), unique("form_key", "record_id"))

clause_interpretation_request = table('clause_interpretation_request',
    fk('clause_id', 'regulatory_clause'), fk('workflow_id', 'workflow_instance'),
    text('interpretation'), text('reason'), unique('workflow_id'))
sa.Index('ix_cbd_interpretation_clause', clause_interpretation_request.c.clause_id)

# Published workflow routes keep versions referenced by in-progress decisions.
approval_template_slot = table("approval_template_slot", string("workflow_type", 30),
    string("criticality", 10), unique("workflow_type", "criticality"),
    check("appr_tpl_slot_type", "workflow_type IN ('SOURCE_EDITION','OBLIGATION','ACTION_CANCELLATION')"),
    check("appr_tpl_slot_scope", "criticality = 'DEFAULT' OR "
          "(workflow_type = 'OBLIGATION' AND criticality IN ('LOW','MEDIUM','HIGH','CRITICAL'))"))
approval_template_version = table("approval_template_version", fk("slot_id", "approval_template_slot"),
    col("version_number", sa.Integer()), flag("review_required_flag", "1"),
    string("final_role", 20), fk("published_by", "user"), text("reason"),
    unique("slot_id", "version_number"),
    check("appr_tpl_version_number", "version_number > 0"),
    check("appr_tpl_final_role", "final_role IN ('APPROVER','CCO')"))
sa.Index("ix_cbd_appr_tpl_publisher", approval_template_version.c.published_by)
sa.Index("ix_cbd_wf_role_open", workflow_action.c.required_role, workflow_action.c.decision)
