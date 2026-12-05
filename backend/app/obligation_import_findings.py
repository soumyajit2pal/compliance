"""Workbook findings with retained worksheet coordinates and entered values."""
from collections import Counter, defaultdict
from datetime import date
import json

from openpyxl.utils import get_column_letter
from pydantic import TypeAdapter
import sqlalchemy as sa

from . import models as m, obligation_import_template as excel
from .access import RoleScopeDenied
from .organisation_labels import units_with_labels


AUTHOR = 'Uploading Author'
ACCESS_ADMIN = 'Uploading Author or access administrator'
SOURCE_AUTHOR = 'Uploading Author or Author of the source document'

DATE_FIELDS = {'effective_from', 'effective_to', 'next_review_date', 'task_due_date'}
DATE_VALUE = TypeAdapter(date)
GROUP_REVIEW_DATES = 'Review dates must be on or after the effective start.'
FIELD_BY_BUSINESS_MESSAGE = {
    'Effective to must be later than Effective from (exclusive end).': 'effective_to',
    'Due date must be on or after Effective from.': 'task_due_date',
    'Choose an affected regulatory domain from the primary instrument.': 'primary_domain_id',
    'Each source clause may be linked once; keep the primary source separate.': 'supporting_clause_ids',
}
GROUP_ACTIONS = {
    'add an obligations row for this import reference':
        'Add the missing Obligations row with this import reference, or match the reference on each affected row to an existing Obligations row.',
    'keep one obligations row for this import reference':
        'Keep one Obligations row for this reference. Give separate obligations their own references and update the related Owners and Applicability rows.',
    'duplicate requirement for the same primary clause':
        'Check the other rows and the Obligations register for the same requirement. Combine department scopes under one obligation or revise the existing obligation through its approval workflow.',
    'enter one regulatory owner per obligation':
        'Keep one Regulatory owner row in Owners. If the uploading Author is eligible and should own the obligation, remove all Regulatory owner rows to use the default.',
    'every cited clause and its source edition must be approved':
        'Check the Primary clause and Supporting clauses on the Obligations sheet. Select the intended approved provisions, or ask the Author of the source document to complete approval before trying again.',
    'a cited clause has been removed':
        'Replace the removed clause in Primary clause or Supporting clauses on the Obligations sheet. Select an available approved provision from a freshly downloaded template.',
    'choose a source provision. document headings only group clauses':
        'Copy the approved provision from the Choices sheet. In Primary clause or Supporting clauses, replace the document heading with that provision.',
    'assign business owners only to departments covered by the obligation':
        'In Owners, select a department covered in Applicability. If the obligation also covers another department, record its applicable scope in Applicability before assigning its Business owner.',
    'use department business owners for this obligation':
        'Record the covered departments in Applicability and put each Business owner on a separate row in Owners.',
    'choose the parent department for business accountability':
        'If the workbook has a legacy business department column, use the parent department there. Record the applicable sub-department in Applicability.',
    'the primary business owner must match the accountable business department':
        'In Owners, match the primary Business owner to the accountable business department, or use the current template to assign Business owners by department.',
    'choose at most one primary business owner':
        'In the legacy Owners sheet, mark only one Business owner as primary. Use the current template to assign Business owners by department.',
    'the primary regulatory owner must belong to the lead regulatory department scope':
        'Select an eligible Author in the lead department shown for the Regulatory domain in References. Leave Owner department blank on the Regulatory owner row.',
    'choose at most one primary regulatory owner':
        'In Owners, keep only one Regulatory owner for the reference. Leave Owner department blank to use the department derived from the Regulatory domain.',
    'the reviewer ownership row must match the named compliance reviewer and lead department':
        'Name the Compliance reviewer on the Obligations sheet. Remove the duplicate reviewer assignment from Owners when using the current template.',
    'remove an optional owner assignment to make room':
        'Remove an optional assignment from Owners to leave room for both the Regulatory owner and Compliance reviewer.',
    'the product must be available during the obligation period':
        'Check Product on the Applicability sheet. Use a product active on Effective from, or correct the effective date if the workbook has the wrong date.',
    'do not repeat the same owner assignment':
        'In Owners, keep one row for each combination of assigned role, owner department and named owner.',
    'assess each applicability scope once':
        'In Applicability, keep one row per distinct scope. Combine repeated assessments or correct the details that distinguish them.',
    'an earlier activity reference is unavailable':
        'Describe the covered and excluded activities in Applicability. Remove the obsolete activity reference or use the current template.',
}

FIELD_ACTIONS = {
    'conditions': 'Describe the included and excluded activities in at least 10 characters.',
    'effective_to': 'Enter an end date after Effective from, or leave it blank if the obligation has no end date.',
    'task_due_date': 'Enter a date on or after Effective from for this one-time obligation.',
    'primary_domain_id': 'Choose a Regulatory domain covered by the primary source document. Check References for the lead department.',
    'supporting_clause_ids': 'Use each approved supporting clause once. Keep the primary clause in its own column and separate supporting clauses with semicolons.',
}


class MappingFindings(ValueError):
    def __init__(self, findings):
        self.findings = findings
        super().__init__('; '.join(legacy_message(issue) for issue in findings))


def at_cell(message, row=None, key=None):
    issue = {'message': message}
    if row is None:
        return issue
    sheet, number = row['sheet'], row['number']
    issue.update(sheet=sheet, row=number)
    if key is None:
        return issue
    issue['field'] = excel.label(sheet, key)
    for position, (header, value) in enumerate(row.get('source_values', {}).items(), 1):
        if excel.canonical_header(sheet, header) == key:
            column = get_column_letter(position)
            issue.update(field=header.rstrip('*').strip(), column=column, cell=f'{column}{number}', value=value)
            break
    return issue


def legacy_message(issue):
    field = issue.get('field')
    return f"{field}: {issue['message']}" if field else issue['message']


def _default_guidance(issue, group):
    message = issue['message'].casefold()
    field = issue.get('field')
    key = excel.canonical_header(issue['sheet'], field) if field else None
    if field and 'cell' not in issue and 'field required' in message:
        return f'Add the {field} column from the current template and fill it in on the affected row.', AUTHOR
    if message.startswith(('choose a department for the regulatory lead', 'set an effective domain owner')):
        return (
            'Ask the access administrator to configure the Regulatory domain’s effective lead department or the active Compliance department, then check the workbook again.',
            ACCESS_ADMIN,
        )
    if message == RoleScopeDenied.message.casefold():
        return (
            'Ask the access administrator to check the uploader’s Author scope and the named assignees’ roles and department access. Use the workbook findings to confirm the intended department and assignments.',
            ACCESS_ADMIN,
        )
    if 'not found in your authorised area' in message or 'authorised access to all cited sources' in message:
        return (
            'Confirm the source references and ask the access administrator to verify access to the cited sources before retrying.',
            ACCESS_ADMIN,
        )
    if message in {'record not found.', 'choose an active reference record.',
                   'choose a reference record effective on the current date.'}:
        return (
            'Check the referenced selections in the affected rows and use current values from Choices. If the intended reference should still be available, ask the administrator who manages that portal record to verify it.',
            'Uploading Author or master data administrator',
        )
    if message.startswith('each reference needs exactly one atomic obligations row'):
        prefix = 'keep one obligations row for this import reference' if sum(
            row['sheet'] == 'Obligations' for row in group
        ) > 1 else 'add an obligations row for this import reference'
        return GROUP_ACTIONS[prefix], AUTHOR
    for prefix, action in GROUP_ACTIONS.items():
        if message.removeprefix('owners: ').startswith(prefix):
            responsible = SOURCE_AUTHOR if prefix.startswith(('every cited clause', 'choose a source provision')) else AUTHOR
            return action, responsible
    if message == GROUP_REVIEW_DATES.casefold():
        return 'Set each affected review date on or after Effective from. Correct Effective from if the obligation starts on a different date.', AUTHOR
    if key in DATE_FIELDS and any(word in message for word in ('valid date', 'datetime', 'field required', 'date format')):
        return 'Enter a valid Excel date, DD/MM/YYYY or YYYY-MM-DD.', AUTHOR
    if 'account matches' in message or 'more than one account' in message or 'reference or username' in message:
        location = f' in {field}' if field else ' in the affected owner or reviewer cells'
        return f'Use the person’s exact portal username{location}. Find it in the Person column on the Choices sheet.', AUTHOR
    if 'approved clause from choices' in message and key == 'supporting_clause_ids':
        return 'Replace the unrecognised supporting reference with the intended approved clause from Choices. Keep multiple references separated by semicolons.', AUTHOR
    if 'approved clause from choices' in message:
        return 'Copy the intended approved clause from Choices, including its edition or exact clause reference.', AUTHOR
    if 'this reference identifies multiple records' in message:
        return 'Use the full clause entry from Choices, including its source edition and exact reference.', AUTHOR
    if key == 'basis':
        if '20 characters' in message:
            return 'Explain in at least 20 characters why this department falls outside the requirement.', AUTHOR
        if '10 characters' in message:
            return 'Explain in at least 10 characters why only some activities are covered. If you chose Applies, you can leave the reason blank.', AUTHOR
    if key in excel.ENUMS:
        return f"Choose one of the options in Choices ({', '.join(excel.ENUMS[key])}).", AUTHOR
    if key and key.endswith('_flag'):
        return 'Use Yes or No in this cell.', AUTHOR
    if key == 'import_reference':
        return 'Enter a reference of 1 to 100 characters and use the same reference on the linked Obligations, Owners and Applicability rows.', AUTHOR
    if key in FIELD_ACTIONS:
        return FIELD_ACTIONS[key], AUTHOR
    if key in excel.CHOICE_LABELS:
        choice = excel.CHOICE_LABELS[key]
        if key in {'user_id', 'compliance_reviewer_user_id'}:
            return 'Choose an eligible person from the Person column on the Choices sheet, or enter their exact portal username.', AUTHOR
        return f'Choose the correct {choice} from the Choices sheet, or use its exact portal reference.', AUTHOR
    if field:
        for name, _, _, guidance, _ in excel.FIELDS.get(issue.get('sheet'), ()):
            if name == key and 'field required' in message:
                return guidance, AUTHOR
        return f'Update {field} to meet the requirement in the finding. Use the How to fill sheet for the expected entry.', AUTHOR
    if 'did not save a detailed finding' in message:
        return 'Give the portal support team the import reference and affected worksheet rows so they can identify the correction.', 'Uploading Author or portal support'
    return 'Review the finding against the affected workbook rows and the How to fill sheet, then upload the corrected workbook.', AUTHOR


def with_guidance(issue, group):
    result = dict(issue)
    if not result.get('action') or not result.get('responsible'):
        action, responsible = _default_guidance(issue, group)
        result['action'] = result.get('action') or action
        if 'access administrator' in result['action'].casefold():
            responsible = ACCESS_ADMIN
        result['responsible'] = result.get('responsible') or responsible
    if 'row' not in result and 'affected_rows' not in result:
        locations = dict.fromkeys((row['sheet'], row['number']) for row in group if row['sheet'] in excel.READ_SHEETS)
        result['affected_rows'] = [{'sheet': sheet, 'row': number} for sheet, number in sorted(locations)]
        if not result['affected_rows']:
            result.pop('affected_rows')
    return result


def for_business_error(message, group):
    key = FIELD_BY_BUSINESS_MESSAGE.get(message)
    if key:
        parent = next((row for row in group if row['sheet'] == 'Obligations'), None)
        return at_cell(message, parent, key)
    if message.startswith(('Assign Business owners only', 'The primary business owner', 'The primary regulatory owner',
                           'Choose at most one primary', 'Remove an optional owner')):
        return with_guidance(at_cell(message), [row for row in group if row['sheet'] in {'Owners', 'Applicability'}])
    if message in {'The product must be available during the obligation period.',
                   'An earlier activity reference is unavailable. Describe the covered activities directly.'}:
        return with_guidance(at_cell(message), [row for row in group if row['sheet'] == 'Applicability'])
    return at_cell(message)


def _duplicate_rows(rows, entries, signature):
    if len(rows) != len(entries):
        return rows
    keys = [signature(entry) for entry in entries]
    counts = Counter(keys)
    return [row for row, key in zip(rows, keys, strict=True) if counts[key] > 1] or rows


def _review_date_finding(message, data, parent, assessments):
    entries = [data, *data.get('applicability', [])]
    rows = [parent, *assessments]
    if len(rows) != len(entries):
        return at_cell(message)
    start = DATE_VALUE.validate_python(data['effective_from'])
    invalid = [row for row, values in zip(rows, entries, strict=True)
               if DATE_VALUE.validate_python(values['next_review_date']) < start]
    if len(invalid) == 1:
        return at_cell(message, invalid[0], 'next_review_date')
    return with_guidance(at_cell(message), invalid)


def schema_findings(error, group):
    by_sheet = defaultdict(list)
    for row in group:
        by_sheet[row['sheet']].append(row)
    parent, = by_sheet['Obligations']
    findings = []
    nested_sheets = {'owners': 'Owners', 'applicability': 'Applicability'}
    for item in error.errors():
        location = item['loc']
        field = location[0] if location else None
        row = parent
        if field in nested_sheets:
            rows = by_sheet[nested_sheets[field]]
            if len(location) < 2 or not isinstance(location[1], int) or location[1] >= len(rows):
                message = excel.error_instruction(item)
                issue = with_guidance(at_cell(message), rows)
                if item['type'] == 'too_long':
                    label = nested_sheets[field]
                    limit = item['ctx']['max_length']
                    issue['action'] = f'Keep at most {limit} {label} rows per obligation.'
                findings.append(issue)
                continue
            row = rows[location[1]]
            field = location[2] if len(location) > 2 else None
        message = excel.error_instruction(item, field)
        if location:
            if field is None and message.startswith('Partial applicability requires conditions'):
                field = 'conditions'
            findings.append(at_cell(message, row, field))
        elif message == GROUP_REVIEW_DATES:
            findings.append(_review_date_finding(message, item['input'], parent, by_sheet['Applicability']))
        elif message == 'Do not repeat the same owner assignment.':
            rows = _duplicate_rows(by_sheet['Owners'], item['input'].get('owners', []), lambda owner: (
                owner.get('owner_role'), owner.get('user_id'), owner.get('org_unit_id')))
            findings.append(with_guidance(at_cell(message), rows))
        elif message == 'Assess each applicability scope once.':
            scope_keys = ('legal_entity_id', 'org_unit_id', 'product_id', 'process_id', 'channel_id',
                          'customer_segment_id', 'geography_id')
            rows = _duplicate_rows(by_sheet['Applicability'], item['input'].get('applicability', []), lambda scope: (
                *(scope.get(key) for key in scope_keys),
                ' '.join((scope.get('conditions') or '').casefold().split()) if scope['applicability_status'] != 'APPLICABLE' else '',
            ))
            findings.append(with_guidance(at_cell(message), rows))
        else:
            findings.append(for_business_error(message, group))
    return findings


def retained_row(row):
    return {
        'sheet': row['sheet_name'],
        'number': row['row_number'],
        'source_values': json.loads(row['source_payload'] or '{}'),
    }


def assignment_finding(db, error, group, *, verify_original=False):
    sheet, field = ('Obligations', 'compliance_reviewer_user_id') if error.owner_index is None else ('Owners', 'user_id')
    rows = [row for row in group if row['sheet'] == sheet]
    position = error.owner_index if error.owner_index is not None else 0
    row = rows[position] if position < len(rows) else None
    issue = at_cell(str(error.detail), row, field)
    user = db.execute(sa.select(m.user.c.username,m.user.c.full_name).where(
        m.user.c.id == error.user_id)).mappings().first()
    if verify_original:
        if 'cell' not in issue or not user:
            return None
        entered = str(issue['value'] or '').strip().casefold()
        aliases = {error.user_id.casefold(), user['username'].casefold(),
                   f"{user['full_name']} ({user['username']})".casefold()}
        if entered not in aliases:
            return None

    # Default Regulatory owners are added by the portal and may have no source cell.
    # Keep a group finding when there is no matching source row/column.
    if 'cell' not in issue:
        issue = at_cell(str(error.detail))
    role = {'REVIEWER': 'Compliance Reviewer'}.get(error.role, error.role.replace('_', ' ').title())
    unit_query = units_with_labels(m.organisational_unit.c.id).subquery()
    department = db.execute(sa.select(unit_query.c.display_name).where(
        unit_query.c.id == error.unit)).scalar_one_or_none()
    department = department or 'the selected department'
    username = user['username'] if user else None
    if 'cell' in issue:
        replacement = f"Replace {issue['field']} with the portal username of an eligible {role} for {department}."
    else:
        replacement = f"Choose an eligible {role} for {department} or arrange the assignment through the access administrator."
    issue['action'] = replacement
    issue['responsible'] = AUTHOR
    if error.scope_denied and username:
        issue['responsible'] = ACCESS_ADMIN
        issue['message'] = f'{username} does not have the {role} role for {department}.'
        if 'cell' in issue:
            issue['action'] = (
                f'{replacement} If {username} is the intended assignee, ask the access administrator '
                f'to grant the {role} role for {department}, then upload the corrected workbook.'
            )
    elif error.detail == 'Your employee profile requires independent approval before workspace access.':
        issue['message'] = "The assigned person's employee profile requires independent approval."
        issue['action'] = f'{replacement} If this is the intended assignee, ask the access administrator to check the pending employee profile approval.'
        issue['responsible'] = ACCESS_ADMIN
    elif error.detail == 'The assigned user must first change their temporary password.':
        issue['action'] = f'{replacement} If this is the intended assignee, ask them to sign in and change their temporary password.'
        issue['responsible'] = 'Uploading Author or named assignee'
    elif error.detail == 'The assigned user must complete account onboarding.':
        issue['action'] = f'{replacement} If this is the intended assignee, ask them to complete their portal onboarding before trying again.'
        issue['responsible'] = 'Uploading Author or named assignee'
    elif error.detail == 'Choose an active recipient.':
        issue['action'] = f'{replacement} If the intended assignee’s account should be active, ask the access administrator to check it.'
        issue['responsible'] = ACCESS_ADMIN
    elif error.detail == 'Maker, reviewer and final approver must be different people.':
        issue['action'] = 'Choose an eligible Compliance reviewer other than the uploading Author or anyone who prepared the obligation.'
    return issue


def recover_legacy(message, group):
    # Historical errors stored the column label and repeated the same message
    # throughout a reference group. Infer a cell only if the stored label
    # identifies one cell in the whole group, without using today's lookups.
    field, separator, instruction = message.partition(':')
    if not separator or '; ' in instruction:
        return for_business_error(message, group)
    matches = []
    for row in group:
        sheet = row['sheet']
        if sheet not in excel.READ_SHEETS:
            continue
        for header in row['source_values']:
            key = excel.canonical_header(sheet, header)
            labels = {header.rstrip('*').strip().casefold(), excel.label(sheet, key).casefold()}
            if field.strip().casefold() in labels:
                matches.append((row, key))
    if len(matches) == 1:
        row, key = matches[0]
        return at_cell(instruction.strip(), row, key)
    return for_business_error(message, group)


def for_preview(rows, current_assignment_check=None):
    groups = defaultdict(list)
    for row in rows:
        if row['validation_status'] == 'CORRECTION_REQUIRED':
            groups[row['profile']['reference']].append(row)
    findings = []
    for reference, rows in groups.items():
        group = [retained_row(row) for row in rows]
        issues = [issue for row in rows for issue in row['profile'].get('findings', ())]
        if not issues:
            unique_messages = dict.fromkeys(message for row in rows for message in row['profile'].get('errors', ()))
            issues = [recover_legacy(message, group) for message in unique_messages]
        if not issues:
            issues = [at_cell('This group requires correction. The original validation did not save a detailed finding.')]
        # Preview may confirm an old generic scope denial without changing the saved findings.
        if current_assignment_check and len(issues) == 1 and issues[0]['message'] == RoleScopeDenied.message and 'sheet' not in issues[0]:
            verified = current_assignment_check(rows)
            if verified:
                issues = [{**verified, 'current_check': True}]
        findings.extend({'reference': reference, **with_guidance(issue, group)} for issue in issues)
    return findings
