import { referenceSelect } from '../ui/reference-options.ts';
import {workflowActionGroup, workflowButton, workflowSubmit} from '../ui/workflow-actions.ts';
import {customFieldGroup, captureCustom, customDetails, classificationName} from '../ui/dropdown-fields.ts';
import {workRelationshipIntro} from './work-context.ts';
import { dateTime } from '../ui/components.ts';
/** Governed records use the real authenticated API; ordinary staff stay in My tasks. */
import {api,throwApiError,apiHeaders} from '../core/api.ts';
import {state} from '../core/state.ts';
import {has} from '../core/access.ts';
import {esc,title,ref,badge,date,link,button,field,input,select,fixedSelect,area,message,options} from '../ui/components.ts';
import {heading} from '../ui/layout.ts';
import {panel,note,table,tabs,detailFields,pagedCollection} from '../ui/widgets.ts';
import {icon} from '../ui/icons.ts';
import {modal,close} from '../ui/dialog.ts';
import {activeObligationOptions} from './action-assignment-options.ts';
import {activityDate, activityFlag, activityLabel, activityReference, activityStatus, recordActivity, type ActivityFields} from '../ui/record-activity.ts';
import {guidedField, guidanceInfo} from '../ui/field-guidance.ts';

const required='required';
const why=()=>guidedField('Reason / review notes',area('reason','','required minlength="10" maxlength="10000"'),
 'Record why the check or obligation link is proposed, what changed, or what you verified for your decision.',
 'Revised the check to require the bank’s signed exception report before the monthly review closes.');
const names={'controls':'Checks and procedures','control-mappings':'Obligation links'};
const mine=()=>has('AUTHOR','CONTROL_OWNER');
const values=form=>Object.fromEntries(new FormData(form)) as Record<string,any>;
const code=r=>r.code||r.control_code+' → '+r.obligation_code;
const dates=r=>field('Effective from',input('effective_from',r.effective_from||'','date',required))+
 guidedField('Effective until (exclusive)',input('effective_to',r.effective_to||'','date'),
  'Enter the first day this revision is outside its effective period. Leave the field blank when it has no planned end date.',
  'To cover work through 31 January, enter 1 February as the effective end.');

const checkActivityFields: ActivityFields = {
  owner_user_id: activityReference('Check owner', 'user'), owner_unit_id: activityReference('Department', 'organisational_unit'),
  governance_unit_id: activityReference('Compliance department', 'organisational_unit'), title: ['Title'],
  objective: ['Objective'], description: ['Procedure'], frequency_id: activityReference('Frequency', 'frequency'),
  evidence_type_id: activityReference('Required proof type', 'evidence_type'), system_id: activityReference('System', 'system'),
  control_type: activityStatus('Check type'), execution_mode: activityStatus('How the check runs'),
  key_control_flag: activityFlag('Key check'), control_status: activityStatus('Declared status'), review_date: activityDate('Review due'),
};
const linkActivityFields: ActivityFields = {
  scope_unit_id: activityReference('Department', 'organisational_unit'), coverage_type: activityStatus('Coverage'),
  coverage_percentage: ['Coverage estimate', value => typeof value === 'number' ? value + '%' : undefined],
  primary_control_flag: activityFlag('Primary check'), mapping_rationale: ['Rationale'],
  gap_description: ['Uncovered scope / limitations'], mapping_status: activityStatus('Mapping status'),
};

export const controlsPage=(id,q)=>governedPage('controls',id,q);
export const controlMappingsPage=(id,q)=>governedPage('control-mappings',id,q);
const controlNavigation=kind=>`<nav class="tabs" aria-label="Checks and obligation links">${state.identity.menu.some(i=>i.id==='controls')?link('controls','Checks register','tab '+(kind==='controls'?'active':'')):''}${state.identity.menu.some(i=>i.id==='control-mappings')?link('control-mappings','Obligation links','tab '+(kind==='control-mappings'?'active':'')):''}</nav>`;
async function governedPage(kind,id,q=new URLSearchParams()){
 if(id==='new')return controlNavigation(kind)+await editor(kind,null,q);
 if(id){
  const d=await api('/'+kind+'/'+id);state.view.controlRecord={kind,...d};
  if(q.get('edit')||q.get('revise'))return controlNavigation(kind)+await editor(kind,d.record,q);
  const r=d.record,p=d.permissions;
  const [linkedObligation,linkedCheck]=kind==='control-mappings'?await Promise.all([api('/obligations/'+r.obligation_id),api('/controls/'+r.control_id)]):[null,null];
  const mapped=kind==='controls'?await api('/control-mappings?control='+encodeURIComponent(id)):[];
  const actions=p.can_edit?link(kind+'/'+id+'?edit=1','Edit Draft','btn')+button('cm-submit','Send for review','','primary'):p.can_revise?link(kind+'/'+id+'?revise=1','Create a revision','btn'):'';
  const decisions=p.can_decide&&['IN_REVIEW','REVIEWED'].includes(r.approval_status)
    ? workflowActionGroup([r.approval_status==='IN_REVIEW'?'REVIEW':'APPROVE','RETURN','REJECT'].map(choice=>
      workflowButton('cm-decision',({REVIEW:'Complete review',APPROVE:'Approve',RETURN:'Return for changes',REJECT:'Reject'})[choice],choice,`data-choice="${choice}"`)).join(''))
    : '';
  const fields=kind==='controls'?[
   ['Check reference',esc(r.code)+' · Revision '+r.version_number],['Objective',esc(r.objective),true],['Procedure',esc(r.description),true],['Check owner',esc(ref('user',r.owner_user_id))],['Department',esc(ref('organisational_unit',r.owner_unit_id))],['Compliance department',esc(ref('organisational_unit',r.governance_unit_id))],['Type / operation',esc(classificationName('control_type',r.control_type))+' · '+esc(classificationName('execution_mode',r.execution_mode))],['Frequency',esc(ref('frequency',r.frequency_id))],['Required proof type',esc(ref('evidence_type',r.evidence_type_id))],['System',esc(ref('system',r.system_id))],['Key check',r.key_control_flag?'Yes':'No'],['Declared status',badge(r.control_status)],['Review due',date(r.review_date)]
  ]:[['Obligation',link('obligations/'+r.obligation_id,linkedObligation.obligation.code+' · '+linkedObligation.obligation.title)],['Check',link('controls/'+r.control_id,linkedCheck.record.code+' · '+linkedCheck.record.title)],['Department',esc(ref('organisational_unit',r.scope_unit_id))],['Coverage',badge(r.coverage_type)],['Coverage estimate',r.coverage_percentage==null?'Not recorded':esc(r.coverage_percentage)+'% · assessment, not assurance'],['Primary check',r.primary_control_flag?'Yes':'No'],['Rationale',esc(r.mapping_rationale),true],['Uncovered scope / limitations',esc(r.gap_description||'No limitations recorded.'),true],['Mapping status',badge(r.mapping_status)]];
  const history=recordActivity(d.audit, {
    pageKey:'check-record-activity',
    fields: {
      ...(kind==='controls'?checkActivityFields:linkActivityFields),
      approval_status: activityStatus('Approval status'), effective_from: activityDate('Effective from'),
      effective_to: activityDate('Effective until (exclusive)'),
      reviewer_user_id: activityReference('Independent reviewer','user'),
      approver_user_id: activityReference('Final approver','user'),
    },
    label: event => ({
      CREATED:'Draft created', REVISION_CREATED:'Draft revision created', SUPERSEDED:'Replaced by a newer revision',
    })[event.action] || activityLabel(event),
  });
  return controlNavigation(kind)+heading(kind==='controls'?r.title:'How the check supports the obligation','Revision '+r.version_number+' · '+title(r.approval_status),link(kind,'Back to '+names[kind],'btn'))+
   (r.superseded_by_id?note('A later approved revision replaces this record. This exact version and its links are retained. '+link(kind+'/'+r.superseded_by_id,'Open replacement')):'')+
   panel('Your next step',`<div class="actions">${actions}${p.can_withdraw?workflowButton('cm-decision','Withdraw proposal','WITHDRAW','data-choice="WITHDRAW"'):''}</div>${decisions}<p>${r.approval_status==='APPROVED'?'Approved content is retained. Changes require a new independently reviewed revision.':'Prepare → independent Compliance review → separate final approval. Named assignments appear in My tasks and My decisions.'}</p>`)+
   panel(kind==='controls'?'The check and its responsibility':'Why this check supports the obligation',detailFields([...fields,['Effective from',date(r.effective_from)],['Effective until (exclusive)',date(r.effective_to)],['Maker',esc(ref('user',r.created_by))],['Independent reviewer',esc(ref('user',r.reviewed_by||r.reviewer_user_id))],['Final approver',esc(ref('user',r.approved_by||r.approver_user_id))],['Change reason',esc(r.change_reason),true]]))+
   customDetails(r.custom_answers)+(kind==='controls'?panel('Linked obligations and coverage',note('Each obligation link records which requirement this check supports. Open the link to see its coverage decisions and assigned work.')+mappingTable(mapped)):panel('Linked compliance work',note('Open a work item to see its assigned period, outcome, evidence and independent review.')+table(['Work item','Period','Current target','Status'],d.actions.map(a=>[link('actions/'+a.id,a.code+' · '+a.description),date(a.period_from)+' – '+date(a.period_to),date(a.current_due_date),badge(a.record_status)]))))+
   `<details class="cm-history"><summary>Revisions, decisions and audit history</summary>${d.previous?link(kind+'/'+d.previous.id,'Open previous approved revision','btn'):''}${panel('Recorded changes',history)}</details>`+note('A mapping records assessed coverage. An approved design or completed work item does not certify overall compliance or sustained effectiveness of a check.');
 }
 const rows=await api('/'+kind+'?'+q);
 return controlNavigation(kind)+heading(names[kind],kind==='controls'?'Define the bank’s reusable checks, who owns them and the evidence staff must retain.':'Record which obligation a check supports, the applicable department and any coverage limitations.',mine()?link(kind+'/new',kind==='controls'?'+ New check':'+ Link an obligation','btn primary'):'')+workRelationshipIntro()+
  `<form id="view-filter" class="cm-filters form-grid">${field('Search',input('q',q.get('q')||'','search','placeholder="Reference, obligation or check…"'))}${field('Department',referenceSelect('department','organisational_unit',q.get('department')||'','','All departments'))}${field('Approval status',fixedSelect('status',['','DRAFT','IN_REVIEW','REVIEWED','APPROVED','REJECTED','WITHDRAWN'],q.get('status')||''))}${q.get('obligation')?input('obligation',q.get('obligation'),'hidden'):''}${q.get('control')?input('control',q.get('control'),'hidden'):''}<div class="actions"><button type="submit" class="btn primary">Apply filters</button>${link(kind,'Clear','btn')}</div></form>`+
  panel(kind==='controls'?'Checks register':'Obligation link register',kind==='controls'?table(['Check','Responsibility','Operation','Effective dates','Approval / revision','Next step'],rows.map(r=>[link('controls/'+r.id,r.code+' · '+r.title),esc(ref('user',r.owner_user_id))+`<small>${esc(ref('organisational_unit',r.owner_unit_id))}</small>`,esc(classificationName('control_type',r.control_type))+' · '+esc(classificationName('execution_mode',r.execution_mode))+`<small>${esc(ref('frequency',r.frequency_id))} · ${esc(title(r.control_status))}</small>`,date(r.effective_from)+' – '+date(r.effective_to),revisionStatus(r),link('controls/'+r.id,'Open','btn small')])):mappingTable(rows),{sub:rows.length+' authorised records'})+
  note('Use My tasks for assigned activity. Check definitions and obligation links are maintained by authorised Authors and Check owners. Retired, rejected and replaced records remain in history.');
}
function revisionStatus(record) {
  const position = record.superseded_by_id ? 'SUPERSEDED'
    : record.approval_status === 'APPROVED' && !record.current ? 'NOT_CURRENT' : '';
  return badge(record.approval_status) + `<small>Revision ${esc(record.version_number)}</small>` +
    (position ? badge(position) : '');
}

function mappingTable(rows){return table(['Obligation / check','Department','Coverage','Effective dates','Approval / revision','Next step'],rows.map(r=>[link('obligations/'+r.obligation_id,r.obligation_code+' · '+r.obligation_title)+`<small>${link('controls/'+r.control_id,r.control_code+' · '+r.control_title)}</small>`,esc(ref('organisational_unit',r.scope_unit_id)),badge(r.coverage_type)+(r.coverage_type!=='FULL'?`<small>${esc(r.gap_description)}</small>`:''),date(r.effective_from)+' – '+date(r.effective_to),revisionStatus(r),link('control-mappings/'+r.id,'View coverage and work','btn small')]));}

async function editor(kind,r,q){
 const mode=r?(q.get('revise')?'revise':'edit'):'new';
 state.view.controlEditor={kind,record:r,mode};r=r||{};
 if(!r.id&&kind==='controls'&&!q.get('department'))return heading('Create a reusable check','Choose who owns the check and which Compliance department governs it.')+panel('Responsibility',`<form id="cm-setup">
  ${guidedField('Check department',referenceSelect('department','organisational_unit','',required),
    'Choose the department responsible for maintaining and carrying out the reusable check.',
    'Choose Deposit Operations for its monthly ledger reconciliation check.')}
  ${guidedField('Compliance department',referenceSelect('governance','organisational_unit','',required),
    'Choose the Compliance department that governs the check and provides the scope for its review and approval.',
    'Choose Compliance Department when it governs the check operated by Deposit Operations.')}
  <button type="submit" class="btn primary">Continue</button></form>`);
 if(!r.id&&kind==='control-mappings'&&!q.get('obligation')){
  const obligations=await activeObligationOptions(api);
  return heading('Link a check to an obligation','Start with the approved requirement.')+panel('Requirement',obligations.length?`<form id="cm-setup">${field('Approved obligation',select('obligation',obligations.map(o=>({id:o.id,name:o.code+' · '+o.title})),'','name',required))}<button type="submit" class="btn primary">Continue</button></form>`:note('No Active, approved obligations are available. '+link('obligations','Open obligations')));
 }
 let fields='';
 if(kind==='controls'){
  const department=r.owner_unit_id||q.get('department'),governance=r.governance_unit_id||q.get('governance');
  state.view.controlEditor.department=department;state.view.controlEditor.governance=governance;
  const owners=await api('/control-assignees?'+new URLSearchParams({unit_id:department,role:'CONTROL_OWNER'}));
  fields=field('Check title',input('title',r.title||'','text','required minlength="3" maxlength="500"'))+field('Named check owner',select('owner_user_id',owners,r.owner_user_id||'','full_name',required))+
   guidedField('What does this check achieve?',area('objective',r.objective||'','required minlength="10" maxlength="10000"'),
    'Name the risk this check reduces or the condition it verifies.',
    'Identify unposted deposits before completing the month-end reconciliation.',
    'State the risk or requirement it addresses.','full')+
   guidedField('How is it performed?',area('description',r.description||'','required minlength="10" maxlength="10000"'),
    'Describe repeatable steps, which records to check, and the proof staff should retain.',
    'Compare each suspense-account entry to the ledger and save the list of unmatched items.',
    'Describe the procedure and what staff should retain.','full')+
   guidedField('Type',referenceSelect('control_type','control_type',r.control_type||'PREVENTIVE',required,undefined,{format:'classification'}),
    'Choose Preventive to stop a problem, Detective to identify it, or Corrective to fix it.',
    'Choose Detective for a reconciliation that finds unmatched entries after posting.')+
   guidedField('Operation',referenceSelect('execution_mode','execution_mode',r.execution_mode||'MANUAL',required,undefined,{format:'classification'}),
    'Choose how the check runs. Manual is carried out by staff, Automated runs in a system, and Hybrid combines both.',
    'Choose Hybrid when a system flags unmatched payments and an officer investigates them.')+
   field('Frequency',referenceSelect('frequency_id','frequency',r.frequency_id||'',required))+field('Required evidence type',referenceSelect('evidence_type_id','evidence_type',r.evidence_type_id||'',required))+
   field('Related system (optional)',referenceSelect('system_id','system',r.system_id||''),'The bank application that performs or supports this check. Leave blank for a manual check.')+
   guidedField('Declared status',fixedSelect('control_status',['DESIGNED','IMPLEMENTED','INEFFECTIVE','RETIRED'],r.control_status||'DESIGNED',required),
    'Record the check’s operating status. Use Designed for a planned check and Implemented once staff or the system are running it.',
    'Choose Designed when the reconciliation procedure is documented and awaiting rollout.')+
   dates(r)+guidedField('Review due',input('review_date',r.review_date||'','date',required),
    'Set when the check design and its continued operation should next be reviewed.',
    'Enter 30 June for the annual review date agreed by the check owner.')+
   `<div class="field"><div class="field-label-row"><label class="cm-checkbox"><input type="checkbox" name="key_control_flag" ${r.key_control_flag?'checked':''}> This is a key check</label>${guidanceInfo('Key check',
    'Use the bank’s key-check designation for checks that are essential to managing a risk or meeting a requirement.',
    'Mark a reconciliation as key when it is the main safeguard against overlooked customer deposits.')}</div></div>`;
 }else{
  const obligation=r.obligation_id||q.get('obligation'),d=await api('/obligations/'+obligation),controls=await api('/controls?current=true');
  const units=[...new Set<string>(d.applicability.filter(a=>a.approval_status==='APPROVED'&&a.applicability_status!=='NOT_APPLICABLE').map(a=>a.org_unit_id).filter(Boolean))];
  state.view.controlEditor.obligation=obligation;
  fields=`<p class="full">${esc(d.obligation.code)} · ${esc(d.obligation.title)}</p>`+field('Approved check',select('control_id',controls.map(c=>({id:c.id,name:c.code+' · Revision '+c.version_number+' · '+c.title})),r.control_id||'','name',required))+field('Applicable department',select('scope_unit_id',units.map(id=>({id,name:ref('organisational_unit',id)})),r.scope_unit_id||'','name',required))+
   guidedField('Coverage',fixedSelect('coverage_type',['FULL','PARTIAL','COMPENSATING'],r.coverage_type||'FULL',required),
    'Choose Full for coverage across the selected scope, Partial when some of that scope is uncovered, or Compensating for an alternative safeguard that reduces the gap.',
    'Choose Partial when a reconciliation covers branch deposits and the obligation also covers online deposits in this department.')+
   guidedField('Optional coverage estimate (%)',input('coverage_percentage',r.coverage_percentage??'','number','min="0" max="100" step="0.01"'),
    'If you can support a percentage, enter the estimated share of the selected scope covered by the check.',
    'Enter 75 if the check covers three of the four in-scope offices equally.',
    'An assessment, not a compliance score.')+
   guidedField('Why does this check support the obligation?',area('mapping_rationale',r.mapping_rationale||'','required minlength="10" maxlength="10000"'),
    'Explain how the procedure tests the obligation and where it applies.',
    'The branch reconciliation finds unposted deposits by comparing the deposit register to the ledger.',
    'Include the relevant procedure and scope.','full')+
   guidedField('Uncovered scope or compensating limitations',area('gap_description',r.gap_description||'','maxlength="10000"'),
    'Describe the activities the check misses or the remaining limitations of the alternative safeguard.',
    'The branch reconciliation excludes online deposits. Those entries need a separate check.',
    'Required for Partial and Compensating coverage.','full')+
   `<div class="field"><div class="field-label-row"><label class="cm-checkbox"><input type="checkbox" name="primary_control_flag" ${r.primary_control_flag?'checked':''}> Primary check for this requirement</label>${guidanceInfo('Primary check',
    'Mark the main check for this obligation and department. Only one primary link can cover the same dates in a department.',
    'Mark the monthly ledger reconciliation as primary and keep the supervisor’s spot check as a supporting link.')}</div></div>`+
   field('Link status',fixedSelect('mapping_status',['ACTIVE','RETIRED'],r.mapping_status||'ACTIVE',required))+dates(r);
 }
 return heading(mode==='revise'?'Propose a new revision':mode==='edit'?'Edit Draft':kind==='controls'?'Create a reusable check':'Explain check coverage','Save a Draft, then send it for independent review and separate approval.',link(kind+(r.id?'/'+r.id:''),'Cancel','btn'))+panel('Definition and scope',`<form id="cm-editor" class="form-grid">${fields}${customFieldGroup(kind,r.custom_answers)}${why()}<div class="full actions"><button type="submit" class="btn primary">Save Draft</button></div></form>`);
}

export async function evidencePage(id,q=new URLSearchParams()){
 const all=await api('/evidence-library?'+q);state.view.evidenceLibrary={rows:all,query:q.toString()};
 if(id){
  const e=all.find(r=>r.id===id);if(!e)throw new Error('Evidence not found in your authorised area.');
  return heading(e.title,e.code,link('evidence','Back to Evidence','btn'))+panel('Retained original and lineage',detailFields([
   ['Status',badge(e.evidence_status)],['Classification',esc(ref('confidentiality_class',e.confidentiality_class_id))],['File / reference',esc(e.file_name)],['Source',esc(e.source_system)+' · '+esc(e.source_record)],['Period',date(e.period_from)+' – '+date(e.period_to)],['Retain until',date(e.retention_end_date)],['Uploaded by',esc(ref('user',e.uploaded_by))],['Verified by',esc(ref('user',e.verified_by))],['SHA-256',`<code class="delivery-hash">${esc(e.file_hash)}</code>`,true],['Original',e.document_id?`<a class="btn" href="/api/evidence/${esc(e.id)}/file">Download original</a>`:`<a class="btn" href="${esc(e.repository_uri)}" target="_blank" rel="noopener noreferrer">Open repository reference</a>`],['Corrects evidence',e.supersedes_evidence_id?link('evidence/'+e.supersedes_evidence_id,'Open original version'):'Original version']]))+
   panel('Linked work and obligations',table(['Work item','Obligation','Department'],e.actions.map(a=>[link('actions/'+a.id,a.code+' · '+a.description),link('obligations/'+a.obligation_id,a.obligation_code),esc(ref('organisational_unit',a.department))])))+
   panel('Linked checks and results',table(['Check','Obligation link','Proposed result','Independent review'],e.executions.map(x=>[link('controls/'+x.control_id,x.control_code),link('control-mappings/'+x.mapping_id,'View exact obligation link'),badge(x.result),badge(x.review_decision)])))+note('Accepted evidence remains specific to its retained period and submission. Reuse needs a fresh independent decision; external repository bytes are not fetched automatically.');
 }
 const list=q.get('tab')==='list';
 const cards=all.map(e=>`<article class="cm-evidence-card"><a href="#evidence/${esc(e.id)}" class="cm-evidence-cover" aria-label="Open ${esc(e.title)}">${badge(e.evidence_status)}${icon('file')}<span>${esc(e.document_id?e.file_name.split('.').at(-1).toUpperCase():'LINK')}</span></a><div class="cm-evidence-body"><small>${esc(e.code)}</small><h2>${link('evidence/'+e.id,e.title)}</h2><p class="muted">${esc(e.file_name)}</p><p>${e.actions.length} visible work links · ${e.executions.length} visible check result links</p><div class="cm-evidence-links">${e.actions.slice(0,2).map(a=>`<p>${link('actions/'+a.id,a.code+' · '+a.description)}<small>${link('obligations/'+a.obligation_id,a.obligation_code)}</small></p>`).join('')}${[...new Map(e.executions.map(x=>[x.control_id,x])).values()].slice(0,2).map((x:any)=>`<p>${link('controls/'+x.control_id,'Check: '+x.control_code)}</p>`).join('')}</div><div class="cm-evidence-meta">${badge(ref('confidentiality_class',e.confidentiality_class_id))}<span>${dateTime(e.uploaded_at)}</span></div><footer><span>${esc(ref('user',e.uploaded_by))}</span><span>${date(e.period_from)} – ${date(e.period_to)}</span></footer></div></article>`);
 return heading('Evidence library','Proof linked to the exact work it supports, with independent verification and governed reuse.',button('cm-add-evidence','Add evidence','','primary'))+
  tabs([['library','Library view'],['list','List view']],list?'list':'library','evidence',q)+
  `<form id="view-filter" class="cm-filters form-grid">${input('tab',list?'list':'library','hidden')}${field('Search',input('q',q.get('q')||'','search','placeholder="Evidence title, file or reference…"'))}${field('Department',referenceSelect('department','organisational_unit',q.get('department')||'','','All departments'))}${field('Status',fixedSelect('status',['','SUBMITTED','ACCEPTED','REJECTED','SUPERSEDED','EXPIRED'],q.get('status')||''))}<div class="actions"><button type="submit" class="btn">Apply filters</button>${button('cm-export-evidence','Export CSV')}</div></form>`+
  (list?panel('Evidence register',table(['Evidence','Status','Period / retention','Source','Authorised links'],all.map(e=>[link('evidence/'+e.id,e.code+' · '+e.title)+`<small>${esc(e.file_name)}</small>`,badge(e.evidence_status),date(e.period_from)+' – '+date(e.period_to)+`<small>Retain until ${date(e.retention_end_date)}</small>`,esc(e.source_system)+' · '+esc(e.source_record),e.actions.length+' work items · '+e.executions.length+' check results']))):pagedCollection(cards,{pageKey:'evidence',label:'evidence records',className:'cm-evidence-grid',empty:'<p class="empty">No evidence is available in your authorised scope. Add proof from your assigned work.</p>'}));
}

export function controlHandlers({render}){return {actions:{
 'cm-submit':async()=>{const d=state.view.controlRecord,roles=await Promise.all(['REVIEWER','APPROVER'].map(role=>api('/'+d.kind+'/'+d.record.id+'/assignees?role='+role)));modal('Send for independent review',field('Compliance reviewer',select('reviewer_user_id',roles[0],'','full_name',required))+field('Separate final approver',select('approver_user_id',roles[1],'','full_name',required))+why(),'cm-submit-form','Send for review');},
 'cm-decision':({choice},trigger)=>{state.view.controlDecision=choice;modal(title(choice)+' this proposal',why(),'cm-decision-form',workflowSubmit('Record decision',choice),'',trigger);},
 'cm-add-evidence':async()=>{const all=await api('/actions');const rows=all.filter(a=>a.owner_user_id===state.identity.user.id&&['OPEN','IN_PROGRESS'].includes(a.record_status));modal('Add proof to assigned work',rows.length?field('Choose your work item',select('action',rows.map(a=>({id:a.id,name:a.code+' · '+a.description})),'','name',required))+note('Open the work item and choose Add proof. Its requirement, evidence type and reporting period are inherited.'):note('No editable work is currently assigned to you. Proof is added from its assigned work item.'),rows.length?'cm-evidence-action':'cm-empty',rows.length?'Open assigned work':'Close');},
 'cm-export-evidence':async()=>{const s=state.view.evidenceLibrary,bytes=new TextEncoder().encode(JSON.stringify(s.rows.map(r=>[r.id,r.evidence_status,r.file_hash]))),hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');const q=new URLSearchParams(s.query);q.set('population_hash',hash);const response=await fetch('/api/evidence-library/export?'+q,{cache:'no-store',headers:apiHeaders('/evidence-library/export')});if(!response.ok)throwApiError(response.status,await response.json(),'/evidence-library/export');if(response.headers.get('X-Source-Records')!==String(s.rows.length))throw new Error('Evidence changed. Refresh before exporting.');const url=URL.createObjectURL(await response.blob()),a=document.createElement('a');a.href=url;a.download='evidence-library.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);},
},forms:{
 'cm-setup':async form=>{const s=state.view.controlEditor;location.hash=s.kind+'/new?'+new URLSearchParams(values(form));},
 'cm-editor':async form=>{const s=state.view.controlEditor,v=values(form);v.custom_fields=captureCustom(form,v);if(s.kind==='controls'){v.owner_unit_id=s.department;v.governance_unit_id=s.governance;v.key_control_flag=v.key_control_flag==='on';if(!v.system_id)v.system_id=null;}else{v.obligation_id=s.obligation;v.primary_control_flag=v.primary_control_flag==='on';v.coverage_percentage=v.coverage_percentage===''?null:Number(v.coverage_percentage);if(!v.gap_description)v.gap_description=null;}if(!v.effective_to)v.effective_to=null;const base='/'+s.kind+(s.record?'/'+s.record.id:'');const result=await api(base+(s.mode==='revise'?'/revisions':s.mode==='edit'?'?expected_revision='+s.record.edit_revision:''),s.mode==='edit'?'PUT':'POST',v);location.hash=s.kind+'/'+(result.id||s.record.id);},
 'cm-submit-form':async form=>{const s=state.view.controlRecord;await api('/'+s.kind+'/'+s.record.id+'/submit','POST',{...values(form),expected_revision:s.record.edit_revision});close();await render();message('Sent for independent review.');},
 'cm-decision-form':async form=>{const s=state.view.controlRecord;await api('/'+s.kind+'/'+s.record.id+'/decision','POST',{...values(form),expected_revision:s.record.edit_revision,decision:state.view.controlDecision});close();await render();message('Decision and history recorded.');},
 'cm-evidence-action':async form=>{location.hash='actions/'+values(form).action;close();},
 'cm-empty':()=>close(),
}};}
