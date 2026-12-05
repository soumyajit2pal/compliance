"""Immutable source snapshots, technical validation and explicit Draft saves."""
import csv,io,json,hashlib,zipfile
from datetime import date
from collections import Counter
import sqlalchemy as sa
from fastapi import HTTPException
from openpyxl import load_workbook
from . import models as m,business_ids,migration_work
from .events import new_id,now,audit
from . import repository as repo
from .schemas import InstrumentInput,ClauseInput
from .access import actor_for
from .import_template import canonical_header,import_date,LABELS,RECORDS_SHEET,CLAUSES_SHEET,GUIDANCE_SHEETS,GUIDE_TITLE
from .import_choices import current_master,materiality_code
from .obligation_export import csv_bytes, label, reference_values
from .organisation_labels import units_with_labels

MAX_ROWS=10000
READINESS_LABELS = {migration_work.READY: 'Ready to save as Draft', 'LOADED': 'Saved as Draft'}

def parse_source(name,data):
    rows=[]
    if name.lower().endswith('.csv'):
        try:
            reader=csv.DictReader(io.StringIO(data.decode('utf-8-sig')))
            if not reader.fieldnames:raise ValueError('Missing headers')
            headers=[canonical_header(h) for h in reader.fieldnames]
            if len(headers)>100 or any(not h for h in headers) or len(set(headers))!=len(headers):raise ValueError('Invalid or duplicate headers')
            for number,row in enumerate(reader,2):
                if None in row:raise ValueError('Extra cells without a header')
                rows.append(('CSV',number,row))
                if len(rows)>MAX_ROWS: raise ValueError('Too many rows')
        except (UnicodeError,csv.Error,ValueError) as exc: raise HTTPException(422,'Use a UTF-8 CSV with column headers.') from exc
    elif name.lower().endswith('.xlsx'):
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                if sum(i.file_size for i in archive.infolist())>50*1024*1024:raise ValueError('Workbook too large')
            book=load_workbook(io.BytesIO(data),read_only=True,data_only=False,keep_links=False)
            try:
                template_guide = book['How to fill'] if 'How to fill' in book.sheetnames else None
                is_template = template_guide is not None and template_guide['A1'].value == GUIDE_TITLE
                if is_template and RECORDS_SHEET not in book.sheetnames:
                    raise ValueError('The Regulatory records sheet is missing')
                if is_template and set(book.sheetnames) - ({RECORDS_SHEET,CLAUSES_SHEET} | GUIDANCE_SHEETS):
                    raise ValueError('Use Regulatory records and Clauses for data')
                for sheet in book:
                    if is_template and sheet.title not in {RECORDS_SHEET,CLAUSES_SHEET}:continue
                    iterator=sheet.iter_rows(values_only=True);headers=next(iterator,())
                    if not headers:continue
                    if len(headers)>100:raise ValueError('Too many columns')
                    canonical=[canonical_header(h) for h in headers]
                    if any(not h for h in canonical) or len(set(canonical))!=len(canonical):raise ValueError('Invalid or duplicate headers')
                    for number,values in enumerate(iterator,2):
                        if any(v is not None for v in values): rows.append((sheet.title,number,dict(zip([str(h or '') for h in headers],values))))
                        if len(rows)>MAX_ROWS:raise ValueError('Too many rows')
            finally:book.close()
        except Exception as exc:raise HTTPException(422,'The XLSX could not be read safely. Keep the template sheet names; fill Regulatory records and optionally Clauses. Limit the file to 10,000 total data rows and 50 MB expanded.') from exc
    else: raise HTTPException(422,'Choose a .csv or .xlsx source register.')
    if not rows or len(rows)>MAX_ROWS:raise HTTPException(422,'Enter between 1 and 10,000 records. In the Excel template, fill Regulatory records; the example and guidance sheets are not imported.')
    return rows


def normalise(db,raw,seen=None,*,source_attachment=None):
    """Raw payload never changes; canonical codes and findings are separate."""
    data={canonical_header(k):str(v).strip() if v is not None else '' for k,v in raw.items()}
    errors=[];normal={};kind=data.get('entity_type','instrument').lower()
    if len(data) != len(raw):errors.append('Duplicate columns refer to the same field; keep one column per screen field')
    def required(key):
        value=data.get(key,'')
        if not value: errors.append('Missing '+LABELS.get(key,key))
        return value
    def lookup(table,key,column='code',value_override=None):
        value=required(key) if value_override is None else str(value_override).strip()
        max_length=503 if table is m.organisational_unit else 500
        if len(value)>max_length:
            errors.append('Invalid '+LABELS.get(key,key)+f'; enter a current name or code up to {max_length} characters');return None
        if table is m.organisational_unit and value.casefold()=='banking operations': value='OPERATIONS'
        query=sa.select(table).where(sa.func.upper(getattr(table.c,column))==value.upper())
        if table is m.user:
            display = table.c.full_name + sa.literal(' (') + table.c.username + sa.literal(')')
            query=sa.select(table).where(sa.or_(sa.func.upper(table.c.username)==value.upper(),sa.func.upper(display)==value.upper()))
        matches=db.execute(query).mappings().all() if value else []
        if not matches and value:
            if table is m.organisational_unit:
                units=units_with_labels(table).subquery()
                query=sa.select(units).where(sa.or_(sa.func.upper(units.c.name)==value.upper(),
                    sa.func.upper(units.c.display_name)==value.upper()))
            else:
                name_column=table.c.full_name if table is m.user else table.c.name
                query=sa.select(table).where(sa.func.upper(name_column)==value.upper())
            matches=db.execute(query).mappings().all()
        matches=[row for row in matches if table is m.regulatory_domain or current_master(row)]
        if len(matches)>1:
            errors.append('Ambiguous '+LABELS.get(key,key)+'; use the username or master code to identify one value');return None
        row=matches[0] if matches else None
        if not row:
            errors.append('Invalid '+LABELS.get(key,key));return None
        return row['id']
    def date_value(key,optional=False):
        value=data.get(key,'') if optional else required(key)
        if optional and not value:return None
        try:return import_date(value).isoformat()
        except ValueError:
            errors.append('Invalid '+LABELS.get(key,key)+'; use DD/MM/YYYY or YYYY-MM-DD');return None
    if kind=='instrument':
        primary_domain_id=lookup(m.regulatory_domain,'domain_code')
        secondary_domain_ids=[]
        additional_domains=data.get('additional_domain_codes','')
        if additional_domains:
            tokens=[token.strip() for token in additional_domains.split(';')]
            if any(not token for token in tokens):
                errors.append('Additional affected domains must be non-empty values separated by semicolons')
            seen_domains=set()
            for token in (token for token in tokens if token):
                domain_id=lookup(m.regulatory_domain,'additional_domain_codes',value_override=token)
                if not domain_id: continue
                if domain_id==primary_domain_id:
                    errors.append('Additional affected domains must not repeat the primary domain')
                elif domain_id in seen_domains:
                    errors.append('Additional affected domains must not contain duplicates')
                else:
                    seen_domains.add(domain_id);secondary_domain_ids.append(domain_id)
        normal={'title':required('title'),'short_title':data.get('short_title') or None,
            'applicability_date':date_value('applicability_date',optional=True),'regulator_id':lookup(m.regulator,'regulator_code'),
            'instrument_type_id':lookup(m.instrument_type,'instrument_type_code'),
            'primary_domain_id':primary_domain_id,'secondary_domain_ids':secondary_domain_ids,
            'regulatory_owner_unit_id':lookup(m.organisational_unit,'department_code'),
            'interpretation_owner_user_id':lookup(m.user,'owner_username','username') if data.get('owner_username') else None,
            'confidentiality_class_id':lookup(m.confidentiality_class,'confidentiality_code'),
            'source_document_id':source_attachment['id'] if source_attachment else required('source_document_id'),'official_reference_number':data.get('official_reference_number') or None,
            'issue_date':date_value('issue_date'),'effective_date':date_value('effective_date'),
            'materiality':materiality_code(db,data.get('materiality','MEDIUM')),'keywords':data.get('keywords') or None}
        if not normal['materiality']:errors.append('Invalid Materiality; choose a current database value')
        if normal['source_document_id'] and len(normal['source_document_id'])>100:
            errors.append('Invalid Source document ID')
        elif normal['source_document_id'] and not source_attachment:
            document=db.execute(sa.select(m.document).where(m.document.c.id==normal['source_document_id'])).mappings().first()
            if not document:errors.append('Missing source document')
            elif document['owner_unit_id']!=normal['regulatory_owner_unit_id'] or document['confidentiality_class_id']!=normal['confidentiality_class_id']:
                errors.append('Source document department/classification mismatch')
        if normal['interpretation_owner_user_id'] and normal['regulatory_owner_unit_id']:
            owner=actor_for(db,normal['interpretation_owner_user_id'])
            if not owner.covers(normal['regulatory_owner_unit_id'],{'AUTHOR'}):errors.append('Interpretation contact lacks scoped Author role')
            if owner.user['needs_email_confirmation_flag'] or owner.user['needs_department_selection_flag']:
                errors.append('Interpretation contact must complete the work profile')
        identity=(normal['regulator_id'],(normal['official_reference_number'] or normal['title']).casefold())
        if seen is not None:
            if identity in seen:errors.append('Duplicate instrument in source population')
            seen.add(identity)
        if normal['official_reference_number'] and len(normal['official_reference_number'])<=150 and db.execute(sa.select(m.regulatory_instrument.c.id).where(
            m.regulatory_instrument.c.regulator_id==normal['regulator_id'],sa.func.upper(sa.func.trim(m.regulatory_instrument.c.official_reference_number))==normal['official_reference_number'].upper())).first():errors.append('Official reference already registered')
        try:InstrumentInput(**normal)
        except Exception:errors.append('Invalid field length, materiality or required value')
        if any(word in data.get('title','').lower() for word in ['multiple obligations','combined obligations']):errors.append('Combined obligations require decomposition in Week 4')
        if data.get('title','').casefold().startswith('example only'):
            errors.append('Replace the example with an actual regulatory record before importing')
    elif kind=='clause':
        normal={'version_id':required('instrument_version_id'),'code':data.get('clause_reference') or None,
            'heading':data.get('heading') or None,'clause_text':required('clause_text'),
            'internal_interpretation':data.get('internal_interpretation') or None,
            'source_page_reference':data.get('source_page_reference') or None,
            'source_clause_reference':data.get('source_clause_reference') or None,'parent_clause_id':data.get('parent_clause_id') or None}
        version=db.execute(sa.select(m.instrument_version).where(m.instrument_version.c.id==normal['version_id'])).mappings().first()
        if not version or version['approval_status']!='DRAFT':errors.append('Target version must be an existing Draft')
        if normal['code'] and business_ids.resolve(db,'clause',normal['code'],version_id=normal['version_id']): errors.append('Clause / Para reference already exists in target version')
        if normal['parent_clause_id']:
            parent = db.execute(sa.select(m.regulatory_clause.c.id).where(
                m.regulatory_clause.c.id == normal['parent_clause_id'],
                m.regulatory_clause.c.instrument_version_id == normal['version_id'],
                m.regulatory_clause.c.clause_status != 'DELETED')).first()
            if not parent:
                errors.append('Parent clause must belong to the target Draft edition')
        try:
            ClauseInput(**{key: value for key, value in normal.items() if key != 'version_id'})
        except ValueError:
            errors.append('Invalid clause field length or required value')
        identity=(normal['version_id'],normal['code'])
        if seen is not None and normal['code']:
            if identity in seen:errors.append('Duplicate clause / para reference in source population')
            seen.add(identity)
    elif kind=='obligation':
        statement=required('statement');required('title');required('instrument_reference');required('clause_reference')
        unit=lookup(m.organisational_unit,'department_code');owner=lookup(m.user,'owner_username','username')
        if unit and owner and not actor_for(db,owner).covers(unit,{'BUSINESS_OWNER'}):errors.append('Invalid Business Owner for the mapped department')
        if ';' in statement or '\n' in statement or data.get('combined_obligation_flag','').lower() in {'1','true','yes'}:
            errors.append('Potential combined obligations: content owner must decompose and validate separate requirements')
        identity=(data.get('instrument_reference','').upper(),data.get('clause_reference','').upper(),statement.casefold())
        if seen is not None:
            if identity in seen:errors.append('Duplicate obligation statement and regulatory source')
            seen.add(identity)
    else:errors.append('Unrecognised entity_type; choose instrument, clause or obligation')
    if kind=='instrument':
        signature=[kind,normal.get('regulator_id'),' '.join((normal.get('official_reference_number') or normal.get('title') or '').split()).casefold()]
    elif kind=='clause':
        signature=[kind,normal.get('version_id'),normal.get('code') or [normal.get('source_page_reference'),normal.get('clause_text')]]
    else:
        signature=[kind,data.get('instrument_reference','').upper(),data.get('clause_reference','').upper(),' '.join(data.get('statement','').split()).casefold()]
    fingerprint=hashlib.sha256(json.dumps(signature,sort_keys=True).encode()).hexdigest()
    if seen is not None:
        if fingerprint in seen:errors.append('Duplicate source record in staged population')
        seen.add(fingerprint)
    return {'entity_type':kind,'normalised':normal,'errors':sorted(set(errors)),'fingerprint':fingerprint,
        'load_available':kind in {'instrument','clause'},
        'deferred_note':'Use Obligations → Import obligations for the governed obligation workbook. This source import loads regulatory instruments and clauses only.' if kind=='obligation' else None}


def stage(db,actor,filename,data,source_system,storage,source_files=(),replaces_batch_id=None):
    actor.require({'AUTHOR'})
    if not any(g['role_code']=='AUTHOR' and g['global_scope_flag'] for g in actor.grants):raise HTTPException(403,'Migration staging requires a global Regulatory Author.')
    rows=parse_source(filename,data)
    from . import combined_import
    if replaces_batch_id:
        from . import import_discard
        require_migration(actor, {'AUTHOR'})
        replacement, ignored = import_discard.prepare_replacement(db, actor, replaces_batch_id, rows)
        return combined_import.stage(db, actor, filename, data, rows, source_system, storage, source_files,
            replacement=replacement, ignore_reservations=ignored)
    if combined_import.is_combined(rows,source_files):
        return combined_import.stage(db,actor,filename,data,rows,source_system,storage,source_files)
    file_hash=hashlib.sha256(data).hexdigest()
    if db.execute(sa.select(m.migration_batch.c.id).where(m.migration_batch.c.file_hash==file_hash)).first():raise HTTPException(409,'This exact source file has already been staged. Open its existing batch.')
    identifier=new_id();seen=set();at=now()
    prior = sa.select(m.migration_row.c.validation_errors).join(m.migration_batch,
        m.migration_batch.c.id == m.migration_row.c.batch_id).where(m.migration_row.c.validation_status != 'LOADED',
        m.migration_batch.c.record_status != migration_work.REPLACEMENT_PENDING)
    for previous in db.execute(prior).scalars():
        profile=json.loads(previous or '{}')
        if profile.get('fingerprint'):seen.add(profile['fingerprint'])
    db.execute(m.migration_batch.insert().values(id=identifier,code='MIG-'+identifier[:12],source_file=filename,
        file_hash=file_hash,uploaded_by=actor.id,uploaded_at=at,source_count=len(rows),pending_count=len(rows),record_status='PROFILED'))
    for sheet,number,raw in rows:
        result=normalise(db,raw,seen)
        if result.get('deferred_note'):
            result['errors'].append(result['deferred_note'])
        # A physical row identity retains every occurrence, including duplicates.
        legacy=hashlib.sha256((file_hash+':'+sheet+':'+str(number)).encode()).hexdigest()
        db.execute(m.migration_row.insert().values(id=new_id(),batch_id=identifier,sheet_name=sheet,row_number=number,
            source_system=source_system,legacy_id=legacy,source_payload=json.dumps(raw,default=str),
            validation_status='CORRECTION_REQUIRED' if result['errors'] else migration_work.READY,validation_errors=json.dumps(result)))
    from .source_documents import preserve_bytes
    preserve_bytes(db,storage,identifier,filename,data,staging=True)
    audit(db,actor,'migration',identifier,'SOURCE_STAGED',new={'file':filename,'sha256':file_hash,'rows':len(rows)})
    return {'id':identifier}


def require_migration(actor,roles={'AUTHOR','REVIEWER'}):
    if not any(migration_work.has_global_role(actor,role) for role in roles): raise HTTPException(403,'A global content role is required for migration data.')

def require_active_batch(batch):
    if batch['record_status'] in (migration_work.DISCARDED, migration_work.REPLACEMENT_PENDING):
        raise HTTPException(409, 'Open an active import batch. Confirm a pending replacement before saving it as Draft.')


def normalise_earlier_preview(row):
    if row['validation_status'] not in migration_work.SAVE_READY_STATUSES:
        return
    profile = row['profile']
    if not profile.get('load_available', True) and profile.get('deferred_note'):
        profile['errors'] = list(dict.fromkeys([*profile.get('errors', ()), profile['deferred_note']]))
    row['validation_status'] = ('CORRECTION_REQUIRED' if profile.get('errors') or not profile.get('load_available', True)
                                else migration_work.READY)

def batch_detail(db,actor,identifier):
    require_migration(actor)
    batch=repo.one(db,m.migration_batch,identifier)
    if batch['record_status'].startswith('OBL_'):raise HTTPException(404,'Open this batch in Obligation imports.')
    if batch['record_status'].startswith('HIST_'):raise HTTPException(404,'Open this batch in Historical compliance imports.')
    from . import combined_import, import_discard
    discarded = batch['record_status'] == migration_work.DISCARDED
    provisional = batch['record_status'] == migration_work.REPLACEMENT_PENDING
    uploader = actor.id == batch['uploaded_by']
    if provisional and not uploader:
        raise HTTPException(404, 'Replacement previews are available to the uploading Author.')
    rows=[dict(r) for r in db.execute(sa.select(m.migration_row).where(m.migration_row.c.batch_id==identifier).order_by(m.migration_row.c.sheet_name,m.migration_row.c.row_number)).mappings()]
    for row in rows:
        row['profile'] = json.loads(row['validation_errors'] or '{}')
        row['source'] = json.loads(row['source_payload'])
        normalise_earlier_preview(row)
    saved_editions = sorted({row['profile']['target_version_id'] for row in rows
        if row['validation_status'] == 'LOADED' and row['profile'].get('target_version_id')})
    edition_statuses = {}
    edition = m.instrument_version.c
    for start in range(0, len(saved_editions), 500):
        edition_statuses.update(dict(db.execute(sa.select(edition.id, edition.approval_status)
            .where(edition.id.in_(saved_editions[start:start + 500]))).all()))
    for row in rows:
        if row['validation_status'] == 'LOADED':
            row['target_version_status'] = edition_statuses.get(row['profile'].get('target_version_id'))
    populations=Counter(r['validation_status'] for r in rows)
    notes = combined_import.manifest(batch) or {}
    combined = bool(notes)
    discarded_rows = notes.get('discarded_rows', 0)
    active = not (discarded or provisional)
    author=migration_work.has_global_role(actor,'AUTHOR')
    can_discard = combined and author and uploader and import_discard.can_discard(rows)
    uploader_name=db.execute(sa.select(m.user.c.full_name).where(m.user.c.id==batch['uploaded_by'])).scalar_one()
    result={'batch':batch,'rows':rows,'populations':dict(populations),'reconciled':len(rows)+discarded_rows==batch['source_count'],
        'uploader_name':uploader_name,
        'discarded':discarded, 'discarded_rows':discarded_rows, 'active_source_count':len(rows),
        'replacement_batch_id':notes.get('replacement_batch_id'),
        'permissions':{'can_load':active and author and uploader and bool(populations[migration_work.READY]),
            'can_refresh':active and author and uploader and combined,
            'can_discard':can_discard, 'can_replace':active and can_discard}}
    if provisional:
        result['replacement'] = {**notes['replacement'], 'eligible': bool(rows) and set(populations) == {migration_work.READY}}
    if discarded:
        result.update(combined=True, groups=[], sources=[], entity_counts={})
    elif combined:
        result.update(combined_import.preview(db,actor,batch,rows))
    return result


def profiling_csv(db,data):
    rows=data['rows']
    profiles=[row['profile'] for row in rows]
    mapped=[profile.get('normalised') or {} for profile in profiles]
    master_fields=(
        ('regulator_id','Regulator',m.regulator.c.name),
        ('instrument_type_id','Instrument type',m.instrument_type.c.name),
        ('primary_domain_id','Primary domain',m.regulatory_domain.c.name),
        ('regulatory_owner_unit_id','Regulatory department',m.organisational_unit.c.name),
        ('interpretation_owner_user_id','Interpretation contact',m.user.c.full_name),
        ('confidentiality_class_id','Confidentiality',m.confidentiality_class.c.name),
    )
    names={key:reference_values(db,column,(value.get(key) for value in mapped))
           for key,_,column in master_fields}
    secondary_domains=reference_values(db,m.regulatory_domain.c.name,
        (identifier for value in mapped for identifier in value.get('secondary_domain_ids',[])))
    version_ids=[profile.get('target_version_id') or (value.get('version_id') if row['target_entity_id'] else None)
                 for row,profile,value in zip(rows,profiles,mapped)]
    edition_instruments=reference_values(db,m.instrument_version.c.instrument_id,version_ids)
    instrument_ids=[
        row['target_entity_id'] if row['target_entity_type']=='instrument'
        else profile.get('target_instrument_id') or edition_instruments.get(version_id)
        for row,profile,version_id in zip(rows,profiles,version_ids)
    ]
    instrument_codes=reference_values(db,m.regulatory_instrument.c.code,instrument_ids)
    clause_ids=[row['target_entity_id'] for row in rows if row['target_entity_type']=='clause']
    clauses=reference_values(db,m.regulatory_clause.c.code,clause_ids)
    headings=reference_values(db,m.regulatory_clause.c.heading_only_flag,clause_ids)
    heading_titles=reference_values(db,m.regulatory_clause.c.heading,(key for key,value in headings.items() if value))
    editions=reference_values(db,m.instrument_version.c.version_number,version_ids)
    documents=reference_values(db,m.document.c.file_name,(profile.get('loaded_source_document_id') for profile in profiles))
    proposals=reference_values(db,m.notification_link.c.approval_status,
        ((profile.get('family_proposal') or {}).get('id') for profile in profiles))
    mapped_fields=(
        ('short_title','Short title'),('issue_date','Issue date'),('effective_date','Effective date'),
        ('applicability_date','Applicability date'),('materiality','Materiality'),('keywords','Keywords'),
        ('source_clause_reference','Source clause / para number'),('source_page_reference','Source page reference'),
        ('clause_text','Original regulatory text'),('internal_interpretation','Bank interpretation'),
    )
    headers=('Source file','Sheet','Row','Source system','Readiness','Findings','Imported title or heading',
             *(heading for _,heading,_ in master_fields),'Additional affected domains','Official reference number',
             *(heading for _,heading in mapped_fields),
             'Target type','Target instrument reference','Target clause reference or heading','Import reference',
             'Existing register reference','Source edition','Clause import reference','Parent clause reference',
             'Loaded source document','Parent notification','Relationship','Relationship effective date','Relationship proposal status')
    values=[]
    for row,profile,value,instrument,version_id in zip(rows,profiles,mapped,instrument_ids,version_ids):
        family=profile.get('family_link') or {}
        source=row['source']
        target=row['target_entity_id']
        clause=target if row['target_entity_type']=='clause' else None
        proposal=(profile.get('family_proposal') or {}).get('id')
        values.append((
            data['batch']['source_file'],row['sheet_name'],row['row_number'],row['source_system'],
            READINESS_LABELS.get(row['validation_status'], label(row['validation_status'])),'; '.join(profile.get('errors',[])),
            value.get('title') or value.get('heading') or source.get('title') or source.get('heading'),
            *(names[key].get(value.get(key)) for key,_,_ in master_fields),
            '; '.join(secondary_domains[key] for key in value.get('secondary_domain_ids',[]) if key in secondary_domains),
            value.get('official_reference_number') or source.get('official_reference_number'),
            *(value.get(key) for key,_ in mapped_fields),
            label(row['target_entity_type'] or profile.get('entity_type')),instrument_codes.get(instrument),
            heading_titles.get(clause) if headings.get(clause) else clauses.get(clause),
            profile.get('group_reference'),row['legacy_id'],
            editions.get(version_id) or profile.get('edition_number'),
            profile.get('clause_reference'),profile.get('parent_reference'),documents.get(profile.get('loaded_source_document_id')),
            family.get('parent_reference'),label(family.get('relationship_type')),family.get('effective_from'),label(proposals.get(proposal)),
        ))
    return csv_bytes(('Regulatory import profiling',headers,values))


def load_batch(db,actor,identifier,storage=None,payload=None):
    require_migration(actor,{'AUTHOR'});batch=repo.one(db,m.migration_batch,identifier,lock=True)
    if batch['record_status'].startswith('OBL_'):raise HTTPException(404,'Open this batch in Obligation imports.')
    if batch['record_status'].startswith('HIST_'):raise HTTPException(404,'Open this batch in Historical compliance imports.')
    require_active_batch(batch)
    if actor.id != batch['uploaded_by']:
        raise HTTPException(403, 'Only the uploading Regulatory Author can save this import as Draft.')
    from . import combined_import
    if combined_import.manifest(batch):return combined_import.load(db,actor,batch,storage,payload)
    if payload and payload.group_references is not None:
        raise HTTPException(422, 'Group selection is available for combined workbooks. This register saves all rows marked Ready to save.')
    rows = db.execute(sa.select(m.migration_row).where(m.migration_row.c.batch_id == identifier,
        m.migration_row.c.validation_status.in_(migration_work.SAVE_READY_STATUSES))
        .order_by(m.migration_row.c.sheet_name, m.migration_row.c.row_number).with_for_update()).mappings().all()
    if storage:
        from .storage import stored_path
        workbook = stored_path(storage, identifier, batch['source_file'], staging=True)
        if not workbook.is_file() or hashlib.sha256(workbook.read_bytes()).hexdigest() != batch['file_hash']:
            raise HTTPException(409, 'The stored source register failed its integrity check.')
    plans = []
    for row in rows:
        previous = json.loads(row['validation_errors'] or '{}')
        if previous.get('errors') or not previous.get('load_available', True):
            continue
        result = normalise(db, json.loads(row['source_payload']))
        if result['errors'] or not result['load_available']:
            findings = ' '.join(result['errors']) or result['deferred_note']
            raise HTTPException(409, f"{row['sheet_name']} row {row['row_number']} is no longer ready to save. {findings}")
        plans.append((row, {**previous, **result}))
    if not plans:
        raise HTTPException(409, 'No rows are ready to save as Draft. Correct the workbook findings first.')
    for row, result in plans:
        values = dict(result['normalised'])
        entity = result['entity_type']
        if entity == 'instrument':
            loaded = repo.create_instrument(db, actor, InstrumentInput(**values), imported=True)
            result.update(target_instrument_id=loaded['id'], target_version_id=loaded['version_id'],
                loaded_source_document_id=values['source_document_id'])
        else:
            version_id = values.pop('version_id')
            loaded = repo.add_clause(db, actor, version_id, ClauseInput(**values), imported=True)
            version = repo.one(db, m.instrument_version, version_id)
            result.update(target_instrument_id=version['instrument_id'], target_version_id=version_id,
                loaded_source_document_id=version['source_document_id'])
        db.execute(m.migration_row.update().where(m.migration_row.c.id == row['id']).values(validation_status='LOADED',
            target_entity_type=entity, target_entity_id=loaded['id'], loaded_at=now(), validation_errors=json.dumps(result)))
    count = len(plans)
    loaded=db.execute(sa.select(sa.func.count()).select_from(m.migration_row).where(m.migration_row.c.batch_id==identifier,m.migration_row.c.validation_status=='LOADED')).scalar_one()
    db.execute(m.migration_batch.update().where(m.migration_batch.c.id==identifier).values(loaded_count=loaded,pending_count=batch['source_count']-loaded,record_status='LOADED' if loaded==batch['source_count'] else 'PARTIALLY_LOADED',reconciliation_notes='Every loaded row retains its original file, sheet, row, payload, validation and target ID. All targets start Draft.'))
    audit(db,actor,'migration',identifier,'DRAFTS_LOADED',new={'loaded_now':count,'loaded_total':loaded})
    return {'loaded':count,'total':loaded}
