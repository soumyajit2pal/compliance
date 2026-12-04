"""Retained Excel lineage, independent import review and Draft-only obligation loads."""
import hashlib,io,json,zipfile,re
from datetime import date,datetime
from pathlib import Path
from collections import defaultdict,Counter
from urllib.parse import urlencode
import sqlalchemy as sa
from fastapi import HTTPException
from openpyxl import load_workbook
from pydantic import ValidationError
from . import models as m,obligations as service,repository as repo,business_ids,import_hierarchy,upload_policy
from .obligation_schemas import ObligationInput
from .migration_service import require_migration
from .events import new_id,now,audit
from . import obligation_import_template as excel
from .import_workbook import fill_reference_lists
from .import_choices import current_master
from .config import ROOT
from .organisation_labels import units_with_labels
from .access import can_read_instrument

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
                if row.get('heading_only_flag') or row['approval_status']!='APPROVED' or row['version_approval_status']!='APPROVED':continue
                display=clause_choice(row, exact=clause_rows is not None)
                choices[key].append(display);references.append(['Primary / supporting clause',display,row['code'],row['instrument_title']])
        else:
            query=units_with_labels(table) if table is m.organisational_unit else sa.select(table)
            rows=[dict(row) for row in db.execute(query).mappings()
                  if current_master(row) and (table is not m.user or row['id'] in owner_choices)]
            names=Counter(str(row.get('display_name') or row.get('name') or '').casefold() for row in rows)
            for row in rows:
                code=row.get('username') or row.get('code');name=row.get('full_name') or row.get('display_name') or row.get('name') or code
                display=f'{name} ({code})' if table is m.user or names[str(name).casefold()]>1 else name
                reference = [excel.CHOICE_LABELS[key], display, code, name]
                choices[key].append(display);references.append(reference)
                if table is m.regulatory_domain:
                    domain_references.append((row['id'], reference))
                elif table is m.organisational_unit:
                    department_names[row['id']] = display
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
        while (parent := records.get(path[-1]['parent_clause_id'])) and parent['id'] not in seen:
            path.append(parent)
            seen.add(parent['id'])
        return list(reversed(path))

    choices = []
    for row in records.values():
        if row['heading_only_flag'] or row['approval_status'] != 'APPROVED' or row['clause_status'] == 'DELETED':
            continue
        path = ancestors(row)
        choices.append({
            **row,
            'chapter': path[0]['heading'] if import_hierarchy.chapter_heading(path[0]) else None,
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
        'reference': row['source_clause_reference'] or row['code'],
        'heading': row['heading'] or 'Untitled clause',
        'chapter': row['chapter'],
        'source_reference': row['source_page_reference'],
        'original_text': _preview_text(row['clause_text'] or ''),
        'interpretation': _preview_text(_approved_interpretation(row)),
    } for row in rows]


def generated_template(db, actor, edition_id, clause_ids, supporting_clause_ids_by_primary=None):
    from .clause_interpretations import apply_approved
    version, instrument, rows = _edition_provisions(db, actor, edition_id)
    selected_ids = set(clause_ids)
    if not 0 < len(selected_ids) == len(clause_ids) <= MAX_OBLIGATION_ROWS:
        raise HTTPException(422, f'Select 1–{MAX_OBLIGATION_ROWS} different source clauses.')
    selected = [row for row in rows if row['id'] in selected_ids]
    if len(selected) != len(selected_ids):
        raise HTTPException(422, 'Select approved provisions from the selected source edition. Refresh the clause list and try again.')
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
    values, references = [], []
    for number, row in enumerate(selected, 1):
        reference = f'{prefix}-{number:04d}'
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
    data = excel.prefill_obligation_template(layout, values)
    limits, _ = upload_policy.configuration(db)
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        expanded_size = sum(entry.file_size for entry in archive.infolist())
    if len(data) > limits.workbook_mib * upload_policy.MIB or expanded_size > MAX_EXPANDED_WORKBOOK:
        raise HTTPException(413, 'The generated workbook exceeds the current upload limit. Select fewer clauses.')
    return data


def parse(filename,data):
    if not filename.lower().endswith('.xlsx'):raise HTTPException(422,'Use the obligation Excel template (.xlsx).')
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            if sum(item.file_size for item in archive.infolist())>MAX_EXPANDED_WORKBOOK:raise ValueError('Expanded workbook too large')
            if any('vbaProject' in item.filename or item.filename.startswith('xl/externalLinks/') for item in archive.infolist()):raise ValueError('Active content is not supported')
        book=load_workbook(io.BytesIO(data),read_only=True,data_only=False,keep_links=False)
        result=[]
        try:
            if 'Obligations' not in book.sheetnames or set(book.sheetnames)-set(excel.READ_SHEETS)-excel.GUIDANCE_SHEETS-excel.ARCHIVED_SHEETS:raise ValueError('Use the template sheet names')
            for name,allowed in excel.READ_SHEETS.items():
                if name not in book.sheetnames:continue
                iterator=book[name].iter_rows();header=next(iterator,())
                source_headers=[str(c.value or '').strip() for c in header]
                fields=[excel.canonical_header(name,value) for value in source_headers]
                accepted = {*allowed,'obligation_nature'} if name=='Obligations' else set(allowed)
                if len(fields)>60 or len(fields)!=len(set(fields)) or any(f not in accepted for f in fields):raise ValueError(name+': unknown or repeated column. Keep the downloaded column labels.')
                for number,cells in enumerate(iterator,2):
                    if not any(c.value is not None for c in cells):continue
                    if any(c.data_type=='f' for c in cells):raise ValueError('Formula cells are not allowed')
                    source_values=[c.value.date().isoformat() if isinstance(c.value,datetime) else c.value.isoformat() if isinstance(c.value,date) else c.value for c in cells]
                    raw={key:None if isinstance(value,str) and not value.strip() else value for key,value in zip(fields,source_values)}
                    if all(value is None for value in raw.values()):continue
                    result.append({'sheet':name,'number':number,'raw':raw,'source_values':dict(zip(source_headers,source_values))})
                    if len(result)>10000:raise ValueError('Too many rows')
        finally:book.close()
        if not result or sum(r['sheet']=='Obligations' for r in result)>MAX_OBLIGATION_ROWS:raise ValueError('Enter 1–1000 obligations and at most 10,000 total rows')
        return result
    except Exception as exc:raise HTTPException(422,'The workbook could not be read safely: '+str(exc)[:200]) from exc


def _clause_reference_parts(value):
    value = str(value).strip()
    version = re.fullmatch(r'.+ · edition ([^\[\]]+) \[([^\[\]]+)\]', value, re.DOTALL)
    display = re.fullmatch(r'.+\[([^\[\]]+)\]', value, re.DOTALL)
    return (display.group(1) if display else value, version.group(1) if version else None)


def _resolve_clause_reference(db, value):
    identifier, version = _clause_reference_parts(value)
    return business_ids.resolve(db, 'clause', identifier, version_number=version)


def map_payload(db,group):
    parent=next(r for r in group if r['sheet']=='Obligations');raw=parent['raw'];result={}
    def convert(key,value,sheet='Obligations'):
        if value is None or value=='':return None
        value=excel.friendly_value(key,value)
        if key in LOOKUPS:
            table=LOOKUPS[key];value=str(value).strip()
            if table is m.regulatory_clause:
                result=_resolve_clause_reference(db,value)
                if not result:raise ValueError(excel.label(sheet,key)+': choose an approved clause from Choices or enter its exact current or legacy reference.')
                return result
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
            if len(matches)!=1:raise ValueError(excel.label(sheet,key)+': choose one listed name or enter an exact reference or username.')
            return matches[0]
        if key.endswith('_flag'):
            if str(value).strip().upper() in {'TRUE','1','YES'}:return True
            if str(value).strip().upper() in {'FALSE','0','NO'}:return False
            raise ValueError(excel.label(sheet,key)+': choose Yes or No.')
        return str(value).strip()
    for key,value in raw.items():
        if key in {'import_reference','legacy_reference','supporting_clause_ids','obligation_nature'}:continue
        mapped=convert(key,value)
        if mapped is not None:result[key]=mapped
    result['supporting_clause_ids']=[convert('primary_clause_id',value) for value in excel.supporting_clause_choices(raw.get('supporting_clause_ids'))]
    for name,target in [('Owners','owners'),('Applicability','applicability')]:
        result[target]=[{key:convert(key,value,name) for key,value in row['raw'].items() if key!='import_reference' and value is not None and value!=''} for row in group if row['sheet']==name]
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


def stage(db,actor,filename,data,source_system,storage=None,replaces_batch_id=None):
    require(actor,{'AUTHOR'});system=source_system.strip()
    if not system or len(system)>90:raise HTTPException(422,'Enter a source system of 1–90 characters.')
    original=parse(filename,data);groups=defaultdict(list);identifier=new_id()
    batches={r['id']:dict(r) for r in db.execute(sa.select(m.migration_batch).where(m.migration_batch.c.record_status.like('OBL_%'))).mappings()}
    notes={key:json.loads(batch['reconciliation_notes']) for key,batch in batches.items()}
    ancestors=set()
    if replaces_batch_id:
        old=repo.one(db,m.migration_batch,replaces_batch_id,True)
        if old['uploaded_by']!=actor.id or notes.get(replaces_batch_id,{}).get('source_system')!=system:
            raise HTTPException(403,'A correction must retain the original uploader and source system.')
        if old['record_status']=='OBL_SUPERSEDED':raise HTTPException(409,'Open the latest correction batch.')
        previous=replaces_batch_id
        while previous and previous not in ancestors:
            ancestors.add(previous);previous=notes.get(previous,{}).get('replaces_batch_id')
    matching=[key for key,value in notes.items() if value.get('source_system')==system]
    prior=[dict(row) for row in db.execute(sa.select(m.migration_row).where(m.migration_row.c.batch_id.in_(matching),m.migration_row.c.sheet_name=='Obligations')).mappings()] if matching else []
    prior_refs=defaultdict(list)
    for row in prior:prior_refs[json.loads(row['validation_errors'])['reference']].append(row)
    if not replaces_batch_id and any(b['file_hash']==hashlib.sha256(data).hexdigest() for b in batches.values()):
        raise HTTPException(409,'This exact obligation workbook is already retained. Open its preview or upload a linked correction.')
    for row in original:groups[str(row['raw'].get('import_reference') or '').strip()].append(row)
    profiles={};fingerprints=set()
    for reference,group in groups.items():
        errors=[];payload=None
        if not reference or len(reference)>100:errors.append('Enter an Import reference of 1–100 characters.')
        if sum(r['sheet']=='Obligations' for r in group)!=1:errors.append('Each reference needs exactly one atomic Obligations row; child references must match it.')
        duplicates=prior_refs.get(reference,[])
        if duplicates and (any(row['target_entity_id'] for row in duplicates) or not replaces_batch_id or any(row['batch_id'] not in ancestors for row in duplicates)):
            raise HTTPException(409,'A reference is already staged or loaded in this source system. Open its preview; use a linked correction for unloaded rows and a governed revision for loaded obligations.')
        if not errors:
            try:
                payload=map_payload(db,group);service.validate(db,actor,payload,draft=True)
                fingerprint = _requirement_fingerprint(payload.primary_clause_id, payload.title, payload.statement)
                if fingerprint in fingerprints or _requirement_exists(db, fingerprint):
                    errors.append(DUPLICATE_REQUIREMENT)
                fingerprints.add(fingerprint)
            except (HTTPException,ValidationError,ValueError) as exc:errors.append(str(exc.detail) if isinstance(exc,HTTPException) else excel.validation_message(exc))
        parent=next((row for row in group if row['sheet']=='Obligations'),None)
        profiles[reference]={'errors':errors,'normalised':payload.model_dump(mode='json',exclude={'processes':True,'applicability':{'__all__':{'process_id'}}}) if payload and not errors else None,
            'reference':reference,'legacy_reference':parent['raw'].get('legacy_reference') if parent else None}
    invalid=sum(bool(profiles[str(r['raw'].get('import_reference') or '').strip()]['errors']) for r in original)
    source_path=Path(filename)
    source_file=source_path.stem[:500-len(source_path.suffix)]+source_path.suffix
    db.execute(m.migration_batch.insert().values(id=identifier,code='OBL-IMPORT-'+identifier,source_file=source_file,
        file_hash=hashlib.sha256(data).hexdigest(),uploaded_by=actor.id,uploaded_at=now(),source_count=len(original),pending_count=len(original)-invalid,
        rejected_count=invalid,record_status='OBL_STAGED',reconciliation_notes=json.dumps({'kind':'obligation_import','source_system':system,'replaces_batch_id':replaces_batch_id})))
    parent_seen=set()
    for row in original:
        reference=str(row['raw'].get('import_reference') or '').strip();profile=profiles[reference]
        legacy=reference if row['sheet']=='Obligations' else f"{reference}:{row['sheet']}:{row['number']}"
        if row['sheet']=='Obligations' and reference in parent_seen:legacy=reference+':DUPLICATE:'+str(row['number'])
        if row['sheet']=='Obligations':parent_seen.add(reference)
        if row['sheet']!='Obligations':profile={key:value for key,value in profile.items() if key!='normalised'}
        db.execute(m.migration_row.insert().values(id=new_id(),batch_id=identifier,sheet_name=row['sheet'],row_number=row['number'],source_system='OBL-CORR:'+identifier if replaces_batch_id else 'OBL:'+system,
            legacy_id=legacy or 'INVALID:'+row['sheet']+':'+str(row['number']),source_payload=json.dumps(row.get('source_values',row['raw']),default=str),
            validation_status='CORRECTION_REQUIRED' if profile['errors'] else 'CONTENT_VALIDATION_PENDING',validation_errors=json.dumps(profile,default=str)))
    if storage:
        from .source_documents import preserve_bytes
        preserve_bytes(db,storage,identifier,source_file,data,staging=True)
    if replaces_batch_id:
        old_notes=notes[replaces_batch_id];old_notes['corrected_by_batch_id']=identifier
        db.execute(m.migration_batch.update().where(m.migration_batch.c.id==replaces_batch_id).values(
            record_status=old['record_status'] if old['loaded_count'] else 'OBL_SUPERSEDED',reconciliation_notes=json.dumps(old_notes)))
    audit(db,actor,'obligation_import',identifier,'STAGED',new={'rows':len(original),'correction_rows':invalid,'file_hash':hashlib.sha256(data).hexdigest()})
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
    return {'batch':batch,'rows':rows,'obligation_count':len(groups),'ready_obligations':sum(row['sheet_name']=='Obligations' and row['validation_status']=='MIGRATION_READY' for row in rows)}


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

    loaded=0;obligations=0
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
            for row in group:
                profile={**row['profile'],'errors':[str(exc.detail) if isinstance(exc,HTTPException) else str(exc)]}
                db.execute(m.migration_row.update().where(m.migration_row.c.id==row['id']).values(validation_status='CORRECTION_REQUIRED',validation_errors=json.dumps(profile)))
            continue
        for row in group:db.execute(m.migration_row.update().where(m.migration_row.c.id==row['id']).values(validation_status='LOADED',target_entity_type='compliance_obligation',target_entity_id=target['id'],loaded_at=now(),
            validation_errors=json.dumps({**row['profile'],'target_code':target['code']})))
        loaded+=len(group);obligations+=1
    rejected=batch['source_count']-loaded
    notes=json.loads(batch['reconciliation_notes']);notes.update(loaded_obligations=obligations,draft_only=True)
    db.execute(m.migration_batch.update().where(m.migration_batch.c.id==identifier).values(record_status='OBL_LOADED' if obligations else 'OBL_CORRECTION_REQUIRED',loaded_count=loaded,
        rejected_count=rejected,pending_count=0,reconciliation_notes=json.dumps(notes)))
    audit(db,actor,'obligation_import',identifier,'DRAFTS_LOADED',new={'obligations':obligations,'source_rows_loaded':loaded,'source_rows_not_loaded':rejected})
    return {'loaded_obligations':obligations,'loaded_rows':loaded,'not_loaded_rows':rejected,
        'message':'Draft loading complete.' if obligations else 'No Drafts loaded. Review the updated eligibility findings and upload a linked correction.'}
