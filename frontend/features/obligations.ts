import { bankDateAfter } from '../core/bank-time.ts';
import { referenceRefreshButton, referenceSelect, acceptReferenceSnapshot, refreshReferenceControls } from '../ui/reference-options.ts';
import {customFieldGroup, captureCustom} from '../ui/dropdown-fields.ts';
import { state } from '../core/state.ts';
import { api } from '../core/api.ts';
import { has,covered,hasOwnGlobalRole } from '../core/access.ts';
import { approvalRoleLabel, approvalRoute, approvalTemplateLink } from '../core/approval-routing.ts';
import { detailPolicy,sectionSteps,ownerRoles,stageLabel,obligationReturnPath } from '../core/obligation-detail.ts';
import { renderObligationDetail } from './obligation-detail.ts';
import { renderHistoricalComplianceRecords } from './historical-compliance.ts';
import { obligationSetupSteps,assessmentChoices,assessmentActivitiesLabel,assessmentActivitiesExample } from '../core/obligation-setup.ts';
import { renderSetupQuestions,renderSetupReview,refreshDepartmentFields,setupDepartmentCard,syncTaskTiming,syncRequirementDetails } from './obligation-setup.ts';
import { departmentOwnerProblems,isDepartmentOwner,loadDepartmentOwner,renderDepartmentOwnerRow,renderDepartmentOwners,setDepartmentOwnerOptions,syncDepartmentOwners } from './obligation-department-owners.ts';
import { copyText } from '../ui/clipboard.ts';
import { apiPageQuery,withoutPaging } from '../core/pagination.ts';
import { instrumentWorkspacePath } from '../core/source-navigation.ts';
import { esc,title,ref,badge,button,field,input,select,fixedSelect,area,link,localDate,date,message,options,versionLabel } from '../ui/components.ts';
import { reportError } from '../ui/feedback.ts';
import { heading, pageHelp } from '../ui/layout.ts';
import { panel,table,tablePanel,detailFields,note,recordCell } from '../ui/widgets.ts';
import { icon } from '../ui/icons.ts';
import { workflowSubmit } from '../ui/workflow-actions.ts';
import { dashboardInfo } from '../ui/dashboard-info.ts';
import { guidedField, guidanceInfo } from '../ui/field-guidance.ts';
import { showWizardStep, validateWizardStep } from '../ui/wizard.ts';
import { modal,close } from '../ui/dialog.ts';
import { obligationImportsPage,obligationImportHandlers } from './obligation-import.ts';
import { obligationReviewStatuses,obligationStatusTags,obligationSummary,ownershipSummary,applicabilitySummary } from './obligation-summary.ts';
import { clauseSupersessionFinding,clauseSupersessionLabel } from './obligation-reassessment.ts';
import { obligationView } from '../core/obligation-workspace.ts';
import { exceptionReportsLabel } from '../core/navigation.ts';
import { obligationWorkspacePage, workspaceTabs, workspaceHeading } from './obligation-workspace.ts';
import { obligationExportHandlers } from './obligation-export.ts';
import { obligationExportButton } from '../ui/obligation-export.ts';
import { supportingClauseIds } from './supporting-clauses.ts';
import { openSupportingClauseExplorer } from './supporting-clause-explorer.ts';
import { clearUnavailableChoiceError, refreshSelectOptions } from '../ui/refresh-options.ts';

const criticalities=['CRITICAL','HIGH','MEDIUM','LOW'];
const assessmentReasonLabel = 'Why have you made this decision?';
const assessmentReasonExamples = [
  ['What to write', 'The reason is optional for Applies. For Applies to some activities or a proposed exclusion, explain how the department’s work led to your decision. These examples use a monthly credit-file review.'],
  ['Applies', 'IRM reviews a sample of credit files each month, records any missing documents and follows up on exceptions.'],
  ['Applies in part', 'Retail Lending reviews retail loan files. IRM reviews corporate loan files. Under “'+assessmentActivitiesLabel+'”, enter “Retail loan files are included. Corporate loan files are excluded from this assessment.”'],
  ['Does not apply', 'IT maintains the loan system and manages access. IRM carries out the credit-file reviews and follows up on exceptions.'],
] as const;
const roleCodes={REGULATORY:'AUTHOR',BUSINESS:'BUSINESS_OWNER',CONTROL:'CONTROL_OWNER',EVIDENCE:'EVIDENCE_OWNER',DATA:'BUSINESS_OWNER'};
const issueNames={SOURCE_PERIOD_MISMATCH:'Source edition does not cover the obligation start',PENDING_BUSINESS_VALIDATION:'Owner confirmation pending',MISSING_REGULATORY_OWNER:'No primary regulatory owner',MISSING_BUSINESS_OWNER:'Missing department Business owner',MISSING_COMPLIANCE_REVIEWER_OWNER:'No Compliance reviewer',INVALID_OWNER_ACCESS:'Owner access requires review',MISSING_APPLICABILITY:'Applicability not assessed',CONTENT_VALIDATION_PENDING:'Content validation pending',MISSING_EVIDENCE_STANDARD:'No evidence requirement',UNAPPROVED_SOURCE:'Source approval required',SOURCE_REASSESSMENT_REQUIRED:'Source edition changed — reassessment required',[clauseSupersessionFinding]:clauseSupersessionLabel,PRODUCT_REASSESSMENT_REQUIRED:'Product changed — reassessment required',MISSING_OR_UNAVAILABLE_CLAUSE:'Source clause unavailable',PARTIAL_APPLICABILITY:'Partially applicable',UNAPPROVED_NON_APPLICABILITY:'Non-applicability awaiting approval',REVIEW_OVERDUE:'Review overdue',HIGH_CRITICAL:'High / critical'};
const coverageFinding='ACTIVE_WITHOUT_MAPPED_CONTROLS';
const coverageLabel='Active obligations without linked checks';
const exceptionGroups: {
  title: string;
  tone: string;
  findings: [code: string, label: string, explanation: string][];
}[] = [
  {title:'Gaps to resolve',tone:'gap',findings:[
    ['MISSING_BUSINESS_OWNER','Covered department needs one Business owner','An applicable department still needs one eligible named Business owner.'],
    ['MISSING_OR_UNAVAILABLE_CLAUSE','Source clause unavailable','Check the regulatory source and link an available clause to support the requirement.'],
    ['MISSING_EVIDENCE_STANDARD','No evidence requirement','Specify the proof the department should retain, such as a dated review record.'],
  ]},
  {title:'Decisions pending',tone:'pending',findings:[
    ['PENDING_BUSINESS_VALIDATION','Owner confirmation pending','Assigned owners still need to confirm ownership and applicability.'],
    ['CONTENT_VALIDATION_PENDING','Content validation pending','The obligation still needs a review of its regulatory content.'],
    ['UNAPPROVED_NON_APPLICABILITY','Non-applicability awaiting approval','A proposed exclusion is awaiting approval. Review the department’s reason and scope.'],
  ]},
  {title:'Monitoring',tone:'monitor',findings:[
    ['PARTIAL_APPLICABILITY','Partially applicable','At least one department follows the requirement for a limited set of activities, such as online applications only.'],
    ['HIGH_CRITICAL','High / critical','The obligation’s criticality calls for closer monitoring under the bank’s risk criteria.'],
    [coverageFinding,coverageLabel,'These active obligations are in effect today and have no current approved obligation link to a check. Link a check when the requirement needs repeatable verification.'],
  ]},
];
const summaryFindingLabels = Object.fromEntries(exceptionGroups.flatMap(({findings}) =>
  findings.map(([code,label])=>[code,label])));

function exceptionOverview(counts: Record<string,number> | undefined, query: URLSearchParams) {
  const groups=exceptionGroups.map(({title,tone,findings})=>{
    const cards=findings.map(([code,label,explanation])=>{
      const selected=query.get('exception')===code;
      const next=withoutPaging(query);
      if(selected)next.delete('exception');
      else next.set('exception',code);
      const count=counts ? counts[code] ?? 0 : '—';
      return `<li><a class="obligation-exception-card" href="#obligations?${esc(next.toString())}" data-tone="${typeof count==='number' && count>0?tone:'clear'}" ${selected?'aria-current="true"':''}>
        <span>${esc(label)}</span><strong>${esc(count)}</strong></a>${dashboardInfo(label,explanation)}</li>`;
    }).join('');
    return `<section class="obligation-exception-group" aria-labelledby="exception-group-${tone}">
      <h2 id="exception-group-${tone}">${esc(title)}</h2>
      <ul class="obligation-exception-cards" role="list">${cards}</ul>
    </section>`;
  }).join('');
  const importHelp=hasOwnGlobalRole('AUTHOR','REVIEWER')
    ? ' For legacy workbook issues, open '+link('obligations/imports','Import obligations')+'.'
    : '';
  return pageHelp('Understanding findings',
    'Select a finding to filter the list below. An obligation may count towards several findings. Use More filters for other findings.'+importHelp,
    'reports-history') +
    heading(exceptionReportsLabel, 'Find obligations with gaps, decisions pending or items to monitor.', obligationExportButton()) +
    `<div class="obligation-exception-overview"><div class="obligation-exception-groups">${groups}</div></div>`;
}
const active=(name)=> (state.masters[name]||[]).filter(r=>r.active_flag!==0);
const current=(expectedId='')=>{
  const d=state.view.obligation;
  if(!d||location.hash.slice(1).split('?')[0]!=='obligations/'+d.obligation.id||(expectedId&&expectedId!==d.obligation.id))throw new Error('The open obligation changed. Close this dialog and refresh the record before continuing.');
  return d;
};
const recordContext=()=>input('obligation_id',current().obligation.id,'hidden');
const check=(name,label,value=false)=>`<label class="check-row"><input type="checkbox" name="${esc(name)}" ${value?'checked':''}>${esc(label)}</label>`;

let rowSequence=0;
let ownerPopupSequence=0;

export async function obligationsPage(identifier,query=new URLSearchParams()) {
  if(identifier==='imports')return obligationImportsPage(query);
  if(identifier==='new'||query.get('edit')==='1')return editor(identifier,query);
  if(identifier)return detailPage(identifier,query);
  const view=obligationView(query);
  if(view!=='register')return obligationWorkspacePage(view,query);
  state.view.obligationRegisterQuery=query.toString();
  const columnOptionsUrl = '/obligations?' + apiPageQuery(query, 'obligations');
  const response = await api(columnOptionsUrl);
  const report=query.get('tab')==='reports';
  const registerView=report
    ? '<input type="hidden" name="tab" value="reports">'
    : `<label class="obligation-register-mode"><span>Register view</span><select name="tab" aria-label="Register view"><option value="register" selected>All obligations</option><option value="reports">${esc(exceptionReportsLabel)}</option></select></label>`;
  const selectedFinding=query.get('exception');
  const findingLabels=report ? {...issueNames,...summaryFindingLabels} :
    selectedFinding===coverageFinding ? {...issueNames,[coverageFinding]:coverageLabel} : issueNames;
  const findingOptions=Object.entries(findingLabels)
    .filter(([id])=>!report || !Object.hasOwn(summaryFindingLabels,id) || id===selectedFinding)
    .map(([id,name])=>({id,name}));
  const filter=(name,rows,label,blank)=>select(name,rows,query.get(name),label,'class="filter-select"',blank);

  const advanced=['domain','criticality','owner','exception'];
  const advancedCount=advanced.filter(key=>query.get(key) && !(key==='exception' && report && Object.hasOwn(summaryFindingLabels,selectedFinding))).length;
  const selectedLabel=(key)=>{
    const value=query.get(key);
    if(key==='q')return 'Search: '+value;
    if(key==='status')return 'Stage: '+stageLabel(value);
    if(key==='review_status')return 'Review status: '+obligationReviewStatuses[value];
    if(key==='supersession')return 'Clause replacement';
    if(key==='criticality')return 'Criticality: '+title(value);
    if(key==='exception')return 'Finding: '+(findingLabels[value]||title(value));
    const master={domain:'regulatory_domain',department:'organisational_unit',owner:'user'}[key];
    return ({domain:'Domain',department:'Department',owner:'Owner'}[key])+': '+ref(master,value);
  };
  const applied=['q','department','status','review_status','supersession',...advanced].filter(key=>query.get(key));
  const chips=applied.map(key=>{
    const next=withoutPaging(query);next.delete(key);
    const label=selectedLabel(key);
    return `<a class="obligation-filter-chip" href="#${esc('obligations'+(next.size?'?'+next:''))}" title="${esc(label)}" aria-label="Remove ${esc(label)}"><span>${esc(label)}</span>${icon('x')}</a>`;
  }).join('');
  const reviewBadges={today:localDate(),returnPath:'obligations'+(query.size?'?'+query:'')};
  const rows=response.items.map(r=>[
      `<div class="obligation-register-cell"><a href="#obligations/${esc(r.id)}" data-obligation-preview="${esc(r.id)}" aria-haspopup="dialog" aria-expanded="false" aria-controls="obligation-quick-view"><span class="record-title">${esc(r.title)}</span><span class="obligation-register-reference"><span class="record-code">${esc(r.code)}</span><span class="obligation-register-revision">v${esc(r.version_number)}</span></span></a><button type="button" class="btn small obligation-quick-view-trigger" data-obligation-preview="${esc(r.id)}" aria-label="Quick view: ${esc(r.title)}" aria-haspopup="dialog" aria-expanded="false" aria-controls="obligation-quick-view">${icon('eye')}Quick view</button></div>`,
      `<div class="obligation-register-source">${icon('file')}<div><a href="#repository/${esc(r.instrument_id)}">${esc(r.instrument_code)}</a><small>Clause ${esc(r.source_clause_reference||r.clause_code)}<span>Edition ${esc(r.source_version)}</span></small></div></div>`,
      `<span class="obligation-register-department">${icon('org')}<span>${esc((r.business_department_ids ?? (r.business_owner_unit_id?[r.business_owner_unit_id]:[])).map(unit=>ref('organisational_unit',unit)).join(', ')||'—')}</span></span>`,
      obligationStatusTags(r,r.stage,reviewBadges),
      `<span class="obligation-criticality is-${esc(String(r.criticality).toLowerCase())}"><i aria-hidden="true"></i>${esc(title(r.criticality))}</span>`,
      r.issues.length?`<ul class="obligation-register-findings">${r.issues.map(k=>k===clauseSupersessionFinding
        ? `<li class="obligation-supersession-finding"><strong>${esc(clauseSupersessionLabel)}</strong>${r.clause_reassessments?.some(change=>change.overdue)?'<span>Reassessment overdue</span>':''}</li>`
        : `<li>${esc(findingLabels[k]||title(k))}</li>`).join('')}</ul>`:'<span class="obligation-register-no-findings">None reported</span>',
  ]);
  return `<div class="obligation-register">`+
    (report?exceptionOverview(response.finding_counts,query):workspaceHeading(
      (has('AUTHOR')?link('obligations/new','Add obligation','btn primary'):'')+(hasOwnGlobalRole('AUTHOR','REVIEWER')?link('obligations/imports','Import obligations','btn'):'')+obligationExportButton())+
      workspaceTabs('register',query))+
    `<form id="view-filter" class="obligation-register-filters" data-reference-toolbar aria-label="${report?'Exception report filters':'Register filters'}">
      <div class="obligation-register-filter-heading">
        <div><h2>${report?'Filter obligations':'Find an obligation'}</h2>${report?'':'<p>Search requirements and narrow your view.</p>'}</div>
        <div class="obligation-register-filter-heading-actions">${registerView}${link(report?'obligations?tab=reports':'obligations','Clear','obligation-register-clear')}${referenceRefreshButton()}</div>
      </div>
      <div class="obligation-register-filter-fields">
        ${field('Search obligations',`<div class="search-field">${icon('search')}${input('q',query.get('q')||'','search','placeholder="Requirement or regulatory source"')}</div>`)}
        ${field('Business department',referenceSelect('department','organisational_unit',query.get('department')||'','','All departments'))}
        ${field('Stage',filter('status',['DRAFT','COMPLIANCE_REVIEW','BUSINESS_VALIDATION','FINAL_APPROVAL','ACTIVE','APPROVED','REJECTED','SUPERSEDED'].map(id=>({id,name:stageLabel(id)})),'name','All stages'))}
        ${field('Review status',filter('review_status',Object.entries(obligationReviewStatuses).map(([id,name])=>({id,name})),'name','All review statuses'),'','obligation-review-status-filter',
          dashboardInfo('Review status',[
            ['Upcoming review','The active obligation is due for review today or within the next 7 calendar days. If a revision is already with Compliance, use Pending review.'],
            ['Pending review','A revision is with Compliance. Open the badge to see that revision when you have access.'],
            ['Review overdue','The scheduled review date has passed. This badge can appear alongside Pending review.'],
            ['Example','If the review was due 1 February and its revision is still with Compliance on 2 February, the obligation can show both Pending review and Review overdue.'],
          ]))}
        <button class="btn primary obligation-register-apply" type="submit">Apply filters</button>
        <details class="obligation-register-more" ${advancedCount?'open':''}><summary>${icon('filter')}More filters${advancedCount?`<span class="obligation-filter-count">${advancedCount}</span>`:''}${icon('down')}</summary><div class="obligation-register-more-fields">
          ${field('Regulatory domain',referenceSelect('domain','regulatory_domain',query.get('domain')||'','','All domains',{draftDomains:true,historical:true}))}
          ${field('Criticality',filter('criticality',criticalities.map(id=>({id,name:title(id)})),'name','All criticalities'))}
          ${field('Named owner',referenceSelect('owner','user',query.get('owner')||'','','All owners',{label:'full_name'}))}
          ${field('Finding',filter('exception',findingOptions,'name','All findings'))}
        </div></details>
      </div>
      ${chips?`<div class="obligation-applied-filters"><span>Applied filters</span>${chips}</div>`:''}
    </form>`+
    `<section class="obligation-register-results ${rows.length?'':'is-empty'}" aria-labelledby="obligation-register-results-title"><header class="obligation-register-results-heading"><div><h2 id="obligation-register-results-title">${report?'Obligations with findings':'Obligation register'}<span class="obligation-register-total">${response.pagination.total}</span></h2><p>${applied.length?'Matching your applied filters.':'Requirements in your authorised view.'}</p></div><span class="obligation-register-results-note">${icon('eye')}Select a record for quick view</span></header>`+
    tablePanel(table(['Obligation','Regulatory source','Business departments','Stage','Criticality','Findings'],rows,{
      pageKey: 'obligations', pagination: response.pagination, columnOptionsUrl,
      columnKeys:{'Business departments':'accountable_department'},
      empty:report?'No obligations with findings match this view.':'No obligations match this view.',
    }))+`</section></div>`;

}

async function detailPage(identifier,query){
  const request=state.routeNumber,d=await api('/obligations/'+identifier);
  if(request!==state.routeNumber||!state.identity||location.hash.slice(1).split('?')[0]!=='obligations/'+identifier)return '';
  let historicalContent='';
  if(query.get('tab')==='historical-compliance'&&d.obligation.approval_status==='APPROVED'){
    const history=await api('/historical-compliance/obligations/'+encodeURIComponent(identifier));
    if(request!==state.routeNumber||!state.identity)return '';
    historicalContent=renderHistoricalComplianceRecords(history.items);
  }
  state.view.obligation=d;
  const policy=detailPolicy(d,state.identity.user.id,covered,localDate());
  const obligation=d.obligation;
  const hasBusinessDepartment=obligation.business_department_ids?.length ?? Boolean(obligation.business_owner_unit_id);
  const assignWork=obligation.record_status==='ACTIVE' && hasBusinessDepartment && has('AUTHOR','BUSINESS_OWNER');
  return renderObligationDetail(d,policy,query,obligationReturnPath(query.get('return_to'))||'obligations'+(state.view.obligationRegisterQuery?'?'+state.view.obligationRegisterQuery:''),historicalContent)+
    (state.identity.menu.some(i=>i.id==='actions')?`<section class="panel delivery-linked-work"><div class="panel-body"><h2>Work linked to this requirement</h2><p>Keep the approved obligation active while each period’s work and proof receive independent review.</p><div class="actions">${link('actions?obligation='+identifier,'View linked actions','btn')}${assignWork?link('actions/new?obligation='+identifier,'Assign work','btn primary'):''}</div></div></section>`:'');
}

function rowControls(kind,value:any={}){
  const index=++rowSequence;
  const ctl=(key,markup,label=title(key),help='',labelAction='')=>field(label,markup.replace(/<(input|select|textarea)\b/,`<$1 data-obl-field="${esc(key)}"`),help,'',labelAction);
  const key=(name)=>kind+'.'+index+'.'+name;
  let fields='';
  if(kind==='applicability'){
    const status=value.applicability_status||'APPLICABLE';
    const requiresReason=status!=='APPLICABLE';
    const hasReason=Boolean(value.basis?.trim());
    const decisionLabel='Does this department need to follow the requirement?';
    const reviewLabel='Next department assessment review';
    fields=ctl('legal_entity_id',referenceSelect(key('legal_entity_id'),'legal_entity',value.legal_entity_id,'required'),'Which bank / legal entity?')+
      ctl('org_unit_id',referenceSelect(key('org_unit_id'),'organisational_unit',value.org_unit_id,'required',undefined,{hideUnitTypes:['BANK']}),'Department or sub-department')+
      ctl('applicability_status',select(key('applicability_status'),assessmentChoices,status,'name','required'),decisionLabel,'',
        guidanceInfo(decisionLabel,
          'Choose Applies for full coverage, Applies to some activities for a limited scope, or Does not apply to propose an exclusion for approval.',
          'If the team reviews retail loan files and another team handles corporate files, choose Applies to some activities and describe that boundary.'))+
      `<details class="full obligation-assessment-reason" ${requiresReason||hasReason?'open':''}>
        <summary ${requiresReason?'hidden':''}>${hasReason?'Reason (optional)':'Add reason (optional)'}</summary>
        ${ctl('basis',area(key('basis'),value.basis,`${requiresReason?'required ':''}maxlength="10000"`),assessmentReasonLabel,'',dashboardInfo(assessmentReasonLabel,assessmentReasonExamples))}
      </details>`+
      ctl('conditions',area(key('conditions'),value.conditions,'maxlength="20000"'),assessmentActivitiesLabel,'Example. '+assessmentActivitiesExample);
    fields+='<details class="full obligation-extra-details"><summary>Product, channel, customer and review details</summary><div class="form-grid">'+
      ['product','channel','customer_segment','geography'].map(name=>ctl(name+'_id',referenceSelect(key(name+'_id'),name,value[name+'_id']),title(name))).join('')+ctl('next_review_date',input(key('next_review_date'),value.next_review_date||bankDateAfter(365),'date',`required ${value.setup_new?'data-setup-review-auto="1"':''}`),reviewLabel,'',
        guidanceInfo(reviewLabel,'Set when to check again whether this department and its activities are covered.',
          'Reassess Retail Lending when its scope is due for review, even if the wider obligation has a different review date.'))+'</div></details>';
  }
  return `<fieldset class="obligation-form-row" data-obl-row="${kind}"><legend>Department assessment</legend><div class="form-grid">${fields}</div>${button('obl-remove-row','Remove row','','small')}</fieldset>`;
}

const unassignedRegulatoryOwner='Not assigned yet';

function ownAuthorId() {
  const identity=state.identity;
  return identity&&!identity.acting_for?identity.user.id:'';
}

function defaultRegulatoryOwner(people: {id: string}[]) {
  const author=ownAuthorId();
  return people.some(person=>person.id===author)?author:'';
}

function renderRegulatoryOwners(value, people, compact=false){
  const primary=value.owners.find(owner=>owner.owner_role==='REGULATORY'&&owner.primary_owner_flag);
  const unit=value.regulatory_owner_unit_id||'';
  const earlier=value.owners.filter(owner=>owner.owner_role==='REGULATORY'&&owner!==primary);
  const choices=savedChoices(people,primary?.user_id);
  const owner=choices.find(person=>person.id===primary?.user_id);
  const picker=guidedField('Named Regulatory owner',select('wizard_regulatory_owner',choices,primary?.user_id,'full_name',
    'data-obl-field="user_id"'+(unit?'':' disabled'),unassignedRegulatoryOwner),
    'Choose an Author with access to the regulatory department. The Regulatory owner keeps the obligation and its citations up to date.',
    'Choose the Author who tracks changes to the applicable lending direction and prepares revisions.');
  return `<section class="obligation-editor-group">
    <h3>Regulatory owner</h3>
    <p>Regulatory department <strong data-regulatory-owner-department>${esc(ref('organisational_unit',unit))}</strong></p>
    <div data-obl-row="owners" data-regulatory-owner-row>
      ${input('wizard_regulatory_role','REGULATORY','hidden','data-obl-field="owner_role"')}
      ${input('wizard_regulatory_unit',unit,'hidden','data-obl-field="org_unit_id"')}
      <input type="checkbox" data-obl-field="primary_owner_flag" checked hidden>
      ${compact?`<div class="obligation-regulatory-owner-summary">
        <p data-regulatory-owner-name aria-live="polite">${esc(owner?.full_name||unassignedRegulatoryOwner)}</p>
        <button type="button" class="btn small" data-obl-regulatory-owner-toggle aria-controls="wizard-regulatory-owner-edit" aria-expanded="false" ${unit?'':'disabled'}>${primary?'Change':'Choose owner'}</button>
      </div>
      <div id="wizard-regulatory-owner-edit" hidden>${picker}</div>`:picker}
    </div>
    ${earlier.length?`<details class="obligation-extra-details"><summary>Earlier Regulatory assignments</summary>
      ${earlier.map(owner=>`<div class="obligation-department-owner-row" data-obl-row="owners" data-retained-regulatory-owner>
        ${input('wizard_retained_role','REGULATORY','hidden','data-obl-field="owner_role"')}
        ${input('wizard_retained_unit',owner.org_unit_id,'hidden','data-obl-field="org_unit_id"')}
        ${input('wizard_retained_user',owner.user_id,'hidden','data-obl-field="user_id"')}
        <p>${esc(ref('user',owner.user_id))} · ${esc(ref('organisational_unit',owner.org_unit_id))}</p>
        ${button('obl-remove-row','Remove assignment','','small')}
      </div>`).join('')}
    </details>`:''}
  </section>`;
}
function savedChoices(eligible, saved) {
  return eligible.some(person=>person.id===saved)||!saved?eligible:[...eligible,
    {id:saved,full_name:ref('user',saved),option_status:'Current assignment — access needs review'}];
}
function validateOwnerRows(form: HTMLFormElement) {
  const seen = new Set<string>();
  for(const row of form.querySelectorAll<HTMLElement>('[data-obl-row=owners]')){
    const user=row.querySelector<HTMLSelectElement>('select[data-obl-field=user_id]');
    if(!user||row.closest<HTMLElement>('[data-department-owner-card]')?.hidden)continue;
    const unit=row.querySelector<HTMLInputElement>('[data-obl-field=org_unit_id]').value;
    const role=row.querySelector<HTMLInputElement>('[data-obl-field=owner_role]').value;
    const key=JSON.stringify([unit,role,user.value]);
    user.setCustomValidity(user.selectedOptions[0]?.hasAttribute('data-unavailable')?'This person is unavailable. Choose a replacement.':
      user.value&&row.dataset.lookupState==='pending'?'Wait for eligible people to finish loading.':
      user.value&&row.dataset.lookupState==='failed'?'Retry the owner lookup before saving.':
      user.value&&seen.has(key)?'This person already has this role in the department.':'');
    if(user.value)seen.add(key);
  }
}
function updateOwnershipApprovers(form:HTMLFormElement){
  if(form.id!=='obl-owner-form'||form.dataset.requiresReview!=='1')return;
  const select=form.elements.namedItem('approver_id') as HTMLSelectElement;
  const excluded=new Set([...JSON.parse(form.dataset.approverExclusions),form.elements['compliance_reviewer_user_id'].value,...readRows(form,'owners').map(owner=>owner.user_id)]);
  select.innerHTML=options(JSON.parse(form.dataset.approverChoices).filter(person=>!excluded.has(person.id)),select.value,'full_name','Choose an independent Approver');
}
async function openOwnerAssignment(){
  const id=current().obligation.id,request=state.routeNumber,sequence=++ownerPopupSequence,user=state.identity.user.id;
  const d=await api('/obligations/'+id);
  if(sequence!==ownerPopupSequence||request!==state.routeNumber||state.identity?.user.id!==user)return;
  current(id);
  const policy=detailPolicy(d,user,covered,localDate());
  if(!policy.canAssignOwners)throw new Error('Owner assignments cannot be changed at this stage. Complete any pending ownership request or obligation revision first.');
  const value=d.input;
  const [regulatoryPeople,reviewerPeople,approverPeople]=await Promise.all([
    people('AUTHOR',value.regulatory_owner_unit_id),people('REVIEWER',value.regulatory_owner_unit_id),
    policy.canEdit?Promise.resolve([]):people('APPROVER',value.regulatory_owner_unit_id),
    hydrateOwnerChoices(value.owners),
  ]);
  if(sequence!==ownerPopupSequence||request!==state.routeNumber||state.identity?.user.id!==user)return;
  current(id);
  const reviewers=savedChoices(reviewerPeople.filter(person=>person.id!==user),value.compliance_reviewer_user_id);
  const guidance=policy.canEdit?'Save the owner changes to this Draft. Owner acceptance and final approval follow the existing review process.':'Submit a separate ownership change for Compliance review, owner acceptance and independent final approval. The obligation revision stays unchanged. Current owners remain assigned until final approval. Changes take effect on approval, or from the obligation’s future start date.';
  modal('Assign / reassign owner',input('obligation_id',id,'hidden')+input('expected_revision',d.obligation.edit_revision,'hidden')+note(guidance)+
    renderDepartmentOwners(value.applicability,value.owners)+
    `<div class="form-grid">${field('Regulatory department',referenceSelect('regulatory_owner_unit_id','organisational_unit',value.regulatory_owner_unit_id,'required',undefined,{unitTypes:['DEPARTMENT'],authorScope:true,retainSelectedType:true}),policy.canEdit?'Choose the department responsible for the regulatory requirement.':'A change takes effect after independent review, owner acceptance and final approval.','full')}</div>`+
    renderRegulatoryOwners(value,regulatoryPeople)+
    `<section class="obligation-editor-group"><h3>Compliance reviewer</h3><p class="obligation-additional-hint">Choose a reviewer scoped to the regulatory department.</p>${field('Named Compliance reviewer',select('compliance_reviewer_user_id',reviewers,value.compliance_reviewer_user_id,'full_name','required'))}</section>`+
    (policy.canEdit?'':field('Independent final Approver',select('approver_id',[],'','full_name','required'),'Must be independent of the request author, Compliance reviewer and current/proposed owners.'))+
    guidedField('Reason for assignment / reassignment',area('reason','','required minlength="10" maxlength="2000"'),
      'Explain why responsibilities are changing and identify the department or role affected.',
      'Retail Lending appointed a new Business owner for the monthly credit-file review.',
      'Explain the change for the retained history.'),
    'obl-owner-form',policy.canEdit?'Save owner changes':'Submit ownership change',d.obligation.title);
  const form=document.querySelector<HTMLFormElement>('#obl-owner-form');
  form.dataset.requiresReview=policy.canEdit?'0':'1';form.dataset.approverChoices=JSON.stringify(approverPeople);
  form.dataset.approverExclusions=JSON.stringify([user,d.obligation.created_by,...d.owners.map(owner=>owner.user_id)]);updateOwnershipApprovers(form);
  const popup=form.closest('dialog');popup.classList.add('obligation-owner-dialog');
  const preventClosingDuringSave=(event)=>{if(form.dataset.saving==='true')event.preventDefault();};
  popup.addEventListener('cancel',preventClosingDuringSave);
  popup.addEventListener('close',()=>popup.removeEventListener('cancel',preventClosingDuringSave),{once:true});
  form.addEventListener('invalid',event=>{const details=(event.target as HTMLElement).closest<HTMLDetailsElement>('.obligation-owner-edit');if(details)details.open=true;},true);
  syncWizardDepartments(form);validateOwnerRows(form);
}

const setupSteps=obligationSetupSteps;

function sourceContext(clause,unit){
  if(!clause)return '<p class="muted" data-obl-regulatory-label>Select an approved document and clause.</p>';
  const path='clauses?'+new URLSearchParams({instrument:clause.instrument_id,edition:clause.instrument_version_id,clause:clause.id});
  return `<div class="obligation-rule-summary"><strong>${esc(clause.instrument_title)}</strong><p>${esc(clause.heading||clause.name)}</p><small>Approved edition ${esc(clause.version_number)} · ${esc(clause.source_clause_reference||'')}</small></div>
    <p class="field-hint">Lead regulatory department · <strong data-obl-regulatory-label>${esc(unit?ref('organisational_unit',unit):'Select a regulatory domain')}</strong></p>
    ${unit&&!covered(unit,['AUTHOR'])?note('<strong>Author access is required for the lead department</strong><p>In Requirement, choose another regulatory domain covered by this source if you have Author access to its lead department. Otherwise, ask an Author in the lead department to prepare the obligation.</p>','warn'):''}
    ${clause.interpretation_status!=='APPROVED'?note('<strong>Bank interpretation pending</strong><p>You can save a Draft. The bank interpretation on this clause must be approved before sending the obligation for review.</p>','warn'):''}
    <details class="obligation-extra-details"><summary>Read the original clause</summary><div>${clause.clause_text?'<div class="source-wording">'+esc(clause.clause_text)+'</div>':''}${link(path,'Open approved clause','btn small')}</div></details>
    <details class="obligation-extra-details"><summary>Document reference</summary><div>${detailFields([['Source edition','Version '+esc(clause.version_number)+' · '+badge(clause.version_current_flag?'CURRENT_APPROVED':'APPROVED')],['Permanent clause reference',esc(clause.code)]])}</div></details>`;
}

async function editor(identifier,query){
  const request=state.routeNumber,isCurrent=()=>request===state.routeNumber&&Boolean(state.identity);
  if(!has('AUTHOR'))throw new Error('Author access is required to capture obligations.');
  const clauses=(await api('/clauses')).filter(c=>!c.heading_only_flag&&c.clause_status!=='DELETED'&&c.approval_status==='APPROVED'&&c.version_approval_status==='APPROVED')
    .map(c=>({...c,name:(c.source_clause_reference||c.code)+' · '+(c.heading||'Untitled clause')+' · edition '+c.version_number+' · '+c.code,
      option_status:c.interpretation_status==='APPROVED'?'':'Interpretation pending'}));
  if(!isCurrent())return "";
  state.view.obligationClauses=clauses;
  let value:any={effective_from:localDate(),next_review_date:bankDateAfter(365),criticality:'MEDIUM',owners:[],applicability:[],supporting_clause_ids:[]};
  const editing=Boolean(identifier&&identifier!=='new');
  let originalUnit='';
  if(editing){
    const d=await api('/obligations/'+identifier);if(!isCurrent())return '';state.view.obligation=d;value=d.input;
    if(d.obligation.approval_status!=='DRAFT'||!covered(d.obligation.regulatory_owner_unit_id,['AUTHOR']))throw new Error('Author access to the owning department is required to edit this Draft.');
    originalUnit=value.regulatory_owner_unit_id;
  }else value.primary_clause_id=query.get('clause')||'';
  const chosen=clauses.find(c=>c.id===value.primary_clause_id);
  const instrumentId = query.get('instrument');
  const editionId = query.get('edition');
  const librarySource = !editing && !chosen && instrumentId && editionId
    ? clauses.find(c => c.instrument_id === instrumentId && c.instrument_version_id === editionId)
    : undefined;
  let source:any=null,reviewers=[];
  if(chosen){
    source=await api('/instruments/'+chosen.instrument_id);
    value.primary_domain_id=value.primary_domain_id||source.instrument.primary_domain_id;
    value.regulatory_owner_unit_id=originalUnit||(await defaultLead(value.primary_domain_id)).unit_id;
    reviewers=await people('REVIEWER',value.regulatory_owner_unit_id);
  }
  const instruments=[...new Map(clauses.map(c=>[c.instrument_id,{id:c.instrument_id,name:c.instrument_title}])).values()];
  const [authors]=await Promise.all([people('AUTHOR',value.regulatory_owner_unit_id),hydrateOwnerChoices(value.owners)]);
  const suggestedOwner=editing?'':defaultRegulatoryOwner(authors);
  if(suggestedOwner)value.owners.push({owner_role:'REGULATORY',org_unit_id:value.regulatory_owner_unit_id,user_id:suggestedOwner,primary_owner_flag:true,people:authors});
  if(!isCurrent())return '';
  const lostSource=!editing&&clauses.length&&((query.get('clause')&&!chosen)||(instrumentId&&editionId&&!chosen&&!librarySource));
  const sourceWarning=lostSource?note('The linked clause or edition is no longer available for obligation capture. Choose an approved source below, or check the source in the '+
    link('repository','Regulatory Library','text-link')+'.','warn'):'';
  const sourceMarkup=librarySource
    ? `<p class="muted" data-obl-regulatory-label>Choose a primary clause from approved edition ${esc(versionLabel(librarySource.version_number))}.</p>`
    : clauses.length?sourceContext(chosen,value.regulatory_owner_unit_id):note(
    `<strong>No eligible source clauses</strong><p>No approved edition with approved clauses is available in your scope.</p>
      <p>Open the record’s workflow in the Regulatory Library to check its source approval status.</p>
      ${link('repository','Open Regulatory Library','text-link')}`, 'warn');
  const fields=renderSetupQuestions(value,{row:rowControls,regulatoryOwners:renderRegulatoryOwners(value,authors,true),clauses,instruments,
    selectedInstrument:chosen?.instrument_id||librarySource?.instrument_id||'',selectedEdition:librarySource?.instrument_version_id,
    reviewers,sourceMarkup:sourceWarning+sourceMarkup,editing});
  fields[1]+=customFieldGroup('obligation', editing ? state.view.obligation.obligation.custom_answers : {});
  const cancel=editing?'obligations/'+identifier:librarySource
    ? instrumentWorkspacePath(librarySource.instrument_id,librarySource.instrument_version_id) : 'obligations';
  return heading(editing?'Edit Draft obligation':'Create a new obligation','One question at a time. Prepare the requirement, then send it for independent review.')+
    '<ol class="obligation-lifecycle-strip" aria-label="Obligation lifecycle"><li aria-current="step">1. Prepare</li><li>2. Compliance review</li><li>3. Owner acceptance</li><li>4. Final approval</li></ol>'+
    `<div class="wizard obligation-wizard"><aside class="wizard-steps"><div class="eyebrow">OBLIGATION SETUP</div><nav aria-label="Obligation setup steps"><ol>${setupSteps.map((name,i)=>`<li><button type="button" class="wizard-step ${i===0?'active':''}" data-step-label="${i}" data-action="obl-wizard-go" data-step-target="${i}" ${i===0?'aria-current="step"':''}><span>${i+1}</span>${esc(name.label)}</button></li>`).join('')}</ol></nav><p class="obligation-progress-note">Your entries stay while you move between questions. Save draft after completing the required details; leaving without saving discards changes.</p></aside>
      <div class="wizard-body"><form id="obligation-editor" data-id="${editing?esc(identifier):''}" data-original-unit="${esc(originalUnit)}" data-revision="${value.expected_revision||1}" data-setup-new="${editing?'0':'1'}" data-wizard="0" data-initial-step="${editing?(Object.hasOwn(sectionSteps,query.get('section'))?sectionSteps[query.get('section')]:0):0}" novalidate>
      <p class="inline-error" data-dialog-feedback="error" role="alert"></p>
      ${fields.map((content,i)=>`<fieldset class="form-section wizard-step-panel" data-step="${i}" ${i?'hidden':''}><div class="obligation-step-tools"><div class="eyebrow">PREPARE · QUESTION ${i+1} OF ${setupSteps.length}</div>${i?button('obl-refresh-options','Refresh options','','small'):''}</div><h2 tabindex="-1">${esc(setupSteps[i].title)}</h2><p class="obligation-step-hint">${esc(setupSteps[i].hint)}</p>${content}</fieldset>`).join('')}
      <div class="wizard-footer"><div class="obligation-footer-back">${link(cancel,'Cancel','btn')}<button type="button" class="btn" data-action="obl-wizard-back" data-wizard-back hidden>${icon('back')}Back</button></div><div class="obligation-footer-forward"><button class="btn" type="submit" data-save-intent="draft">${icon('file')}Save draft</button><button type="button" class="btn primary" data-action="obl-wizard-next" data-wizard-next>Continue ${icon('arrow')}</button><button type="submit" class="btn primary" data-save-intent="review" data-wizard-finish hidden>Send for review ${icon('arrow')}</button></div></div>
      <p class="obligation-save-note">Complete required details before saving a Draft. Sending starts Compliance review, followed by owner acceptance and final approval.</p></form></div></div>`;
}

function prepareValidation(form:HTMLFormElement){
  syncTaskTiming(form);
  syncWizardDepartments(form);
  refreshDepartmentFields(form);validateOwnerRows(form);
  const start=form.elements['effective_from'].value,end=form.elements['effective_to'] as HTMLInputElement;
  end.setCustomValidity(end.value&&end.value<=start?'The end date must be after the effective start.':'');
  const due=form.elements['task_due_date'] as HTMLInputElement;
  due.min=start;
  due.setCustomValidity(!due.disabled&&due.value&&due.value<start?'Due date must be on or after Effective from.':'');
  const next=form.elements['next_review_date'] as HTMLInputElement;
  next.setCustomValidity(next.value&&next.value<start?'Review must be on or after the effective start.':'');
  form.querySelectorAll<HTMLElement>('[data-obl-row=applicability]').forEach(row=>{
    const status=row.querySelector<HTMLSelectElement>('[data-obl-field=applicability_status]').value;
    const conditions=row.querySelector<HTMLTextAreaElement>('[data-obl-field=conditions]');
    conditions.setCustomValidity(status==='PARTIALLY_APPLICABLE'&&conditions.value.trim().length<10?'Describe the applicable component and limitations (at least 10 characters).':'');
    const review=row.querySelector<HTMLInputElement>('[data-obl-field=next_review_date]');
    review.setCustomValidity(review.value&&review.value<start?'Assessment review must be on or after the effective start.':'');
  });
}
function moveObligationStep(form:HTMLFormElement,index:number){
  const current=Number(form.dataset.wizard);prepareValidation(form);
  if(index>current)for(let i=0;i<index;i++)if(!validateWizardStep(form,i))return false;
  showWizardStep(form,index,true);
  syncWizardDepartments(form);
  refreshDepartmentFields(form);
  if(index===setupSteps.length-1){
    form.querySelector('[data-obl-review]').innerHTML=renderSetupReview(readInput(form),state.view.obligationClauses);
    void refreshSetupApprovers(form);
  }

  return true;
}
async function refreshSetupApprovers(form:HTMLFormElement){
  const control=form.elements.namedItem('wizard_final_approver') as HTMLSelectElement;if(!control)return;
  const sequence=String(Number(form.dataset.approverLookupRevision||0)+1);form.dataset.approverLookupRevision=sequence;
  const unit=form.elements['regulatory_owner_unit_id'].value,actor=state.identity?.user.id;
  const route=approvalRoute('OBLIGATION', form.elements['criticality'].value);
  const status=form.querySelector('[data-setup-approver-status]'),retry=form.querySelector<HTMLElement>('[data-setup-approver-retry]');
  form.querySelector<HTMLElement>('[data-setup-named-approver]').hidden=Boolean(route);
  form.dataset.approverLookupState='pending';control.disabled=true;retry.hidden=true;
  const label=route?'Checking the Compliance reviewer and approval route…':'Loading eligible final approvers…';
  status.innerHTML='<span class="lookup-shimmer loading-shimmer" aria-hidden="true"></span>'+label;
  try{
    const [approvers,reviewers]=await Promise.all([route ? [] : people('APPROVER',unit),people('REVIEWER',unit)]);
    if(!form.isConnected||state.identity?.user.id!==actor||form.dataset.approverLookupRevision!==sequence)return;
    applySetupApprovers(form,reviewers,approvers);
  }catch(error){
    if(!form.isConnected||form.dataset.approverLookupRevision!==sequence)return;
    form.dataset.approverLookupState='failed';retry.hidden=false;
    status.textContent=route?'The approval route could not be checked. Retry before sending for review.':'Eligible final approvers could not load. Retry before sending for review.';
  }finally{if(form.isConnected&&form.dataset.approverLookupRevision===sequence)control.disabled=Boolean(route);}
}
function applySetupApprovers(form:HTMLFormElement,reviewers,approvers){
  const control=form.elements.namedItem('wizard_final_approver') as HTMLSelectElement;
  const reviewerControl=form.elements.namedItem('compliance_reviewer_user_id') as HTMLSelectElement;
  const reviewer=reviewerControl.value,actor=state.identity?.user.id;
  const d=state.view.obligation;
  const preparers=new Set([actor,...(d?.obligation?.id===form.dataset.id?d.preparer_ids||[]:[])]);
  const assignments=readRows(form,'owners'),excluded=new Set([...preparers,reviewer,...assignments.map(owner=>owner.user_id)]);
  const reviewerExcluded=new Set([...preparers,...assignments.map(owner=>owner.user_id)]);
  const choices=approvers.filter(person=>!excluded.has(person.id));
  const eligibleReviewers=reviewers.filter(person=>!reviewerExcluded.has(person.id));
  const route=approvalRoute('OBLIGATION', form.elements['criticality'].value);
  refreshSelectOptions(reviewerControl,eligibleReviewers,'full_name');
  reviewerControl.setCustomValidity(!reviewer||eligibleReviewers.some(person=>person.id===reviewer)
    ?'':'Choose a currently eligible Compliance reviewer independent of the author and named owners.');
  refreshSelectOptions(control,choices,'full_name','Choose an independent Approver');
  form.dataset.approverLookupState='ready';
  form.querySelector<HTMLElement>('[data-setup-approver-retry]').hidden=true;
  form.querySelector('[data-setup-approver-status]').textContent=route
    ?'Final approval uses the '+approvalRoleLabel(route.final_role)+' role queue (template version '+route.version+').'
    :choices.length
    ?'The final approver will decide after Compliance review and all required owner responses.'
    :'No independent final approver is currently eligible. Ask your access administrator to arrange a different eligible Approver before sending.';
}
function invalidateSetupReview(form:HTMLFormElement){
  if(form.id!=='obligation-editor')return;
  if(form.dataset.approverLookupState==='pending')form.querySelector('[data-setup-approver-status]').textContent='';
  delete form.dataset.approverLookupState;
  form.dataset.approverLookupRevision=String(Number(form.dataset.approverLookupRevision||0)+1);
  const control=form.elements.namedItem('wizard_final_approver') as HTMLSelectElement;
  if(control)control.innerHTML=options([],'','full_name','Choose an independent Approver');
}
function updateRegulatoryOwnerSummary(row: HTMLElement) {
  const toggle=row.querySelector<HTMLButtonElement>('[data-obl-regulatory-owner-toggle]');
  if(!toggle)return;
  const owner=row.querySelector<HTMLSelectElement>('[data-obl-field=user_id]');
  const department=row.querySelector<HTMLInputElement>('[data-obl-field=org_unit_id]');
  const name=row.querySelector<HTMLElement>('[data-regulatory-owner-name]');
  const caption=owner.value?owner.selectedOptions[0]?.label.trim():unassignedRegulatoryOwner;
  if(name.textContent!==caption)name.textContent=caption;
  toggle.disabled=!department.value;
  toggle.textContent=toggle.hasAttribute('data-obl-regulatory-owner-done')?'Done':owner.value?'Change':'Choose owner';
  const author=ownAuthorId();
  owner.options[0].hidden=Boolean(owner.form?.dataset.setupNew==='1'&&author&&
    [...owner.options].some(option=>option.value===author&&!option.disabled));
}

function setRegulatoryOwnerEditing(row: HTMLElement, editing: boolean) {
  const toggle=row.querySelector<HTMLButtonElement>('[data-obl-regulatory-owner-toggle]');
  row.querySelector<HTMLElement>('#wizard-regulatory-owner-edit').hidden=!editing;
  toggle.setAttribute('aria-expanded',String(editing));
  toggle.toggleAttribute('data-obl-regulatory-owner-done',editing);
  updateRegulatoryOwnerSummary(row);
}

function refreshSetupRegulatoryOwner(form:HTMLFormElement,unit,choices){
  const row=form.querySelector<HTMLElement>('[data-regulatory-owner-row]');
  const department=row.querySelector<HTMLInputElement>('[data-obl-field=org_unit_id]');
  const owner=row.querySelector<HTMLSelectElement>('[data-obl-field=user_id]');
  const setup=form.id==='obligation-editor';
  const previousUnit=department.value||row.dataset.previousRegulatoryUnit;
  const selected=owner.value||row.dataset.preferredRegulatoryOwner;
  const eligible=choices.some(person=>person.id===selected);
  department.value=unit||'';
  if(setup&&!unit&&selected){
    // Changing the document clears the resolved department until a clause is selected.
    row.dataset.preferredRegulatoryOwner=selected;
    row.dataset.previousRegulatoryUnit=previousUnit;
  }else{
    delete row.dataset.preferredRegulatoryOwner;
    delete row.dataset.previousRegulatoryUnit;
  }
  if(setup&&unit&&unit===previousUnit&&selected&&!eligible){
    // Surface a changed eligibility check without silently replacing the chosen owner.
    if(owner.value!==selected)owner.add(new Option(ref('user',selected),selected,true,true));
    refreshSelectOptions(owner,choices,'full_name',unassignedRegulatoryOwner);
  }else{
    const preferred=eligible?selected:form.dataset.setupNew==='1'?defaultRegulatoryOwner(choices):'';
    owner.innerHTML=options(choices,preferred,'full_name',unassignedRegulatoryOwner);
  }
  owner.disabled=!unit;
  form.querySelector('[data-regulatory-owner-department]').textContent=ref('organisational_unit',unit);
  if(setup){
    if(!unit)setRegulatoryOwnerEditing(row,false);
    else updateRegulatoryOwnerSummary(row);
  }
}
function setupMounted(){
  const form=document.querySelector<HTMLFormElement>('#obligation-editor');if(!form)return;
  syncTaskTiming(form);
  syncRequirementDetails(form,(state.view.obligationClauses||[]).find(clause=>clause.id===form.elements['primary_clause_id'].value));
  syncWizardDepartments(form);refreshDepartmentFields(form);
  updateRegulatoryOwnerSummary(form.querySelector('[data-regulatory-owner-row]'));
  if(Number(form.dataset.wizard)===setupSteps.length-1){form.querySelector('[data-obl-review]').innerHTML=renderSetupReview(readInput(form),state.view.obligationClauses);void refreshSetupApprovers(form);}
}
async function openObligationSubmission(d=current()){
  const o=d.obligation,excluded=new Set([o.created_by,state.identity.user.id,o.compliance_reviewer_user_id,...(d.preparer_ids||[]),...d.owners.map(r=>r.user_id)]);
  const route=d.approval_template === undefined ? approvalRoute('OBLIGATION', o.criticality) : d.approval_template;
  const choices=route ? [] : (await people('APPROVER',o.regulatory_owner_unit_id)).filter(r=>!excluded.has(r.id));
  current(o.id);
  const final=route ? input('approval_template_version_id',route.id,'hidden')+
    note('Final approval opens in the '+esc(approvalRoleLabel(route.final_role))+' role queue after Compliance review and required owner acceptance. Template version '+esc(route.version)+'.') :
    field('Independent final approver',select('approver_id',choices,'','full_name','required'));
  modal('Submit obligation',recordContext()+input('edit_revision',o.edit_revision,'hidden')+final+field('Submission basis',area('comments','','required minlength="5"')),'obl-submit-form','Submit for Compliance review');
}

async function people(role,unit){return unit?api('/obligations/assignees?'+new URLSearchParams({role,unit_id:unit})):[];}
const lookupOwner=(role: string,unit: string)=>people(roleCodes[role]||'REVIEWER',unit);
const syncWizardDepartments=(form: HTMLFormElement)=>syncDepartmentOwners(form,lookupOwner);
async function hydrateOwnerChoices(owners){
  const requests=new Map<string,Promise<any[]>>();
  await Promise.all(owners.filter(isDepartmentOwner).map(async owner=>{
    const key=JSON.stringify([owner.owner_role,owner.org_unit_id]);
    if(!requests.has(key))requests.set(key,lookupOwner(owner.owner_role,owner.org_unit_id));
    owner.people=savedChoices(await requests.get(key),owner.user_id);
  }));
}
function defaultLead(domain){return api('/obligations/default-lead?'+new URLSearchParams({domain_id:domain}));}

async function refreshLeadOptions(form:HTMLFormElement,trigger:HTMLSelectElement,unitId:Promise<string>,revision:string){
  const isCurrent=()=>form.isConnected&&form.dataset.sourceRevision===revision;
  const reviewer=form.elements.namedItem('compliance_reviewer_user_id') as HTMLSelectElement;
  const before=reviewer.value;
  reviewer.disabled=true;
  trigger.setCustomValidity('Wait for the regulatory department options to finish loading.');
  try{
    const unit=await unitId;
    const [reviewers,authors,approvers]=await Promise.all([
      people('REVIEWER',unit),people('AUTHOR',unit),
      form.dataset.requiresReview==='1'?people('APPROVER',unit):Promise.resolve([]),
    ]);
    if(!isCurrent())return;
    const user=state.identity?.user.id;
    reviewer.innerHTML=options(reviewers.filter(person=>person.id!==user),before,'full_name');
    if(form.id==='obl-owner-form')form.dataset.approverChoices=JSON.stringify(approvers);
    else{
      form.elements['regulatory_owner_unit_id'].value=unit;
      const label=form.querySelector('[data-obl-regulatory-label]');
      if(label)label.textContent=ref('organisational_unit',unit);
    }
    refreshSetupRegulatoryOwner(form,unit,authors);
    trigger.setCustomValidity(covered(unit,['AUTHOR'])?'':'Author access to the lead regulatory department is required.');
  }catch(error){
    if(isCurrent())trigger.setCustomValidity('Regulatory department options could not load. Select the field again to retry.');
    throw error;
  }finally{
    if(isCurrent())reviewer.disabled=false;
  }
}

async function refreshSetupOptions(form: HTMLFormElement) {
  if (form.dataset.refreshingOptions) return;
  form.dataset.refreshingOptions = 'true';
  const route = state.routeNumber;
  const actor = state.identity?.user.id;
  const step = setupSteps[Number(form.dataset.wizard)]?.label;
  const current = () => form.isConnected && state.routeNumber === route && state.identity?.user.id === actor;
  const regulatoryUnit = () => form.elements['regulatory_owner_unit_id'].value;
  const assignmentUnit = regulatoryUnit();
  const requests = new Map<string, Promise<any[]>>();
  const lookup = (role, unit) => {
    const key = JSON.stringify([role, unit]);
    if (!requests.has(key)) requests.set(key, Promise.resolve(people(role, unit)));
    return requests.get(key);
  };
  try {
    const owners = step === 'People' ? [...form.querySelectorAll<HTMLElement>('[data-department-owner-row],[data-regulatory-owner-row]')]
      .filter(row=>!row.closest<HTMLElement>('[data-department-owner-card]')?.hidden) : [];
    const ownerUpdates = owners.map(async row => {
      const field = (name: string) => row.querySelector<HTMLInputElement | HTMLSelectElement>('[data-obl-field=' + name + ']');
      const unit = () => field('org_unit_id').value;
      const role = () => roleCodes[field('owner_role').value] || 'REVIEWER';
      const expectedUnit = unit(), expectedRole = role();
      const choices = await lookup(expectedRole, expectedUnit);
      return () => {
        if (!row.isConnected || unit() !== expectedUnit || role() !== expectedRole) return;
        // A manual refresh supersedes an earlier lookup for the same scope.
        row.dataset.lookupRevision = String(Number(row.dataset.lookupRevision || 0) + 1);
        if(row.hasAttribute('data-department-owner-row')){
          setDepartmentOwnerOptions(row,choices);
          return;
        }
        refreshSetupRegulatoryOwner(form,expectedUnit,choices);
      };
    });
    const [masters, applyOwners] = await Promise.all([
      api('/masters'), Promise.all(ownerUpdates),
    ]);
    if (!current()) return;
    acceptReferenceSnapshot(masters);
    refreshReferenceControls(form);
    syncTaskTiming(form);
    applyOwners.forEach(apply => apply());
    syncWizardDepartments(form);
    if (step === 'Check & send' && regulatoryUnit() === assignmentUnit) await refreshSetupApprovers(form);
    if (!current()) return;
    refreshDepartmentFields(form);
    validateOwnerRows(form);
    if (Number(form.dataset.wizard) === setupSteps.length - 1) {
      form.querySelector('[data-obl-review]').innerHTML = renderSetupReview(readInput(form), state.view.obligationClauses);
    }
    message('Options refreshed.', 'info');
  } catch (error) {
    if (current()) message('Options could not be refreshed. Your entries are still here. Try Refresh options again.', 'exception');
  } finally {
    delete form.dataset.refreshingOptions;
  }
}

function readRows(form: HTMLFormElement,kind: string){
  return [...form.querySelectorAll<HTMLElement>(`[data-obl-row="${kind}"]`)]
    .filter(row=>kind!=='owners'||(!row.closest<HTMLElement>('[data-department-owner-card]')?.hidden&&
      row.querySelector<HTMLInputElement>('[data-obl-field=user_id]').value))
    .map(row=>Object.fromEntries([...row.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('[data-obl-field]')]
      .map(control=>[control.dataset.oblField,control instanceof HTMLInputElement&&control.type==='checkbox'?control.checked:control.value||null])));
}
function readInput(form){
  const value:any=Object.fromEntries([...new FormData(form)].filter(([key])=>!key.includes('.')&&!key.startsWith('wizard_')&&!key.startsWith('department_')));
  for(const flag of ['testing','certification','reporting','retention'])value[flag+'_required_flag']=Boolean(form.elements[flag+'_required_flag'].checked);
  value.custom_fields=captureCustom(form);
  value.effective_to=value.effective_to||null;
  value.task_trigger=value.task_trigger?.trim()||null;
  value.task_due_date=value.task_due_date||null;
  value.owners=readRows(form,'owners');
  value.applicability=readRows(form,'applicability').map(assessment=>({...assessment,basis:String(assessment.basis||'').trim()||null}));
  value.supporting_clause_ids=supportingClauseIds(form);
  if(form.dataset.id)value.expected_revision=Number(form.dataset.revision);
  return value;
}

export function installObligationEditorEvents(){
  document.addEventListener('portal:obligation-setup-mounted',setupMounted);
  document.addEventListener('click',event=>{
    const toggle=(event.target as Element).closest<HTMLButtonElement>('[data-obl-regulatory-owner-toggle]');
    if(!toggle||toggle.disabled)return;
    const row=toggle.closest<HTMLElement>('[data-regulatory-owner-row]');
    const editing=toggle.getAttribute('aria-expanded')==='false';
    setRegulatoryOwnerEditing(row,editing);
    if(editing)row.querySelector<HTMLSelectElement>('[data-obl-field=user_id]').focus();
    else toggle.focus();
  });
  document.addEventListener('invalid',event=>{
    const owner=event.target as HTMLElement;
    if(owner.matches('#obligation-editor [name=wizard_regulatory_owner]'))
      setRegulatoryOwnerEditing(owner.closest('[data-regulatory-owner-row]'),true);
  },true);
  document.addEventListener('change',async event=>{
    const target=event.target as HTMLInputElement,form=target.closest<HTMLFormElement>('#obligation-editor, #obl-owner-form');if(!form)return;
    if(target instanceof HTMLSelectElement)clearUnavailableChoiceError(target);
    try{
      if(target.name==='frequency_id')syncTaskTiming(form);
      if(target.closest('[data-obl-row=owners]')||['primary_domain_id','primary_clause_id','wizard_instrument_id','compliance_reviewer_user_id'].includes(target.name))invalidateSetupReview(form);
      if(target.name==='wizard_instrument_id'){
        form.dataset.sourceRevision=String(Number(form.dataset.sourceRevision||0)+1);
        form.querySelector<HTMLButtonElement>('[data-action=obl-browse-supporting-clauses]').disabled=!target.value;
        form.querySelector<HTMLElement>('[data-supporting-document-hint]').hidden=Boolean(target.value);
        const primary=form.elements['primary_clause_id'] as HTMLSelectElement;
        primary.innerHTML=options((state.view.obligationClauses||[]).filter(c=>c.instrument_id===target.value),'','name');primary.setCustomValidity('');
        form.elements['regulatory_owner_unit_id'].value='';form.elements['primary_domain_id'].value='';
        syncRequirementDetails(form,null);
        const reviewer=form.elements['compliance_reviewer_user_id'] as HTMLSelectElement;reviewer.innerHTML=options([],'','full_name');reviewer.disabled=false;
        form.querySelector('[data-obl-source-context]').innerHTML=sourceContext(null,null);refreshSetupRegulatoryOwner(form,'',[]);
      }
      if(target.name==='primary_clause_id'){
        form.querySelectorAll<HTMLInputElement>('[data-obl-row=citations] [data-obl-field=clause_id]').forEach(citation=>{
          if(citation.value===target.value) citation.closest('[data-obl-row=citations]').remove();
        });
        const revision=String(Number(form.dataset.sourceRevision||0)+1);form.dataset.sourceRevision=revision;
        const clause=(state.view.obligationClauses||[]).find(c=>c.id===target.value);
        syncRequirementDetails(form,clause);
        const primary=target as unknown as HTMLSelectElement,reviewer=form.elements['compliance_reviewer_user_id'] as HTMLSelectElement;
        reviewer.innerHTML=options([],'','full_name');form.elements['regulatory_owner_unit_id'].value='';
        form.querySelector('[data-obl-source-context]').innerHTML=sourceContext(null,null);
        primary.setCustomValidity('');if(!clause){refreshSetupRegulatoryOwner(form,'',[]);return;}
        primary.setCustomValidity('Wait for the approved source details to finish loading.');reviewer.disabled=true;
        try{
          const data=await api('/instruments/'+clause.instrument_id);if(!form.isConnected||form.dataset.sourceRevision!==revision)return;
          const domain=data.instrument.primary_domain_id;
          form.querySelector('[data-obl-source-context]').innerHTML=sourceContext(clause,form.dataset.originalUnit);
          form.elements['primary_domain_id'].value=domain;
          await refreshLeadOptions(form,primary,form.dataset.originalUnit?Promise.resolve(form.dataset.originalUnit):defaultLead(domain).then(lead=>lead.unit_id),revision);
        }catch(error){if(form.isConnected&&form.dataset.sourceRevision===revision)primary.setCustomValidity('Source details could not load. Select the clause again to retry.');throw error;}
        finally{if(form.isConnected&&form.dataset.sourceRevision===revision)reviewer.disabled=false;}
      }
      if((target.name==='primary_domain_id'&&form.dataset.setupNew==='1'&&target.value&&form.elements['primary_clause_id'].value)||
         (target.name==='regulatory_owner_unit_id'&&form.id==='obl-owner-form'&&target.value)){
        const revision=String(Number(form.dataset.sourceRevision||0)+1);
        form.dataset.sourceRevision=revision;
        const unit=target.name==='primary_domain_id'?defaultLead(target.value).then(lead=>lead.unit_id):Promise.resolve(target.value);
        await refreshLeadOptions(form,target as unknown as HTMLSelectElement,unit,revision);
      }
      if(target.matches('[data-department-owner-row] [data-obl-field=owner_role]')){
        loadDepartmentOwner(target.closest<HTMLElement>('[data-department-owner-row]'),lookupOwner,true);
      }
      if(form.id==='obligation-editor'){
        if(target.name==='wizard_regulatory_owner')updateRegulatoryOwnerSummary(target.closest('[data-regulatory-owner-row]'));
        if(target.hasAttribute('data-clause-requirement'))target.dataset.requirementEdited='1';
        if(target.dataset.oblField==='next_review_date')target.dataset.setupReviewAuto='0';
        if(target.name==='next_review_date')form.querySelectorAll<HTMLInputElement>('[data-setup-review-auto="1"]').forEach(control=>control.value=target.value);
        if(target.closest('[data-obl-row=applicability]')){
          if(['org_unit_id','applicability_status'].includes(target.dataset.oblField)){
            invalidateSetupReview(form);
            syncWizardDepartments(form);
          }
          refreshDepartmentFields(form);
        }
        if(['compliance_reviewer_user_id','criticality'].includes(target.name)&&Number(form.dataset.wizard)===setupSteps.length-1)void refreshSetupApprovers(form);
      }
      validateOwnerRows(form);
      updateOwnershipApprovers(form);
    }catch(error){reportError(error);}
  });
}

export function obligationHandlers(context){
  const imported=obligationImportHandlers(context);
  const exported=obligationExportHandlers();
  return {actions:{...imported.actions,...exported.actions,
    'obl-assign-owner':()=>openOwnerAssignment(),
    'obl-review-applicability':()=>{close();location.hash='obligations/'+current().obligation.id+'?tab=applicability';},
    'obl-copy-reference':async()=>{await copyText(current().obligation.code);message('Obligation reference copied.', 'info');},
    'obl-retry-department-owner':(_data,trigger)=>loadDepartmentOwner(trigger.closest('[data-department-owner-row]'),lookupOwner),
    'obl-add-department-owner':(_data,trigger: HTMLElement)=>{
      const card=trigger.closest<HTMLElement>('[data-department-owner-card]');
      const rows=card.querySelector<HTMLElement>('[data-department-owner-rows]');
      rows.insertAdjacentHTML('beforeend',renderDepartmentOwnerRow(card.dataset.departmentOwnerCard,undefined,''));
      const row=rows.lastElementChild as HTMLElement;
      row.querySelector<HTMLSelectElement>('[data-obl-field=owner_role]').focus();
    },
    'obl-refresh-options':(_data,trigger)=>refreshSetupOptions(trigger.closest('#obligation-editor')),
    'obl-browse-supporting-clauses':(_data,trigger: HTMLElement)=>{
      const editor = trigger.closest<HTMLFormElement>('#obligation-editor');
      if (editor) return openSupportingClauseExplorer(editor, state.view.obligationClauses || [], trigger);
    },
    'obl-remove-supporting-clause':(_data,trigger: HTMLElement)=>{
      const editor = trigger.closest<HTMLFormElement>('#obligation-editor');
      trigger.closest('[data-obl-row=citations]')?.remove();
      editor?.querySelector<HTMLElement>('[data-action=obl-browse-supporting-clauses]')?.focus();
    },
    'obl-add-row':({kind},trigger)=>{
      const form=trigger.closest('form');if(!form||kind!=='applicability')return;
      const value={legal_entity_id:active('legal_entity').length===1?active('legal_entity')[0].id:'',next_review_date:form.elements.next_review_date.value||bankDateAfter(365),setup_new:true};
      form.querySelector('[data-obl-list=applicability]').insertAdjacentHTML('beforeend',setupDepartmentCard(rowControls(kind,value),value,true));
      syncWizardDepartments(form);refreshDepartmentFields(form);
    },
    'obl-remove-row':(_data,trigger)=>{
      const form=trigger.closest('form');
      (trigger.closest('.obligation-department-edit')||trigger.closest('[data-obl-row]'))?.remove();
      if(!form)return;
      invalidateSetupReview(form);
      syncWizardDepartments(form);refreshDepartmentFields(form);validateOwnerRows(form);updateOwnershipApprovers(form);
    },
    'obl-setup-retry-approvers':(_data,trigger)=>refreshSetupApprovers(trigger.closest('form')),
    'obl-ownership-decision':({change,task,decision},trigger)=>{
      const proposal=current().owner_changes?.find(row=>row.id===change);if(!proposal)throw new Error('Refresh the ownership request before deciding.');
      const assignment=proposal.assignments.find(row=>row.task_id===task);
      const label=({REVIEW:'Complete ownership Compliance review',ACCEPT:'Accept ownership change',OBJECT:'Request ownership changes',APPROVE:'Approve ownership change',RETURN:'Return ownership request',REJECT:'Reject ownership request',WITHDRAW:'Withdraw ownership request'})[decision];
      modal(label,recordContext()+input('change_id',change,'hidden')+input('task_id',task||'','hidden')+input('decision',decision,'hidden')+
        note(decision==='ACCEPT'?'You accept the '+esc(assignment?ownerRoles[assignment.owner_role]+' assignment for '+ref('organisational_unit',assignment.org_unit_id):'proposed ownership responsibility')+' and acknowledge the obligation’s current approved applicability. This does not give final approval.':'This decision applies to the ownership request. The obligation revision and wording remain unchanged.')+
        field('Decision basis',area('comments','','required minlength="5" maxlength="10000"')),'obl-ownership-decision-form',workflowSubmit(label,decision),'',trigger);
    },
    'obl-submit':()=>openObligationSubmission(),
    'obl-reassign-correction':async(_data,trigger)=>{
      const {obligation,correction}=current();
      if(!correction?.can_reassign)throw new Error('The correction assignment changed. Refresh the Draft.');
      const candidates=await api('/obligations/'+obligation.id+'/correction-assignees');
      if(!trigger.isConnected)return;
      current(obligation.id);
      const label=correction.assignee_user_id?'Reassign correction':'Assign correction';
      const choices=candidates.filter(person=>person.id!==correction.assignee_user_id).map(person=>({...person,
        option_label:person.full_name+(person.username?' · '+person.username:''),
      }));
      const assignment=detailFields([['Current assignment',esc(correction.assignee_name||'Unassigned')]]);
      if(!choices.length){
        modal(label,assignment+note('No other eligible Author has access to this Draft and its cited sources.','warn'),undefined,undefined,'',trigger);
        return;
      }
      modal(label,recordContext()+input('workflow_id',correction.workflow_id,'hidden')+
        input('expected_assignment_id',correction.assignment_id||'','hidden')+assignment+
        field('Assign correction to',select('assignee_user_id',choices,'','option_label','required'))+
        field('Reason for handover',area('reason','','required minlength="10" maxlength="2000"'),'The reason is recorded in the obligation history.','full'),
        'obl-reassign-correction-form',label,'',trigger);
    },
    'obl-wizard-next':(_data,trigger)=>{const form=trigger.closest('form');moveObligationStep(form,Number(form.dataset.wizard)+1);},
    'obl-wizard-back':(_data,trigger)=>{const form=trigger.closest('form');moveObligationStep(form,Math.max(0,Number(form.dataset.wizard)-1));},
    'obl-wizard-go':({stepTarget})=>{const form=document.querySelector<HTMLFormElement>('#obligation-editor');if(form)moveObligationStep(form,Number(stepTarget));},
    'obl-decision':async({decision,task},trigger)=>{
      const contextId=current().obligation.id;
      let delegate='';
      if(decision==='DELEGATE'){
        const o=current().obligation,t=current().tasks.find(r=>r.id===task),role=t?.stage==='COMPLIANCE_REVIEW'?'REVIEWER':'APPROVER';
        if(!t?.can_reassign)throw new Error('The decision assignment changed. Refresh the record.');
        const excluded=new Set(t.excluded_replacements||[]);
        delegate=field('Assign to',select('delegate_user_id',(await people(role,o.regulatory_owner_unit_id)).filter(r=>!excluded.has(r.id)),'','full_name','required'));
      }
      current(contextId);
      if (!trigger.isConnected) return;
      const assignment=current().tasks.find(r=>r.id===task),owner=current().owners.find(r=>r.id===assignment?.owner_id);
      const confirmation=decision==='ACCEPT'?note('You are accepting this '+esc(ownerRoles[assignment?.owner_role]||'owner')+' assignment'+(owner?' for '+esc(ref('organisational_unit',owner.org_unit_id)):'')+' and confirming the proposed applicability assessments for this obligation. This does not grant final approval.')+button('obl-review-applicability','Review where it applies','','small'):'';
      const label=({ACCEPT:'Accept ownership and applicability',OBJECT:'Request changes',REVIEW:'Complete Compliance review',APPROVE:'Approve obligation',WITHDRAW:'Withdraw to Draft',RETURN:'Return to author',REJECT:'Reject proposal',DELEGATE:'Reassign decision'})[decision]||title(decision);
      modal(label,recordContext()+confirmation+input('decision',decision,'hidden')+input('task_id',task||'','hidden')+delegate+field('Decision basis',area('comments','','required minlength="5" maxlength="10000"')),'obl-decision-form',workflowSubmit(label,decision),'',trigger);
    },
    'obl-revise':({section})=>modal('Create governed revision',recordContext()+input('edit_section',Object.hasOwn(sectionSteps,section)?section:'','hidden')+'<p>Use a revision when the approved requirement, applicability, timing or evidence instructions need to change.</p>'+guidedField('Reason for revision',area('reason','','required minlength="10" maxlength="2000"'),
      'Describe what needs to change in the approved requirement and what prompted the change.',
      'Clause 1.1 applies from 16 January and introduces a revised credit-file checklist.'),'obl-revision-form','Create Draft revision'),
    'obl-cancel':()=>modal('Cancel unapproved Draft',recordContext()+field('Cancellation reason',area('reason','','required minlength="10" maxlength="2000"')),'obl-cancel-form','Cancel Draft'),
    'obl-activate':async()=>{await api('/obligations/'+current().obligation.id+'/activate','POST',{});await context.render();},
  },forms:{...imported.forms,...exported.forms,
    'obl-owner-form':async form=>{
      const id=form.elements.obligation_id.value;current(id);validateOwnerRows(form);if(!form.reportValidity())return;
      const value={
        expected_revision:Number(form.elements.expected_revision.value),
        regulatory_owner_unit_id:form.elements['regulatory_owner_unit_id'].value,
        compliance_reviewer_user_id:form.elements.compliance_reviewer_user_id.value,owners:readRows(form,'owners'),reason:form.elements.reason.value,
        ...(form.elements.approver_id?{approver_id:form.elements.approver_id.value}:{}),
      };
      if(form.dataset.requiresReview==='1'){
        if(!value.owners.some(owner=>owner.owner_role==='REGULATORY'&&owner.primary_owner_flag))throw new Error('Name the Regulatory owner before sending.');
        const problems=departmentOwnerProblems(form,value.owners);
        if(problems.length)throw new Error('Name one Business owner for each covered department. Check '+problems.map(unit=>ref('organisational_unit',unit)).join(', ')+'.');
      }
      const popup=form.closest('dialog') as HTMLDialogElement;
      const closers=[...popup.querySelectorAll<HTMLButtonElement>('[data-action=close]')];
      form.dataset.saving='true';closers.forEach(control=>control.disabled=true);
      let result;
      try{result=await api('/obligations/'+id+'/owners','PUT',value);}
      finally{delete form.dataset.saving;closers.forEach(control=>control.disabled=false);}
      if(!form.isConnected||location.hash.slice(1).split('?')[0]!=='obligations/'+id)return;
      close();const query=new URLSearchParams(location.hash.split('?')[1]);query.set('tab','owners');if(result.change_id)query.set('ownership_change',result.change_id);const target='obligations/'+result.id+'?'+query;
      if(location.hash.slice(1)===target)await context.render();else location.hash=target;
      message(!result.changed?'Owner assignments are unchanged.':result.submitted_for_review?'Ownership change submitted for Compliance review. Obligation revision unchanged.':'Draft owner assignments saved.', result.changed ? 'success' : 'info');
    },
    'obl-ownership-decision-form':async form=>{
      const id=current(form.elements.obligation_id.value).obligation.id;
      await api('/obligations/'+id+'/owner-changes/'+encodeURIComponent(form.elements.change_id.value)+'/decision','POST',{
        decision:form.elements.decision.value,task_id:form.elements.task_id.value||null,comments:form.elements.comments.value,
      });if(!form.isConnected||location.hash.slice(1).split('?')[0]!=='obligations/'+id)return;
      close();if(form.elements.decision.value==='OBJECT'){location.hash='tasks';message('Your request for ownership changes was recorded. Current assignments remain unchanged.');}else await context.render();
    },
    'obligation-editor':async(form,submitter)=>{
      const sending=submitter?.dataset.saveIntent==='review',approver=form.elements.wizard_final_approver as HTMLSelectElement;
      const template=approvalRoute('OBLIGATION', form.elements['criticality'].value);
      approver.required=sending&&!template;form.elements.wizard_submission_comments.required=sending;
      prepareValidation(form);for(let i=0;i<setupSteps.length;i++)if(!validateWizardStep(form,i)){
        if(i===setupSteps.length-1){form.querySelector('[data-obl-review]').innerHTML=renderSetupReview(readInput(form),state.view.obligationClauses);if(!form.dataset.approverLookupState)void refreshSetupApprovers(form);}
        return;
      }
      if(sending&&form.dataset.approverLookupState!=='ready'){showWizardStep(form,sectionSteps.review,true);throw new Error('Wait for the approval route to load, or retry before sending.');}
      const payload=readInput(form);
      if(sending){
        const citations=[payload.primary_clause_id,...payload.supporting_clause_ids];
        const pending=state.view.obligationClauses.some(clause=>citations.includes(clause.id)&&clause.interpretation_status!=='APPROVED');
        if(pending){
          const currentClauses=await api('/clauses');
          if(!form.isConnected)return;
          if(citations.some(id=>!currentClauses.some(clause=>clause.id===id&&clause.interpretation_status==='APPROVED'))){
            showWizardStep(form,0,true);
            throw new Error('Approve the bank interpretation on every cited clause before sending this obligation for review. You can save a Draft now.');
          }
        }
        const requirements=[!payload.owners.some(owner=>owner.owner_role==='REGULATORY'&&owner.primary_owner_flag)?['Add a primary Regulatory owner before sending.',sectionSteps.owners]:null,...departmentOwnerProblems(form,payload.owners).map(unit=>['Name one Business owner for '+ref('organisational_unit',unit)+' before sending.',sectionSteps.owners]),!payload.applicability.length?['Add a department assessment before sending.',sectionSteps.applicability]:null].filter(Boolean);
        if(requirements.length){showWizardStep(form,requirements[0][1] as number,true);throw new Error(requirements[0][0] as string);}
      }
      const actor=state.identity.user.id,route=state.routeNumber,id=form.dataset.id,chosenApprover=approver.value,comments=form.elements.wizard_submission_comments.value;
      if(!id)delete payload.regulatory_owner_unit_id;
      const result=await api('/obligations'+(id?'/'+id:''),id?'PUT':'POST',payload);
      if(!form.isConnected||state.identity?.user.id!==actor||state.routeNumber!==route)return;
      if(!id&&result.regulatory_owner_unit_id){
        form.dataset.originalUnit=result.regulatory_owner_unit_id;
        form.elements['regulatory_owner_unit_id'].value=result.regulatory_owner_unit_id;
      }
      form.dataset.id=result.id;form.dataset.revision=String(result.edit_revision||1);form.dataset.setupNew='0';
      if(sending){
        try{await api('/obligations/'+result.id+'/submit','POST',{
          ...(template ? approvalTemplateLink(template) : {approver_id:chosenApprover}),comments,expected_revision:Number(form.dataset.revision),
        });}
        catch(error){if(form.isConnected)throw new Error('Your Draft was saved, but it could not be sent for review: '+error.message);throw error;}
        if(!form.isConnected||state.identity?.user.id!==actor||state.routeNumber!==route)return;
        location.hash='obligations/'+result.id;message('Sent for Compliance review. Owner acceptance and final approval follow.');
      }else{location.hash='obligations/'+result.id;message('Draft obligation saved.');}
    },
    'obl-submit-form':async form=>{
      const o=current(form.elements.obligation_id.value).obligation;
      const templateId=form.elements.approval_template_version_id?.value;
      await api('/obligations/'+o.id+'/submit','POST',{
        ...(templateId ? {approval_template_version_id:templateId} : {approver_id:form.elements.approver_id.value}),
        comments:form.elements.comments.value,expected_revision:Number(form.elements.edit_revision.value),
      });
      close();await context.render();
    },
    'obl-reassign-correction-form':async form=>{
      const {obligation_id,workflow_id,expected_assignment_id,assignee_user_id,reason}=Object.fromEntries(new FormData(form));
      current(String(obligation_id));
      await api('/obligations/'+obligation_id+'/correction-assignee','PUT',{
        workflow_id,expected_assignment_id:expected_assignment_id||null,assignee_user_id,reason,
      });
      close();await context.render();message('Correction assignment saved.');
    },
    'obl-decision-form':async form=>{const value:any=Object.fromEntries(new FormData(form)),o=current(value.obligation_id).obligation;delete value.obligation_id;if(!value.task_id)delete value.task_id;await api('/obligations/'+o.id+'/decision','POST',value);close();await context.render();},
    'obl-revision-form':async form=>{const result=await api('/obligations/'+current(form.elements.obligation_id.value).obligation.id+'/revisions','POST',{reason:form.elements.reason.value});close();const section=form.elements.edit_section.value;location.hash='obligations/'+result.id+'?edit=1'+(Object.hasOwn(sectionSteps,section)?'&section='+section:'');},
    'obl-cancel-form':async form=>{await api('/obligations/'+current(form.elements.obligation_id.value).obligation.id+'/cancel','POST',{reason:form.elements.reason.value});close();await context.render();},
  }};
}
