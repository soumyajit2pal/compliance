from datetime import date,datetime
from pydantic import AfterValidator,BaseModel,Field,ConfigDict,field_validator,model_validator,StringConstraints
import re
from typing import Literal,Annotated


def source_location_size(value: str) -> str:
    if len(value.encode('utf-8')) > 4000:
        raise ValueError('Source page reference must fit within 4,000 UTF-8 bytes.')
    return value


SourceLocation = Annotated[str, StringConstraints(max_length=1200), AfterValidator(source_location_size)]


class Input(BaseModel):
    model_config=ConfigDict(extra='forbid',str_strip_whitespace=True)
class Login(Input):
    username:str=Field(min_length=1,max_length=100)
    password:str=Field(min_length=1,max_length=300)
    model_config=ConfigDict(extra='forbid',str_strip_whitespace=False)
class Password(Input):
    current_password:str
    new_password:str
    model_config=ConfigDict(extra='forbid',str_strip_whitespace=False)
class Onboard(Input):
    email:str=Field(min_length=3,max_length=254)
    org_unit_id:str
class InstrumentInput(Input):
    custom_fields: dict[str,str | None] = Field(default_factory=dict,max_length=120)
    regulator_id:str
    instrument_type_id:str
    primary_domain_id:str
    secondary_domain_ids:list[str]=Field(default_factory=list,max_length=14)
    official_reference_number:str|None=Field(default=None,max_length=150)
    title:str=Field(min_length=3,max_length=500)
    short_title:str|None=Field(default=None,max_length=250)
    issue_date:date
    effective_date:date
    applicability_date:date|None=None
    materiality:Literal['CRITICAL','HIGH','MEDIUM','LOW']='MEDIUM'
    regulatory_owner_unit_id:str
    interpretation_owner_user_id:str|None=None
    source_document_id:str
    confidentiality_class_id:str
    keywords:str|None=Field(default=None,max_length=4000)
class VersionInput(Input):
    version_number:str=Field(min_length=1,max_length=30)
    version_date:date
    effective_from:date
    source_document_id:str
    change_summary:str=Field(min_length=5,max_length=10000)
    supersedes_version_id:str|None=None
    consolidated_flag:bool=False
class VersionCreateInput(VersionInput):
    carry_clause_ids:list[Annotated[str,StringConstraints(min_length=1,max_length=36)]]=Field(default_factory=list)
class CancelDraftInput(Input):
    reason:str=Field(min_length=10,max_length=10000)
class ClauseInput(Input):
    code:str|None=Field(default=None,max_length=200)
    heading:str|None=Field(default=None,max_length=500)
    clause_text:Annotated[str,StringConstraints(strip_whitespace=False)]=Field(min_length=1,max_length=50000)
    internal_interpretation:Annotated[str,StringConstraints(strip_whitespace=False)]|None=Field(default=None,max_length=50000)
    parent_clause_id:str|None=None
    sequence_number:float|None=Field(default=None,ge=0,le=1000000)
    source_page_reference:SourceLocation|None=None
    source_clause_reference:str|None=Field(default=None,max_length=100)
    mandatory_flag:bool=True
    conditional_flag:bool=False
    reporting_flag:bool=False
    disclosure_flag:bool=False
    retention_flag:bool=False
    heading_only_flag:bool=False
    @field_validator('clause_text')
    @classmethod
    def original_wording_required(cls,value):
        if not value.strip():raise ValueError('Original regulatory text must contain source wording.')
        return value
    @field_validator('internal_interpretation')
    @classmethod
    def optional_interpretation(cls,value):
        return value if value and value.strip() else None
class ClauseHierarchyInput(Input):
    source_chapter:str=Field(default='',max_length=500)
    source_section:str=Field(default='',max_length=500)
    source_paragraph:str=Field(default='',max_length=100)
    source_subparagraph:str=Field(default='',max_length=100)
    source_item:str=Field(default='',max_length=100)


class ClauseCreateInput(ClauseInput):
    source_hierarchy:ClauseHierarchyInput|None=None
    item_label:str|None=Field(default=None,min_length=1,max_length=100)
    manual_chapter_id:str|None=Field(default=None,min_length=1,max_length=36)
    manual_chapter_name:str|None=Field(default=None,min_length=1,max_length=500)


class Submit(Input):
    reviewer_id:str
    approver_id:str
    comments:str=Field(min_length=3,max_length=10000)
class VersionSubmit(Submit):
    approver_id:str|None=None
    approval_template_version_id:str|None=Field(default=None,min_length=1,max_length=36)
    interpretation_exception_reason:str|None=Field(default=None,min_length=10,max_length=10000)
    confirm_interpretation_exception:bool=False
class Decision(Input):
    decision:Literal['REVIEW','APPROVE','RETURN','REJECT','WITHDRAW','DELEGATE']
    comments:str=Field(min_length=3,max_length=10000)
    delegate_user_id:str|None=None
    task_id:str|None=None
class VersionDecision(Decision):
    confirm_interpretation_exception:bool=False
    confirm_clause_completeness:bool=False
class ClauseInterpretationSubmit(Submit):
    interpretation:str=Field(min_length=1,max_length=50000)
class MetadataCorrectionInput(Input):
    official_reference_number:str|None=Field(default=None,max_length=150)
    title:str|None=Field(default=None,max_length=500)
    short_title:str|None=Field(default=None,max_length=250)
    applicability_date:date|None=None
    materiality:Literal['CRITICAL','HIGH','MEDIUM','LOW']|None=None
    regulatory_owner_unit_id:str|None=None
    interpretation_owner_user_id:str|None=None
    keywords:str|None=Field(default=None,max_length=4000)
    secondary_domain_ids:list[str]|None=Field(default=None,max_length=14)
    reason:str=Field(min_length=10,max_length=10000)
    reviewer_id:str
    approver_id:str
class CommentInput(Input):
    text:str=Field(min_length=1,max_length=10000)
class CarryEntry(Input):
    source_clause_id:str
    heading:str=Field(min_length=1,max_length=500)
    clause_text:str=Field(min_length=1,max_length=50000)
    source_clause_reference:str|None=Field(default=None,max_length=100)
    source_page_reference:SourceLocation=Field(min_length=1)
class CarryClauseInput(Input):
    source_clause_id:str
    entries:list[CarryEntry]=Field(min_length=1,max_length=100)
    verified_in_target_source:bool
    basis:str=Field(min_length=10,max_length=10000)
class FamilyReviewInput(Input):
    reviewer_id:str
    approver_id:str
FamilyRelationshipType = Literal['AMENDS','CLARIFIES','SUPERSEDES','REPEALS']
class FamilyLinkInput(FamilyReviewInput):
    child_id:str
    relationship_type:FamilyRelationshipType='AMENDS'
    effective_from:date
    basis:str=Field(min_length=10,max_length=10000)
class FamilyDeadlineInput(FamilyReviewInput):
    source_version_id:str
    due_date:date
    effective_from:date
    basis:str=Field(min_length=10,max_length=10000)
class FamilyAmendmentInput(FamilyReviewInput):
    instrument:InstrumentInput
    relationship_type:FamilyRelationshipType='AMENDS'
    effective_from:date
    basis:str=Field(min_length=10,max_length=10000)
class MigrationLoadInput(Input):
    group_references:list[str]|None=Field(default=None,min_length=1,max_length=10000)
class MigrationDiscardInput(Input):
    reason:str=Field(min_length=3,max_length=1000)
    group_references:list[str]|None=Field(default=None,min_length=1,max_length=10000)
    replacement_batch_id:str|None=Field(default=None,min_length=1,max_length=36)
class FamilyScopeInput(Input):
    org_unit_id:str
    owner_user_id:str
    effective_from:date
class FamilyAssessmentInput(FamilyReviewInput):
    source_version_id:str
    outcome:Literal['COMPLETED','NO_IMPACT']
    rationale:str=Field(min_length=10,max_length=10000)
class ClauseRelationInput(FamilyReviewInput):
    target_clause_id:str
    relationship_type:Literal['AMENDS','SUPERSEDES','REFERS_TO','DEPENDS_ON','REPEALS']='AMENDS'
    effective_from:date
    description:str=Field(min_length=10,max_length=10000)
class RoleAssignment(Input):
    role_id:str
    scope_org_unit_id:str|None=None
    global_scope_flag:bool=False
class UserInput(Input):
    username:str=Field(min_length=1,max_length=100)
    full_name:str=Field(min_length=2,max_length=250)
    email:str|None=Field(default=None,max_length=254)
    org_unit_id:str|None=None
    login_type:Literal['STANDARD','LDAP']='STANDARD'
    password:str|None=Field(default=None,max_length=72)
    active_flag:bool=True
    roles:list[RoleAssignment]=Field(default_factory=list,max_length=20)

    @model_validator(mode='after')
    def validate_account_username(self):
        if self.login_type=='STANDARD' and not re.fullmatch(r'[a-zA-Z0-9._-]{2,100}',self.username):
            raise ValueError('Standard usernames require 2–100 letters, numbers, dots, underscores or hyphens.')
        if any(ord(c)<32 or ord(c)==127 for c in self.username):
            raise ValueError('Usernames must not contain control characters.')
        return self
class DomainInput(Input):
    domain_owner_unit_id:str
    active_flag:bool
class LinkInput(Input):
    url: str | None = Field(default=None, max_length=1000)
    active_flag: bool | None = None
    name: str | None = Field(default=None, min_length=1, max_length=250)
    description: str | None = Field(default=None, max_length=4000)

class NewLinkInput(LinkInput):
    code: str = Field(min_length=1, max_length=40, pattern=r'^[a-zA-Z0-9][a-zA-Z0-9._-]*$')
    name: str = Field(min_length=1, max_length=250)
    active_flag: bool = False
class DirectoryInput(Input):
    model_config=ConfigDict(extra='forbid',str_strip_whitespace=False)
    enabled:bool=True
    server_uri:str=Field(default='',max_length=500)
    use_ssl:bool=True
    start_tls:bool=False
    base_dn:str=Field(default='',max_length=500)
    bind_dn:str=Field(default='',max_length=500)
    bind_password:str=Field(default='',max_length=1000,repr=False)
    user_dn_template:str=Field(default='',max_length=500)
    user_search_filter:str=Field(default='(sAMAccountName={username})',max_length=500)
    ca_cert_file:str=Field(default='',max_length=1000)
    ca_certificate_action:Literal['keep','replace','remove']='keep'
    ca_certificate_data:str|None=Field(default=None,max_length=1398104,repr=False)
    ca_certificate_name:str|None=Field(default=None,max_length=255)
    attr_department_code:str=Field(default='department',min_length=1,max_length=100)
    attr_email:str|None=Field(default=None,min_length=1,max_length=100)

    @field_validator('server_uri','base_dn','bind_dn','user_dn_template','user_search_filter',
                     'ca_cert_file','attr_department_code','attr_email')
    @classmethod
    def strip_directory_values(cls,value):return value.strip() if value is not None else None

class DirectoryTest(DirectoryInput):
    test_username:str=Field(min_length=1,max_length=100)
    test_password:str=Field(min_length=1,max_length=1000,repr=False)

class DepartmentRequest(Input):
    reason:str=Field(default='',max_length=1000)

class DepartmentDecision(Input):
    decision:Literal['APPROVE','REJECT']
    reason:str=Field(min_length=3,max_length=1000)
