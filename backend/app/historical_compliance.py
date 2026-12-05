"""Stage and independently verify historical work without creating assignments."""

from collections import Counter, defaultdict
from datetime import date, datetime
from io import BytesIO
import hashlib
import json
import re
from urllib.parse import urlsplit
from zipfile import BadZipFile, ZipFile

from fastapi import HTTPException
from openpyxl import Workbook, load_workbook
from openpyxl.comments import Comment
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.datavalidation import DataValidation
import sqlalchemy as sa
from sqlalchemy.exc import IntegrityError

from . import delivery, historical_coverage as coverage, models as m, obligations, repository
from .access import READ_ROLES, REGULATORY_ROLES
from .bank_time import today
from .events import audit, new_id, now
from .import_choices import department_choices, resolve_department
from .migration_work import has_global_role
from .source_documents import inspect_source, preserve_bytes
from .storage import readable_filename, stored_path

SHEET = 'Historical compliance'
GUIDE = 'Instructions'
CHOICES = 'Choices'
MAX_ROWS = 1000
MAX_EXPANDED_BYTES = 50 * 1024 * 1024
MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

FIELDS = {
    'legacy_reference': 'Legacy reference',
    'obligation_code': 'Obligation code',
    'obligation_version': 'Obligation version',
    'department_code': 'Department',
    'period_from': 'Period starts',
    'period_to': 'Period ends',
    'disposition': 'Historical outcome',
    'original_result': 'Original outcome',
    'completed_on': 'Original completion date',
    'original_signoff': 'Original sign-off reference',
    'evidence_code': 'Evidence vault code',
    'repository_uri': 'Approved proof URL',
    'file_hash': 'Proof SHA-256',
}
LINKED_FIELDS = {
    'import_reference': 'Import reference',
    **{key: label for key, label in FIELDS.items() if key not in {'obligation_code', 'obligation_version'}},
}
ELIGIBLE = 'REVIEW_PENDING'
AWAITING_OBLIGATION = 'AWAITING_OBLIGATION_APPROVAL'
CORRECTION = 'CORRECTION_REQUIRED'
RETURNED = 'RETURNED'
REPLACED = 'REPLACED'
FINAL = ('VERIFIED', 'OUTSTANDING')
CORRECTABLE = (CORRECTION, RETURNED)
APPROVED_SCOPE = ('APPLICABLE', 'PARTIALLY_APPLICABLE')
OUTSTANDING_WORK = 'Remove this Excel row and use Assign work on the approved obligation for work that is still due.'
PROOF_FIELDS = ('evidence_code', 'repository_uri', 'file_hash')
PROOF_LABELS = frozenset(FIELDS[key] for key in PROOF_FIELDS)


def require(actor, *roles):
    if not any(has_global_role(actor, role) for role in roles):
        raise HTTPException(403, 'A bank-wide Author or Compliance Reviewer role is required for historical imports.')


def _configure_sheet(sheet, fields, *, freeze_panes):
    sheet.append(list(fields.values()))
    sheet.freeze_panes = freeze_panes
    sheet.auto_filter.ref = f'A1:{get_column_letter(len(fields))}{MAX_ROWS + 1}'
    for index, (field, label) in enumerate(fields.items(), 1):
        header = sheet.cell(1, index)
        header.fill = PatternFill('solid', fgColor='523B62')
        header.font = Font(bold=True, color='FFFFFF')
        header.alignment = Alignment(wrap_text=True, vertical='center')
        if field == 'legacy_reference':
            header.comment = Comment(
                'Optional. Enter the existing tracker ID or leave blank for the portal to assign a reference on upload. '
                'Keep the assigned reference when correcting a row.', 'Compliance by Design')
        column = sheet.column_dimensions[get_column_letter(index)]
        column.width = 36 if field in {'department_code', 'original_result'} else max(18, len(label) + 4)
        if field in {'period_from', 'period_to', 'completed_on'}:
            column.number_format = 'yyyy-mm-dd'
        elif field != 'obligation_version':
            column.number_format = '@'
    sheet.row_dimensions[1].height = 30
    add_outcome_dropdown(sheet, fields)


def add_outcome_dropdown(sheet, fields):
    disposition = get_column_letter(list(fields).index('disposition') + 1)
    sheet[f'{disposition}1'].comment = Comment('Optional. Leave blank or choose COMPLETED. ' + OUTSTANDING_WORK,
                                              'Compliance by Design')
    for rule in list(sheet.data_validations.dataValidation):
        if rule.type == 'list' and f'{disposition}2' in rule:
            sheet.data_validations.dataValidation.remove(rule)
    outcome = DataValidation(type='list', formula1='"COMPLETED"', allow_blank=True, showErrorMessage=True)
    outcome.errorTitle = 'Use completed history'
    outcome.error = 'Leave Historical outcome blank or choose COMPLETED. ' + OUTSTANDING_WORK
    sheet.add_data_validation(outcome)
    outcome.add(f'{disposition}2:{disposition}{MAX_ROWS + 1}')


def add_department_dropdown(book, sheet, fields, *, departments=(), use_owner_choices=False):
    column = get_column_letter(list(fields).index('department_code') + 1)
    owner_formula = None
    if use_owner_choices and {'Owners', CHOICES} <= set(book.sheetnames):
        owner_formula = next((rule.formula1 for rule in book['Owners'].data_validations.dataValidation
                              if rule.type == 'list' and 'C2' in rule and rule.formula1
                              and re.fullmatch(r'''INDIRECT\("'Choices'!\$[A-Z]+\$2:\$[A-Z]+\$\d+"\)''', rule.formula1)), None)
    if not owner_formula:
        choices = book[CHOICES] if CHOICES in book.sheetnames else book.create_sheet(CHOICES)
        standalone = 'obligation_code' in fields
        header = 'Department' if standalone else 'Historical department'
        index = next((cell.column for cell in choices[1] if cell.value == header), None)
        if index is None:
            index = choices.max_column + 1 if choices['A1'].value else 1
        else:
            for number in range(len(departments) + 2, choices.max_row + 1):
                choices.cell(number, index).value = None
        for number, label in enumerate((header, *(row['choice_label'] for row in departments)), 1):
            cell = choices.cell(number, index, label)
            cell.data_type = 's'
        choice = get_column_letter(index)
        choices.column_dimensions[choice].width = 36
        if standalone:
            choices.sheet_state = 'hidden'
        owner_formula = f'''INDIRECT("'Choices'!${choice}$2:${choice}${max(2, len(departments) + 1)}")'''
    for rule in list(sheet.data_validations.dataValidation):
        if rule.type == 'list' and f'{column}2' in rule:
            sheet.data_validations.dataValidation.remove(rule)
    dropdown = DataValidation(type='list', formula1=owner_formula, allow_blank=True, showDropDown=False)
    sheet.add_data_validation(dropdown)
    dropdown.add(f'{column}2:{column}10001')


def linked_department_formula(row_number):
    """Suggest the sole department from the matching workbook applicability rows."""
    refs = 'Applicability!$A$2:$A$10001'
    units = 'Applicability!$C$2:$C$10001'
    statuses = 'Applicability!$H$2:$H$10001'
    this_ref = f'$A{row_number}'
    applies = '+'.join(f'({statuses}="{status}")' for status in (
        'Applies', 'Applies to some activities', *APPROVED_SCOPE))
    matches = f'({refs}={this_ref})*({units}<>"")*({applies})'
    candidate = f'LOOKUP(2,1/({matches}),{units})'
    return (f'=IF({this_ref}="","",IFERROR(IF(SUMPRODUCT({matches})='
            f'SUMPRODUCT({matches}*({units}={candidate})),{candidate},""),""))')


def add_linked_sheet(book, references):
    """Add optional historical rows linked to the generated obligation references."""
    sheet = book.create_sheet(SHEET, book.index(book['Applicability']) + 1)
    _configure_sheet(sheet, LINKED_FIELDS, freeze_panes='D2')
    add_department_dropdown(book, sheet, LINKED_FIELDS, use_owner_choices=True)
    sheet.column_dimensions['A'].width = 46
    filled = PatternFill('solid', fgColor='FFEFE7F7')
    required = PatternFill('solid', fgColor='FFFFECC7')
    required_fields = {'period_from', 'period_to', 'original_result', 'completed_on'}
    required_columns = [col for col, field in enumerate(LINKED_FIELDS, 1) if field in required_fields]
    for number, reference in enumerate(references, 2):
        cell = sheet.cell(number, 1, reference)
        cell.data_type = 's'
        cell.fill = filled
        cell = sheet.cell(number, 3, linked_department_formula(number))
        cell.number_format = 'General'
        cell.fill = filled
        for col in required_columns:
            sheet.cell(number, col).fill = required


def _template_book(departments=()):
    book = Workbook()
    sheet = book.active
    sheet.title = SHEET
    _configure_sheet(sheet, FIELDS, freeze_panes='E2')
    add_department_dropdown(book, sheet, FIELDS, departments=departments)
    guide = book.create_sheet(GUIDE)
    guide.column_dimensions['A'].width = 121
    instructions = [
        'Import historical compliance',
        'Use one row for each completed reporting period or one-time event for an approved obligation version and department.',
        'Enter the exact approved obligation code and revision. Select the reporting department from the Department dropdown or paste its portal code.',
        'When the download is for a selected obligation revision with a single covered department, its starter row includes that department. Confirm it covers the period you enter.',
        'For multiple departments or periods, enter separate rows using the same obligation code and revision. Choose the department on each row.',
        'Legacy reference is optional. Enter an existing tracker ID or leave it blank for the portal to assign one on upload.',
        'Use the same legacy reference shown in the validation preview when correcting a row.',
        'Enter both dates in YYYY-MM-DD or DD/MM/YYYY format. Use the same date for a one-day event.',
        'Leave Historical outcome blank or choose COMPLETED. Enter the original completion date and a short outcome. Enter any original sign-off reference.',
        'Provide an accepted Evidence vault code or an authorised HTTPS proof URL and SHA-256. To attach a PDF in the Historical compliance preview, leave all three proof fields blank.',
        'Portal evidence must be current and cover the exact department and period. Compliance opens and checks externally held proof.',
        'Use Assign work on the approved obligation for work that is still due.',
        'Upload creates a preview. An independent Compliance Reviewer verifies or returns rows before they enter the record.',
        'After verification, Assign work can suggest the next uncovered period.',
        f'Use up to {MAX_ROWS:,} rows per workbook. Paste values only, with no formulas, macros or external workbook links.',
    ]
    for line in instructions:
        guide.append([line])
    guide['A1'].font = Font(bold=True, color='523B62', size=14)
    return book


def template(db=None, actor=None, obligation_id=None):
    departments = department_choices(db) if db is not None else []
    if obligation_id:
        obligation = approved_template_obligation(db, actor, obligation_id)
        covered = template_department_ids(db, obligation_id)
        visible = {unit['id'] for unit in departments}
        if covered - visible:
            departments = [unit for unit in department_choices(db, include_inactive=True)
                           if unit['id'] in visible or unit['id'] in covered]
        department = (next((unit['choice_label'] for unit in departments if unit['id'] in covered), None)
                      if len(covered) == 1 else None)
    book = _template_book(departments)
    if obligation_id:
        for column, value in enumerate((obligation['code'], obligation['version_number'], department), 2):
            if value is not None:
                cell = book[SHEET].cell(2, column, value)
                if isinstance(value, str):
                    cell.data_type = 's'
                cell.fill = PatternFill('solid', fgColor='FFEFE7F7')
    contents = BytesIO()
    book.save(contents)
    return contents.getvalue()


def _cell_value(value):
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    return value


def canonical_headers(labels):
    aliases = {'Department code': FIELDS['department_code'],
               'Original outcome or outstanding work': FIELDS['original_result']}
    return [aliases.get(label, label) for label in labels]


def parse(filename, data):
    if not filename.lower().endswith('.xlsx'):
        raise HTTPException(422, 'Choose an Excel workbook (.xlsx) from the historical compliance template.')
    try:
        with ZipFile(BytesIO(data)) as archive:
            if sum(item.file_size for item in archive.infolist()) > MAX_EXPANDED_BYTES:
                raise HTTPException(413, 'The expanded workbook exceeds 50 MiB. Split the source into smaller files.')
            if any('vbaproject' in item.filename.lower() or item.filename.lower().startswith('xl/externallinks/')
                   for item in archive.infolist()):
                raise HTTPException(422, 'Paste values into a fresh template. Macros and external workbook links are not accepted.')
        book = load_workbook(BytesIO(data), read_only=True, data_only=False, keep_links=False)
        try:
            if SHEET not in book.sheetnames or set(book.sheetnames) - {SHEET, GUIDE, CHOICES}:
                raise HTTPException(422, f'Use the {SHEET} worksheet from the current template.')
            sheet = book[SHEET]
            if (sheet.max_column or 0) > len(FIELDS):
                raise HTTPException(422, 'Remove extra columns and keep the headers from the current template.')
            # Read the sheet XML bounds rather than trusting an underreported used range.
            sheet.reset_dimensions()
            rows = sheet.iter_rows(max_col=len(FIELDS) + 1)
            header = next(rows, ())
            labels = [str(cell.value or '').strip() for cell in header]
            if canonical_headers(labels) != [*FIELDS.values(), '']:
                raise HTTPException(422, 'Keep the column headings in the same order as the current template.')
            records = []
            for row_number, cells in enumerate(rows, 2):
                if row_number > 10_001:
                    raise HTTPException(413, 'Remove trailing or interleaved blank rows and split this workbook.')
                if not any(cell.value is not None for cell in cells):
                    continue
                if cells[-1].value is not None:
                    raise HTTPException(422, f'{SHEET}, row {row_number}: remove columns after Proof SHA-256.')
                formula = next((cell for cell in cells if cell.data_type == 'f'), None)
                if formula is not None:
                    raise HTTPException(422, f'{SHEET}!{formula.coordinate}: paste the value in place of the formula.')
                if len(records) >= MAX_ROWS:
                    raise HTTPException(413, f'Split the workbook into batches of up to {MAX_ROWS:,} rows.')
                source = {field: _cell_value(cell.value) for field, cell in zip(FIELDS, cells)}
                if row_number == 2 and CHOICES in book.sheetnames and not any(
                    value is not None and (not isinstance(value, str) or value.strip()) for field, value in source.items()
                    if field not in {'obligation_code', 'obligation_version', 'department_code'}
                ):
                    continue
                records.append((row_number, source))
        finally:
            book.close()
    except HTTPException:
        raise
    except (BadZipFile, OSError, KeyError, ValueError, TypeError, IndexError) as exc:
        raise HTTPException(422, 'The workbook could not be read. Open it in Excel and save a fresh .xlsx copy.') from exc
    except Exception as exc:
        # XML and OpenXML readers have several parser-specific exceptions.
        raise HTTPException(422, 'Use an unencrypted .xlsx workbook based on the current template.') from exc
    if not records:
        raise HTTPException(422, f'Enter at least one data row on the {SHEET} sheet.')
    return records


def finding(row_number, key, message, *, linked=False, action=None):
    fields = LINKED_FIELDS if linked else FIELDS
    if linked and key in {'obligation_code', 'obligation_version'}:
        key = 'import_reference'
    cell = f'{get_column_letter(tuple(fields).index(key) + 1)}{row_number}' if key else None
    detail = {'field': fields.get(key, 'Historical compliance row'), 'cell': cell, 'message': message}
    if action:
        detail['action'] = action
    return detail


def _text(value):
    return str(value).strip() if value is not None and not isinstance(value, bool) else ''


def _date(value):
    try:
        return date.fromisoformat(value)
    except ValueError:
        try:
            return datetime.strptime(value, '%d/%m/%Y').date()
        except ValueError:
            return None


def safe_repository_uri(value):
    if not value or any(char.isspace() or ord(char) < 33 or char == '\\' for char in value):
        return False
    try:
        uri = urlsplit(value)
        return bool(uri.scheme.lower() == 'https' and uri.hostname
                    and uri.username is None and uri.password is None and uri.port != 0)
    except ValueError:
        return False


def normalise(row_number, row, *, linked=False, allow_blank_department=False, allow_legacy_outstanding=False,
              uploaded_pdf=False):
    fields = LINKED_FIELDS if linked else FIELDS
    values = {key: _text(row.get(key)) for key in fields}
    findings = []

    def add(key, message, *, action=None):
        findings.append(finding(row_number, key, message, linked=linked, action=action))

    raw_outcome = row.get('disposition')
    outcome = values['disposition'].upper()
    if not outcome and (raw_outcome is None or isinstance(raw_outcome, str)):
        outcome = 'COMPLETED'
    values['disposition'] = outcome
    if outcome == 'OUTSTANDING' and not allow_legacy_outstanding:
        add('disposition', 'Historical compliance accepts only completed work with proof.', action=OUTSTANDING_WORK)
        return values, findings

    reference_key = 'import_reference' if linked else 'obligation_code'
    maximum_lengths = {reference_key: 100 if linked else 200, 'original_result': 4000}
    for key, maximum in maximum_lengths.items():
        if not 1 <= len(values[key]) <= maximum:
            add(key, f'Enter a value between 1 and {maximum:,} characters.')
    if len(values['department_code']) > 600 or (not values['department_code'] and not allow_blank_department):
        add('department_code', 'Choose a department from the list or enter its exact code.')
    if isinstance(row.get('legacy_reference'), bool):
        add('legacy_reference', 'Enter the old tracker ID as text, or leave the cell blank to generate a reference.')
    elif not _usable_reference(values['legacy_reference']) and values['legacy_reference']:
        add('legacy_reference', 'Shorten the legacy reference to 250 characters or leave it blank to generate one.')
    for key, maximum in {'original_signoff': 500, 'evidence_code': 80, 'repository_uri': 1000}.items():
        if len(values[key]) > maximum:
            add(key, f'Use up to {maximum:,} characters.')

    if not linked:
        version = re.fullmatch(r'v?([1-9][0-9]{0,8})(?:\.0+)?', values['obligation_version'], flags=re.IGNORECASE)
        values['obligation_version'] = int(version[1]) if version else None
        if not version:
            add('obligation_version', 'Enter the exact positive revision number, such as 1.')
    for key in ('period_from', 'period_to', 'completed_on'):
        raw = values[key]
        values[key] = _date(raw) if raw else None
        if not values[key] and (raw or key != 'completed_on'):
            add(key, 'Use an Excel date or DD/MM/YYYY or YYYY-MM-DD.')
    start, end = values['period_from'], values['period_to']
    if start and end and start > end:
        add('period_to', 'The reporting period must end on or after it begins.')

    values['file_hash'] = values['file_hash'].lower()
    if values['disposition'] == 'COMPLETED':
        day = today()
        end = values['period_to']
        completed = values['completed_on']
        if end and end > day:
            add('period_to', 'Verify completion only for a reporting period that has ended.')
        if not completed or completed > day or end and completed < end:
            add('completed_on', 'Enter the actual completion date on or after the period end and on or before today.')
        evidence, url, digest = (values[key] for key in PROOF_FIELDS)
        if uploaded_pdf:
            if evidence or url or digest:
                add('evidence_code', 'Clear the Excel proof fields before using an uploaded PDF.')
        elif evidence and (url or digest):
            add('evidence_code', 'Enter only the Evidence vault code, or clear it and use a proof URL and hash.')
        elif not evidence:
            if not safe_repository_uri(url):
                add('repository_uri', 'Use Upload historical proof in the preview, enter an Evidence vault code, or provide an approved HTTPS proof URL and SHA-256.')
            if not re.fullmatch(r'[0-9a-f]{64}', digest):
                add('file_hash', 'The portal calculates SHA-256 for an uploaded PDF. If using a proof URL, enter the 64-character SHA-256 of the file at the link.')
    elif values['disposition'] == 'OUTSTANDING':
        for key in ('completed_on', 'original_signoff', 'evidence_code', 'repository_uri', 'file_hash'):
            if row.get(key) is not None and _text(row[key]):
                add(key, 'Leave this field blank for work that is still outstanding.')
    else:
        add('disposition', 'Leave Historical outcome blank or choose COMPLETED.')

    return values, findings


def _find(db, table, condition):
    return db.execute(sa.select(table).where(condition)).mappings().first()


def _approved_department(db, obligation_id, unit_id, start, end):
    assessment = m.obligation_applicability
    approved = db.execute(sa.select(assessment).where(
        assessment.c.obligation_id == obligation_id,
        assessment.c.org_unit_id == unit_id,
        assessment.c.approval_status == 'APPROVED')).mappings().all()
    return _covers_period(approved, start, end)


def _covers_period(approved, start, end):
    day = today()
    if any(row['effective_from'] <= start and (row['effective_to'] is None or row['effective_to'] > end)
           and row['applicability_status'] in APPROVED_SCOPE for row in approved):
        return True
    onboarding = min((row['effective_from'] for row in approved), default=None)
    if onboarding is None or not start < onboarding <= day:
        return False
    # The first applicable approval may be entered during rollout. Use it for
    # the part of the period before onboarding only if all the known dates agree.
    known_end = end if end >= onboarding else day
    exclusion = any(row['applicability_status'] == 'NOT_APPLICABLE' and row['effective_from'] <= known_end
                    and (row['effective_to'] is None or row['effective_to'] > onboarding) for row in approved)
    return not exclusion and any(
        row['effective_from'] == onboarding and row['applicability_status'] in APPROVED_SCOPE
        and (row['effective_to'] is None or row['effective_to'] > known_end) for row in approved)


def applicable_department_ids(db, obligation_id, start, end):
    assessment = m.obligation_applicability
    by_unit = defaultdict(list)
    for row in db.execute(sa.select(assessment).where(
        assessment.c.obligation_id == obligation_id,
        assessment.c.approval_status == 'APPROVED',
    )).mappings():
        by_unit[row['org_unit_id']].append(row)
    return {unit_id for unit_id, rows in by_unit.items() if _covers_period(rows, start, end)}


def _accepted_evidence(db, actor, code, unit_id, start, end):
    item = _find(db, m.evidence_item, sa.func.upper(m.evidence_item.c.code) == code.upper())
    if not item:
        raise HTTPException(422, 'Choose an accepted Evidence vault code visible to the migration team.')
    try:
        delivery.evidence_read(db, actor, item['id'])
    except HTTPException as exc:
        if exc.status_code not in {403, 404}:
            raise
        raise HTTPException(422, 'Choose an accepted Evidence vault code visible to the migration team.') from None
    if (item['evidence_status'] != 'ACCEPTED' or item['retention_end_date'] < today()
            or item['period_from'] != start or item['period_to'] != end
            or not re.fullmatch(r'[a-fA-F0-9]{64}', item['file_hash'] or '')):
        raise HTTPException(422, 'The evidence must remain accepted, in retention and cover the exact reporting period.')
    link, action = m.evidence_link.c, m.action.c
    matching_scope = db.execute(sa.select(link.id).select_from(m.evidence_link)
        .join(m.action, action.id == link.action_id).where(link.evidence_id == item['id'],
            action.owner_unit_id == unit_id).limit(1)).scalar_one_or_none()
    if not matching_scope:
        raise HTTPException(422, 'Choose evidence from this department or enter the authorised proof URL and its SHA-256.')
    return item


def _matches_existing_work(work, start, end):
    return len(work) == 1 and work[0]['period_from'] == start and work[0]['period_to'] == end


def _map_department_and_proof(db, actor, number, mapped, *, storage=None, linked=False):
    unit_id = mapped.get('org_unit_id')
    if not unit_id:
        unit = resolve_department(db, mapped['department_code'])
        if not unit:
            return [finding(number, 'department_code', 'Choose a department from the list or enter its exact code.', linked=linked)]
        unit_id = unit['id']
        mapped.update(org_unit_id=unit_id, department_code=unit['code'], department_name=unit['name'])
    if not mapped['evidence_code']:
        return []
    try:
        proof = _accepted_evidence(db, actor, mapped['evidence_code'], unit_id, mapped['period_from'], mapped['period_to'])
        if storage is not None:
            delivery.integrity(db, proof, storage)
    except HTTPException as exc:
        if exc.status_code not in {403, 404, 409, 422}:
            raise
        return [finding(number, 'evidence_code', str(exc.detail), linked=linked)]
    if storage is not None and proof['uploaded_by'] in actor.parties:
        raise HTTPException(403, 'Another independent Reviewer must verify proof you uploaded.')
    mapped.update(evidence_id=proof['id'], evidence_code=proof['code'], file_hash=proof['file_hash'])
    return []


def _approved_obligation(db, actor, code, version):
    obligation = _find(db, m.compliance_obligation, sa.and_(
        sa.func.upper(m.compliance_obligation.c.code) == code.upper(),
        m.compliance_obligation.c.version_number == version,
        m.compliance_obligation.c.approval_status == 'APPROVED'))
    if not obligation:
        raise HTTPException(404, 'Obligation revision unavailable.')
    obligations.require_visible(db, actor, obligation)
    obligations.require_citations(db, actor, obligation['id'])
    return obligation


def _mapped(db, actor, number, values, source_system, *, storage=None, linked=False):
    mapped = dict(values)
    found = []
    try:
        obligation = _approved_obligation(db, actor, values['obligation_code'], values['obligation_version'])
    except HTTPException as exc:
        if exc.status_code not in {403, 404}:
            raise
        return mapped, [finding(number, 'obligation_code', 'Use an exact approved obligation code and version whose cited sources you can open.', linked=linked)]

    mapped.update(obligation_id=obligation['id'], obligation_code=obligation['code'],
                  obligation_title=obligation['title'], one_time=coverage.one_time(obligation))
    found.extend(_map_department_and_proof(db, actor, number, mapped, storage=storage, linked=linked))
    unit_id = mapped.get('org_unit_id')
    if not unit_id:
        return mapped, found
    start, end = values['period_from'], values['period_to']
    if not _approved_department(db, obligation['id'], unit_id, start, end):
        found.append(finding(number, 'department_code', 'Use a department with approved applicable or partial scope for this obligation and period.', linked=linked))
    retained = m.historical_compliance.c
    if db.execute(sa.select(retained.id).where(retained.source_system == source_system.casefold(),
                   retained.legacy_reference == values['legacy_reference'].casefold())).scalar_one_or_none():
        found.append(finding(number, 'legacy_reference', 'This source reference was already verified or recorded as outstanding.', linked=linked))
    if coverage.overlapping_history(db, obligation, unit_id, start, end):
        found.append(finding(number, 'period_from', 'There is already a historical result covering this department and period.', linked=linked))
    work = coverage.existing_work(db, obligation, unit_id, start, end)
    if work and (values['disposition'] == 'COMPLETED'
                 or work[0]['record_status'] == 'COMPLETED'
                 or not _matches_existing_work(work, start, end)):
        found.append(finding(number, 'period_from',
            'Use the existing assignment in the Compliance work tracker. A historical result would overlap it.', linked=linked))
    return mapped, found


def _batch_rows(db, identifier):
    rows = m.migration_row
    return db.execute(sa.select(rows).where(rows.c.batch_id == identifier)
                      .order_by(rows.c.row_number)).mappings().all()


def _batch(db, identifier, *, lock=False):
    row = repository.one(db, m.migration_batch, identifier, lock)
    if not row['record_status'].startswith('HIST_'):
        raise HTTPException(404, 'Historical compliance import not found.')
    return row


def _notes(batch):
    return json.loads(batch.get('reconciliation_notes') or '{}')


def _batch_view(batch):
    published = ('id', 'code', 'source_file', 'uploaded_by', 'uploaded_at', 'source_count',
                 'pending_count', 'loaded_count', 'rejected_count', 'record_status')
    notes = _notes(batch)
    return {key: batch[key] for key in published} | {
        key: notes.get(key) for key in ('source_system', 'replaces_batch_id', 'corrected_by_batch_id', 'obligation_import_batch_id')
    }


def list_batches(db, actor):
    require(actor, 'AUTHOR', 'REVIEWER')
    batch = m.migration_batch
    items = db.execute(sa.select(batch).where(batch.c.record_status.startswith('HIST_', autoescape=True))
                       .order_by(batch.c.uploaded_at.desc(), batch.c.id)).mappings().all()
    row = m.migration_row
    obligation = m.compliance_obligation
    linked_revision = sa.func.json_value(row.c.validation_errors, sa.literal_column("'$.obligation_id'"))
    waiting = db.execute(sa.select(row.c.batch_id, obligation.c.approval_status, sa.func.count())
        .select_from(row.outerjoin(obligation, obligation.c.id == linked_revision))
        .where(row.c.validation_status == AWAITING_OBLIGATION)
        .group_by(row.c.batch_id, obligation.c.approval_status)).all()
    statuses = defaultdict(Counter)
    for batch_id, status, count in waiting:
        statuses[batch_id][status] = count
    views = []
    for item in items:
        view = _batch_view(item)
        counts = statuses[item['id']]
        view['pending_count'] += counts['APPROVED']
        view['rejected_count'] += counts['REJECTED'] + counts['WITHDRAWN']
        view['awaiting_approval_count'] = sum(count for status, count in counts.items()
                                              if status not in {'APPROVED', 'REJECTED', 'WITHDRAWN'})
        views.append(view)
    return {'items': views, 'permissions': {'can_upload': has_global_role(actor, 'AUTHOR')}}


def _profile(row):
    return json.loads(row['validation_errors'] or '{}')


def _rollup(db, identifier, notes):
    rows = m.migration_row
    statuses = dict(db.execute(sa.select(rows.c.validation_status, sa.func.count())
        .where(rows.c.batch_id == identifier).group_by(rows.c.validation_status)).all())
    pending = statuses.get(ELIGIBLE, 0)
    loaded = sum(statuses.get(status, 0) for status in FINAL)
    rejected = sum(statuses.get(status, 0) for status in (*CORRECTABLE, REPLACED))
    db.execute(m.migration_batch.update().where(m.migration_batch.c.id == identifier).values(
        pending_count=pending, loaded_count=loaded, rejected_count=rejected,
        record_status='HIST_STAGED' if pending else 'HIST_WAITING' if statuses.get(AWAITING_OBLIGATION) else 'HIST_REVIEWED',
        reconciliation_notes=json.dumps(notes)))


def _corrected_sources(db, actor, identifier, system):
    rows = []
    visited = set()
    while identifier and identifier not in visited:
        visited.add(identifier)
        batch = _batch(db, identifier, lock=True)
        notes = _notes(batch)
        if batch['uploaded_by'] != actor.id or notes.get('source_system', '').casefold() != system.casefold():
            raise HTTPException(403, 'A linked correction requires the original uploading Author and source system.')
        rows.extend(row for row in _review_rows(db, actor, batch) if row['validation_status'] in CORRECTABLE
                    and not _profile(row).get('unmatched_correction'))
        identifier = notes.get('replaces_batch_id')
    return rows


def _duplicate_periods(records):
    """The Author must resolve conflicting claims within a workbook before review."""
    grouped = defaultdict(list)
    for number, values, _ in records:
        if values.get('obligation_id') and values.get('org_unit_id') and values['period_from'] and values['period_to']:
            grouped[values['obligation_id'], values['org_unit_id']].append(
                (values['period_from'], values['period_to'], number, values.get('one_time', False)))
    conflicts = set()
    for periods in grouped.values():
        if len(periods) > 1 and periods[0][3]:
            conflicts.update(period[2] for period in periods)
            continue
        active = []
        for start, end, number, _ in sorted(periods):
            active = [(prior_end, prior) for prior_end, prior in active if prior_end >= start]
            if active:
                conflicts.add(number)
                conflicts.update(prior for _, prior in active)
            active.append((end, number))
    return conflicts


def _usable_reference(reference):
    return 1 <= len(reference.casefold()) <= 250


def _preserve_reference(profile):
    if not _usable_reference(profile.get('legacy_reference') or ''):
        return False
    return profile.get('legacy_reference_generated') or not any(
        issue['field'] == FIELDS['legacy_reference'] for issue in profile.get('findings', []))


def _history_identity(values, *, linked):
    keys = ('import_reference',) if linked else ('obligation_code', 'obligation_version')
    identity = tuple(_text(values.get(key)).casefold() for key in (*keys, 'department_code'))
    dates = tuple(_date(_text(values.get(key))) for key in ('period_from', 'period_to'))
    if all((*identity, *dates)):
        return (*identity, *dates)
    return None


def _correction_index(rows, *, linked):
    by_reference = defaultdict(list)
    by_identity = defaultdict(list)
    without_reference = []
    for row in rows:
        profile = _profile(row)
        candidate = (row, profile)
        reference = profile.get('legacy_reference') or ''
        if _usable_reference(reference):
            by_reference[reference.casefold()].append(candidate)
        else:
            without_reference.append(candidate)
        identity = _history_identity(profile, linked=linked)
        if identity:
            by_identity[identity].append(candidate)
    return by_reference, by_identity, without_reference


def _match_correction(index, number, values, used_ids, *, linked):
    by_reference, by_identity, without_reference = index
    reference = values['legacy_reference']
    identity = _history_identity(values, linked=linked)
    exact = by_reference.get(reference.casefold(), [])
    matching_scope = by_identity.get(identity, [])
    if exact:
        candidates = exact if len(exact) == 1 else [candidate for candidate in exact if candidate in matching_scope]
    elif not reference:
        candidates = matching_scope
    else:
        candidates = [candidate for candidate in matching_scope if not _preserve_reference(candidate[1])]
        # A single pre-existing row with an unusable reference used its workbook
        # coordinate for correction. Keep that path for older standalone batches.
        if not linked and not matching_scope and len(without_reference) == 1:
            row, profile = without_reference[0]
            if row['row_number'] == number and not _history_identity(profile, linked=False):
                candidates = without_reference
    if len(candidates) == 1 and candidates[0][0]['id'] not in used_ids:
        return candidates[0]
    return None


def _resolve_import_departments(db, actor, records, *, linked, department_by_reference):
    choices = department_choices(db, include_inactive=True)
    units = {row['id']: row for row in choices}
    defaults = {}
    for number, values, findings in records:
        if any(issue['field'] == FIELDS['department_code'] for issue in findings):
            continue
        department = values['department_code']
        if department:
            unit = resolve_department(db, department, choices=choices)
        elif linked:
            inferred = (department_by_reference or {}).get(values['import_reference'])
            unit = resolve_department(db, inferred, choices=choices)
        else:
            code, version = values['obligation_code'], values['obligation_version']
            start, end = values['period_from'], values['period_to']
            scope = (code.casefold(), version, start, end)
            if scope not in defaults:
                defaults[scope] = None
                if code and version and start and end and start <= end:
                    try:
                        obligation = _approved_obligation(db, actor, code, version)
                    except HTTPException as exc:
                        if exc.status_code not in {403, 404}:
                            raise
                    else:
                        department_ids = applicable_department_ids(db, obligation['id'], start, end) & units.keys()
                        if len(department_ids) == 1:
                            defaults[scope] = units[next(iter(department_ids))]
            unit = defaults[scope]
        if unit:
            values.update(org_unit_id=unit['id'], department_code=unit['code'], department_name=unit['name'])
        else:
            findings.append(finding(number, 'department_code',
                'Choose one department from the list or enter its exact code.' if department else
                'Choose the department covered by this row. The portal can fill it only when exactly one department applies.',
                linked=linked))


def _reconcile_references(workbook, candidates=(), *, linked=False, correction=False, db=None, actor=None,
                          department_by_reference=None):
    records = [(number, *normalise(number, raw, linked=linked, allow_blank_department=db is not None))
               for number, raw in workbook]
    supported = [record for record in records if record[1]['disposition'] != 'OUTSTANDING']
    if db is not None:
        _resolve_import_departments(db, actor, supported, linked=linked, department_by_reference=department_by_reference)
    source = dict(workbook)
    index = _correction_index(candidates, linked=linked)
    _, by_identity, _ = index
    matched = set()
    missing = []
    # Give explicitly entered references priority over inferences from blank cells.
    for number, values, findings in sorted(supported, key=lambda record: not record[1]['legacy_reference']):
        reference = values['legacy_reference']
        if isinstance(source[number].get('legacy_reference'), bool) or (reference and not _usable_reference(reference)):
            continue
        previous = _match_correction(index, number, values, matched, linked=linked) if correction else None
        if previous:
            row, profile = previous
            matched.add(row['id'])
            saved = profile.get('legacy_reference') or ''
            if _preserve_reference(profile):
                values['legacy_reference'] = saved
                if profile.get('legacy_reference_generated'):
                    values['legacy_reference_generated'] = True
            if (not linked and row.get('proof_document_id') and values['disposition'] == 'COMPLETED'
                    and not any(_text(source[number].get(key)) for key in PROOF_FIELDS)
                    and _history_identity(values, linked=False) == _history_identity(profile, linked=False)):
                values.update(proof_document_id=row['proof_document_id'], file_hash=profile['file_hash'],
                              obligation_id=profile['obligation_id'])
                findings[:] = [issue for issue in findings if issue['field'] not in PROOF_LABELS]
        elif correction and (not linked or _history_identity(values, linked=True) in by_identity):
            values['unmatched_correction'] = True
            findings.append(finding(number, 'legacy_reference',
                'Copy the legacy reference from the original import preview to identify the row being corrected.',
                linked=linked))
            continue
        if not values['legacy_reference']:
            missing.append((number, values, findings, bool(previous)))

    unresolved = {_profile(row).get('import_reference') for row in candidates if row['id'] not in matched}
    for number, values, findings, replaced in missing:
        if linked and not replaced and values['import_reference'] in unresolved:
            values['unmatched_correction'] = True
            findings.append(finding(number, 'legacy_reference',
                'Copy the legacy reference from the earlier import preview to identify the row being corrected.', linked=True))
        else:
            values.update(legacy_reference=f'HIST-{new_id().upper()}', legacy_reference_generated=True)
    return records, matched


def _unlinked_history_rows(db, ancestor_id):
    rows = []
    visited_batches = set()
    visited_uploads = set()
    while ancestor_id and ancestor_id not in visited_uploads:
        visited_uploads.add(ancestor_id)
        parent = repository.one(db, m.migration_batch, ancestor_id)
        notes = _notes(parent)
        batch_id = notes.get('historical_batch_id')
        if batch_id and batch_id not in visited_batches:
            visited_batches.add(batch_id)
            _batch(db, batch_id, lock=True)
            for row in _batch_rows(db, batch_id):
                if row['target_entity_id'] or row['validation_status'] not in (AWAITING_OBLIGATION, CORRECTION):
                    continue
                profile = _profile(row)
                if not profile.get('obligation_id') and not profile.get('unmatched_correction'):
                    rows.append(row)
        ancestor_id = notes.get('replaces_batch_id')
    return rows


def _mark_history_replaced(db, candidates, matched, replacement_batch_id):
    # Keep the original source rows and bytes. Only their reconciliation state changes.
    by_batch = defaultdict(list)
    for row in candidates:
        if row['id'] in matched:
            by_batch[row['batch_id']].append(row['id'])
    for batch_id, row_ids in by_batch.items():
        db.execute(m.migration_row.update().where(m.migration_row.c.id.in_(row_ids)).values(validation_status=REPLACED))
        _rollup(db, batch_id, {**_notes(_batch(db, batch_id)), 'corrected_by_batch_id': replacement_batch_id})


def stage_linked(db, actor, parent_id, filename, digest, system, historical_rows, groups, *, replaces_batch_id=None,
                 department_by_reference=None):
    if not historical_rows:
        return None
    require(actor, 'AUTHOR')
    candidates = _unlinked_history_rows(db, replaces_batch_id) if replaces_batch_id else []
    records, matched = _reconcile_references(historical_rows, candidates, linked=True, correction=bool(replaces_batch_id),
        db=db, actor=actor, department_by_reference=department_by_reference)
    supported = [record for record in records if record[1]['disposition'] != 'OUTSTANDING']
    for number, values, findings in supported:
        if values['import_reference'] not in groups:
            findings.append(finding(number, 'import_reference',
                'Use the import reference of an Obligations row in this workbook.', linked=True))
        if not findings:
            findings.extend(_map_department_and_proof(db, actor, number, values, linked=True))

    references = Counter(values['legacy_reference'].casefold() for _, values, _ in supported if values['legacy_reference'])
    conflicts = _duplicate_periods((number, {**values, 'obligation_id': values['import_reference']}, findings)
                                   for number, values, findings in supported)
    for number, values, findings in supported:
        if references[values['legacy_reference'].casefold()] > 1:
            findings.append(finding(number, 'legacy_reference', 'Use a unique legacy reference for each historical row.', linked=True))
        if number in conflicts:
            findings.append(finding(number, 'period_from',
                'Two rows in this workbook cover the same department and period. Resolve the overlap.', linked=True))

    batch_id = new_id()
    errors = sum(bool(findings) for _, _, findings in records)
    notes = {'kind': 'historical_compliance_import', 'source_system': system, 'obligation_import_batch_id': parent_id,
             'completed_only': True}
    db.execute(m.migration_batch.insert().values(id=batch_id, code=f'HIST-IMPORT-{batch_id}', source_file=filename,
        file_hash=digest, uploaded_by=actor.id, uploaded_at=now(), source_count=len(records), rejected_count=errors,
        record_status='HIST_WAITING' if errors < len(records) else 'HIST_REVIEWED', reconciliation_notes=json.dumps(notes)))
    sources = dict(historical_rows)
    for number, values, findings in records:
        db.execute(m.migration_row.insert().values(id=new_id(), batch_id=batch_id, sheet_name=SHEET, row_number=number,
            source_system=f'HIST-STAGED:{batch_id}', legacy_id=str(number), source_payload=json.dumps(sources[number], default=str),
            validation_status=CORRECTION if findings else AWAITING_OBLIGATION,
            validation_errors=json.dumps({**values, 'findings': findings}, default=str)))
    _mark_history_replaced(db, candidates, matched, batch_id)
    audit(db, actor, 'historical_compliance_import', batch_id, 'STAGED',
          new={'source_rows': len(records), 'correction_rows': errors, 'obligation_import_batch_id': parent_id})
    return batch_id


def link_drafts(db, batch_id, targets):
    if not targets:
        return
    _batch(db, batch_id, lock=True)
    for row in _batch_rows(db, batch_id):
        if row['target_entity_id'] or row['validation_status'] not in (AWAITING_OBLIGATION, CORRECTION):
            continue
        profile = _profile(row)
        if profile.get('obligation_id'):
            continue
        obligation_id = targets.get(profile['import_reference'])
        if obligation_id:
            # Keep the immutable import target available for the verified historical record.
            _save_row(db, row['id'], row['validation_status'], {**profile, 'obligation_id': obligation_id})


def stage(db, actor, filename, content, source_system, storage, replaces_batch_id=None):
    require(actor, 'AUTHOR')
    system = source_system.strip()
    if not system or len(system) > 100 or len(system.casefold()) > 100:
        raise HTTPException(422, 'Enter the source system name using 1 to 100 characters.')
    workbook = parse(filename, content)
    filename = readable_filename(filename)
    digest = hashlib.sha256(content).hexdigest()
    table = m.migration_batch
    same_file = db.execute(sa.select(table).where(table.c.record_status.startswith('HIST_', autoescape=True),
                           table.c.file_hash == digest)).mappings()
    for prior in same_file:
        if (_notes(prior).get('source_system', '').casefold() == system.casefold()
                and _notes(prior).get('replaces_batch_id') == replaces_batch_id):
            raise HTTPException(409, 'This workbook has already been uploaded. Open its existing preview.')
    correctable = _corrected_sources(db, actor, replaces_batch_id, system)
    prepared, corrected = _reconcile_references(workbook, correctable, correction=bool(replaces_batch_id), db=db, actor=actor)
    records = []
    sources = dict(workbook)
    for number, values, findings in prepared:
        if not findings:
            values, findings = _mapped(db, actor, number, values, system)
        if not findings and (document_id := values.get('proof_document_id')):
            try:
                document = _attached_document(db, document_id, values['org_unit_id'])
                _checked_document_path(document, storage, values['file_hash'])
            except HTTPException as error:
                if error.status_code not in {404, 409}:
                    raise
                findings.append(finding(number, None, str(error.detail),
                                        action='Use Replace historical proof to upload a readable PDF.'))
        records.append((number, values, findings))

    supported = [record for record in records if record[1]['disposition'] != 'OUTSTANDING']
    references = Counter(value['legacy_reference'].casefold() for _, value, _ in supported if value['legacy_reference'])
    conflicting_periods = _duplicate_periods(supported)
    for number, values, findings in supported:
        key = values['legacy_reference'].casefold()
        if references[key] > 1:
            findings.append(finding(number, 'legacy_reference', 'Use one row for this legacy reference.'))
        if number in conflicting_periods:
            findings.append(finding(number, 'period_from', 'Two rows in this workbook cover the same department and period. Resolve the overlap.'))

    batch_id = new_id()
    errors = sum(bool(findings) for _, _, findings in records)
    notes = {'kind': 'historical_compliance_import', 'source_system': system, 'replaces_batch_id': replaces_batch_id,
             'completed_only': True}
    db.execute(table.insert().values(id=batch_id, code=f'HIST-IMPORT-{batch_id}', source_file=filename,
        file_hash=digest, uploaded_by=actor.id, uploaded_at=now(), source_count=len(records),
        pending_count=len(records)-errors, rejected_count=errors,
        record_status='HIST_STAGED' if errors < len(records) else 'HIST_REVIEWED',
        reconciliation_notes=json.dumps(notes)))
    source_rows = m.migration_row
    for number, values, findings in records:
        db.execute(source_rows.insert().values(id=new_id(), batch_id=batch_id, sheet_name=SHEET, row_number=number,
            source_system=f'HIST-STAGED:{batch_id}', legacy_id=str(number), source_payload=json.dumps(sources[number], default=str),
            proof_document_id=values.get('proof_document_id'),
            validation_status=CORRECTION if findings else ELIGIBLE,
            validation_errors=json.dumps({**values, 'findings': findings}, default=str)))
    preserve_bytes(db, storage, batch_id, filename, content, staging=True)
    _mark_history_replaced(db, correctable, corrected, batch_id)
    audit(db, actor, 'historical_compliance_import', batch_id, 'STAGED',
          new={'source_rows': len(records), 'correction_rows': errors, 'file_hash': digest,
               'replaces_batch_id': replaces_batch_id})
    return {'id': batch_id}


def _save_row(db, row_id, status, result, **changes):
    rows = m.migration_row
    db.execute(rows.update().where(rows.c.id == row_id).values(
        validation_status=status, validation_errors=json.dumps(result, default=str), **changes))


def _require_source_access(db, actor, obligation_id):
    obligations.read(db, actor, obligation_id)
    obligations.require_citations(db, actor, obligation_id)


def approved_template_obligation(db, actor, identifier):
    obligation = obligations.read(db, actor, identifier)
    if obligation['approval_status'] != 'APPROVED':
        raise HTTPException(404, 'Choose an approved obligation revision you can open.')
    obligations.require_citations(db, actor, identifier)
    return obligation


def template_department_ids(db, identifier):
    assessment = m.obligation_applicability.c
    return set(db.scalars(sa.select(assessment.org_unit_id).where(
        assessment.obligation_id == identifier, assessment.approval_status == 'APPROVED',
        assessment.applicability_status.in_(APPROVED_SCOPE)).distinct()))


def template_options(db, actor, query):
    require(actor, 'AUTHOR', 'REVIEWER')
    obligation = m.compliance_obligation.c
    fields = (obligation.id, obligation.code, obligation.title, obligation.version_number)
    options = sa.select(*fields).where(obligation.approval_status == 'APPROVED')
    if query := query.strip().upper():
        options = options.where(sa.or_(sa.func.upper(obligation.code).contains(query, autoescape=True),
                                      sa.func.upper(obligation.title).contains(query, autoescape=True)))
    result = []
    for row in db.execute(options.order_by(obligation.code, obligation.version_number.desc())).mappings():
        try:
            _require_source_access(db, actor, row['id'])
        except HTTPException as error:
            if error.status_code not in {403, 404}:
                raise
            continue
        result.append(dict(row))
        if len(result) == 50:
            break
    return {'items': result}


def _attached_document(db, document_id, unit_id):
    document = repository.one(db, m.document, document_id)
    if (document['owner_unit_id'] != unit_id or document['storage_uri'] != 'portal://' + document_id
            or document['content_type'] != 'application/pdf'
            or not re.fullmatch(r'[0-9a-f]{64}', document['file_hash'] or '')):
        raise HTTPException(409, 'The uploaded historical proof no longer matches this row.')
    return document


def _checked_document_path(document, storage, expected_hash):
    path = stored_path(storage, document['id'], document['file_name'])
    if not path.is_file():
        raise HTTPException(404, 'The uploaded historical proof is unavailable.')
    with path.open('rb') as content:
        valid = hashlib.file_digest(content, 'sha256').hexdigest() == expected_hash == document['file_hash']
    if not valid:
        raise HTTPException(409, 'The uploaded historical proof failed its SHA-256 integrity check.')
    return path


def _review_values(db, actor, row, system, *, storage=None, allow_legacy_outstanding=False, attaching_pdf=False):
    profile = _profile(row)
    raw = json.loads(row['source_payload'])
    document_id = row.get('proof_document_id')
    linked = 'import_reference' in raw
    number = row['row_number']
    if profile.get('org_unit_id') and profile.get('department_code'):
        raw['department_code'] = profile['department_code']
    values, findings = normalise(number, raw, linked=linked,
        allow_legacy_outstanding=allow_legacy_outstanding and profile.get('disposition') == 'OUTSTANDING',
        uploaded_pdf=attaching_pdf or bool(document_id))
    if document_id and not attaching_pdf:
        values.update(proof_document_id=document_id, file_hash=profile.get('file_hash'),
                      obligation_id=profile['obligation_id'])
    if profile.get('org_unit_id'):
        values.update(org_unit_id=profile['org_unit_id'], department_name=profile.get('department_name'))
    if profile.get('legacy_reference'):
        values['legacy_reference'] = profile['legacy_reference']
        if profile.get('legacy_reference_generated'):
            values['legacy_reference_generated'] = True
    if not values['legacy_reference']:
        findings.append(finding(number, 'legacy_reference', 'Upload a correction to assign a legacy reference before review.', linked=linked))
    if linked:
        obligation = _find(db, m.compliance_obligation, m.compliance_obligation.c.id == profile.get('obligation_id'))
        if not obligation or obligation['approval_status'] != 'APPROVED':
            return profile, [finding(number, 'import_reference', 'The linked obligation must be approved before proof review.', linked=True)]
        values.update(obligation_code=obligation['code'], obligation_version=obligation['version_number'])
    if not findings:
        values, findings = _mapped(db, actor, number, values, system, storage=storage, linked=linked)
    if not findings and document_id and not attaching_pdf:
        try:
            document = _attached_document(db, document_id, values['org_unit_id'])
            if storage is not None:
                if document['uploaded_by'] in actor.parties:
                    raise HTTPException(403, 'An independent Compliance Reviewer must verify the uploaded PDF.')
                _checked_document_path(document, storage, profile.get('file_hash'))
            values['file_hash'] = document['file_hash']
        except HTTPException as error:
            if error.status_code not in {404, 409}:
                raise
            findings.append(finding(number, None, str(error.detail), linked=linked,
                                    action='Use Replace historical proof to upload a readable PDF.'))
    return values, findings


def _same_proof_scope(values, profile):
    return all(values.get(key) == profile.get(key) for key in
               ('obligation_id', 'org_unit_id', 'evidence_id', 'proof_document_id', 'file_hash'))


def _review_rows(db, actor, batch):
    """Resolve the exact linked revision at read time, leaving obligation approval independent of the import."""
    rows = _batch_rows(db, batch['id'])
    notes = _notes(batch)
    if not notes.get('obligation_import_batch_id'):
        return rows
    system = notes['source_system']
    resolved = []
    for row in rows:
        profile = _profile(row)
        obligation_id = profile.get('obligation_id') if not row['target_entity_id'] else None
        status = row['validation_status']
        if not obligation_id:
            resolved.append(row)
            continue
        obligation = _find(db, m.compliance_obligation, m.compliance_obligation.c.id == obligation_id)
        if obligation:
            profile.update(obligation_title=obligation['title'], obligation_code=obligation['code'],
                           obligation_version=obligation['version_number'])
        if status == AWAITING_OBLIGATION:
            if not obligation or obligation['approval_status'] in {'REJECTED', 'WITHDRAWN'}:
                status = CORRECTION
                profile['findings'] = [finding(row['row_number'], 'import_reference',
                    'The linked Draft is unavailable, rejected or withdrawn. Upload a historical correction with the approved obligation revision.', linked=True)]
            elif obligation['approval_status'] == 'APPROVED':
                scoped_row = {**row, 'validation_errors': json.dumps(profile)}
                # Only rows staged before completed-only imports can still record outstanding work.
                values, findings = _review_values(db, actor, scoped_row, system,
                    allow_legacy_outstanding=not notes.get('completed_only'))
                if not findings and not _same_proof_scope(values, profile):
                    findings = [finding(row['row_number'], None,
                        'The department, obligation revision or proof changed after upload. Re-upload this row for review.', linked=True)]
                status = CORRECTION if findings else ELIGIBLE
                profile = {**profile, **values, 'findings': findings}
        resolved.append({**row, 'validation_status': status, 'validation_errors': json.dumps(profile, default=str)})

    conflicts = _duplicate_periods((row['row_number'], _profile(row), []) for row in resolved
                                   if row['validation_status'] == ELIGIBLE)
    for row in resolved:
        if row['row_number'] in conflicts:
            row['validation_status'] = CORRECTION
            row['validation_errors'] = json.dumps({**_profile(row), 'findings': [finding(row['row_number'], 'period_from',
                'These workbook rows conflict for the approved obligation and department. Resolve the overlap.', linked=True)]})
    return resolved


def _proof_upload_candidate(row, profile):
    if (row['validation_status'] not in CORRECTABLE or row['target_entity_id']
            or profile.get('disposition') != 'COMPLETED'):
        return False
    if row.get('proof_document_id'):
        return True
    raw = json.loads(row['source_payload'])
    return (not any(_text(raw.get(key)) for key in PROOF_FIELDS)
            and all(issue['field'] in PROOF_LABELS for issue in profile.get('findings', [])))


def _proof_upload_obligation(db, actor, row, profile):
    if not _proof_upload_candidate(row, profile):
        return None
    if profile.get('import_reference'):
        obligation = _find(db, m.compliance_obligation,
                           m.compliance_obligation.c.id == profile.get('obligation_id'))
        return obligation if obligation and obligation['approval_status'] == 'APPROVED' else None
    try:
        return _approved_obligation(db, actor, profile['obligation_code'], profile['obligation_version'])
    except HTTPException as error:
        if error.status_code not in {403, 404}:
            raise
        return None


def _proof_row(db, batch_id, row_id):
    row = _find(db, m.migration_row, sa.and_(m.migration_row.c.id == row_id, m.migration_row.c.batch_id == batch_id))
    if not row or row['sheet_name'] != SHEET:
        raise HTTPException(404, 'Historical compliance row not found.')
    return row


def upload_proof(db, actor, batch_id, row_id, filename, content, storage):
    require(actor, 'AUTHOR')
    batch = _batch(db, batch_id, lock=True)
    if batch['uploaded_by'] != actor.id:
        raise HTTPException(403, 'Ask the original uploading Author to attach the historical proof.')
    row = _proof_row(db, batch_id, row_id)
    profile = _profile(row)
    if not _proof_upload_candidate(row, profile):
        raise HTTPException(409, 'Attach a PDF to a completed row with blank Excel proof fields. Compliance must return a pending PDF before it can be replaced.')
    if profile.get('obligation_id'):
        _require_source_access(db, actor, profile['obligation_id'])
    notes = _notes(batch)
    values, findings = _review_values(db, actor, row, notes['source_system'], attaching_pdf=True)
    if findings:
        raise HTTPException(409, findings[0]['message'])
    _retained_workbook_path(batch, storage)

    ready = [(other['row_number'], _profile(other), []) for other in _review_rows(db, actor, batch)
             if other['id'] != row_id and other['validation_status'] == ELIGIBLE]
    ready.append((row['row_number'], {**values, 'period_from': values['period_from'].isoformat(),
                                    'period_to': values['period_to'].isoformat()}, []))
    if row['row_number'] in _duplicate_periods(ready):
        raise HTTPException(409, 'Resolve the overlap with another completed row for this department and period first.')

    if not filename.lower().endswith('.pdf'):
        raise HTTPException(422, 'Choose a PDF file for historical proof.')
    details = inspect_source(filename, content)
    classification = _find(db, m.confidentiality_class, sa.and_(m.confidentiality_class.c.code == 'INTERNAL',
                                                               m.confidentiality_class.c.active_flag == 1))
    if not classification:
        raise HTTPException(503, 'The Internal document classification is unavailable. Contact a portal administrator.')
    document_id = new_id()
    preserve_bytes(db, storage, document_id, details['file_name'], content)
    db.execute(m.document.insert().values(id=document_id, storage_uri='portal://' + document_id,
        owner_unit_id=values['org_unit_id'], confidentiality_class_id=classification['id'],
        uploaded_by=actor.id, uploaded_at=now(), **details))
    values.update(proof_document_id=document_id, file_hash=details['file_hash'], findings=[])
    _save_row(db, row_id, ELIGIBLE, values, proof_document_id=document_id)
    _rollup(db, batch_id, notes)
    audit(db, actor, 'historical_compliance_import', batch_id, 'PROOF_UPLOADED',
          old={'document_id': row.get('proof_document_id')},
          new={'migration_row_id': row_id, 'document_id': document_id, 'sha256': details['file_hash'],
               'obligation_id': values['obligation_id'], 'org_unit_id': values['org_unit_id']})
    return {'id': document_id, 'file_hash': details['file_hash']}


def review(db, actor, identifier, payload, storage):
    require(actor, 'REVIEWER')
    batch = _batch(db, identifier, lock=True)
    if batch['uploaded_by'] in actor.parties:
        raise HTTPException(403, 'An independent Compliance Reviewer must verify this workbook.')
    if len(payload.reason.strip()) < 10:
        raise HTTPException(422, 'Record the reason for this decision using at least 10 characters.')
    selected = set(payload.row_ids)
    if not selected or len(selected) != len(payload.row_ids):
        raise HTTPException(422, 'Select one or more distinct rows to decide.')
    rows = [row for row in _review_rows(db, actor, batch) if row['id'] in selected]
    if len(rows) != len(selected) or any(row['validation_status'] != ELIGIBLE for row in rows):
        raise HTTPException(409, 'Some rows are no longer ready for review. Refresh and select the pending rows.')
    if getattr(payload, 'proof_documents', {}) != {row['id']: row['proof_document_id'] for row in rows
                                                   if row.get('proof_document_id')}:
        raise HTTPException(409, 'The historical proof changed. Refresh the preview and open the current PDF before deciding.')
    profiles = [_profile(row) for row in rows]
    for obligation_id in {profile['obligation_id'] for profile in profiles}:
        _require_source_access(db, actor, obligation_id)

    notes = _notes(batch)
    system = notes['source_system']
    counts = {'verified_count': 0, 'outstanding_count': 0, 'returned_count': 0, 'correction_count': 0}
    stamp = now()
    if payload.decision == 'VERIFY':
        _retained_workbook_path(batch, storage)
        targets = {((profile['obligation_code'].casefold()), profile['obligation_version'], profile['obligation_id'])
                   for profile in profiles}
        # Delivery takes this same root lock. A saved assignment or a verified
        # result wins, and the competing writer rechecks its proposed period.
        for _, _, obligation_id in sorted(targets):
            obligations.record(db, obligation_id, lock=True)

    for row in rows:
        profile = _profile(row)
        decision = {'review_reason': payload.reason, 'reviewed_at': stamp.isoformat(), 'reviewed_by': actor.id}
        if payload.decision == 'RETURN':
            _save_row(db, row['id'], RETURNED, {**profile, **decision})
            audit(db, actor, 'historical_compliance_import', identifier, 'RETURNED',
                  new={'migration_row_id': row['id']}, reason=payload.reason)
            counts['returned_count'] += 1
            continue

        values, findings = _review_values(db, actor, row, system, storage=storage,
            allow_legacy_outstanding=not notes.get('completed_only'))
        if not findings and not _same_proof_scope(values, profile):
            findings = [finding(row['row_number'], None, 'The department, obligation revision or proof changed after upload. Re-upload this row for review.')]
        if findings:
            _save_row(db, row['id'], CORRECTION, {**values, 'findings': findings, **decision})
            counts['correction_count'] += 1
            continue

        target = new_id()
        disposition = 'VERIFIED' if values['disposition'] == 'COMPLETED' else 'OUTSTANDING'
        try:
            with db.begin_nested():
                db.execute(m.historical_compliance.insert().values(
                    id=target, migration_row_id=row['id'], source_system=system.casefold(),
                    legacy_reference=values['legacy_reference'].casefold(),
                    obligation_id=values['obligation_id'], org_unit_id=values['org_unit_id'],
                    period_from=values['period_from'], period_to=values['period_to'], disposition=disposition,
                    completed_on=values['completed_on'],
                    original_result=values['original_result'], original_signoff=values['original_signoff'] or None,
                    evidence_id=values.get('evidence_id'), proof_document_id=values.get('proof_document_id'),
                    repository_uri=values['repository_uri'] or None,
                    file_hash=values['file_hash'] or None, verified_by=actor.id, verified_at=stamp, review_reason=payload.reason))
                _save_row(db, row['id'], disposition, {**values, 'findings': [], **decision},
                          target_entity_type='historical_compliance', target_entity_id=target, loaded_at=stamp)
                audit(db, actor, 'historical_compliance', target, disposition,
                      new={key: values[key] for key in ('obligation_id', 'org_unit_id', 'period_from', 'period_to', 'legacy_reference')},
                      reason=payload.reason)
        except IntegrityError as exc:
            # Only a competing duplicate can be represented as a row correction.
            db_error = exc.orig.args[0] if exc.orig and exc.orig.args else None
            if getattr(db_error, 'code', None) != 1 and 'ORA-00001' not in str(db_error) and 'UNIQUE constraint' not in str(db_error):
                raise
            issue = finding(row['row_number'], 'legacy_reference',
                            'Another import already recorded this legacy reference or reporting period.',
                            linked='import_reference' in values)
            _save_row(db, row['id'], CORRECTION, {**values, 'findings': [issue], **decision})
            counts['correction_count'] += 1
        else:
            counts['verified_count' if disposition == 'VERIFIED' else 'outstanding_count'] += 1

    notes.update(last_reviewed_by=actor.id, last_reviewed_at=stamp.isoformat())
    _rollup(db, identifier, notes)
    audit(db, actor, 'historical_compliance_import', identifier, 'REVIEWED', new=counts, reason=payload.reason)
    return {'id': identifier, **counts}


def _read_proof(db, actor, evidence_id, repository_uri):
    if evidence_id:
        try:
            evidence = delivery.evidence_read(db, actor, evidence_id)
        except HTTPException as exc:
            if exc.status_code not in {403, 404}:
                raise
            return {'evidence_id': None, 'evidence_code': None, 'evidence_downloadable': False, 'repository_uri': None}
        uri = evidence['repository_uri']
        return {'evidence_id': evidence['id'], 'evidence_code': evidence['code'],
                'evidence_downloadable': bool(evidence['document_id']),
                'repository_uri': uri if safe_repository_uri(uri) else None}
    return {'evidence_id': None, 'evidence_code': None, 'evidence_downloadable': False,
            'repository_uri': repository_uri if safe_repository_uri(repository_uri) else None}


def _attached_proof(db, batch_id, row_id, document_id, unit_id):
    if not document_id:
        return None
    try:
        document = _attached_document(db, document_id, unit_id)
    except HTTPException as error:
        if error.status_code not in {404, 409}:
            raise
        return None
    uploader = repository.one(db, m.user, document['uploaded_by'])
    return {'id': document_id, 'file_name': document['file_name'], 'uploaded_at': document['uploaded_at'],
            'uploaded_by_name': uploader['full_name'],
            'download_path': f'/api/historical-compliance/imports/{batch_id}/rows/{row_id}/proof'}


def download_proof(db, actor, batch_id, row_id, storage):
    _batch(db, batch_id)
    row = _proof_row(db, batch_id, row_id)
    document_id = row.get('proof_document_id')
    if not document_id:
        raise HTTPException(404, 'There is no PDF attached to this historical row.')
    if row['target_entity_type'] == 'historical_compliance' and row['target_entity_id']:
        historical = repository.one(db, m.historical_compliance, row['target_entity_id'])
        _read_history_scope(db, actor, historical)
        if document_id != historical['proof_document_id']:
            raise HTTPException(409, 'The uploaded historical proof no longer matches the retained decision.')
        unit_id, fingerprint = historical['org_unit_id'], historical['file_hash']
    else:
        require(actor, 'AUTHOR', 'REVIEWER')
        profile = _profile(row)
        if not profile.get('obligation_id'):
            raise HTTPException(404, 'The attached proof is unavailable for this obligation revision.')
        _require_source_access(db, actor, profile['obligation_id'])
        unit_id, fingerprint = profile['org_unit_id'], profile['file_hash']
    document = _attached_document(db, document_id, unit_id)
    path = _checked_document_path(document, storage, fingerprint)
    audit(db, actor, 'historical_compliance_import', batch_id, 'PROOF_DOWNLOADED',
          new={'migration_row_id': row_id, 'document_id': document_id})
    return path, document['file_name']


def _work_context(db, actor, historical, original):
    result = {
        'assignment_obligation_id': None,
        'obligation_id': original['id'],
        'org_unit_id': historical['org_unit_id'],
        'period_from': historical['period_from'],
        'period_to': historical['period_to'],
        'work_id': None, 'work_code': None, 'work_status': None,
        'can_assign': False, 'assignment_blocker': None,
    }
    if historical['disposition'] != 'OUTSTANDING':
        result['assignment_blocker'] = 'This requirement already has verified historical compliance.'
        return result
    unit = historical['org_unit_id']
    start, end = historical['period_from'], historical['period_to']
    current_work = coverage.existing_work(db, original, unit, start, end)
    if current_work:
        work = current_work[0]
        try:
            delivery.read(db, actor, work['id'])
        except HTTPException as exc:
            if exc.status_code not in {403, 404}:
                raise
        else:
            result.update(work_id=work['id'], work_code=work['code'], work_status=work['record_status'])
        result['assignment_blocker'] = 'An existing assignment already covers this reporting period.'
        return result

    obligation = m.compliance_obligation
    day = today()
    candidates = coverage.compatible_obligation_ids(db, original)
    current = db.execute(sa.select(obligation).where(
        obligation.c.id.in_(candidates), obligation.c.record_status == 'ACTIVE',
        obligation.c.effective_from <= day, sa.or_(obligation.c.effective_to.is_(None),
                                                 obligation.c.effective_to > day))
        .order_by(obligation.c.version_number.desc()).limit(1)).mappings().first()
    if not current:
        result['assignment_blocker'] = 'This requirement needs a compatible active obligation before work can be assigned.'
        return result

    result.update(obligation_id=current['id'], assignment_obligation_id=current['id'])
    if not delivery.can_assign(actor, current, unit):
        result['assignment_blocker'] = 'Ask an Author or Business Owner authorised to assign work for this department.'
        return result
    try:
        obligations.require_visible(db, actor, current)
        obligations.require_citations(db, actor, current['id'])
        delivery.current_obligation(db, actor, current, unit)
        coverage.require_uncovered(db, current, unit, start, end, historical_record_id=historical['id'])
    except HTTPException as exc:
        if exc.status_code not in {403, 404, 409, 422}:
            raise
        result['assignment_blocker'] = str(exc.detail)
        return result
    result['can_assign'] = True
    return result


def _read_history_scope(db, actor, historical):
    obligation = obligations.read(db, actor, historical['obligation_id'])
    obligations.require_citations(db, actor, obligation['id'])
    if not (actor.covers(obligation['regulatory_owner_unit_id'], REGULATORY_ROLES)
            or actor.covers(historical['org_unit_id'], READ_ROLES)):
        raise HTTPException(404, 'Historical compliance record not found in your authorised area.')
    return obligation


def assignment_context(db, actor, identifier):
    historical = repository.one(db, m.historical_compliance, identifier)
    obligation = _read_history_scope(db, actor, historical)
    return _work_context(db, actor, historical, obligation)


def _published_record(db, actor, historical, original, source, batch):
    profile = _profile(source)
    unit = repository.one(db, m.organisational_unit, historical['org_unit_id'])
    who = repository.one(db, m.user, historical['verified_by'])
    proof = _read_proof(db, actor, historical['evidence_id'], historical['repository_uri'])
    proof['attached_proof'] = _attached_proof(db, batch['id'], source['id'], historical.get('proof_document_id'),
                                              historical['org_unit_id'])
    work = _work_context(db, actor, historical, original)
    return {**historical, **proof, **work, 'obligation_id': original['id'],
            'file_hash': historical['file_hash'] if not historical['evidence_id'] or proof['evidence_id'] else None,
            'assignment_obligation_id': work['assignment_obligation_id'],
            'legacy_reference': profile.get('legacy_reference', historical['legacy_reference']),
            'source_system': _notes(batch).get('source_system'),
            'obligation_code': original['code'], 'obligation_title': original['title'],
            'obligation_version': original['version_number'],
            'department_code': unit['code'], 'department_name': unit['name'],
            'reviewer_name': who['full_name'], 'verified_by_name': who['full_name']}


def history_detail(db, actor, identifier):
    obligation = obligations.read(db, actor, identifier)
    retained = coverage.history_rows(db, obligation)
    items = []
    for row in retained:
        try:
            original = _read_history_scope(db, actor, row)
        except HTTPException as exc:
            if exc.status_code not in {403, 404}:
                raise
            continue
        source = repository.one(db, m.migration_row, row['migration_row_id'])
        batch = _batch(db, source['batch_id'])
        items.append(_published_record(db, actor, row, original, source, batch))
    return {'items': items}


def _row_view(db, actor, row, *, can_attach=False):
    profile = _profile(row)
    # The row may contain malformed or credential-bearing links. Retain the
    # workbook unchanged but do not expose them as actionable URLs in the preview.
    historical_id = row['target_entity_id'] if row['target_entity_type'] == 'historical_compliance' else None
    details = {
        'id': row['id'], 'row_number': row['row_number'], 'validation_status': row['validation_status'],
        'target_id': historical_id, 'review_available': True,
    }
    try:
        if profile.get('obligation_id'):
            _require_source_access(db, actor, profile['obligation_id'])
        if historical_id:
            historical = repository.one(db, m.historical_compliance, historical_id)
            original = _read_history_scope(db, actor, historical)
            details.update(_work_context(db, actor, historical, original), obligation_id=original['id'])
    except HTTPException as exc:
        if exc.status_code not in {403, 404}:
            raise
        issue = finding(row['row_number'], None, 'Ask a Compliance Reviewer with access to the cited source to view or verify this row.')
        return {**details, 'review_available': False, 'target_id': None, 'findings': [issue]}
    proof = _read_proof(db, actor, profile.get('evidence_id'), profile.get('repository_uri'))
    document_id = row.get('proof_document_id') if profile.get('obligation_id') else None
    proof['attached_proof'] = _attached_proof(db, row['batch_id'], row['id'], document_id, profile.get('org_unit_id'))
    upload_obligation = _proof_upload_obligation(db, actor, row, profile) if can_attach else None
    details['can_upload_proof'] = upload_obligation is not None
    if upload_obligation:
        details.update(obligation_id=upload_obligation['id'], obligation_title=upload_obligation['title'],
                       obligation_code=upload_obligation['code'], obligation_version=upload_obligation['version_number'])
    if profile.get('evidence_code') and not profile.get('evidence_id'):
        proof['evidence_code'] = profile['evidence_code']
    if profile.get('evidence_id') and not proof['evidence_id']:
        proof['file_hash'] = None
    return {**profile, **details, **proof}


def preview(db, actor, identifier):
    require(actor, 'AUTHOR', 'REVIEWER')
    batch = _batch(db, identifier)
    can_attach = batch['uploaded_by'] == actor.id and has_global_role(actor, 'AUTHOR')
    rows = [_row_view(db, actor, row, can_attach=can_attach) for row in _review_rows(db, actor, batch)]
    return {
        'batch': _batch_view(batch),
        'rows': rows,
        'permissions': {
            'can_review': batch['uploaded_by'] not in actor.parties and has_global_role(actor, 'REVIEWER')
                          and any(row['validation_status'] == ELIGIBLE and row['review_available'] for row in rows),
            'can_upload_correction': batch['uploaded_by'] == actor.id and has_global_role(actor, 'AUTHOR')
                                     and any(row['validation_status'] in CORRECTABLE for row in rows),
        },
    }


def _retained_workbook_path(batch, storage):
    source_id = _notes(batch).get('obligation_import_batch_id') or batch['id']
    path = stored_path(storage, source_id, batch['source_file'], staging=True)
    if not path.is_file():
        raise HTTPException(404, 'The retained workbook is unavailable.')
    with path.open('rb') as source:
        digest = hashlib.file_digest(source, 'sha256').hexdigest()
    if digest != batch['file_hash']:
        raise HTTPException(409, 'The retained workbook no longer matches the upload. Contact Compliance.')
    return path


def require_workbook_source_access(db, actor, identifier):
    batch = _batch(db, identifier)
    obligation_ids = {_profile(row).get('obligation_id') for row in _batch_rows(db, identifier)}
    for obligation_id in obligation_ids - {None}:
        _require_source_access(db, actor, obligation_id)
    parent_id = _notes(batch).get('obligation_import_batch_id')
    if parent_id:
        rows = m.migration_row
        profiles = db.scalars(sa.select(rows.c.validation_errors).where(rows.c.batch_id == parent_id,
            rows.c.sheet_name == 'Obligations'))
        clause_ids = set()
        for source in profiles:
            requirement = json.loads(source or '{}').get('normalised') or {}
            if requirement.get('primary_clause_id'):
                clause_ids.add(requirement['primary_clause_id'])
                clause_ids.update(requirement.get('supporting_clause_ids') or [])
        for clause_id in clause_ids:
            obligations.source(db, actor, clause_id)
    return batch


def original_workbook(db, actor, identifier, storage):
    require(actor, 'AUTHOR', 'REVIEWER')
    batch = require_workbook_source_access(db, actor, identifier)
    path = _retained_workbook_path(batch, storage)
    audit(db, actor, 'historical_compliance_import', identifier, 'SOURCE_DOWNLOADED',
          new={'file_hash': batch['file_hash']})
    return path, batch['source_file']


def correction_workbook(db, actor, identifier, storage):
    require(actor, 'AUTHOR')
    batch = _batch(db, identifier)
    if batch['uploaded_by'] != actor.id:
        raise HTTPException(403, 'Ask the original uploading Author to download the workbook for correction.')
    require_workbook_source_access(db, actor, identifier)
    _retained_workbook_path(batch, storage)
    rows = [row for row in _review_rows(db, actor, batch) if row['validation_status'] in CORRECTABLE]
    if not rows:
        raise HTTPException(409, 'This upload has no historical rows that need correction.')
    book = _template_book(department_choices(db))
    sheet = book[SHEET]
    for row in rows:
        values = json.loads(row['source_payload'])
        profile = _profile(row)
        values['legacy_reference'] = profile.get('legacy_reference') or values.get('legacy_reference')
        values['department_code'] = profile.get('department_code') or values.get('department_code')
        if 'import_reference' in values:
            values.update(obligation_code=profile.get('obligation_code'), obligation_version=profile.get('obligation_version'))
        for column, key in enumerate(FIELDS, 1):
            value = values.get(key)
            cell = sheet.cell(row['row_number'], column, value)
            if isinstance(value, str):
                cell.data_type = 's'
    contents = BytesIO()
    book.save(contents)
    audit(db, actor, 'historical_compliance_import', identifier, 'CORRECTION_WORKBOOK_DOWNLOADED', new={'rows': len(rows)})
    return contents.getvalue()
