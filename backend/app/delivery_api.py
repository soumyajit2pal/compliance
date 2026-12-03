"""Week 5 routes reuse real sessions, LDAP readiness, CSRF and caller transactions."""
import hashlib,json
from datetime import date
import sqlalchemy as sa
from fastapi import Depends,Request,Response,UploadFile,File,Form,HTTPException,Query
from fastapi.responses import FileResponse
from . import delivery as d,delivery_schemas as c,delivery_reporting as reporting,models as m,repository as repo
from .events import audit
from . import delivery_early_review as early_review
from . import delivery_proof_requests as proof_requests
from . import delivery_batch as batch
from . import delivery_split
from .pagination import page_query,paginate
from .storage import stored_path
from . import upload_policy
from .access import READ_ROLES
from . import mail_settings


async def evidence_upload(db, metadata, file):
 try:payload=c.EvidenceInput.model_validate_json(metadata)
 except ValueError as exc:raise HTTPException(422,'Complete the required evidence metadata.') from None
 limits,_=upload_policy.configuration(db) if file else (None,None)
 data=await upload_policy.read_upload(file,limits.evidence_mib) if file else None
 return payload, data


def install(app,get_db,current):
 @app.get('/api/actions/assignment-scopes')
 def assignment_scopes(obligation_id:str,db=Depends(get_db),actor=Depends(current)):
  return d.assignment_scopes(db,actor,obligation_id)

 @app.get('/api/actions/assignment-defaults')
 def assignment_defaults(obligation_id:str,unit_id:str,period_from:date|None=None,db=Depends(get_db),actor=Depends(current)):
  return d.assignment_context(db,actor,obligation_id,unit_id,period_from)

 @app.get('/api/actions/assignees')
 def assignees(obligation_id:str,role:str,unit_id:str,db=Depends(get_db),actor=Depends(current)):
  return d.assignees(db,actor,obligation_id,role,unit_id)
 @app.get('/api/actions/{identifier}/extension-approvers')
 def extension_approvers(identifier:str,db=Depends(get_db),actor=Depends(current)):
  return d.extension_approvers(db,actor,identifier)
 @app.get('/api/actions/assignment-conflicts')
 def assignment_conflicts(obligation_id:str,period_from:date,period_to:date,action_type:str,db=Depends(get_db),actor=Depends(current)):
  return batch.existing(db,actor,obligation_id,period_from,period_to,action_type)
 @app.post('/api/actions/batch')
 def assign_batch(payload:c.AssignmentBatch,db=Depends(get_db),actor=Depends(current)):
  return batch.assign(db,actor,payload)
 @app.get('/api/actions')
 def listing(request:Request,paging=Depends(page_query),db=Depends(get_db),actor=Depends(current)):
  return paginate(d.listing(db,actor,dict(request.query_params)),**paging)
 @app.post('/api/actions')
 def create(payload:c.ActionInput,db=Depends(get_db),actor=Depends(current)):return d.create(db,actor,payload)
 @app.get('/api/actions/{identifier}')
 def detail(identifier:str,db=Depends(get_db),actor=Depends(current)):return d.detail(db,actor,identifier)
 @app.put('/api/actions/{identifier}/assignment')
 def edit_assignment(identifier:str,payload:c.AssignmentEdit,db=Depends(get_db),actor=Depends(current)):
  return d.edit_assignment(db,actor,identifier,payload)
 @app.get('/api/actions/{identifier}/reassignment-candidates')
 def reassignment_candidates(identifier:str,db=Depends(get_db),actor=Depends(current)):
  return d.reassignment_candidates(db,actor,identifier)
 @app.put('/api/actions/{identifier}/owner')
 def reassign_work(identifier:str,payload:c.WorkReassignment,db=Depends(get_db),actor=Depends(current)):
  return d.reassign_work(db,actor,identifier,payload)
 @app.post('/api/actions/{identifier}/start')
 def start(identifier:str,payload:c.Mutation,db=Depends(get_db),actor=Depends(current)):return d.start(db,actor,identifier,payload)
 @app.put('/api/actions/{identifier}/result')
 def save(identifier:str,payload:c.Result,db=Depends(get_db),actor=Depends(current)):return d.save_result(db,actor,identifier,payload)
 @app.post('/api/actions/{identifier}/submit')
 def submit(identifier:str,payload:c.FinalSubmission,db=Depends(get_db),actor=Depends(current)):return d.save_result(db,actor,identifier,payload,True)
 @app.post('/api/actions/{identifier}/early-reviews')
 def early_submit(identifier:str,payload:c.EarlyReviewInput,db=Depends(get_db),actor=Depends(current)):
  return early_review.submit(db,actor,identifier,payload)
 @app.post('/api/actions/{identifier}/early-reviews/{review_id}/decision')
 def early_decide(identifier:str,review_id:str,payload:c.EarlyReviewDecision,db=Depends(get_db),actor=Depends(current)):
  return early_review.decide(db,actor,identifier,review_id,payload)
 @app.post('/api/actions/{identifier}/decision')
 def decide(identifier:str,payload:c.Decision,request:Request,db=Depends(get_db),actor=Depends(current)):return d.decide_work(db,actor,identifier,payload,request.app.state.settings.storage)
 @app.post('/api/actions/{identifier}/cutover-split-review')
 def cutover_split_review(identifier:str,payload:c.CutoverSplitReview,db=Depends(get_db),actor=Depends(current)):
  return delivery_split.record_review(db,actor,identifier,payload)
 @app.get('/api/actions/{identifier}/cancellation-approvers')
 def cancellation_approvers(identifier:str,db=Depends(get_db),actor=Depends(current)):return d.cancellation_approvers(db,actor,identifier)
 @app.post('/api/actions/{identifier}/cancellation-requests')
 def request_cancellation(identifier:str,payload:c.CancellationRequest,db=Depends(get_db),actor=Depends(current)):return d.request_cancellation(db,actor,identifier,payload)
 @app.post('/api/actions/{identifier}/cancellation-requests/{request_id}/decision')
 def decide_cancellation(identifier:str,request_id:str,payload:c.CancellationDecision,db=Depends(get_db),actor=Depends(current)):return d.decide_cancellation(db,actor,identifier,request_id,payload)
 @app.post('/api/actions/{identifier}/evidence')
 async def evidence(identifier:str,request:Request,metadata:str=Form(...),file:UploadFile|None=File(default=None),db=Depends(get_db),actor=Depends(current)):
  payload,data=await evidence_upload(db,metadata,file)
  return d.add_evidence(db,actor,identifier,payload,request.app.state.settings.storage,file.filename if file else None,data)
 @app.get('/api/actions/{identifier}/proof-options')
 def proof_options(identifier:str,db=Depends(get_db),actor=Depends(current)):return proof_requests.options(db,actor,identifier)
 @app.post('/api/actions/{identifier}/proof-requests')
 def request_proof(identifier:str,payload:c.ProofRequestInput,db=Depends(get_db),actor=Depends(current)):
  return proof_requests.request_proof(db,actor,identifier,payload)
 @app.post('/api/actions/{identifier}/proof-requests/{proof_id}/withdraw')
 def withdraw_proof(identifier:str,proof_id:str,payload:c.Mutation,db=Depends(get_db),actor=Depends(current)):
  return proof_requests.withdraw(db,actor,identifier,proof_id,payload)
 @app.get('/api/work-proof-requests/{proof_id}')
 def proof_context(proof_id:str,db=Depends(get_db),actor=Depends(current)):return proof_requests.detail(db,actor,proof_id)
 @app.post('/api/work-proof-requests/{proof_id}/evidence')
 async def provide_proof(proof_id:str,request:Request,metadata:str=Form(...),file:UploadFile|None=File(default=None),db=Depends(get_db),actor=Depends(current)):
  payload,data=await evidence_upload(db,metadata,file)
  return d.add_evidence(db,actor,None,payload,request.app.state.settings.storage,file.filename if file else None,data,proof_request_id=proof_id)
 @app.post('/api/work-proof-requests/{proof_id}/ready')
 def proof_ready(proof_id:str,payload:c.Mutation,db=Depends(get_db),actor=Depends(current)):
  return proof_requests.ready(db,actor,proof_id,payload)
 @app.post('/api/actions/{identifier}/evidence-links')
 def reuse(identifier:str,payload:c.Link,db=Depends(get_db),actor=Depends(current)):return d.attach(db,actor,identifier,payload)
 @app.post('/api/actions/{identifier}/evidence-decision')
 def evidence_decide(identifier:str,payload:c.EvidenceDecision,request:Request,db=Depends(get_db),actor=Depends(current)):return d.decide_evidence(db,actor,identifier,payload,request.app.state.settings.storage)
 @app.post('/api/actions/{identifier}/extensions')
 def extension(identifier:str,payload:c.Extension,db=Depends(get_db),actor=Depends(current)):return d.extend(db,actor,identifier,payload)
 @app.post('/api/action-extensions/{identifier}/decision')
 def extension_decide(identifier:str,payload:c.ExtensionDecision,db=Depends(get_db),actor=Depends(current)):return d.decide_extension(db,actor,identifier,payload)
 @app.post('/api/actions/{identifier}/validations')
 def validation(identifier:str,payload:c.ValidationInput,db=Depends(get_db),actor=Depends(current)):return d.record_validation(db,actor,identifier,payload)
 @app.post('/api/action-validations/{identifier}/decision')
 def validation_decide(identifier:str,payload:c.ValidationDecision,request:Request,db=Depends(get_db),actor=Depends(current)):return d.decide_validation(db,actor,identifier,payload,request.app.state.settings.storage)
 @app.get('/api/evidence')
 def evidence_list(paging=Depends(page_query),db=Depends(get_db),actor=Depends(current)):
  actor.require(READ_ROLES);result=[]
  for e in d.allrows(db,m.evidence_item):
   try:result.append(d.evidence_read(db,actor,e['id']))
   except HTTPException:continue
  return paginate(result,**paging)
 @app.get('/api/evidence/{identifier}')
 def evidence_detail(identifier:str,db=Depends(get_db),actor=Depends(current)):return d.evidence_read(db,actor,identifier)
 @app.get('/api/evidence/{identifier}/file')
 def evidence_file(identifier:str,request:Request,db=Depends(get_db),actor=Depends(current)):
  e=d.evidence_read(db,actor,identifier);d.fail(e['document_id'],'This evidence is held in the recorded external repository.',404);d.integrity(db,e,request.app.state.settings.storage)
  doc=repo.one(db,m.document,e['document_id']);audit(db,actor,'evidence',identifier,'DOWNLOADED')
  return FileResponse(stored_path(request.app.state.settings.storage,doc['id'],doc['file_name']),filename=doc['file_name'],media_type=doc['content_type'],content_disposition_type='attachment')
 @app.get('/api/team-overview')
 def overview(request:Request,db=Depends(get_db),actor=Depends(current)):
  result=reporting.build(db,actor,dict(request.query_params));cfg=request.app.state.settings
  mail=mail_settings.load(db,cfg)
  result['delivery']={'channel':'IN_APP','scheduler_enabled':cfg.reminders_enabled,'interval_seconds':cfg.reminder_interval_seconds,'email_configured':mail['enabled'] and not mail['problem']}
  return result
 @app.get('/api/team-overview/export')
 def export(request:Request,metric:str,population_hash:str,db=Depends(get_db),actor=Depends(current)):
  data=reporting.build(db,actor,dict(request.query_params));content,count=reporting.export(db,data,metric,population_hash)
  audit(db,actor,'delivery_report',metric,'EXPORTED',new={'filters':data['filters'],'population_hash':population_hash,'count':count})
  return Response(content,media_type='text/csv',headers={'Content-Disposition':'attachment; filename="compliance-'+metric+'.csv"','X-Source-Records':str(count)})


def document_visible(db,actor,identifier):
 for e in d.allrows(db,m.evidence_item,m.evidence_item.c.document_id==identifier):
  try:d.evidence_read(db,actor,e['id']);return True
  except HTTPException:continue
 for v in d.allrows(db,m.action_validation,m.action_validation.c.document_id==identifier):
  try:
   a,o=d.read(db,actor,v['action_id'])
   if actor.covers(o['regulatory_owner_unit_id'],{'AUTHOR','REVIEWER','APPROVER','CCO'}):return True
  except HTTPException:continue
 return False
