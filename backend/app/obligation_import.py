"""Retained Excel lineage, independent import review and Draft-only obligation loads."""
import hashlib,io,json,zipfile,re
from pathlib import Path
from collections import defaultdict,Counter
from urllib.parse import urlencode
import sqlalchemy as sa
from fastapi import HTTPException
from openpyxl import load_workbook
from openpyxl.utils import get_column_letter
from pydantic import ValidationError
from . import models as m,obligations as service,repository as repo,business_ids,import_hierarchy,upload_policy
from .obligation_schemas import ObligationInput
from .migration_service import require_migration
from .events import new_id,now,audit
from . import obligation_import_template as excel
from . import obligation_import_findings as diagnostics
from . import historical_compliance as historical
from .import_workbook import fill_reference_lists
from .import_choices import current_master, department_choices, resolve_department
from .config import ROOT
from .organisation_labels import units_with_labels
from .access import actor_for, can_read_instrument

SHEETS=excel.SHEETS
MAX_OBLIGATION_ROWS = 1000
MAX_SUPPORTING_CLAUSES = 100
MAX_EXCEL_CELL_TEXT = 32767
MAX_EXPANDED_WORKBOOK = 50 * upload_policy.MIB
DUPLICATE_REQUIREMENT = ('Duplicate requirement for the same primary clause. Use one obligation with multiple '
                         'department scopes, or a governed revision of the existing record.')
LOOKUPS={'primary_clause_id':m.regulatory_clause,'category_id':m.obligation_category,'frequency_id':m.frequency,
 'primary_domain_id':m.regulatory_domain,'regulatory_owner_unit_id':m.organisational_unit,'business_owner_unit_id':m.organisational_unit,
 'compliance_reviewer_user_id':m.user,'org_unit_id':m.organisational_unit,'user_id':m.user,'legal_entity_id':m.legal_entity,
 'product_id':m.product,'process_id':m.process,'channel_id':m.channel,'customer_segment_id':m.customer_segment,'geography_id':m.geography}


def require(actor,roles={'AUTHOR','REVIEWER'}):require_migration(actor,roles)


def clause_choice(row, *, exact=False):
    comparison = row['id'] if exact else row['code']
    # Reserve the workbook list separator for the boundary between citations.
    heading = (row['heading'] or row['instrument_title'] or 'Source clause')[:90].replace(';', '；')
    reference = (row.get('source_clause_reference') or 'Unnumbered').replace(';', '；')
    return (f"{reference} · {heading} · "
            f"edition {row['version_number']} [{comparison}]")


def template(db,actor,*,clause_rows=None,source_references=()):
    from .user_access import assignment_rows
    owner_roles=set(service.ROLE.values())
    owner_choices={grant['user_id'] for grant in assignment_rows(db) if grant['effective_flag']
                   and grant['role_code'] in owner_roles}
    choices={key:[] for key in excel.CHOICE_KEYS};references=list(source_references)
    domain_references, department_names = [], {}
    for key in choices:
        if key in excel.ENUMS:choices[key]=list(excel.ENUMS[key]);continue
        if key=='yes_no':choices[key]=['Yes','No'];continue
        table=LOOKUPS[key]
        if table is m.regulatory_clause:
            rows = repo.clause_listing(db, actor) if clause_rows is None else clause_rows
            for row in rows:
                if (row.get('heading_only_flag') or row.get('clause_status') == 'DELETED'
                        or row['approval_status'] != 'APPROVED' or row['version_approval_status'] != 'APPROVED'):
                    continue
                display=clause_choice(row, exact=clause_rows is not None)
                choices[key].append(display);references.append(['Primary / supporting clause',display,row['code'],row['instrument_title']])
        elif table is m.organisational_unit:
            for row in department_choices(db):
                display = row['choice_label']
                choices[key].append(display)
                references.append([excel.CHOICE_LABELS[key], display, row['code'], row['display_name']])
                department_names[row['id']] = display
        else:
            rows=[dict(row) for row in db.execute(sa.select(table)).mappings()
                  if current_master(row) and (table is not m.user or row['id'] in owner_choices)]
            names=Counter(str(row.get('display_name') or row.get('name') or '').casefold() for row in rows)
            for row in rows:
                code=row.get('username') or row.get('code');name=row.get('full_name') or row.get('display_name') or row.get('name') or code
                display=f'{name} ({code})' if table is m.user or names[str(name).casefold()]>1 else name
                reference = [excel.CHOICE_LABELS[key], display, code, name]
                choices[key].append(display);references.append(reference)
                if table is m.regulatory_domain:
                    domain_references.append((row['id'], reference))
        choices[key].sort(key=str.casefold)
    for domain_id, reference in domain_references:
        try:
            lead = service.default_lead(db, domain_id)['unit_id']
        except HTTPException as error:
            if error.status_code not in {404, 422}:
                raise
            lead = None
        department = department_names.get(lead)
        detail = f'Default lead regulatory department: {department}' if department else 'No default lead regulatory department configured'
        reference[3] = f'{reference[3]} · {detail}'
    validations={}
    for sheet,fields in SHEETS.items():
        columns={}
        for index,key in enumerate(fields):
            choice='org_unit_id' if key in {'regulatory_owner_unit_id','business_owner_unit_id'} else 'user_id' if key=='compliance_reviewer_user_id' else 'yes_no' if key.endswith('_flag') else key
            if choice in choices:columns[chr(65+index)]=choice
        validations[sheet]=columns
    if clause_rows is not None:
        choices = {key: [excel.workbook_text(value) for value in values] for key, values in choices.items()}
        references = [[excel.workbook_text(value) for value in row] for row in references]
    return fill_reference_lists((ROOT/'backend/templates/obligation-import-template.xlsx').read_bytes(),choices,validations,references)


def _approved_provision(clause):
    return sa.and_(clause.heading_only_flag == 0, clause.approval_status == 'APPROVED', clause.clause_status != 'DELETED')


def generation_editions(db, actor):
    require(actor, {'AUTHOR'})
    instruments = {row['id']: row for row in repo.listing(db, actor, {})}
    if not instruments:
        return []
    edition, clause = m.instrument_version.c, m.regulatory_clause.c
    visible_ids = list(instruments)
    scope = sa.or_(*(edition.instrument_id.in_(visible_ids[start:start + 900]) for start in range(0, len(visible_ids), 900)))
    has_provision = sa.select(clause.id).where(clause.instrument_version_id == edition.id, _approved_provision(clause)).exists()
    result = db.execute(sa.select(edition.id, edition.instrument_id, edition.version_number)
                        .where(scope, edition.approval_status == 'APPROVED', has_provision)
                        .order_by(edition.version_date.desc(), edition.id)).mappings()
    return sorted([
        {'id': row['id'], 'label': (f"{instruments[row['instrument_id']]['title']} · Edition "
                                   f"{row['version_number']} · {instruments[row['instrument_id']]['code']}")}
        for row in result
    ], key=lambda row: row['label'].casefold())


def _provision_ancestor_label(row):
    heading = row['heading']
    reference = row['source_clause_reference']
    if row['heading_only_flag']:
        return heading or reference or 'Document heading'
    reference = reference or row['code']
    return f'{reference} · {heading}' if heading and heading != reference else reference


def _edition_provisions(db, actor, edition_id):
    require(actor, {'AUTHOR'})
    version, instrument = repo.read_version(db, actor, edition_id)
    if version['approval_status'] != 'APPROVED':
        raise HTTPException(422, 'Choose an approved source edition.')
    table = m.regulatory_clause
    records = {row['id']: dict(row) for row in db.execute(sa.select(table)
               .where(table.c.instrument_version_id == version['id'])).mappings()}

    def ancestors(row):
        path = [row]
        seen = {row['id']}
        while parent := records.get(path[-1]['parent_clause_id']):
            if parent['id'] in seen:
                return [row]
            path.append(parent)
            seen.add(parent['id'])
        return list(reversed(path))

    choices = []
    for row in records.values():
        if row['heading_only_flag'] or row['approval_status'] != 'APPROVED' or row['clause_status'] == 'DELETED':
            continue
        path = ancestors(row)
        visible_parents = [parent for parent in path[:-1]
                           if parent['approval_status'] == 'APPROVED' and parent['clause_status'] != 'DELETED']
        choices.append({
            **row,
            'chapter': (visible_parents[0]['heading']
                        if visible_parents and import_hierarchy.chapter_heading(visible_parents[0]) else None),
            'ancestors': [{'id': parent['id'], 'label': _provision_ancestor_label(parent)} for parent in visible_parents],
            'version_approval_status': version['approval_status'],
            'version_number': version['version_number'],
            'instrument_title': instrument['title'],
            'source_order': tuple((parent['sequence_number'] or 0, parent['code'], parent['id']) for parent in path),
        })
    return version, instrument, sorted(choices, key=lambda row: row['source_order'])


def _approved_interpretation(row):
    return (row['internal_interpretation'] or '').strip() if row['interpretation_status'] == 'APPROVED' else ''


def _preview_text(value):
    return value[:4000] + '…' if len(value) > 4000 else value


def generation_clauses(db, actor, edition_id):
    from .clause_interpretations import apply_approved
    _, _, rows = _edition_provisions(db, actor, edition_id)
    apply_approved(db, rows)
    return [{
        'id': row['id'],
        'code': row['code'],
        'reference': row['source_clause_reference'] or row['code'],
        'heading': row['heading'] or 'Untitled clause',
        'chapter': row['chapter'],
        'ancestors': row['ancestors'],
        'source_reference': row['source_page_reference'],
        'original_text': _preview_text(row['clause_text'] or ''),
        'interpretation': _preview_text(_approved_interpretation(row)),
    } for row in rows]


def generated_template(db, actor, edition_id, clause_ids, supporting_clause_ids_by_primary=None, *,
                       include_historical_compliance=False, historical_clause_ids=None):
    from .clause_interpretations import apply_approved
    version, instrument, rows = _edition_provisions(db, actor, edition_id)
    selected_ids = set(clause_ids)
    if not 0 < len(selected_ids) == len(clause_ids) <= MAX_OBLIGATION_ROWS:
        raise HTTPException(422, f'Select 1–{MAX_OBLIGATION_ROWS} different source clauses.')
    selected = [row for row in rows if row['id'] in selected_ids]
    if len(selected) != len(selected_ids):
        raise HTTPException(422, 'Select approved provisions from the selected source edition. Refresh the clause list and try again.')
    if historical_clause_ids is None:
        history_ids = selected_ids if include_historical_compliance else set()
    else:
        history_ids = set(historical_clause_ids)
        if history_ids and not include_historical_compliance:
            raise HTTPException(422, 'Enable Include historical compliance before choosing clauses for historical rows.')
        if len(history_ids) != len(historical_clause_ids):
            raise HTTPException(422, 'Choose each primary clause for historical compliance only once.')
        if not history_ids <= selected_ids:
            raise HTTPException(422, 'Choose selected primary clauses for historical compliance.')
    by_id = {row['id']: row for row in rows}
    supporting_by_primary = supporting_clause_ids_by_primary or {}
    for primary_id, supporting_ids in supporting_by_primary.items():
        if primary_id not in selected_ids:
            raise HTTPException(422, 'Choose a selected primary clause for each supporting clause assignment.')
        if len(supporting_ids) > MAX_SUPPORTING_CLAUSES:
            raise HTTPException(422, f'Select at most {MAX_SUPPORTING_CLAUSES} supporting clauses per primary clause.')
        if primary_id in supporting_ids or len(set(supporting_ids)) != len(supporting_ids):
            raise HTTPException(422, 'Choose distinct supporting clauses other than their primary clause.')
        if any(clause_id not in by_id for clause_id in supporting_ids):
            raise HTTPException(422, 'Select supporting provisions from the selected approved source edition.')

    apply_approved(db, selected)
    domain = repo.one(db, m.regulatory_domain, instrument['primary_domain_id'])
    prefix = 'SRC-' + new_id().replace('-', '').upper()
    values, references, history_references = [], [], []
    for number, row in enumerate(selected, 1):
        reference = f'{prefix}-{number:04d}'
        if row['id'] in history_ids:
            history_references.append(reference)
        title = (row['heading'] or '').strip()
        interpretation = _approved_interpretation(row)
        prefilled_interpretation = interpretation if 10 <= len(interpretation) <= 20000 else None
        supporting_rows = [by_id[clause_id] for clause_id in supporting_by_primary.get(row['id'], ())]
        supporting_choices = '; '.join(clause_choice(supporting, exact=True) for supporting in supporting_rows)
        if len(excel.workbook_text(supporting_choices).encode('utf-16-le')) // 2 > MAX_EXCEL_CELL_TEXT:
            raise HTTPException(422, 'The Supporting clauses cell exceeds Excel’s text limit. Select fewer supporting clauses for this primary clause.')
        values.append({
            'import_reference': reference,
            'primary_clause_id': clause_choice(row, exact=True),
            'supporting_clause_ids': supporting_choices or None,
            'primary_domain_id': domain['code'] if current_master(domain) else None,
            'title': title if 3 <= len(title) <= 500 else None,
            'internal_interpretation': prefilled_interpretation,
        })
        citation = f"{instrument['code']} · Edition {version['version_number']} · {row['code']}"
        for role, provisions in (('Primary', (row,)), ('Supporting', supporting_rows)):
            for provision in provisions:
                details = ' · '.join(filter(None, (instrument['title'], provision['chapter'], provision['source_page_reference'],
                                                    provision['source_clause_reference'], provision['heading'])))
                references.append([f'{role} clause source', reference, clause_choice(provision, exact=True), excel.workbook_text(details)])
        notes = [('Original regulatory text', row['clause_text'])]
        if interpretation and prefilled_interpretation is None:
            notes.append(('Approved interpretation', interpretation))
        for label, value in notes:
            wording = excel.workbook_text(value)
            for start in range(0, len(wording), 1000):
                references.append([label, reference, citation, wording[start:start + 1000]])
    layout = template(db, actor, clause_rows=rows, source_references=references)
    data = excel.prefill_obligation_template(layout, values,
        include_historical_compliance=include_historical_compliance, historical_references=history_references)
    limits, _ = upload_policy.configuration(db)
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        expanded_size = sum(entry.file_size for entry in archive.infolist())
    if len(data) > limits.workbook_mib * upload_policy.MIB or expanded_size > MAX_EXPANDED_WORKBOOK:
        raise HTTPException(413, 'The generated workbook exceeds the current upload limit. Select fewer clauses.')
    return data


def upload_error(message, action, *, status=422, responsible=diagnostics.AUTHOR, **location):
    return HTTPException(status, {'message': message, 'action': action, 'responsible': responsible, **location})


def _parse_linked_history_sheet(sheet):
    """Read only populated historical rows, preserving their worksheet coordinates."""
    sheet.reset_dimensions()
    iterator = sheet.iter_rows()
    header = [str(cell.value or '').strip() for cell in next(iterator, ())]
    while header and not header[-1]:
        header.pop()
    fields = historical.LINKED_FIELDS
    labels = list(fields.values())
    canonical = historical.canonical_headers(header)
    if canonical != labels:
        first_changed = next((i for i, (actual, expected) in enumerate(zip(canonical, labels), 1)
                              if actual != expected), min(len(header), len(labels)) + 1)
        raise upload_error('The Historical compliance columns do not match the combined template.',
            'Generate a fresh workbook with Include historical compliance and keep its headings in order.',
            sheet=sheet.title, row=1, cell=f'{get_column_letter(first_changed)}1')

    result = []
    department_index = tuple(fields).index('department_code')
    for number, cells in enumerate(iterator, 2):
        if number > 10001:
            raise upload_error('The Historical compliance worksheet has rows beyond the supported range.',
                'Remove trailing or interleaved blank rows, or split the workbook.',
                status=413, sheet=sheet.title, row=number)
        department_cell = cells[department_index] if department_index < len(cells) else None
        uses_department_default = (department_cell is not None and department_cell.data_type == 'f'
            and department_cell.value == historical.linked_department_formula(number))
        formula = next((cell for cell in cells if cell.data_type == 'f'
                        and not (cell is department_cell and uses_department_default)), None)
        if formula is not None:
            raise upload_error('Formula cells are not allowed in the import.',
                'Replace the formula with its value using Paste Special → Values, then upload the workbook again.',
                sheet=sheet.title, row=number, cell=formula.coordinate)
        extra = next((cell for cell in cells[len(fields):] if cell.value is not None), None)
        if extra is not None:
            raise upload_error('This cell is outside the Historical compliance template columns.',
                'Remove entries after Proof SHA-256 or move them to their corresponding template cells.',
                sheet=sheet.title, row=number, cell=extra.coordinate)
        values = [historical._cell_value(cell.value) for cell in cells[:len(fields)]]
        values.extend([None] * (len(fields) - len(values)))
        raw_values = values.copy()
        if uses_department_default:
            raw_values[department_index] = None
        raw = {key: None if isinstance(value, str) and not value.strip() else value
               for key, value in zip(fields, raw_values, strict=True)}
        if all(value is None for key, value in raw.items() if key != 'import_reference'):
            continue
        if len(result) >= historical.MAX_ROWS:
            raise upload_error(f'The workbook exceeds {historical.MAX_ROWS:,} historical rows.',
                'Split the workbook into smaller files and keep each obligation and its historical rows together.',
                status=413, sheet=sheet.title, row=number)
        result.append({'sheet': sheet.title, 'number': number, 'raw': raw,
                       'source_values': dict(zip(header, values, strict=True))})
    return result


def parse(filename,data):
    if not filename.lower().endswith('.xlsx'):
        raise upload_error('This upload requires an .xlsx workbook.',
                           'Save the completed obligation template as Excel Workbook (.xlsx), then select it again.')
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            if sum(item.file_size for item in archive.infolist())>MAX_EXPANDED_WORKBOOK:
                raise upload_error('The expanded workbook exceeds 50 MiB.',
                                   'Split the obligations into smaller files. Keep each obligation and its linked Owners and Applicability rows together.', status=413)
            if any('vbaProject' in item.filename or item.filename.startswith('xl/externalLinks/') for item in archive.infolist()):
                raise upload_error('The workbook contains macros or external links.',
                                   'Copy the values into a fresh obligation .xlsx template and upload that file.')
        book=load_workbook(io.BytesIO(data),read_only=True,data_only=False,keep_links=False)
        result=[]
        try:
            if 'Obligations' not in book.sheetnames:
                raise upload_error('The Obligations worksheet is missing.',
                                   'Restore the Obligations worksheet using a fresh template and copy the obligation rows into it.')
            extra = next((sheet for sheet in book.sheetnames
                          if sheet != historical.SHEET and sheet not in excel.READ_SHEETS
                          and sheet not in excel.GUIDANCE_SHEETS and sheet not in excel.ARCHIVED_SHEETS), None)
            if extra:
                raise upload_error('This worksheet name is outside the template.',
                                   'Restore the template worksheet name if it was renamed, or remove the extra worksheet.', sheet=extra)
            for name,allowed in excel.READ_SHEETS.items():
                if name not in book.sheetnames:continue
                iterator=book[name].iter_rows();header=next(iterator,())
                source_headers=[str(c.value or '').strip() for c in header]
                fields=[excel.canonical_header(name,value) for value in source_headers]
                accepted = {*allowed,'obligation_nature'} if name=='Obligations' else set(allowed)
                seen = set()
                for column, field in enumerate(fields, 1):
                    if column > 60 or field not in accepted or field in seen:
                        raise upload_error('The column heading is unrecognised, repeated or outside the template columns.',
                                           'Restore the heading from the current template, or remove the extra column.',
                                           sheet=name, row=1, cell=f'{get_column_letter(column)}1')
                    seen.add(field)
                for number,cells in enumerate(iterator,2):
                    if not any(c.value is not None for c in cells):continue
                    formula = next((c for c in cells if c.data_type=='f'), None)
                    if formula is not None:
                        raise upload_error('Formula cells are not allowed in the import.',
                                           'Replace the formula with its value using Paste Special → Values, then upload the workbook again.',
                                           sheet=name, row=number, cell=formula.coordinate)
                    source_values=[historical._cell_value(cell.value) for cell in cells]
                    raw={key:None if isinstance(value,str) and not value.strip() else value for key,value in zip(fields,source_values)}
                    if all(value is None for value in raw.values()):continue
                    result.append({'sheet':name,'number':number,'raw':raw,'source_values':dict(zip(source_headers,source_values))})
                    if len(result)>10000:
                        raise upload_error('The workbook exceeds 10,000 imported rows.',
                                           'Split the workbook into files with up to 10,000 rows each. Keep each obligation group in one file.',
                                           sheet=name, row=number)
            history = _parse_linked_history_sheet(book[historical.SHEET]) if historical.SHEET in book.sheetnames else []
        finally:book.close()
        if not result:
            raise upload_error('The workbook has no import rows.',
                               'Enter at least one obligation and its related rows using the current template.', sheet='Obligations')
        obligations = [row for row in result if row['sheet']=='Obligations']
        if len(obligations)>MAX_OBLIGATION_ROWS:
            raise upload_error(f'The workbook exceeds {MAX_OBLIGATION_ROWS:,} obligations.',
                               f'Split the workbook into files with up to {MAX_OBLIGATION_ROWS:,} obligations each, keeping related rows together.',
                               sheet='Obligations', row=obligations[MAX_OBLIGATION_ROWS]['number'])
        if len(result) + len(history) > 10000:
            raise upload_error('The workbook exceeds 10,000 imported rows.',
                               'Split the workbook and keep each obligation and its related rows together.',
                               status=413, sheet=historical.SHEET, row=history[10000 - len(result)]['number'])
        return result + history
    except HTTPException:
        raise
    except Exception as exc:
        raise upload_error('The workbook could not be read safely.',
                           'Open the file in Excel and save it as .xlsx, or copy the values into a fresh obligation template.') from exc


def _clause_reference_parts(value):
    value = str(value).strip()
    version = re.fullmatch(r'.+ · edition ([^\[\]]+) \[([^\[\]]+)\]', value, re.DOTALL)
    display = re.fullmatch(r'.+\[([^\[\]]+)\]', value, re.DOTALL)
    return (display.group(1) if display else value, version.group(1) if version else None)


def _resolve_clause_reference(db, value):
    identifier, version = _clause_reference_parts(value)
    return business_ids.resolve(db, 'clause', identifier, version_number=version)


def _uses_legacy_owner_flags(group):
    # Parsed rows retain the old Primary owner column when its value is blank.
    return any(row['sheet'] == 'Owners' and 'primary_owner_flag' in row['raw'] for row in group)


def map_payload(db,group,*,departments=None):
    parent=next(r for r in group if r['sheet']=='Obligations');raw=parent['raw'];result={}
    findings=[]
    def convert(key,value):
        nonlocal departments
        if value is None or value=='':return None
        value=excel.friendly_value(key,value)
        if key in LOOKUPS:
            table=LOOKUPS[key];value=str(value).strip()
            if table is m.regulatory_clause:
                result=_resolve_clause_reference(db,value)
                if not result:raise ValueError('Choose an approved clause from Choices or enter its exact current or legacy reference.')
                return result
            if table is m.organisational_unit:
                if departments is None:
                    departments = department_choices(db, include_inactive=True)
                chosen = resolve_department(db, value, choices=departments)
                if chosen:
                    return chosen['id']
            source=units_with_labels(table.c.id,table.c.name,table.c.code).subquery() if table is m.organisational_unit else table
            alternatives=[source.c.id==value]
            for col in ['code','username','name']:
                if col in source.c:alternatives.append(sa.func.upper(source.c[col])==value.upper())
            if table is m.user:alternatives.append(sa.func.upper(source.c.full_name+sa.literal(' (')+source.c.username+sa.literal(')'))==value.upper())
            elif 'name' in source.c:
                alternatives.append(sa.func.upper(source.c.name+sa.literal(' (')+source.c.code+sa.literal(')'))==value.upper())
            if table is m.organisational_unit:
                alternatives.extend([sa.func.upper(source.c.display_name)==value.upper(),
                    sa.func.upper(source.c.display_name+sa.literal(' (')+source.c.code+sa.literal(')'))==value.upper()])
            column=source.c.id
            query = sa.select(column).where(sa.or_(*alternatives))
            matches=db.execute(query).scalars().all()
            if not matches and table is m.obligation_category and value.casefold() in {'control','control (obl-ctrl)'}:
                matches=db.execute(sa.select(column).where(table.c.code=='OBL-CTRL')).scalars().all()
            if not matches and table is m.user and value.casefold()=='control owner (control.owner)':
                matches=db.execute(sa.select(column).where(table.c.username=='control.owner')).scalars().all()
            if not matches:
                if table is m.user:
                    raise ValueError('No account matches the entered name. Copy the name from the Person column on Choices or enter the exact portal username.')
                raise ValueError('The entered value was not found. Choose a value from Choices or enter its exact portal reference.')
            if len(matches)!=1:
                if table is m.user:
                    raise ValueError('This name matches more than one account. Use the exact portal username shown in the Person column on Choices.')
                raise ValueError('This value matches more than one record. Enter its exact portal reference.')
            return matches[0]
        if key.endswith('_flag'):
            if str(value).strip().upper() in {'TRUE','1','YES'}:return True
            if str(value).strip().upper() in {'FALSE','0','NO'}:return False
            raise ValueError('Choose Yes or No.')
        return str(value).strip()
    def read_field(row,key,value,source_key=None):
        try:
            return convert(key,value)
        except (HTTPException,ValueError) as exc:
            message=str(exc.detail) if isinstance(exc,HTTPException) else str(exc)
            issue=diagnostics.at_cell(message,row,source_key or key)
            if issue not in findings:findings.append(issue)

    for key,value in raw.items():
        if key in {'import_reference','legacy_reference','supporting_clause_ids','obligation_nature'}:continue
        mapped=read_field(parent,key,value)
        if mapped is not None:result[key]=mapped
    result['supporting_clause_ids']=[read_field(parent,'primary_clause_id',value,'supporting_clause_ids')
        for value in excel.supporting_clause_choices(raw.get('supporting_clause_ids'))]
    owner_rows=[row for row in group if row['sheet']=='Owners']
    for name,target in [('Owners','owners'),('Applicability','applicability')]:
        result[target]=[{key:read_field(row,key,value) for key,value in row['raw'].items()
            if key!='import_reference' and value is not None and value!=''} for row in group if row['sheet']==name]
    if findings:
        raise diagnostics.MappingFindings(findings)
    if not _uses_legacy_owner_flags(group):
        regulatory_owners = [(row,owner) for row,owner in zip(owner_rows,result['owners'],strict=True) if owner.get('owner_role') == 'REGULATORY']
        if len(regulatory_owners) > 1:
            issue = diagnostics.at_cell('Owners: enter one Regulatory owner per obligation.')
            raise diagnostics.MappingFindings([diagnostics.with_guidance(issue,[row for row,_ in regulatory_owners])])
        if regulatory_owners:
            (owner_row,owner), = regulatory_owners
            lead = result.get('regulatory_owner_unit_id')
            domain = result.get('primary_domain_id')
            if not lead and not domain:
                raise diagnostics.MappingFindings([diagnostics.at_cell(
                    'Choose a domain to derive the Regulatory owner department.',parent,'primary_domain_id')])
            lead = lead or service.default_lead(db, domain)['unit_id']
            if owner.get('org_unit_id', lead) != lead:
                raise diagnostics.MappingFindings([diagnostics.at_cell(
                    'Leave blank for the Regulatory owner or use the lead department shown for the domain.',owner_row,'org_unit_id')])
            result['regulatory_owner_unit_id'] = lead
            owner.update(org_unit_id=lead, primary_owner_flag=True)
    legacy = raw.get('legacy_reference')
    result['change_reason'] = (f'Imported legacy obligation; source reference {str(legacy)[:150]}' if legacy
                               else f"Imported obligation from workbook reference {str(raw.get('import_reference'))[:150]}")
    return ObligationInput(**result)


def _requirement_fingerprint(clause_id, title, statement):
    def clean(value):
        return re.sub(r'\s+', ' ', value).strip().casefold()

    return clause_id, clean(title), clean(statement)


def _requirement_exists(db, fingerprint):
    obligation = m.compliance_obligation.c
    rows = db.execute(sa.select(obligation.primary_clause_id, obligation.title, obligation.statement)
                      .where(obligation.primary_clause_id == fingerprint[0]))
    return any(_requirement_fingerprint(*row) == fingerprint for row in rows)


def _valid_import_reference(reference):
    return 1 <= len(reference) <= 100


def _single_history_departments(db, groups, references):
    choices = department_choices(db, include_inactive=True)
    defaults = {}
    for reference in references:
        covered = [row['raw'].get('org_unit_id') for row in groups[reference] if row['sheet'] == 'Applicability'
                   and excel.friendly_value('applicability_status', row['raw'].get('applicability_status'))
                   in historical.APPROVED_SCOPE]
        units = [resolve_department(db, value, choices=choices) for value in covered]
        if units and all(units) and len({unit['id'] for unit in units}) == 1:
            defaults[reference] = units[0]['code']
    return defaults


def stage(db,actor,filename,data,source_system,storage=None,replaces_batch_id=None):
    require(actor,{'AUTHOR'});system=source_system.strip()
    if not system or len(system)>90:
        raise upload_error('The source system name is missing or too long.',
                           'Enter a source system name of 1 to 90 characters and try again.')
    parsed = parse(filename, data)
    original = [row for row in parsed if row['sheet'] != historical.SHEET]
    historical_rows = [(row['number'], row['raw']) for row in parsed if row['sheet'] == historical.SHEET]
    groups=defaultdict(list);identifier=new_id()
    digest = hashlib.sha256(data).hexdigest()
    if replaces_batch_id:
        old=repo.one(db,m.migration_batch,replaces_batch_id,True)
        old_notes=json.loads(old['reconciliation_notes'] or '{}')
        if (not old['record_status'].startswith('OBL_') or old['uploaded_by']!=actor.id
                or old_notes.get('source_system')!=system):
            raise upload_error('A linked correction requires the original uploader and source system.',
                               'Ask the original uploader to open the batch and use Upload corrected workbook.', status=403,
                               responsible='Original uploading Author')
        if old['record_status']=='OBL_SUPERSEDED' or old_notes.get('corrected_by_batch_id'):
            raise upload_error('This batch already has a linked correction.',
                               'Open the latest linked correction and choose Upload corrected workbook there.', status=409)
        if old['loaded_count'] >= old['source_count']:
            raise upload_error('This workbook has no unloaded obligation groups to correct.',
                               'Open the loaded Draft obligations to make any changes.', status=409)
    batches={r['id']:dict(r) for r in db.execute(sa.select(m.migration_batch).where(m.migration_batch.c.record_status.like('OBL_%'))).mappings()}
    notes={key:json.loads(batch['reconciliation_notes']) for key,batch in batches.items()}
    ancestors=set()
    if replaces_batch_id:
        notes[replaces_batch_id]=old_notes
        previous=replaces_batch_id
        while previous and previous not in ancestors:
            ancestors.add(previous);previous=notes.get(previous,{}).get('replaces_batch_id')
    matching=[key for key,value in notes.items() if value.get('source_system')==system]
    prior=[dict(row) for row in db.execute(sa.select(m.migration_row).where(m.migration_row.c.batch_id.in_(matching),m.migration_row.c.sheet_name=='Obligations')).mappings()] if matching else []
    prior_refs=defaultdict(list)
    for row in prior:prior_refs[json.loads(row['validation_errors'])['reference']].append(row)
    if not replaces_batch_id and any(b['file_hash']==digest for b in batches.values()):
        raise upload_error('This workbook has already been uploaded.',
                           'Open its existing preview from Import obligations. For workbook changes, use Upload corrected workbook there.', status=409)
    for row in original:groups[str(row['raw'].get('import_reference') or '').strip()].append(row)
    profiles={};fingerprints=set();departments=None
    for reference,group in groups.items():
        findings=[];payload=None;service_error=None
        parents=[row for row in group if row['sheet']=='Obligations']
        if not _valid_import_reference(reference):
            findings.extend(diagnostics.at_cell('Enter an Import reference of 1–100 characters.',row,'import_reference') for row in group)
        elif not parents:
            findings.append(diagnostics.at_cell(
                'Add an Obligations row for this import reference or fix the import reference on the linked rows.'))
        elif len(parents)>1:
            findings.append(diagnostics.at_cell(
                'Keep one Obligations row for this import reference. Use a different reference for a separate requirement.'))
        duplicates=prior_refs.get(reference,[]) if _valid_import_reference(reference) else []
        if duplicates and (any(row['target_entity_id'] for row in duplicates) or not replaces_batch_id or any(row['batch_id'] not in ancestors for row in duplicates)):
            raise upload_error(f'Import reference {reference} is already staged or loaded in this source system.',
                               'Open its earlier preview. Use Upload corrected workbook for the unloaded group, or revise the existing obligation through its workflow if loaded.',
                               status=409, affected_rows=[{'sheet': row['sheet'], 'row': row['number']} for row in group])
        if not findings:
            try:
                if departments is None:
                    departments=department_choices(db,include_inactive=True)
                payload = map_payload(db, group, departments=departments)
                service.validate(db, actor, payload, draft=True)
                service.assign_default_regulatory_owner(db, actor, payload)
                fingerprint = _requirement_fingerprint(payload.primary_clause_id, payload.title, payload.statement)
                if fingerprint in fingerprints or _requirement_exists(db, fingerprint):
                    findings.append(diagnostics.at_cell(DUPLICATE_REQUIREMENT))
                fingerprints.add(fingerprint)
            except diagnostics.MappingFindings as exc:
                findings.extend(exc.findings)
            except ValidationError as exc:
                findings.extend(diagnostics.schema_findings(exc,group))
            except service.AssignmentEligibilityError as exc:
                service_error=str(exc.detail)
                findings.append(diagnostics.assignment_finding(db,exc,group))
            except (HTTPException,ValueError) as exc:
                service_error=str(exc.detail) if isinstance(exc,HTTPException) else str(exc)
                findings.append(diagnostics.for_business_error(service_error,group))
        findings=[diagnostics.with_guidance(issue,group) for issue in findings]
        parent=parents[0] if parents else None
        errors=[service_error] if service_error is not None else [diagnostics.legacy_message(issue) for issue in findings]
        profiles[reference]={'errors':errors,'normalised':payload.model_dump(mode='json',exclude={'processes':True,'applicability':{'__all__':{'process_id'}}}) if payload and not errors else None,
            'reference':reference,'legacy_reference':parent['raw'].get('legacy_reference') if parent else None,
            'findings':findings}
    invalid=sum(bool(profiles[str(r['raw'].get('import_reference') or '').strip()]['errors']) for r in original)
    source_path=Path(filename)
    source_file=source_path.stem[:500-len(source_path.suffix)]+source_path.suffix
    batch_notes = {'kind': 'obligation_import', 'source_system': system, 'replaces_batch_id': replaces_batch_id}
    historical_batch_ids = notes.get(replaces_batch_id, {}).get('historical_batch_ids', [])
    if historical_batch_ids:
        batch_notes['historical_batch_ids'] = historical_batch_ids
    db.execute(m.migration_batch.insert().values(id=identifier,code='OBL-IMPORT-'+identifier,source_file=source_file,
        file_hash=digest,uploaded_by=actor.id,uploaded_at=now(),source_count=len(original),pending_count=len(original)-invalid,
        rejected_count=invalid,record_status='OBL_STAGED',reconciliation_notes=json.dumps(batch_notes)))
    parent_seen=set()
    findings_seen=set()
    for row in original:
        reference=str(row['raw'].get('import_reference') or '').strip();profile=profiles[reference]
        legacy=reference if row['sheet']=='Obligations' else f"{reference}:{row['sheet']}:{row['number']}"
        if not _valid_import_reference(reference):
            legacy=f"INVALID:{identifier}:{row['sheet']}:{row['number']}"
        elif row['sheet']=='Obligations' and reference in parent_seen:legacy=reference+':DUPLICATE:'+str(row['number'])
        if row['sheet']=='Obligations':parent_seen.add(reference)
        profile=dict(profile)
        if row['sheet']!='Obligations':profile.pop('normalised',None)
        if reference in findings_seen or not profile['findings']:profile.pop('findings',None)
        findings_seen.add(reference)
        db.execute(m.migration_row.insert().values(id=new_id(),batch_id=identifier,sheet_name=row['sheet'],row_number=row['number'],source_system='OBL-CORR:'+identifier if replaces_batch_id else 'OBL:'+system,
            legacy_id=legacy,source_payload=json.dumps(row.get('source_values',row['raw']),default=str),
            validation_status='CORRECTION_REQUIRED' if profile['errors'] else 'CONTENT_VALIDATION_PENDING',validation_errors=json.dumps(profile,default=str)))
    if storage:
        from .source_documents import preserve_bytes
        preserve_bytes(db,storage,identifier,source_file,data,staging=True)
    if historical_rows:
        staged_references = {reference for reference, group in groups.items() if _valid_import_reference(reference)
            and sum(row['sheet'] == 'Obligations' for row in group) == 1}
        blank_department = {str(raw.get('import_reference') or '').strip() for _, raw in historical_rows
                            if not raw.get('department_code')}
        department_by_reference = (_single_history_departments(db, groups, staged_references & blank_department)
                                   if blank_department else {})
        child_id = historical.stage_linked(db, actor, identifier, source_file, digest, system,
            historical_rows, staged_references, replaces_batch_id=replaces_batch_id,
            department_by_reference=department_by_reference)
        if child_id:
            batch_notes.update(historical_batch_id=child_id, historical_batch_ids=[child_id, *historical_batch_ids])
            db.execute(m.migration_batch.update().where(m.migration_batch.c.id == identifier)
                .values(reconciliation_notes=json.dumps(batch_notes)))
    if replaces_batch_id:
        old_notes['corrected_by_batch_id']=identifier
        db.execute(m.migration_batch.update().where(m.migration_batch.c.id==replaces_batch_id).values(
            record_status=old['record_status'] if old['loaded_count'] else 'OBL_SUPERSEDED',reconciliation_notes=json.dumps(old_notes)))
    audit(db,actor,'obligation_import',identifier,'STAGED',new={'rows':len(original),'correction_rows':invalid,'file_hash':digest})
    return {'id':identifier}


def _read_citation_details(db, actor, identifiers):
    clause, edition, instrument, confidentiality = (
        m.regulatory_clause.c, m.instrument_version.c, m.regulatory_instrument.c, m.confidentiality_class.c)
    query = (sa.select(clause.id.label('clause_id'), clause.heading, clause.source_clause_reference,
                       clause.code, edition.id.label('edition_id'), edition.version_number,
                       instrument.id, instrument.regulatory_owner_unit_id, instrument.title, confidentiality.rank_number)
             .select_from(m.regulatory_clause)
             .join(m.instrument_version, clause.instrument_version_id == edition.id)
             .join(m.regulatory_instrument, edition.instrument_id == instrument.id)
             .join(m.confidentiality_class, instrument.confidentiality_class_id == confidentiality.id)
             .where(_approved_provision(clause), edition.approval_status == 'APPROVED'))
    details = {}
    for offset in range(0, len(identifiers), 900):
        records = db.execute(query.where(clause.id.in_(identifiers[offset:offset + 900]))).mappings()
        for row in records:
            if can_read_instrument(actor, row, row['rank_number']):
                details[row['clause_id']] = {
                    'heading': row['heading'] or 'Untitled clause',
                    'reference': row['source_clause_reference'] or row['code'],
                    'instrument_title': row['title'],
                    'edition_number': row['version_number'],
                    'path': 'clauses?' + urlencode({'instrument': row['id'], 'edition': row['edition_id'], 'clause': row['clause_id']}),
                }
    return details


def _add_preview_citations(db, actor, rows):
    resolutions = {}
    citations_by_row = []
    identifiers = set()

    def resolve(value):
        value = str(value).strip()
        if value not in resolutions:
            identifier, version = _clause_reference_parts(value)
            if not re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', identifier):
                try:
                    identifier = _resolve_clause_reference(db, value)
                except HTTPException:
                    identifier = None
            resolutions[value] = (identifier, version)
        return resolutions[value]

    for row in rows:
        if row['sheet_name'] != 'Obligations':
            continue
        profile = row['profile']
        payload = profile.get('normalised')
        if payload and payload.get('primary_clause_id'):
            citations = [('PRIMARY', (payload['primary_clause_id'], None))]
            citations.extend(('SUPPORTING', (identifier, None)) for identifier in payload.get('supporting_clause_ids', []))
        else:
            raw = {excel.canonical_header('Obligations', header): value
                   for header, value in json.loads(row['source_payload'] or '{}').items()}
            primary = raw.get('primary_clause_id')
            supporting = excel.supporting_clause_choices(raw.get('supporting_clause_ids'))
            citations = [('PRIMARY', resolve(primary))] if primary else []
            citations.extend(('SUPPORTING', resolve(value)) for value in supporting[:MAX_SUPPORTING_CLAUSES])
        citations_by_row.append((profile, citations))
        identifiers.update(identifier for _, (identifier, _) in citations if identifier)

    details = _read_citation_details(db, actor, sorted(identifiers))
    for profile, citations in citations_by_row:
        profile['citations'] = []
        for role, (identifier, version) in citations:
            detail = details.get(identifier)
            available = detail and (version is None or detail['edition_number'] == version)
            profile['citations'].append({'role': role, **(detail if available else {'restricted': True})})


def _retained_assignment_checker(db, batch):
    # Resolve the uploader lazily. Most previews already have exact saved findings
    # and should need no inspection of current access or workbook mappings.
    resolved = False
    uploader = None

    def check(rows):
        nonlocal resolved, uploader
        if not resolved:
            resolved = True
            try:
                candidate = actor_for(db, batch['uploaded_by'])
                require(candidate, {'AUTHOR'})
                uploader = candidate
            except HTTPException:
                return None
        if uploader is None:
            return None
        parents = [row for row in rows if row['sheet_name'] == 'Obligations']
        if len(parents) != 1:
            return None
        group = [diagnostics.retained_row(row) for row in rows if row['sheet_name'] in excel.READ_SHEETS]
        for row in group:
            row['raw'] = {excel.canonical_header(row['sheet'],header):
                None if isinstance(value,str) and not value.strip() else value
                for header,value in row['source_values'].items()}
        try:
            snapshot = parents[0]['profile'].get('normalised')
            payload = ObligationInput(**snapshot) if snapshot else map_payload(db,group)
            service.validate(db,uploader,payload,draft=True)
        except service.AssignmentEligibilityError as error:
            if error.scope_denied:
                return diagnostics.assignment_finding(db,error,group,verify_original=True)
        except (HTTPException,ValidationError,ValueError):
            # Another prerequisite has changed or the retained data is incomplete.
            # Keep the original finding in either case.
            return None
        return None

    return check


def preview(db,actor,identifier,lock=False,*,include_citations=False):
    require(actor);batch=repo.one(db,m.migration_batch,identifier,lock)
    if not batch['record_status'].startswith('OBL_'):raise HTTPException(404,'Not an obligation import.')
    rows=[dict(r) for r in db.execute(sa.select(m.migration_row).where(m.migration_row.c.batch_id==identifier).order_by(m.migration_row.c.sheet_name,m.migration_row.c.row_number)).mappings()]
    for row in rows:
        row['profile']=json.loads(row['validation_errors'] or '{}')
        payload=row['profile'].get('normalised')
        if not lock and payload:
            payload.pop('processes',None)
            assessments=payload.get('applicability',[])
            if any('process_id' in assessment for assessment in assessments):
                payload['applicability']=service.written_assessments(db,assessments)
    if include_citations:
        _add_preview_citations(db, actor, rows)
    groups={row['profile'].get('reference') for row in rows if row['sheet_name']=='Obligations'}
    check = _retained_assignment_checker(db,batch) if include_citations and not lock else None
    notes = json.loads(batch['reconciliation_notes'] or '{}')
    return {'batch':batch,'rows':rows,'obligation_count':len(groups),
        'historical_batch_id': notes.get('historical_batch_id'),
        'historical_batch_ids': notes.get('historical_batch_ids', []),
        'correction_findings':diagnostics.for_preview(rows,check) if not lock else [],
        'ready_obligations':sum(row['sheet_name']=='Obligations' and row['validation_status']=='MIGRATION_READY' for row in rows)}


def combined_correction_workbook(db, actor, identifier, storage):
    require(actor, {'AUTHOR'})
    data = preview(db, actor, identifier)
    batch = data['batch']
    if batch['uploaded_by'] != actor.id:
        raise HTTPException(403, 'Ask the original uploading Author to download the workbook for correction.')
    notes = json.loads(batch['reconciliation_notes'])
    child_id = data['historical_batch_id']
    if not child_id or notes.get('corrected_by_batch_id') or batch['loaded_count'] >= batch['source_count']:
        raise HTTPException(409, 'Open the latest upload with unloaded obligation groups to download its correction workbook.')
    child = historical.require_workbook_source_access(db, actor, child_id)
    path = historical._retained_workbook_path(child, storage)
    loaded_references = {row['profile']['reference'] for row in data['rows']
                         if row['sheet_name'] == 'Obligations' and row['target_entity_id']}
    book = load_workbook(path, keep_links=False)
    try:
        for row in data['rows']:
            if row['profile']['reference'] in loaded_references:
                for cell in book[row['sheet_name']][row['row_number']]:
                    cell.value = None
        sheet = book[historical.SHEET]
        sheet['C1'] = historical.LINKED_FIELDS['department_code']
        sheet['G1'] = historical.LINKED_FIELDS['original_result']
        historical.add_department_dropdown(book, sheet, historical.LINKED_FIELDS,
                                           departments=department_choices(db))
        historical.add_outcome_dropdown(sheet, historical.LINKED_FIELDS)
        if 'How to fill' in book.sheetnames:
            for heading, description in book['How to fill'].iter_rows(min_col=1, max_col=2):
                if heading.value == 'Fill historical outcomes':
                    heading.value, description.value = excel.HISTORICAL_OUTCOME_GUIDE
                elif heading.value == 'Enter outstanding work':
                    heading.value, description.value = excel.HISTORICAL_ASSIGN_GUIDE
        for row in historical._batch_rows(db, child_id):
            profile = historical._profile(row)
            number = row['row_number']
            if profile.get('obligation_id') or str(sheet.cell(number, 1).value or '').strip() in loaded_references:
                for cell in sheet[number]:
                    cell.value = None
            elif profile.get('legacy_reference') and profile.get('legacy_reference_generated'):
                cell = sheet.cell(number, 2)
                cell.value = profile['legacy_reference']
                cell.data_type = 's'
        workbook = io.BytesIO()
        book.save(workbook)
    finally:
        book.close()
    audit(db, actor, 'obligation_import', identifier, 'CORRECTION_WORKBOOK_DOWNLOADED')
    return workbook.getvalue()


def validate_batch(db,actor,identifier):
    require(actor,{'REVIEWER'});data=preview(db,actor,identifier,True);batch=data['batch']
    if batch['uploaded_by']==actor.id:raise HTTPException(403,'An independent Reviewer must validate the import.')
    if batch['record_status'] not in {'OBL_STAGED','OBL_VALIDATED'}:raise HTTPException(409,'This import was already loaded.')
    for row in data['rows']:
        if row['profile'].get('errors'):continue
        db.execute(m.migration_row.update().where(m.migration_row.c.id==row['id']).values(validation_status='MIGRATION_READY'))
    notes=json.loads(batch['reconciliation_notes']);notes.update(validated_by=actor.id,validated_at=now().isoformat())
    db.execute(m.migration_batch.update().where(m.migration_batch.c.id==identifier).values(record_status='OBL_VALIDATED',reconciliation_notes=json.dumps(notes)))
    audit(db,actor,'obligation_import',identifier,'IMPORT_VALIDATED',new={'scope':'structural/source mapping; no obligation activation'})
    return {'ok':True}


def load(db,actor,identifier):
    require(actor,{'AUTHOR'});data=preview(db,actor,identifier,True);batch=data['batch']
    if batch['uploaded_by']!=actor.id:raise HTTPException(403,'Only the uploader may load this reviewed import.')
    if batch['record_status']!='OBL_VALIDATED':raise HTTPException(409,'An independent import review is required before Draft loading; an import can be loaded once.')
    notes = json.loads(batch['reconciliation_notes'] or '{}')
    groups=defaultdict(list)
    for row in data['rows']:groups[row['profile']['reference']].append(row)
    ready_groups = []
    for group in groups.values():
        parent=next((row for row in group if row['sheet_name']=='Obligations'),None)
        if parent and all(row['validation_status']=='MIGRATION_READY' for row in group):
            ready_groups.append((parent, group))

    # Serialize reviewed imports for shared primary clauses regardless of workbook order.
    clause_ids = {parent['profile']['normalised']['primary_clause_id'] for parent, _ in ready_groups}
    clause = m.regulatory_clause.c
    clause_codes = {}
    for clause_id in sorted(clause_ids):
        code = db.execute(sa.select(clause.code).where(clause.id == clause_id).with_for_update()).scalar_one_or_none()
        if code is not None:
            clause_codes[clause_id] = code

    def clause_code_for(group):
        return clause_codes.get(group[0]['profile']['normalised']['primary_clause_id'], '')

    loaded=0;obligations=0;loaded_targets={}
    # Carried editions can share a clause code and therefore the same business-ID counter.
    for parent, group in sorted(ready_groups, key=clause_code_for):
        # A failed/revoked mapping rejects this complete group and retains its source.
        try:
            with db.begin_nested():
                payload=ObligationInput(**parent['profile']['normalised'])
                fingerprint = _requirement_fingerprint(payload.primary_clause_id, payload.title, payload.statement)
                if _requirement_exists(db, fingerprint):
                    raise HTTPException(409, DUPLICATE_REQUIREMENT)
                target=service.create(db,actor,payload,imported=True)
        except (HTTPException,ValidationError) as exc:
            error = str(exc.detail) if isinstance(exc,HTTPException) else excel.validation_message(exc)
            retained = [diagnostics.retained_row(row) for row in group]
            if isinstance(exc,service.AssignmentEligibilityError):
                findings = [diagnostics.assignment_finding(db,exc,retained,verify_original=True)
                    or diagnostics.assignment_finding(db,exc,[])]
            elif isinstance(exc,ValidationError):
                findings = diagnostics.schema_findings(exc,retained)
            else:
                findings = [diagnostics.for_business_error(error,retained)]
            findings = [diagnostics.with_guidance(issue,retained) for issue in findings]
            for row in group:
                profile={**row['profile'],'errors':[error]}
                if row is parent:
                    profile['findings']=findings
                db.execute(m.migration_row.update().where(m.migration_row.c.id==row['id']).values(validation_status='CORRECTION_REQUIRED',validation_errors=json.dumps(profile)))
            continue
        for row in group:db.execute(m.migration_row.update().where(m.migration_row.c.id==row['id']).values(validation_status='LOADED',target_entity_type='compliance_obligation',target_entity_id=target['id'],loaded_at=now(),
            validation_errors=json.dumps({**row['profile'],'target_code':target['code']})))
        loaded_targets[parent['profile']['reference']] = target['id']
        loaded+=len(group);obligations+=1
    if loaded_targets:
        for child_id in data['historical_batch_ids']:
            historical.link_drafts(db, child_id, loaded_targets)
    rejected=batch['source_count']-loaded
    notes.update(loaded_obligations=obligations,draft_only=True)
    db.execute(m.migration_batch.update().where(m.migration_batch.c.id==identifier).values(record_status='OBL_LOADED' if obligations else 'OBL_CORRECTION_REQUIRED',loaded_count=loaded,
        rejected_count=rejected,pending_count=0,reconciliation_notes=json.dumps(notes)))
    audit(db,actor,'obligation_import',identifier,'DRAFTS_LOADED',new={'obligations':obligations,'source_rows_loaded':loaded,'source_rows_not_loaded':rejected})
    return {'loaded_obligations':obligations,'loaded_rows':loaded,'not_loaded_rows':rejected,
        'message':'Draft loading complete.' if obligations else 'No Drafts loaded. Review the updated eligibility findings and upload a linked correction.'}
