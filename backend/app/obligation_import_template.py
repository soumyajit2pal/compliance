"""Screen labels shared by obligation Excel capture, parsing and guidance."""
import io
import math
import re
from copy import copy
from datetime import datetime

from openpyxl import load_workbook
from openpyxl.styles import PatternFill

# key, screen label, required, guidance, illustrative value
FIELDS={
 'Obligations':[
  ('import_reference','Import reference',True,'Choose a workbook reference, such as OBL-001. Repeat it on the related owner and applicability rows. The portal generates the permanent obligation ID.','OBL-001'),
  ('legacy_reference','Existing register reference',False,'Keep the reference from your earlier register, if any.','OLD-REGISTER-001'),
  ('primary_clause_id','Primary clause',True,'Choose an approved source clause from Choices. Its exact edition is retained.','Choose an approved clause from Choices'),
  ('title','Give this requirement a short name',True,'Give this single requirement a short title.','Review customer identification evidence'),
  ('statement','What needs to be done?',True,'Describe one actionable requirement. Split combined requirements into separate obligations.','Review customer identification evidence before opening the account.'),
  ('internal_interpretation','How will your bank carry this out?',True,'Explain how the bank will apply the requirement. Keep original regulatory wording in its source clause.','The onboarding team records and checks the identification evidence.'),
  ('category_id','Category',True,'Choose the category name from Choices.','Choose from Choices'),
  ('frequency_id','When must the task be carried out?',True,'Choose the timing from Choices. The portal derives the Nature classification.','Event-driven'),
  ('task_trigger','What triggers the task?',False,'For Event-driven tasks, describe the event and when to act. Leave blank for other timings.','Before opening each new account'),
  ('task_due_date','Due date',False,'For One-time tasks, enter the deadline if there is one. Use an Excel date, DD/MM/YYYY or YYYY-MM-DD.',''),
  ('primary_domain_id','Regulatory domain',True,'Choose a domain covered by the primary clause’s regulatory document. Find its default lead department in References. The portal uses the domain’s approved owner or the active Compliance department if that owner is unavailable.','Choose from Choices'),
  ('criticality','Obligation criticality',True,'Choose Critical, High, Medium or Low.','High'),
  ('breach_consequence','What happens if this is missed?',True,'Explain the consequence of failing this requirement.','An account may be opened without complete identification evidence.'),
  ('evidence_standard','What records will prove the task was done?',True,'Describe the records needed to demonstrate that the requirement was met.','Retain the checked identification record and reviewer confirmation.'),
  ('compliance_reviewer_user_id','Compliance reviewer',True,'Choose an independent reviewer with access to the default lead department shown for your domain in References.','Choose from Choices'),
  ('effective_from','Effective from',True,'Use an Excel date, DD/MM/YYYY or YYYY-MM-DD.','01/11/2026'),
  ('effective_to','End date (first day it no longer applies)',False,'Optional. This date is excluded from the effective period and must be later than Effective from.',''),
  ('next_review_date','Next review of the whole obligation',True,'Enter one date for this obligation. Review what the bank must do and who owns the requirement. Use a date on or after Effective from.','30/06/2027'),
  ('testing_required_flag','Testing required',False,'Choose Yes or No. Blank means No.','No'),
  ('certification_required_flag','Certification required',False,'Choose Yes or No. Blank means No.','No'),
  ('reporting_required_flag','Reporting required',False,'Choose Yes or No. Blank means No.','No'),
  ('retention_required_flag','Record retention required',False,'Choose Yes or No. Blank means No.','Yes'),
  ('supporting_clause_ids','Supporting clauses',False,'Optional. A generated workbook contains the approved supporting clauses you chose for this primary clause. To enter them manually, copy additional approved clauses from Choices and separate them with semicolons. Keep the primary clause in its own column.',''),
 ],
 'Owners':[
  ('import_reference','Import reference',True,'Match one Obligations row. Add one row per named assignment.','OBL-001'),
  ('owner_role','Assigned role',True,'Omit the Regulatory owner row to use the uploading Author when eligible. Add a Regulatory owner row to name another eligible Author. Before sending for review, name one Business owner for each department marked Applies or Applies to some activities. Add Check, Evidence or Data owners where needed. Select the Compliance reviewer on Obligations.','Business owner'),
  ('org_unit_id','Owner department',False,'Leave blank for a Regulatory owner. The portal uses the lead department derived from Regulatory domain. For Business, Check, Evidence and Data owners, choose the department or sub-department for the assignment. Match each Business owner to a covered unit in Applicability.','Retail Lending (Business owner). Leave blank for a Regulatory owner.'),
  ('user_id','Named owner',True,'Choose a person from Choices who holds the assigned role for the derived or selected department. Business, Check, Evidence and Data owners must be independent of the maker and reviewer.','Choose from Choices'),
 ],
 'Applicability':[
  ('import_reference','Import reference',True,'Match one Obligations row. Add one row per assessed business scope.','OBL-001'),
  ('legal_entity_id','Legal entity',True,'Choose the legal entity name from Choices.','Choose from Choices'),
  ('org_unit_id','Assessed department',True,'Choose the department covered by this assessment.','Choose from Choices'),
  ('product_id','Product',False,'Optional. Choose a product when the assessment is limited to that product.',''),
  ('channel_id','Channel',False,'Optional. Choose a channel when it limits this assessment.',''),
  ('customer_segment_id','Customer segment',False,'Optional. Choose a customer segment when it limits this assessment.',''),
  ('geography_id','Geography',False,'Optional. Choose a geography when it limits this assessment.',''),
  ('applicability_status','Applicability',True,'Choose Applies, Applies to some activities or Does not apply — exclusion proposed.','Applies to some activities'),
  ('basis','Why have you made this decision?',False,'Optional for Applies. If you enter a reason, use at least 10 characters. For Applies to some activities, enter at least 10 characters explaining why only those activities are covered. For Does not apply — exclusion proposed, enter at least 20 characters explaining why the department is outside the requirement.','The requirement covers online onboarding only. Branch staff follow a separate rule.'),
  ('conditions','Which activities are included, and which are excluded?',False,'Required for Applies to some activities. Describe what is included and excluded in at least 10 characters.','Online account applications are included. Applications submitted at a branch are excluded from this assessment.'),
  ('next_review_date','Next review of applicability to this department',True,'Enter a date for this assessment row. Check whether the requirement still applies to this department and which activities it covers. Use a date on or after the obligation’s Effective from date.','31/03/2027'),
 ],

}
SHEETS={sheet:[field[0] for field in fields] for sheet,fields in FIELDS.items()}
READ_SHEETS={**SHEETS,'Obligations':[*SHEETS['Obligations'],'business_owner_unit_id','regulatory_owner_unit_id'],
             'Owners':[*SHEETS['Owners'],'primary_owner_flag'],
             'Applicability':[*SHEETS['Applicability'],'process_id']}
ARCHIVED_SHEETS={'Processes'}
GUIDANCE_SHEETS={'How to fill','Example','Choices','References'}
HISTORICAL_OUTCOME_GUIDE = (
    'Record completed periods',
    'Leave Historical outcome blank or choose COMPLETED. Enter the original outcome, completion date and accepted '
    'Evidence vault code or approved HTTPS proof URL with SHA-256. To attach a PDF after approval, leave all proof fields blank and use Upload historical proof in the preview.',
)
HISTORICAL_ASSIGN_GUIDE = (
    'Assign work still due',
    'Use Assign work on the approved obligation for work that is still due.',
)
ENUMS={
 'criticality':{'Critical':'CRITICAL','High':'HIGH','Medium':'MEDIUM','Low':'LOW'},
 'owner_role':{'Regulatory owner':'REGULATORY','Business owner':'BUSINESS','Check owner':'CONTROL','Evidence owner':'EVIDENCE','Data owner':'DATA'},
 'applicability_status':{'Applies':'APPLICABLE','Applies to some activities':'PARTIALLY_APPLICABLE',
                         'Does not apply — exclusion proposed':'NOT_APPLICABLE'},
}
CHOICE_KEYS=['primary_clause_id','category_id','frequency_id','primary_domain_id','org_unit_id','user_id',
 'legal_entity_id','product_id','channel_id','customer_segment_id','geography_id',*ENUMS,'yes_no']
CHOICE_LABELS={key:next((label for fields in FIELDS.values() for name,label,*_ in fields if name==key),key) for key in CHOICE_KEYS}
CHOICE_LABELS.update(org_unit_id='Department',user_id='Person',yes_no='Yes / No')

# Choices displays a clause reference and heading followed by the exact edition
# and identifier. A heading can contain the same semicolon used to separate choices.
_SUPPORTING_CLAUSE_CHOICE = re.compile(
    r'[^;]*? · .*? · edition [^\[\]]+ \[[^\[\]]+\](?=\s*(?:;|$))|[^;]+', re.DOTALL,
)


def supporting_clause_choices(value):
    return [entry.strip() for entry in _SUPPORTING_CLAUSE_CHOICE.findall(str(value or '')) if entry.strip()]


def label(sheet,key):
    if sheet=='Obligations' and key=='regulatory_owner_unit_id':return 'Lead regulatory department'
    if sheet=='Owners' and key=='primary_owner_flag':return 'Primary owner'
    return next((field[1] for field in FIELDS.get(sheet,[]) if field[0]==key),key)


def workbook_text(value):
    """Keep source wording literal while excluding unsupported XML characters."""
    return re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]', '\ufffd', '' if value is None else str(value))


def prefill_obligation_template(layout, values, *, include_historical_compliance=False, historical_references=None):
    book = load_workbook(io.BytesIO(layout), keep_links=False)
    filled = PatternFill('solid', fgColor='FFEFE7F7')
    required = PatternFill('solid', fgColor='FFFFECC7')
    try:
        sheet = book['Obligations']
        fields = FIELDS['Obligations']
        row_styles = [copy(sheet.cell(2, col)._style) for col in range(1, len(fields) + 1)]
        row_height = sheet.row_dimensions[2].height or 38
        for row, data in enumerate(values, 2):
            max_lines = 1
            for col, (key, _, mandatory, *_) in enumerate(fields, 1):
                cell = sheet.cell(row, col)
                cell._style = copy(row_styles[col - 1])
                value = data.get(key)
                if value is not None:
                    cell.value = workbook_text(value) if isinstance(value, str) else value
                    if isinstance(value, str):
                        cell.data_type = 's'
                        width = max(1, sheet.column_dimensions[cell.column_letter].width - 3)
                        lines = sum(max(1, math.ceil(len(line) / width)) for line in value.split('\n'))
                        max_lines = max(max_lines, lines)
                    cell.fill = filled
                elif mandatory:
                    cell.fill = required
            sheet.row_dimensions[row].height = min(409, max(row_height, 16 * max_lines + 8))

        guide = book['How to fill']
        legend = [
            ('Prefilled from approved source', 'Plum cells contain approved source values or generated import references. Check the wording and read the matching source entry in References.', filled),
            ('Complete before upload', 'Amber cells still require an entry. Enter one action in What needs to be done? Repeat the same Import reference on Applicability and any Owners rows you add.', required),
        ]
        if include_historical_compliance and historical_references is None:
            historical_references = [data['import_reference'] for data in values]
        if include_historical_compliance and historical_references:
            from .historical_compliance import add_linked_sheet
            add_linked_sheet(book, historical_references)
            legend.extend([
                ('Link historical periods', 'Keep the prefilled Import reference for each clause selected for historical compliance. Add one row per department and completed period. Use Excel dates, YYYY-MM-DD or DD/MM/YYYY.', filled),
                ('Choose a department', 'The starter row suggests a department when only one is covered on Applicability. Confirm it or choose from the Department dropdown. You can also paste its portal code.', filled),
                ('Legacy reference (optional)', 'Enter the existing tracker ID or leave it blank for the portal to assign one on upload. Keep the same reference when correcting the row.', filled),
                (*HISTORICAL_OUTCOME_GUIDE, required),
                (*HISTORICAL_ASSIGN_GUIDE, filled),
                ('Upload and review', 'Upload this workbook through Upload obligations. The obligation follows its Draft and approval workflow before an independent Compliance Reviewer can verify its history.', filled),
            ])
        for label, description, color in legend:
            row = guide.max_row + 1
            for col, value in enumerate((label, description), 1):
                cell = guide.cell(row, col, value)
                cell._style = copy(guide.cell(2, col)._style)
                cell.fill = color
            guide.row_dimensions[row].height = 38
        book.active = sheet
        output = io.BytesIO()
        book.save(output)
        return output.getvalue()
    finally:
        book.close()


def canonical_header(sheet,value):
    value=str(value or '').strip().rstrip('*').strip().casefold()
    if sheet=='Obligations':
        value={'nature':'obligation_nature','review / execution frequency':'frequency_id','title':'title',
               'requirement':'statement','internal interpretation':'internal_interpretation','criticality':'criticality',
               'breach consequence':'breach_consequence','evidence requirement':'evidence_standard',
               'effective to (exclusive)':'effective_to','accountable business department':'business_owner_unit_id',
               'lead regulatory department':'regulatory_owner_unit_id','next obligation review':'next_review_date'}.get(value,value)
    if sheet=='Owners':
        value={'owner role':'owner_role','primary owner':'primary_owner_flag'}.get(value,value)
    if sheet=='Applicability':
        value={'process':'process_id','process limit':'process_id','assessment basis / justification':'basis',
               'applicable component / limitations':'conditions','next assessment review':'next_review_date'}.get(value,value)
    return next((key for key,name,*_ in FIELDS[sheet] if value in {key.casefold(),name.casefold()}),value)


def friendly_value(key,value):
    if isinstance(value,str):
        text=value.strip();token=re.sub(r'[\s-]+','_',text).upper()
        choices=ENUMS.get(key,{})
        for name,code in choices.items():
            if text.casefold()==name.casefold() or token==code:return code
        if key=='owner_role' and token=='CONTROL_OWNER':return 'CONTROL'
        if key=='owner_role' and token=='EVIDENCE_OWNER':return 'EVIDENCE'
        if key=='applicability_status':
            return {'APPLICABLE':'APPLICABLE','PARTIAL':'PARTIALLY_APPLICABLE','NOT_APPLICABLE':'NOT_APPLICABLE'}.get(token,value)
        if key in {'effective_from','effective_to','next_review_date','task_due_date'} and text:
            for pattern in ['%d/%m/%Y','%Y-%m-%d']:
                try:return datetime.strptime(text,pattern).date().isoformat()
                except ValueError:pass
    return value


def error_instruction(error,key=None):
    if key in ENUMS and error['type']=='literal_error':
        return 'Choose '+', '.join(ENUMS[key])+'.'
    if error['type']=='missing':
        return 'Field required. Enter a value using the workbook template.'
    return error['msg'].removeprefix('Value error, ')


def validation_message(exc):
    """Show the same column labels in preview findings as in Excel."""
    if not hasattr(exc,'errors'):return str(exc)
    messages=[]
    for error in exc.errors():
        location=error.get('loc',());sheet={'owners':'Owners','applicability':'Applicability','processes':'Processes'}.get(location[0] if location else '', 'Obligations')
        key=location[-1] if location and isinstance(location[-1],str) else None
        name=label(sheet,key) if key else sheet
        messages.append(name+': '+error_instruction(error,key))
    return '; '.join(messages)
