"""Week 5 contracts; actors, hashes, stages and decisions are server-owned."""
from datetime import date
from typing import Annotated, Literal
from pydantic import Field,ValidationInfo,field_validator,model_validator
from pydantic_core import PydanticCustomError
from .obligation_schemas import OBLIGATION_STATEMENT_MAX_LENGTH
from .schemas import Input

class AssignmentDetails(Input):
    description:str=Field(min_length=10,max_length=OBLIGATION_STATEMENT_MAX_LENGTH)
    owner_user_id:str=Field(max_length=36)
    reviewer_user_id:str=Field(max_length=36)
    evidence_requirement:str=Field(min_length=10,max_length=10000)


class ActionInput(AssignmentDetails):
    description:str|None=Field(default=None,min_length=10,max_length=OBLIGATION_STATEMENT_MAX_LENGTH,
        description='Defaults to the approved obligation statement.')
    evidence_requirement:str|None=Field(default=None,min_length=10,max_length=10000,
        description='Defaults to the approved obligation evidence requirement.')
    custom_fields:dict[str,str|None]=Field(default_factory=dict,max_length=120)
    replaces_assignment_id:str|None=Field(default=None,max_length=36)
    historical_record_id:str|None=Field(default=None,min_length=1,max_length=36)
    obligation_id:str=Field(max_length=36)
    owner_unit_id:str=Field(max_length=36)
    escalation_user_id:str=Field(max_length=36)
    evidence_type_id:str=Field(max_length=36)
    action_type:Literal['IMPLEMENTATION','PERIODIC_REVIEW','CORRECTIVE','FOLLOW_UP']='IMPLEMENTATION'
    priority:Literal['CRITICAL','HIGH','MEDIUM','LOW']='MEDIUM'
    period_from:date
    period_to:date
    due_date:date|None=Field(default=None,description='Defaults to the earlier available obligation due date or approved regulatory deadline.')
    retained_validation_required_flag:bool=Field(default=False,deprecated=True,
        description='Accepted for older clients. New work inherits this requirement from its obligation.')
    control_mapping_ids:list[str]=Field(default_factory=list,max_length=50)
    control_scope_reason:str|None=Field(default=None,max_length=10000)

    @field_validator('period_to')
    @classmethod
    def period_end(cls,value:date,info:ValidationInfo):
        start=info.data.get('period_from')
        if start and value<start:
            raise PydanticCustomError('work_period_order','The period end must be on or after the period start.')
        return value

    @field_validator('due_date')
    @classmethod
    def internal_target(cls,value:date|None,info:ValidationInfo):
        end=info.data.get('period_to')
        if end and value is not None and value<end:
            raise PydanticCustomError('work_target_order','The internal target date must be on or after the period end ({end}).',{'end':end.isoformat()})
        return value

    @model_validator(mode='after')
    def independent_reviewer(self):
        if self.owner_user_id==self.reviewer_user_id:raise ValueError('The reviewer must be independent of the work owner.')
        return self

class AssignmentEdit(AssignmentDetails):
    priority:Literal['CRITICAL','HIGH','MEDIUM','LOW']
    period_from:date|None=None
    period_to:date|None=None
    expected_revision:int=Field(ge=1)

class AssignmentBatch(Input):
    assignments:list[ActionInput]=Field(min_length=1,max_length=50)

    @model_validator(mode='after')
    def check_scope(self):
        if len({row.obligation_id for row in self.assignments})!=1 or any(row.replaces_assignment_id for row in self.assignments):
            raise ValueError('Use one obligation for all departments. Replace an existing assignment from its own work item.')
        if len({row.owner_unit_id for row in self.assignments})!=len(self.assignments):
            raise ValueError('Select each department only once.')
        return self


class Mutation(Input):
    expected_revision:int=Field(ge=1)
    reason:str=Field(default='',max_length=10000)

class WorkReassignment(Mutation):
    owner_user_id:str=Field(min_length=1,max_length=36)
    reason:str=Field(min_length=10,max_length=10000)

class ProofRequestInput(Mutation):
    assignee_user_id:Annotated[str,Field(min_length=1,max_length=36)]|None=None
    assignee_user_ids:list[Annotated[str,Field(min_length=1,max_length=36)]]|None=Field(default=None,min_length=1)
    instructions:str=Field(default='',max_length=1000)

    @model_validator(mode='after')
    def distinct_evidence_owners(self):
        if (self.assignee_user_id is None)==(self.assignee_user_ids is None):
            raise ValueError('Provide either one Evidence Owner or a list of Evidence Owners.')
        if self.assignee_user_ids and len(set(self.assignee_user_ids))!=len(self.assignee_user_ids):
            raise ValueError('Select each Evidence Owner only once.')
        return self

OUTCOME_MIN_LENGTH=10
OUTCOME_MAX_LENGTH=10000

class Result(Mutation):
    notes:str=Field(min_length=OUTCOME_MIN_LENGTH,max_length=OUTCOME_MAX_LENGTH)
class FinalSubmission(Result):
    full_period_confirmed:bool=False
class EarlyReviewInput(Result):
    covered_through:date
class EarlyReviewDecision(Input):
    decision:Literal['REVIEWED','CHANGES_REQUESTED']
    reason:str=Field(min_length=10,max_length=10000)
class Decision(Mutation):
    decision:Literal['RETURN','COMPLETE','CANCEL']
    reason:str=Field(min_length=10,max_length=10000)
    cutover_requirement_confirmed:bool=False
class CancellationRequest(Mutation):
    approver_id:str|None=Field(default=None,min_length=1,max_length=36)
    approval_template_version_id:str|None=Field(default=None,min_length=1,max_length=36)
    reason:str=Field(min_length=10,max_length=10000)
class CancellationDecision(Mutation):
    decision:Literal['REVIEW','APPROVE','REJECT']
    task_id:str|None=Field(default=None,min_length=1,max_length=36)
    reason:str=Field(min_length=10,max_length=10000)
class CutoverSplitReview(Input):
    expected_revision:int=Field(ge=1)
    earlier_basis:str=Field(min_length=10,max_length=5000)
    later_basis:str=Field(min_length=10,max_length=5000)
    replacement_required:bool
    revise:bool=False
class EvidenceInput(Input):
    title:str=Field(min_length=3,max_length=500)
    evidence_type_id:str
    confidentiality_class_id:str
    retention_end_date:date
    source_system:str=Field(min_length=2,max_length=250)
    source_record:str=Field(min_length=2,max_length=250)
    repository_uri:str|None=Field(default=None,max_length=1000)
    file_hash:str|None=Field(default=None,pattern='^[a-fA-F0-9]{64}$')
    supersedes_evidence_id:str|None=None
    expected_revision:int=Field(ge=1)
class Link(Mutation):
    evidence_id:str
class EvidenceDecision(Input):
    submission_id:str
    evidence_link_id:str
    decision:Literal['ACCEPT','REJECT']
    reason:str=Field(min_length=10,max_length=10000)
    expected_revision:int=Field(ge=1)
class Extension(Mutation):
    due_date:date
    approver_id:str
    reason:str=Field(min_length=10,max_length=10000)
class ExtensionDecision(Input):
    decision:Literal['REVIEW','APPROVE','RETURN','REJECT']
    reason:str=Field(min_length=10,max_length=10000)
class ValidationInput(Mutation):
    reference:str=Field(min_length=5,max_length=250)
    procedure_text:str=Field(min_length=10,max_length=10000)
    result:Literal['PASS','FAIL']
    document_id:str
class ValidationDecision(Input):
    decision:Literal['ACCEPT','REJECT']
    reason:str=Field(min_length=10,max_length=10000)
