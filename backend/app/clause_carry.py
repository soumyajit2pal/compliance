"""Map verified clause revisions into a Draft without crossing parent edges."""
import sqlalchemy as sa
from fastapi import HTTPException
from . import models as m, repository as repo
from .events import new_id,audit
from .schemas import ClauseInput
from .clause_wording import hydrate_wording


def record_lineage(db, actor, version_id, source_id, target_id, basis):
    db.execute(m.clause_carry_forward.insert().values(id=new_id(), source_clause_id=source_id,
        target_clause_id=target_id, target_version_id=version_id, created_by=actor.id, basis=basis))


def carry_into_new_version(db, actor, version_id, source_version, target_document_id, selected_ids):
    """Copy selected source clauses and their parent paths inside the version transaction."""
    from .clause_interpretations import apply_approved

    table = m.regulatory_clause
    rows = [dict(row) for row in db.execute(sa.select(table).where(
        table.c.instrument_version_id == source_version['id'], table.c.approval_status == 'APPROVED',
        table.c.clause_status != 'DELETED').order_by(table.c.clause_level, table.c.sequence_number, table.c.id)).mappings()]
    by_id = {row['id']: row for row in rows}
    selected = set(selected_ids)
    if len(selected) != len(selected_ids) or any(
            identifier not in by_id or by_id[identifier]['heading_only_flag'] for identifier in selected):
        raise HTTPException(422, 'Select each approved clause from the edition being superseded only once.')

    ordered = {}
    for row in rows:
        if row['id'] not in selected:
            continue
        chain = {}
        identifier = row['id']
        while identifier and identifier not in ordered:
            if identifier in chain or identifier not in by_id:
                raise HTTPException(422, 'A selected clause has an incomplete or circular parent path in the approved edition.')
            parent = by_id[identifier]
            if not parent['heading_only_flag'] and identifier not in selected:
                raise HTTPException(422, 'Select the parent clause as well, or clear its child clauses before carrying them forward.')
            chain[identifier] = parent
            identifier = parent['parent_clause_id']
        ordered.update(reversed(list(chain.items())))

    same_source = source_version['source_document_id'] == target_document_id
    if same_source:
        apply_approved(db, ordered.values())
    else:
        hydrate_wording(db, ordered.values())
    basis = f"Carried forward when creating a Draft from edition {source_version['version_number']}."
    copies = {}
    fields = ClauseInput.model_fields.keys() - {'code', 'parent_clause_id', 'sequence_number', 'internal_interpretation'}
    for identifier, row in ordered.items():
        values = {key: row[key] for key in fields}
        values['parent_clause_id'] = copies.get(row['parent_clause_id'])
        if same_source and row['interpretation_status'] == 'APPROVED':
            values['internal_interpretation'] = row['internal_interpretation']
        target = repo.add_clause(db, actor, version_id, ClauseInput(**values),
                                 generated_heading=bool(row['heading_only_flag']), carried_from=row)['id']
        record_lineage(db, actor, version_id, identifier, target, basis)
        copies[identifier] = target
    count = sum(not row['heading_only_flag'] for row in ordered.values())
    audit(db, actor, 'version', version_id, 'CLAUSES_CARRIED_FORWARD',
          new={'source_version_id': source_version['id'], 'clause_count': count}, reason=basis)
    return count

def candidates(db,actor,version_id):
    version,instrument=repo.read_version(db,actor,version_id)
    actor.require({'AUTHOR'},instrument['regulatory_owner_unit_id'])
    if version['approval_status']!='DRAFT':
        raise HTTPException(409,'Only Draft editions can receive carried clauses.')
    versions={row['id']:dict(row) for row in db.execute(sa.select(m.instrument_version).where(
        m.instrument_version.c.instrument_id==instrument['id'],m.instrument_version.c.approval_status=='APPROVED',
        m.instrument_version.c.effective_from<version['effective_from'])).mappings()}
    clauses=[dict(row) for row in db.execute(sa.select(m.regulatory_clause).where(
        m.regulatory_clause.c.instrument_version_id.in_(list(versions)),m.regulatory_clause.c.approval_status=='APPROVED',
        m.regulatory_clause.c.clause_status!='DELETED')).mappings()] if versions else []
    hydrate_wording(db, clauses)
    copied={row['source_clause_id']:row['target_clause_id'] for row in db.execute(sa.select(m.clause_carry_forward).where(
        m.clause_carry_forward.c.target_version_id==version_id)).mappings()}
    return {'versions':list(versions.values()),'clauses':clauses,'already_carried':copied}

def carry(db,actor,version_id,payload):
    version,instrument=repo.read_version(db,actor,version_id,lock=True)
    available=candidates(db,actor,version_id)
    if not payload.verified_in_target_source:
        raise HTTPException(422,'Confirm the wording and every citation against the target source document.')
    by_id={row['id']:row for row in available['clauses']}
    source=by_id.get(payload.source_clause_id)
    if not source: raise HTTPException(422,'Choose an approved earlier clause of this instrument.')
    chain=[];seen=set();current=source
    while current:
        if current['id'] in seen: raise HTTPException(422,'The earlier hierarchy contains a cycle.')
        seen.add(current['id']);chain.append(current)
        parent_id=current['parent_clause_id'];current=by_id.get(parent_id)
        if parent_id and (not current or current['instrument_version_id']!=source['instrument_version_id']):
            raise HTTPException(422,'The complete approved ancestor chain is required.')
    chain.reverse();copies=available['already_carried']
    entries={entry.source_clause_id:entry for entry in payload.entries}
    if len(entries)!=len(payload.entries) or set(entries)!={row['id'] for row in chain if row['id'] not in copies}:
        raise HTTPException(422,'Verify exactly the missing parent chain, from its root to the selected clause.')
    parent=None;created=[]
    for old in chain:
        if old['id'] in copies:
            existing=repo.one(db,m.regulatory_clause,copies[old['id']])
            if existing['instrument_version_id']!=version_id or existing['parent_clause_id']!=parent:
                raise HTTPException(409,'A carried parent has changed; review the Draft hierarchy before reusing it.')
            parent=existing['id'];continue
        entry=entries[old['id']]
        values=entry.model_dump(exclude={'source_clause_id'})
        heading = bool(old.get('heading_only_flag'))
        values.update(parent_clause_id=parent,internal_interpretation=None,
            heading_only_flag=heading,
            **{key:bool(old[key]) for key in ['mandatory_flag','conditional_flag','reporting_flag','disclosure_flag','retention_flag']})
        target=repo.add_clause(db,actor,version_id,ClauseInput(**values),generated_heading=heading,carried_from=old)['id']
        record_lineage(db,actor,version_id,old['id'],target,payload.basis)
        copies[old['id']]=target;created.append(target);parent=target
    audit(db,actor,'version',version_id,'CLAUSE_CHAIN_CARRIED',new={'source_clause_id':source['id'],'target_clause_id':parent,'created_clause_ids':created},reason=payload.basis)
    return {'id':parent,'created_clause_ids':created,'instrument_id':instrument['id'],'version_id':version_id}
