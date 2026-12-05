"""Routes share the application's authentication, database transaction and paging."""
import json
from collections import Counter
from typing import Annotated, Literal
from fastapi import Depends,Query,Request,Response,HTTPException,UploadFile,File,Form
from fastapi.responses import FileResponse
from pydantic import Field, StringConstraints
from .storage import stored_path
from . import historical_compliance, upload_policy
from .upload_formats import validate_workbook
import hashlib
import sqlalchemy as sa
from . import models as m,obligations as service,obligation_schemas as contracts
from .delivery import today
from .pagination import page_query,paginate
from .table_filters import column_choices, column_query, fields, filter_rows, label
from .events import audit
from .access import actor_for,REGULATORY_ROLES
from .obligation_export import csv_bytes, issue_label, label as export_label, obligation_columns, reference_values
from .obligation_import import MAX_OBLIGATION_ROWS, MAX_SUPPORTING_CLAUSES
from .schemas import Input


WorkbookClauseId = Annotated[str, StringConstraints(min_length=1, max_length=36)]
WorkbookSupportingClauses = Annotated[list[WorkbookClauseId], Field(max_length=MAX_SUPPORTING_CLAUSES)]


class WorkbookGeneration(Input):
    edition_id: str = Field(min_length=1, max_length=36)
    clause_ids: list[WorkbookClauseId] = Field(min_length=1, max_length=MAX_OBLIGATION_ROWS)
    supporting_clause_ids_by_primary: dict[WorkbookClauseId, WorkbookSupportingClauses] = Field(
        default_factory=dict, max_length=MAX_OBLIGATION_ROWS)
    include_historical_compliance: bool = False
    historical_clause_ids: list[WorkbookClauseId] | None = Field(default=None, max_length=MAX_OBLIGATION_ROWS)


def install(app,get_db,current):
    @app.get('/api/obligations')
    def listing(request:Request,paging=Depends(page_query),columns=Depends(column_query),db=Depends(get_db),actor=Depends(current)):
        actor.require(service.READ_ROLES)
        filters=dict(request.query_params)
        pagination={'page':paging['page'] or 1,'page_size':paging['page_size'] or 25}
        projections=obligation_columns(actor,today())
        if columns.options_for:
            rows=filter_rows(service.listing(db,actor,filters),columns,projections)
            return column_choices(rows,columns.options_for,projections)
        report=filters.get('tab')=='reports'
        # The report counts all findings in the authorised, filtered population, before the selected finding.
        finding=filters.pop('exception',None) if report else None
        rows=filter_rows(service.listing(db,actor,filters),columns,projections)
        counts=Counter(issue for row in rows for issue in row['issues']) if report else None
        if finding:
            rows=[row for row in rows if finding in row['issues']]
        result=paginate(rows,**pagination)
        if report:
            result['finding_counts']=dict(counts)
        pending_reviews=service.pending_review_revisions(db,actor,[
            row for row in result['items'] if 'pending_review_revision_id' not in row])
        for row in result['items']:
            row.setdefault('pending_review_revision_id',pending_reviews.get(row['id']))
        return result

    @app.get('/api/obligations/report.csv')
    def report(request:Request,columns=Depends(column_query),db=Depends(get_db),actor=Depends(current)):
        actor.require(REGULATORY_ROLES)
        rows=filter_rows(service.listing(db,actor,dict(request.query_params)),columns,obligation_columns(actor,today()))
        departments=reference_values(db,m.organisational_unit.c.name,(unit for row in rows for unit in row['business_department_ids']))
        headers=('Obligation reference','Revision','Obligation','Regulatory instrument','Clause reference','Source edition',
                 'Business departments','Workflow stage','Record status','Criticality','Content validation','Findings')
        values=[
            (row['code'],row['version_number'],row['title'],row['instrument_code'],row.get('source_clause_reference') or row['clause_code'],
             row['source_version'],', '.join(departments.get(unit,unit) for unit in row['business_department_ids']),export_label(row['stage']),export_label(row['record_status']),
             export_label(row['criticality']),export_label(row['content_validation_status']),
             '; '.join(issue_label(issue) for issue in row['issues']))
            for row in rows
        ]
        audit(db,actor,'obligation_report','register','EXPORTED',new={'count':len(rows),'filters':dict(request.query_params)})
        return Response(csv_bytes(('Obligation exceptions',headers,values)),media_type='text/csv',headers={'Content-Disposition':'attachment; filename="obligation-exceptions.csv"'})

    @app.get('/api/obligations/export')
    def export(request:Request,format:Literal['xlsx','csv']='xlsx',view:Literal['register','applicability','accountability']='register',obligation_id:str|None=Query(None,max_length=36),db=Depends(get_db),actor=Depends(current)):
        from . import obligation_export
        result=obligation_export.build(db,actor,view,format,dict(request.query_params),obligation_id)
        audit(db,actor,'obligation_report',obligation_id or view,'EXPORTED',new={'view':view,'format':format,'count':result['count'],'rows':result['rows'],'filters':result['filters']})
        return Response(result['data'],media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' if format=='xlsx' else 'text/csv',headers={'Content-Disposition':f'attachment; filename="{result["filename"]}"','Cache-Control':'private, no-store','X-Export-Obligations':str(result['count'])})

    @app.get('/api/obligations/default-lead')
    def default_lead(domain_id:str,db=Depends(get_db),actor=Depends(current)):
        actor.require({'AUTHOR'})
        return service.default_lead(db,domain_id)

    @app.get('/api/obligations/assignees')
    def assignees(role:str,unit_id:str,db=Depends(get_db),actor=Depends(current)):
        actor.require({'AUTHOR','REVIEWER','APPROVER'})
        if role not in set(service.ROLE.values())|{'APPROVER'}:raise HTTPException(422,'Choose an obligation ownership or approval role.')
        result=[]
        for user in db.execute(sa.select(m.user).where(m.user.c.active_flag==1)).mappings():
            try:service.eligible(db,user['id'],role,unit_id)
            except HTTPException:continue
            result.append({'id':user['id'],'full_name':user['full_name'],'username':user['username']})
        return result

    @app.post('/api/obligations')
    def create(payload:contracts.ObligationInput,db=Depends(get_db),actor=Depends(current)):return service.create(db,actor,payload)

    @app.get('/api/obligations/{identifier}')
    def detail(identifier:str,db=Depends(get_db),actor=Depends(current)):return service.detail(db,actor,identifier)

    @app.put('/api/obligations/{identifier}')
    def edit(identifier:str,payload:contracts.ObligationInput,db=Depends(get_db),actor=Depends(current)):return service.edit(db,actor,identifier,payload)

    @app.put('/api/obligations/{identifier}/owners')
    def owners(identifier:str,payload:contracts.OwnershipChange,db=Depends(get_db),actor=Depends(current)):return service.assign_owners(db,actor,identifier,payload)

    @app.post('/api/obligations/{identifier}/owner-changes/{change_id}/decision')
    def owner_decision(identifier:str,change_id:str,payload:contracts.OwnershipDecision,db=Depends(get_db),actor=Depends(current)):
        from . import ownership_changes
        return ownership_changes.decide(db,actor,identifier,change_id,payload)

    @app.post('/api/obligations/{identifier}/submit')
    def submit(identifier:str,payload:contracts.Submission,db=Depends(get_db),actor=Depends(current)):return service.submit(db,actor,identifier,payload)

    @app.post('/api/obligations/{identifier}/decision')
    def decide(identifier:str,payload:contracts.ObligationDecision,db=Depends(get_db),actor=Depends(current)):return service.decide(db,actor,identifier,payload)

    @app.get('/api/obligations/{identifier}/correction-assignees')
    def correction_assignees(identifier:str,db=Depends(get_db),actor=Depends(current)):
        return service.correction_assignees(db,actor,identifier)

    @app.put('/api/obligations/{identifier}/correction-assignee')
    def reassign_correction(identifier:str,payload:contracts.CorrectionAssignee,db=Depends(get_db),actor=Depends(current)):
        return service.reassign_correction(db,actor,identifier,payload)

    @app.post('/api/obligations/{identifier}/revisions')
    def revision(identifier:str,payload:contracts.Revision,db=Depends(get_db),actor=Depends(current)):return service.revise(db,actor,identifier,payload)

    @app.post('/api/obligations/{identifier}/activate')
    def activate(identifier:str,db=Depends(get_db),actor=Depends(current)):return service.activate(db,actor,identifier)

    @app.post('/api/obligations/{identifier}/cancel')
    def cancel(identifier:str,payload:contracts.Revision,db=Depends(get_db),actor=Depends(current)):return service.cancel(db,actor,identifier,payload)

    from . import obligation_import as imports
    @app.get('/api/obligation-import-template')
    def template(db=Depends(get_db),actor=Depends(current)):
        imports.require(actor)
        return Response(imports.template(db,actor),media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            headers={'Content-Disposition':'attachment; filename="obligation-import-template.xlsx"','Cache-Control':'private, no-store'})

    @app.get('/api/obligation-import-template/editions')
    def generation_editions(response: Response, db=Depends(get_db), actor=Depends(current)):
        response.headers['Cache-Control'] = 'private, no-store'
        return imports.generation_editions(db, actor)

    @app.get('/api/obligation-import-template/editions/{identifier}/clauses')
    def generation_clauses(identifier: str, response: Response, db=Depends(get_db), actor=Depends(current)):
        response.headers['Cache-Control'] = 'private, no-store'
        return imports.generation_clauses(db, actor, identifier)

    @app.post('/api/obligation-import-template/generate')
    def generate_template(payload: WorkbookGeneration, db=Depends(get_db), actor=Depends(current)):
        return Response(imports.generated_template(db, actor, payload.edition_id, payload.clause_ids,
                                                   payload.supporting_clause_ids_by_primary,
                                                   include_historical_compliance=payload.include_historical_compliance,
                                                   historical_clause_ids=payload.historical_clause_ids),
                        media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                        headers={'Content-Disposition': 'attachment; filename="obligations-from-approved-document.xlsx"',
                                 'Cache-Control': 'private, no-store'})

    @app.get('/api/obligation-imports')
    def batches(paging=Depends(page_query),columns=Depends(column_query),db=Depends(get_db),actor=Depends(current)):
        imports.require(actor)
        rows=[dict(r) for r in db.execute(sa.select(m.migration_batch).where(m.migration_batch.c.record_status.like('OBL_%')).order_by(m.migration_batch.c.uploaded_at.desc())).mappings()]
        projections={
            'source_workbook':fields('source_file'),'date':fields('uploaded_at'),
            'status':lambda row:label(row['record_status'].removeprefix('OBL_')),
            'source_rows':fields('source_count'),'loaded':fields('loaded_count'),'not_loaded':fields('rejected_count'),
        }
        rows=filter_rows(rows,columns,projections)
        if columns.options_for:
            return column_choices(rows,columns.options_for,projections)
        return paginate(rows,page=paging['page'] or 1,page_size=paging['page_size'] or 25)

    @app.post('/api/obligation-imports')
    async def stage(request:Request,file:UploadFile=File(...),source_system:str=Form(...),replaces_batch_id:str|None=Form(default=None),db=Depends(get_db),actor=Depends(current)):
        imports.require(actor,{'AUTHOR'})
        limits,_=upload_policy.configuration(db)
        try:
            data=await upload_policy.read_upload(file,limits.workbook_mib)
        except HTTPException as error:
            raise imports.upload_error(error.detail,
                'Choose a non-empty .xlsx file within the current upload limit. If needed, split the workbook while keeping each import reference together.',
                status=error.status_code) from error
        try:
            validate_workbook(data)
        except HTTPException as error:
            raise imports.upload_error(error.detail,
                'Copy the values into a fresh .xlsx obligation workbook. Remove macros, embedded objects and active external content before uploading.',
                status=error.status_code) from error
        return imports.stage(db,actor,file.filename or '',data,source_system,request.app.state.settings.storage,replaces_batch_id)

    @app.get('/api/obligation-imports/{identifier}/source')
    def original(identifier:str,request:Request,db=Depends(get_db),actor=Depends(current)):
        data=imports.preview(db,actor,identifier)
        if data['historical_batch_id']:
            historical_compliance.require_workbook_source_access(db, actor, data['historical_batch_id'])
        path=stored_path(request.app.state.settings.storage,identifier,data['batch']['source_file'],staging=True)
        if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest()!=data['batch']['file_hash']:
            raise HTTPException(409,'The retained workbook is unavailable or failed its integrity check.')
        audit(db,actor,'obligation_import',identifier,'SOURCE_DOWNLOADED')
        return FileResponse(path,filename=data['batch']['source_file'],media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                            headers={'Cache-Control':'private, no-store'})

    @app.get('/api/obligation-imports/{identifier}/correction-template')
    def correction_workbook(identifier: str, request: Request, db=Depends(get_db), actor=Depends(current)):
        contents = imports.combined_correction_workbook(db, actor, identifier, request.app.state.settings.storage)
        return Response(contents, media_type=historical_compliance.MIME, headers={
            'Content-Disposition': 'attachment; filename="obligations-for-correction.xlsx"',
            'Cache-Control': 'private, no-store',
        })

    @app.get('/api/obligation-imports/{identifier}')
    def preview(identifier:str,response:Response,db=Depends(get_db),actor=Depends(current)):
        response.headers['Cache-Control'] = 'private, no-store'
        return imports.preview(db,actor,identifier,include_citations=True)

    @app.post('/api/obligation-imports/{identifier}/validate')
    def validate(identifier:str,db=Depends(get_db),actor=Depends(current)):return imports.validate_batch(db,actor,identifier)

    @app.post('/api/obligation-imports/{identifier}/load')
    def load(identifier:str,db=Depends(get_db),actor=Depends(current)):return imports.load(db,actor,identifier)

    @app.get('/api/obligation-imports/{identifier}/report.csv')
    def reconciliation(identifier:str,db=Depends(get_db),actor=Depends(current)):
        data=imports.preview(db,actor,identifier)
        source_system=json.loads(data['batch']['reconciliation_notes'])['source_system']
        headers=('Source file','Source system','Sheet','Row','Import reference','Legacy reference','Status','Findings','Obligation reference')
        values=[
            (data['batch']['source_file'],source_system,row['sheet_name'],row['row_number'],row['profile']['reference'],
             row['profile'].get('legacy_reference'),export_label(row['validation_status']),
             '; '.join(row['profile'].get('errors',[])),row['profile'].get('target_code'))
            for row in data['rows']
        ]
        audit(db,actor,'obligation_import',identifier,'RECONCILIATION_EXPORTED')
        return Response(csv_bytes(('Import reconciliation',headers,values)),media_type='text/csv',headers={'Content-Disposition':'attachment; filename="obligation-import-reconciliation.csv"'})
