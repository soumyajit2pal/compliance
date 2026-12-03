"""Screen labels shared by obligation Excel capture, parsing and guidance."""
import re
from datetime import datetime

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
  ('primary_domain_id','Regulatory domain',True,'Choose the regulatory domain name from Choices.','Choose from Choices'),
  ('criticality','Obligation criticality',True,'Choose Critical, High, Medium or Low.','High'),
  ('breach_consequence','What happens if this is missed?',True,'Explain the consequence of failing this requirement.','An account may be opened without complete identification evidence.'),
  ('evidence_standard','What records will prove the task was done?',True,'Describe the records needed to demonstrate that the requirement was met.','Retain the checked identification record and reviewer confirmation.'),
  ('regulatory_owner_unit_id','Lead regulatory department',False,'Blank uses the approved domain owner or Compliance when no owner is assigned. Select a department for an approved exception.','Leave blank to use the default'),
  ('compliance_reviewer_user_id','Compliance reviewer',True,'Choose a person with Reviewer access for the lead regulatory department, independent of the maker and final approver.','Choose from Choices'),
  ('effective_from','Effective from',True,'Use an Excel date, DD/MM/YYYY or YYYY-MM-DD.','01/11/2026'),
  ('effective_to','End date (first day it no longer applies)',False,'Optional. This date is excluded from the effective period and must be later than Effective from.',''),
  ('next_review_date','Next obligation review',True,'Use a date on or after Effective from.','01/02/2027'),
  ('testing_required_flag','Testing required',False,'Choose Yes or No. Blank means No.','No'),
  ('certification_required_flag','Certification required',False,'Choose Yes or No. Blank means No.','No'),
  ('reporting_required_flag','Reporting required',False,'Choose Yes or No. Blank means No.','No'),
  ('retention_required_flag','Record retention required',False,'Choose Yes or No. Blank means No.','Yes'),
  ('supporting_clause_ids','Supporting clauses',False,'Optional. Copy additional approved clauses from Choices, separated by semicolons. Do not repeat the primary clause.',''),
 ],
 'Owners':[
  ('import_reference','Import reference',True,'Match one Obligations row. Add one row per named assignment.','OBL-001'),
  ('owner_role','Assigned role',True,'Add one Business owner for each department marked Applies or Applies to some activities before submission. Add Check, Evidence or Data owners where needed. Select the Compliance reviewer on Obligations.','Business owner'),
  ('org_unit_id','Owner department',True,'Choose the department for this assignment. The person must hold the required role for this department.','Choose from Choices'),
  ('user_id','Named owner',True,'Choose a person from Choices. Business, Check, Evidence and Data owners must be independent of the maker and reviewer.','Choose from Choices'),
  ('primary_owner_flag','Primary owner',False,'Choose Yes for one Regulatory owner per obligation. Leave blank for Business, Check, Evidence and Data owners.','Leave blank for a Business owner'),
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
  ('next_review_date','Next assessment review',True,'Use a date on or after the obligation Effective from.','01/02/2027'),
 ],

}
SHEETS={sheet:[field[0] for field in fields] for sheet,fields in FIELDS.items()}
READ_SHEETS={**SHEETS,'Obligations':[*SHEETS['Obligations'],'business_owner_unit_id'],
             'Applicability':[*SHEETS['Applicability'],'process_id']}
ARCHIVED_SHEETS={'Processes'}
GUIDANCE_SHEETS={'How to fill','Example','Choices','References'}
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


def label(sheet,key):return next((field[1] for field in FIELDS.get(sheet,[]) if field[0]==key),key)


def canonical_header(sheet,value):
    value=str(value or '').strip().rstrip('*').strip().casefold()
    if sheet=='Obligations':
        value={'nature':'obligation_nature','review / execution frequency':'frequency_id','title':'title',
               'requirement':'statement','internal interpretation':'internal_interpretation','criticality':'criticality',
               'breach consequence':'breach_consequence','evidence requirement':'evidence_standard',
               'effective to (exclusive)':'effective_to','accountable business department':'business_owner_unit_id'}.get(value,value)
    if sheet=='Owners' and value=='owner role':return 'owner_role'
    if sheet=='Applicability':
        value={'process':'process_id','process limit':'process_id','assessment basis / justification':'basis',
               'applicable component / limitations':'conditions'}.get(value,value)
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


def validation_message(exc):
    """Show the same column labels in preview findings as in Excel."""
    if not hasattr(exc,'errors'):return str(exc)
    messages=[]
    for error in exc.errors():
        location=error.get('loc',());sheet={'owners':'Owners','applicability':'Applicability','processes':'Processes'}.get(location[0] if location else '', 'Obligations')
        key=location[-1] if location and isinstance(location[-1],str) else None
        name=label(sheet,key) if key else sheet
        message='Choose '+', '.join(ENUMS[key])+'.' if key in ENUMS and error['type']=='literal_error' else error['msg'].removeprefix('Value error, ')
        messages.append(name+': '+message)
    return '; '.join(messages)
