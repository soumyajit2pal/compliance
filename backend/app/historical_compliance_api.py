"""HTTP endpoints for historical compliance imports and retained results."""

from typing import Annotated, Literal

from fastapi import Depends, File, Form, Query, Request, Response, UploadFile
from fastapi.responses import FileResponse
from pydantic import Field

from . import historical_compliance as service, upload_policy
from .schemas import Input

BASE = '/api/historical-compliance'
PRIVATE = {'Cache-Control': 'private, no-store'}


class Review(Input):
    row_ids: list[Annotated[str, Field(min_length=1, max_length=36)]] = Field(min_length=1, max_length=service.MAX_ROWS)
    decision: Literal['VERIFY', 'RETURN']
    reason: str = Field(min_length=10, max_length=4000)
    proof_documents: dict[Annotated[str, Field(min_length=1, max_length=36)],
                          Annotated[str, Field(min_length=1, max_length=36)]] = Field(default_factory=dict, max_length=service.MAX_ROWS)


def register_historical_compliance(app, get_db, current):
    @app.get(BASE + '/imports/template')
    def historical_import_template(obligation_id: Annotated[str | None, Query(max_length=36)] = None,
                                   db=Depends(get_db), actor=Depends(current)):
        service.require(actor, 'AUTHOR', 'REVIEWER')
        filename = 'historical-compliance-prefilled.xlsx' if obligation_id else 'historical-compliance-template.xlsx'
        return Response(service.template(db, actor, obligation_id), media_type=service.MIME, headers=PRIVATE | {
            'Content-Disposition': f'attachment; filename="{filename}"'})

    @app.get(BASE + '/imports/template-options')
    def historical_template_options(response: Response, q: Annotated[str, Query(max_length=250)] = '',
                                    db=Depends(get_db), actor=Depends(current)):
        response.headers.update(PRIVATE)
        return service.template_options(db, actor, q)

    @app.get(BASE + '/imports')
    def historical_import_batches(db=Depends(get_db), actor=Depends(current)):
        return service.list_batches(db, actor)

    @app.post(BASE + '/imports', status_code=201)
    def historical_import_upload(request: Request, file: UploadFile = File(...), source_system: str = Form(...),
                                 replaces_batch_id: str | None = Form(None), db=Depends(get_db), actor=Depends(current)):
        service.require(actor, 'AUTHOR')
        limits, _ = upload_policy.configuration(db)
        content = upload_policy.read_file(file, limits.workbook_mib)
        return service.stage(db, actor, file.filename or '', content, source_system,
                             request.app.state.settings.storage, replaces_batch_id)

    @app.get(BASE + '/imports/{batch_id}')
    def historical_import_details(batch_id: str, db=Depends(get_db), actor=Depends(current)):
        return service.preview(db, actor, batch_id)

    @app.get(BASE + '/imports/{batch_id}/source')
    def historical_import_original(batch_id: str, request: Request, db=Depends(get_db), actor=Depends(current)):
        path, filename = service.original_workbook(db, actor, batch_id, request.app.state.settings.storage)
        return FileResponse(path, media_type=service.MIME, filename=filename, headers=PRIVATE)

    @app.get(BASE + '/imports/{batch_id}/correction-template')
    def historical_import_correction_workbook(batch_id: str, request: Request, db=Depends(get_db), actor=Depends(current)):
        content = service.correction_workbook(db, actor, batch_id, request.app.state.settings.storage)
        return Response(content, media_type=service.MIME, headers=PRIVATE | {
            'Content-Disposition': 'attachment; filename="historical-compliance-for-correction.xlsx"'})

    @app.post(BASE + '/imports/{batch_id}/review')
    def historical_import_review(batch_id: str, payload: Review, request: Request,
                                 db=Depends(get_db), actor=Depends(current)):
        return service.review(db, actor, batch_id, payload, request.app.state.settings.storage)

    @app.post(BASE + '/imports/{batch_id}/rows/{row_id}/proof', status_code=201)
    def historical_proof_upload(batch_id: str, row_id: str, request: Request, file: UploadFile = File(...),
                                db=Depends(get_db), actor=Depends(current)):
        service.require(actor, 'AUTHOR')
        limits, _ = upload_policy.configuration(db)
        content = upload_policy.read_file(file, limits.evidence_mib)
        return service.upload_proof(db, actor, batch_id, row_id, file.filename or '', content,
                                    request.app.state.settings.storage)

    @app.get(BASE + '/imports/{batch_id}/rows/{row_id}/proof')
    def historical_proof_download(batch_id: str, row_id: str, request: Request, db=Depends(get_db), actor=Depends(current)):
        path, filename = service.download_proof(db, actor, batch_id, row_id, request.app.state.settings.storage)
        return FileResponse(path, filename=filename, media_type='application/pdf', headers=PRIVATE)

    @app.get(BASE + '/obligations/{obligation_id}')
    def historical_obligation_results(obligation_id: str, db=Depends(get_db), actor=Depends(current)):
        return service.history_detail(db, actor, obligation_id)

    @app.get(BASE + '/records/{record_id}/assignment')
    def historical_assignment_context(record_id: str, db=Depends(get_db), actor=Depends(current)):
        return service.assignment_context(db, actor, record_id)
