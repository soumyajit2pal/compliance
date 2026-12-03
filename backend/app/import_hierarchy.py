"""Compile Excel hierarchy columns into same-edition clause references."""
import hashlib
import json
import re

from .import_template import CLAUSES_SHEET, HIERARCHY_FIELDS, canonical_header

GENERATED_SHEET = 'Generated headings'
PATH_KEYS = tuple(field[0] for field in HIERARCHY_FIELDS)
MANUAL = 'enter manually'
AUTOMATIC = 'use source hierarchy'


def path_for(data):
    chapter, section, paragraph, subparagraph, item = (data.get(key, '') for key in PATH_KEYS)
    return chapter, section, paragraph, subparagraph.removeprefix('(').removesuffix(')'), item.removeprefix('(').removesuffix(')')


def placement(data):
    return data.get('clause_placement', '').casefold()


def chapter_path(path):
    return (path[0], '', '', '', '')


def manual_fields_conflict(data):
    return any(data.get(key) for key in PATH_KEYS[1:])


def path_key(group, path):
    return group, (' '.join(path[0].split()).casefold(), *path[1:])


def source_number(path):
    paragraph, subparagraph, item = path[2:]
    suffix = ''.join(f'({value})' for value in (subparagraph, item) if value)
    return paragraph + suffix


def heading_for(path):
    if path[4]:
        return ''
    if path[3]:
        return f'Subparagraph {source_number(path)}'
    if path[2]:
        return f'Paragraph {path[2]}'
    return path[1] or path[0]


def key_for(group, path):
    encoded = json.dumps([group, path], ensure_ascii=False).encode()
    return 'PATH-' + hashlib.sha256(encoded).hexdigest()


def inputs(rows):
    for sheet, number, raw in rows:
        if sheet not in {CLAUSES_SHEET, GENERATED_SHEET}:
            continue
        data = {canonical_header(k): str(v).strip() if v is not None else '' for k, v in raw.items()}
        path = path_for(data)
        if placement(data) or any(data.get(key) for key in PATH_KEYS):
            yield (sheet, number), raw, data, path


def path_errors(data, path):
    errors = []
    chapter, _, paragraph, subparagraph, item = path
    if not chapter:
        errors.append('Enter Chapter.')
    if (subparagraph or item) and not paragraph:
        errors.append('Enter Paragraph for a subparagraph or item.')
    if item and not subparagraph:
        errors.append('Enter Subparagraph for this Item. For a direct child such as 4(i), enter (i) in Subparagraph and leave Item blank.')
    if any(data.get(key) and not re.fullmatch(r'(?:[\w.-]+|\([\w.-]+\))', data[key]) for key in PATH_KEYS[3:]):
        errors.append('Enter just the Subparagraph and Item labels, for example (1) and (i).')
    return errors


def ancestors(path):
    last = max((i for i, value in enumerate(path) if value), default=0)
    return [path[:index + 1] + ('',) * (len(path) - index - 1)
            for index in range(last) if path[index]]


def branch_key(parent, reference, heading):
    if parent is None and not reference:
        heading = ' '.join((heading or '').split()).casefold()
    return parent, reference or None, None if reference else heading


def chapter_heading(row):
    return bool(row.get('heading_only_flag') and not row.get('parent_clause_id')
                and not row.get('source_clause_reference') and row.get('heading'))


def branch_root(identifier, clauses):
    visited = set()
    while identifier and identifier not in visited:
        row = clauses.get(identifier)
        if row is None:
            return None
        if not row['parent_clause_id']:
            return identifier
        visited.add(identifier)
        identifier = row['parent_clause_id']
    return None


def expand(rows):
    """Retain original rows and persist generated headings for review and loading."""
    entries = list(inputs(rows))
    explicit = {path_key(data.get('import_reference'), path) for _, _, data, path in entries if placement(data) != MANUAL}
    generated = {}
    for _, _, data, path in entries:
        group = data.get('import_reference')
        if not group or not path[0]:
            continue
        if placement(data) == MANUAL:
            parents = [] if manual_fields_conflict(data) else [chapter_path(path)]
        else:
            parents = ancestors(path) if not path_errors(data, path) else []
        for parent in parents:
            key = path_key(group, parent)
            if key not in explicit and key not in generated:
                generated[key] = {'import_reference': group, **dict(zip(PATH_KEYS, parent))}
    return [*rows, *((GENERATED_SHEET, index, raw) for index, raw in enumerate(generated.values(), 1))]


def project(rows):
    entries = list(inputs(rows))
    references = {}
    duplicate_paths = set()
    for _, _, data, path in entries:
        if placement(data) == MANUAL:
            continue
        group = data.get('import_reference')
        key = path_key(group, path)
        if key in references:
            duplicate_paths.add(key)
        references[key] = data.get('clause_import_reference') or key_for(group, path)

    projected = {}
    for location, raw, data, path in entries:
        group = data.get('import_reference')
        mode = placement(data)
        if mode == MANUAL:
            errors = ['Leave Section, Paragraph, Subparagraph and Item blank when using Enter manually.'] if manual_fields_conflict(data) else []
            if path[0] and not errors:
                chapter = references.get(path_key(group, chapter_path(path)))
                if chapter:
                    data['manual_chapter_reference'] = chapter
                    data['parent_import_reference'] = data.get('parent_import_reference') or chapter
                else:
                    errors.append('The chapter could not be resolved in this imported record.')
            projected[location] = (data, errors, False)
            continue
        errors = path_errors(data, path)
        if mode and mode != AUTOMATIC:
            errors.append('For Clause placement, choose Use source hierarchy or Enter manually.')
        if any(isinstance(value, float) for key, value in raw.items() if canonical_header(key) in PATH_KEYS):
            errors.append('Enter hierarchy numbers as text to preserve values such as 5.10.')
        if data.get('parent_import_reference') or data.get('source_clause_reference'):
            errors.append('Leave Parent clause reference and Source clause / para number blank when using hierarchy columns.')
        if path_key(group, path) in duplicate_paths:
            errors.append('Multiple rows use this chapter, section, paragraph, subparagraph and item path.')

        parents = ancestors(path)
        heading = heading_for(path)
        generated = location[0] == GENERATED_SHEET
        number = source_number(path)
        page_reference = data.get('source_page_reference', '')
        if not page_reference and not generated:
            page_reference = ' › '.join(part for part in (path[0], path[1], number) if part)
        if path[4] and not data.get('heading'):
            errors.append('Enter a Clause heading for this item.')
        projected[location] = ({
            **data,
            'clause_import_reference': data.get('clause_import_reference') or key_for(group, path),
            'parent_import_reference': references.get(path_key(group, parents[-1]), '') if parents else '',
            'source_clause_reference': number,
            'source_page_reference': page_reference,
            'heading': data.get('heading') or heading,
        }, errors, generated)
    return projected
