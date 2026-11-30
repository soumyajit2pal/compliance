"""Add new reference values from a previewed Excel workbook."""
from collections import Counter
from contextlib import closing
from hashlib import sha256
from io import BytesIO
from zipfile import ZipFile

from fastapi import Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import Response
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font, PatternFill
from openpyxl.utils import get_column_letter
from openpyxl.workbook.defined_name import DefinedName
from openpyxl.worksheet.datavalidation import DataValidation
from pydantic import ValidationError
from sqlalchemy.exc import IntegrityError

from . import dropdowns, master_data, models, upload_policy
from .events import audit, new_id
from .upload_formats import validate_workbook

IMPORT_PATH = '/api/admin/master-import'
SHEETS = {
    'evidence_type': 'Evidence types',
    'obligation_category': 'Obligation categories',
    'channel': 'Channels',
    'customer_segment': 'Customer segments',
}
MAX_ROWS = 2000
BASE_COLUMNS = ('Code', 'Name', 'Status')
STATUSES = ('Active', 'Inactive')


def available(key, actor, settings):
    return (key in SHEETS and 'ADMIN' in actor.roles and actor.delegation is None
            and actor.user['username'].casefold() in settings.master_data_import_admins)


def require_import(key, actor, settings):
    actor.require({'ADMIN'})
    if key not in SHEETS:
        raise HTTPException(404, 'Excel import is unavailable for this master data type.')
    if not available(key, actor, settings):
        raise HTTPException(403, 'Your account does not have permission to import master data.')


def custom_fields(key, config):
    return {name: field for name, field in config['fields'].items()
            if field['form'] == 'master.' + key and field['active']}


def workbook_template(key, config):
    def header(sheet, column, label, width):
        cell = sheet.cell(1, column, label)
        cell.data_type = 's'
        cell.font = Font(bold=True, color='FFFFFF')
        cell.fill = PatternFill('solid', fgColor='50365F')
        dimension = sheet.column_dimensions[get_column_letter(column)]
        dimension.width = width
        dimension.number_format = '@'

    def dropdown(column, formula):
        rule = DataValidation(type='list', formula1=formula, allow_blank=True)
        letter = get_column_letter(column)
        rule.add(f'{letter}2:{letter}{MAX_ROWS + 1}')
        sheet.add_data_validation(rule)

    with closing(Workbook()) as book, BytesIO() as output:
        sheet = book.active
        sheet.title = SHEETS[key]
        sheet.freeze_panes = 'A2'
        for column, (label, width) in enumerate(zip(BASE_COLUMNS, (30, 52, 20)), 1):
            header(sheet, column, label, width)
        dropdown(3, '"Active,Inactive"')

        guide = book.create_sheet('How to fill')
        header(guide, 1, 'Import ' + SHEETS[key].lower(), 112)
        guide.append(['Enter a new, permanent Code and a display Name on each row. Enter codes as text to preserve leading zeros.'])
        guide.append(['Select Active or Inactive. Leaving Status blank adds the record as Active.'])
        guide.append(['Keep the worksheet name and column headings. Paste values and use up to 2,000 data rows.'])
        guide.append(['Upload the workbook, review the preview, enter a reason and confirm the import.'])
        fields = custom_fields(key, config)
        if fields:
            choices = book.create_sheet('Choices')
            choices.freeze_panes = 'A2'
            guide.append(['Use the option codes from Choices for the additional fields. Required fields are marked on that sheet.'])
            for index, (name, field) in enumerate(fields.items(), 1):
                column = 2 * index - 1
                label = field['label'] + (' (required)' if field['required'] else '')
                header(sheet, len(BASE_COLUMNS) + index, 'Custom: ' + name, 42)
                header(choices, column, label + ' code', 38)
                header(choices, column + 1, label, 45)
                options = [option for option in config['lists'][field['source']]['options'] if option['active']]
                for row, option in enumerate(options, 2):
                    choices.cell(row, column, option['code']).data_type = 's'
                    choices.cell(row, column + 1, option['label']).data_type = 's'
                if options:
                    letter = get_column_letter(column)
                    range_name = f'MasterImportOptions{index}'
                    book.defined_names.add(DefinedName(range_name,
                        attr_text=f"'Choices'!${letter}$2:${letter}${len(options) + 1}"))
                    dropdown(len(BASE_COLUMNS) + index, range_name)
        book.save(output)
        return output.getvalue()


def parse_workbook(key, data, config):
    validate_workbook(data)
    book = None
    try:
        with ZipFile(BytesIO(data)) as archive:
            if sum(item.file_size for item in archive.infolist()) > 20 * upload_policy.MIB:
                raise HTTPException(422, 'Use the template with up to 2,000 data rows and 20 MiB of expanded content.')
        book = load_workbook(BytesIO(data), read_only=True, data_only=False, keep_links=False)
        name = SHEETS[key]
        if name not in book or set(book.sheetnames) - {name, 'How to fill', 'Choices'}:
            raise HTTPException(422, f'Put the data in the {name} worksheet of its Excel template.')
        sheet = book[name]
        sheet.reset_dimensions()
        rows = iter(sheet.iter_rows())
        headings = [str(cell.value or '').strip().casefold() for cell in next(rows, ())]
        while headings and not headings[-1]:
            headings.pop()
        required = {label.casefold() for label in BASE_COLUMNS}
        allowed = required | {'custom: ' + field for field in custom_fields(key, config)}
        columns = set(headings)
        if not required <= columns <= allowed or len(columns) != len(headings):
            raise HTTPException(422, 'Keep the latest template column headings, with each heading listed once.')

        records = []
        for row, cells in enumerate(rows, 2):
            if row > MAX_ROWS + 1:
                raise HTTPException(422, 'Keep data and formatting within the first 2,000 template rows.')
            if not any(cell.value is not None for cell in cells):
                continue
            values = {heading: cell.value for heading, cell in zip(headings, cells)}
            error = None
            if any(cell.data_type in {'f', 'e'} for cell in cells):
                error = 'Replace formulas and Excel errors with plain values.'
            elif any(cell.value is not None for cell in cells[len(headings):]):
                error = 'Use a template heading for every populated column.'
            records.append((row, values, error))
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(422, 'Save the data as an Excel workbook using the template and upload it again.') from exc
    finally:
        if book is not None:
            book.close()
    if not records:
        raise HTTPException(422, 'Add at least one record to the template.')
    return records


def code_for(raw):
    value = raw.get('code')
    return value.strip().upper() if isinstance(value, str) else ''


def plan_import(key, existing, records, config):
    model = master_data.DEFINITIONS[key][1]
    code_counts = Counter(code_for(values) for _, values, _ in records)
    prepared, errors = [], []
    for row, raw, error in records:
        code = code_for(raw)
        try:
            if error:
                raise ValueError(error)
            if not isinstance(raw.get('code'), str) or not isinstance(raw.get('name'), str):
                raise ValueError('Enter the Code and Name as text.')
            if code and code in existing:
                raise ValueError('This code already exists. Use Edit in Master data to change the existing record.')
            if code and code_counts[code] > 1:
                raise ValueError('This code occurs more than once in the workbook.')
            status_value = raw.get('status')
            status = (str(status_value).strip().casefold() if status_value is not None else '') or 'active'
            if status not in {label.casefold() for label in STATUSES}:
                raise ValueError('Choose Active or Inactive for Status.')
            values = model(code=raw['code'], name=raw['name'], active_flag=status == 'active').model_dump()
            submitted = {column.removeprefix('custom: '): str(value).strip()
                         for column, value in raw.items() if column.startswith('custom: ') and value is not None}
            answers = dropdowns.validate_answers(config, 'master.' + key, submitted)
            prepared.append((row, values, submitted, answers))
        except (HTTPException, ValueError) as exc:
            if isinstance(exc, ValidationError):
                error = '. '.join(f'{problem["loc"][0].capitalize()}. {problem["msg"]}'
                                  for problem in exc.errors(include_input=False))
            else:
                error = exc.detail if isinstance(exc, HTTPException) else str(exc)
            errors.append({'row': row, 'code': code[:40], 'message': error})
    return prepared, errors


def evaluate(db, key, data, *, lock=False):
    table = getattr(models, key)
    if lock:
        master_data.master_rows(db, table, lock=True)
    _, config = dropdowns.configuration(db, lock=lock)
    records = parse_workbook(key, data, config)
    # A fresh read after waiting for the write locks includes competing committed inserts.
    existing = {row['code'].upper() for row in master_data.master_rows(db, table)}
    planned, errors = plan_import(key, existing, records, config)
    return {
        'total': len(records), 'ready': len(planned), 'errors': errors, 'imported': 0,
        'rows': [{'row': row, **values, 'custom_fields': list(answers.values())}
                 for row, values, _, answers in planned],
        'file_hash': sha256(data).hexdigest(),
    }, planned


def read_upload(db, file):
    if not (file.filename or '').lower().endswith('.xlsx'):
        raise HTTPException(422, 'Choose an Excel workbook (.xlsx) from the template.')
    limits, _ = upload_policy.configuration(db)
    return upload_policy.read_file(file, limits.workbook_mib)


def install(app, get_db, current):
    @app.get(IMPORT_PATH + '/{key}/template')
    def template(key: str, request: Request, db=Depends(get_db), actor=Depends(current)):
        require_import(key, actor, request.app.state.settings)
        _, config = dropdowns.configuration(db)
        filename = SHEETS[key].lower().replace(' ', '-') + '-import-template.xlsx'
        return Response(workbook_template(key, config),
            media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            headers={'Content-Disposition': f'attachment; filename="{filename}"', 'Cache-Control': 'private, no-store'})

    @app.post(IMPORT_PATH + '/{key}/preview')
    def preview(key: str, request: Request, file: UploadFile = File(...), db=Depends(get_db), actor=Depends(current)):
        require_import(key, actor, request.app.state.settings)
        result, _ = evaluate(db, key, read_upload(db, file))
        return result

    @app.post(IMPORT_PATH + '/{key}')
    def load(key: str, request: Request, file: UploadFile = File(...),
             file_hash: str = Form(..., pattern=r'^[0-9a-f]{64}$'),
             reason: str = Form(..., min_length=5, max_length=2000), db=Depends(get_db), actor=Depends(current)):
        require_import(key, actor, request.app.state.settings)
        data = read_upload(db, file)
        if sha256(data).hexdigest() != file_hash:
            raise HTTPException(409, 'The workbook changed. Preview it again before importing.')
        reason = reason.strip()
        if len(reason) < 5:
            raise HTTPException(422, 'Provide a reason for the import using at least 5 characters.')
        result, planned = evaluate(db, key, data, lock=True)
        if result['errors']:
            return result
        table = getattr(models, key)
        try:
            for _, values, submitted, answers in planned:
                identifier = new_id()
                db.execute(table.insert().values(id=identifier, **values))
                audit(db, actor, key, identifier, 'MASTER_CREATED', new=values, reason=reason)
                if answers:
                    dropdowns.save_answers(db, actor, 'master.' + key, identifier, submitted, reason)
        except IntegrityError as exc:
            raise HTTPException(409, 'Master data changed during the import. Preview the workbook again.') from exc
        master_data.refresh_dropdown_options(db, key)
        result['imported'] = len(planned)
        return result
