import { badge, button, date, dateTime, esc, field, input, link, ref, select, statusTag, title } from '../ui/components.ts';
import { dashboardTiles } from '../ui/dashboard.ts';
import { guidedField } from '../ui/field-guidance.ts';
import { canNavigate, heading } from '../ui/layout.ts';
import { referenceSelect } from '../ui/reference-options.ts';
import { panel, table } from '../ui/widgets.ts';
import { api, apiHeaders, throwApiError } from '../core/api.ts';
import { exceptionReportsLabel, reportAudience, reportView } from '../core/navigation.ts';
import { withoutPaging } from '../core/pagination.ts';
import { stageLabel } from '../core/obligation-detail.ts';
import { state } from '../core/state.ts';

interface ReportRecord {
  path: string;
  title: string;
  department?: string;
  department_ids?: string[];
  domain?: string;
  owner?: string;
  owner_ids?: string[];
  criticality?: string;
  status: string;
  date?: string;
  original_due_date?: string;
  overdue?: boolean;
  code?: string;
  active?: boolean;
  stage?: string;
  current_target?: string;
  proposed_target?: string;
  waiting_on?: string;
  approved_date?: string;
}

interface Metric {
  label: string;
  definition: string;
  count: number;
  records: ReportRecord[];
  population_hash: string;
}

const symbols:Record<string,string> = {
  instruments:'book', portfolio:'layers', applicable:'target',
  owners:'users', open:'checkSquare', overdue:'clock',
  due_30:'calendar', upcoming:'calendar', evidence:'folder', gaps:'alert', reviews:'calendar',
  control_coverage:'link', control_reviews:'shield', control_results:'activity',
  regulatory:'bell', approval:'shield', work_review:'check',
  portfolio_high:'alert', high_owner_validation:'users', escalated:'bell',
  my_pending_extensions:'calendar', my_extension_decisions:'shield',
  pending_extensions:'calendar', approved_extensions:'check',
};
const attention = new Set(['overdue','gaps','control_coverage','control_results','regulatory',
  'portfolio_high','high_owner_validation','escalated',
  'my_pending_extensions','my_extension_decisions','pending_extensions']);
const workMeasures = new Set(['open','overdue','due_30','upcoming','work_review','control_results','regulatory','escalated','extended_due_date']);
const personalExtensions = ['my_pending_extensions','my_extension_decisions'];
const scopedExtensions = ['pending_extensions','approved_extensions'];
const extensionMeasures = new Set([...personalExtensions,...scopedExtensions]);
const reviewStages = new Set(['COMPLIANCE_REVIEW','BUSINESS_VALIDATION','FINAL_APPROVAL']);
const metricExamples: Record<string,string> = {
  upcoming:'If today is 20 June and the assigned period starts on 1 July, look here for the assignment.',
  work_review:'A department has submitted its monthly review with proof. The assignment appears here while the independent review is pending.',
  applicable:'If Credit Operations has an approved assessment covering only online applications, the obligation is included for that department.',
  reviews:'An Active obligation with a review due in five days appears alongside an obligation whose review date was yesterday.',
  control_coverage:'If an applicable department has a check link that covers only part of the requirement, open this measure to review its coverage.',
  regulatory:'A regulatory deadline escalation recorded for a late return stays in this measure after the related work closes.',
  approved_extensions:'With a June date filter, an extension approved on 25 June appears even if the revised internal target is in July.',
};

function metricPath(query:URLSearchParams, key:string, department?:string) {
  const next=withoutPaging(query);
  next.set('metric',key);
  if(department)next.set('department',department);
  return 'team?'+next;
}

function reportTiles(metrics:Record<string,Metric>, keys:string[], selected:string, query:URLSearchParams, label='Dashboard measures') {
  return dashboardTiles(label,keys.filter(key=>metrics[key]).map(key=>({
    title:metrics[key].label, count:metrics[key].count, symbol:symbols[key]||'chart',
    href:metricPath(query,key), selected:key===selected,
    tone:attention.has(key)&&metrics[key].count ? 'attention' : 'neutral',
    explanation:metricExamples[key] ? [['What is counted',metrics[key].definition],['Example',metricExamples[key]]] : metrics[key].definition,
  })));
}

function extensionOverview(metrics:Record<string,Metric>, selected:string, query:URLSearchParams) {
  const audience=reportAudience(query);
  const keys=audience==='operational'?personalExtensions:scopedExtensions;
  if(!keys.every(key=>metrics[key]))return '';
  const guidance='Pending requests appear regardless of age. The date range filters approvals by approval date.';
  if(audience!=='cco')return panel('Deadline extension requests',reportTiles(metrics,keys,selected,query,'Deadline extension requests'),{
    cls:'dashboard-panel dashboard-extensions',sub:audience==='operational'
      ?'Each count covers work items with a pending request, regardless of its request date.'
      :guidance,
  });

  const departments=new Map<string,Record<string,number>>();
  for(const key of keys) {
    for(const {department} of metrics[key].records) {
      const id=department||'';
      const counts=departments.get(id)||{};
      counts[key]=(counts[key]||0)+1;
      departments.set(id,counts);
    }
  }
  const rows=Array.from(departments,([id,counts])=>({id,counts,label:id?ref('organisational_unit',id):'Department unspecified'}))
    .sort((a,b)=>a.label.localeCompare(b.label)).map(({id,counts,label})=>[
      esc(label),...keys.map(key=>counts[key]&&id
        ?link(metricPath(query,key,id),`${counts[key]} ${key==='pending_extensions'?'pending':'approved'}`)
        :esc(counts[key]||0)),
    ]);
  return oversightTable('Deadline extensions by department',['Department','Pending','Approved'],rows,
    'No extension requests match these filters.',guidance,'Select a department count to view the work items and export the matching list.');
}

function workRows(records:ReportRecord[]) {
  return records.map(record=>[
    link(record.path,record.title)+(record.code?`<small>${esc(record.code)}</small>`:''),
    esc(record.owner?ref('user',record.owner):'Unassigned'),
    date(record.date)+(record.original_due_date&&record.original_due_date!==record.date
      ?`<small class="dashboard-original-date">Originally ${date(record.original_due_date)}</small>`:''),
    badge(record.overdue?'OVERDUE':record.status),
  ]);
}

const evidenceStatuses = [
  ['SUBMITTED','#b87921'], ['ACCEPTED','#21835f'], ['REJECTED','#b93332'],
  ['SUPERSEDED','#95a3b8'], ['EXPIRED','#65748b'],
] as const;
const criticalityLevels = [['CRITICAL','red'],['HIGH','amber'],['MEDIUM','amber'],['LOW','neutral']] as const;

function evidenceStatusPanel(counts:Record<string,number>) {
  const statuses=evidenceStatuses.map(([key,color])=>({label:title(key),color,count:counts[key]||0}));
  const total=statuses.reduce((sum,status)=>sum+status.count,0);
  const segments=total?statuses.filter(status=>status.count).map(status=>
    `<span style="flex-grow:${status.count};background:${status.color}"></span>`).join(''):'';
  const legend=statuses.map(({label,color,count})=>
    `<li style="--legend-marker:${color}">${esc(label)} <strong>${count}</strong></li>`).join('');
  return panel('Evidence status',
    `<div class="dashboard-evidence-track" aria-hidden="true">${segments}</div>
    <ul class="dashboard-evidence-legend">${legend}</ul>
    ${total?'':'<p class="muted small">No evidence matches these filters.</p>'}`,
    {cls:'dashboard-panel',explanation:'Counts visible evidence linked to work in the current filters. An item reused in several work records counts once in its recorded status.'});
}

function obligationStatusPanel(portfolio:Metric, query:URLSearchParams) {
  const byStatus=new Map<string,Map<string,number>>();
  for(const record of portfolio.records) {
    const status=record.active?'ACTIVE':record.stage||record.status;
    const criticality=record.criticality||'';
    const counts=byStatus.get(status)||new Map<string,number>();
    counts.set(criticality,(counts.get(criticality)||0)+1);
    byStatus.set(status,counts);
  }
  const heading='Obligations by criticality and stage';
  const options={cls:'dashboard-panel',action:link(metricPath(query,'portfolio'),'View current obligations','btn small'),
    explanation:'Shows how many current obligations fall into each criticality rating and workflow stage. Each obligation counts once.'};
  if(!byStatus.size)return panel(heading,'<p class="muted">No obligations match these filters.</p>',options);
  const columns=[...byStatus.keys()].sort((left,right)=>stageLabel(left).localeCompare(stageLabel(right)));
  const rows=criticalityLevels.map(([level,tone])=>[statusTag(title(level),tone),...columns.map(status=>{
    const count=byStatus.get(status)?.get(level)||0;
    return count ? String(count) : '<span aria-label="0">·</span>';
  })]);
  return panel(heading, table(['Criticality',...columns.map(stageLabel)],rows,{
    caption:heading, cardLayout:false, tableClass:'dashboard-criticality-table', rowHeaders:true,
  }), options);
}

function departmentOverview(portfolio:Metric|undefined, evidenceCounts:Record<string,number>|undefined, query:URLSearchParams) {
  return '<div class="dashboard-insights department-overview">'+
    evidenceStatusPanel(evidenceCounts||{})+(portfolio?obligationStatusPanel(portfolio,query):'')+'</div>';
}

function oversightTable(heading:string, headers:string[], rows:string[][], empty:string, sub:string, explanation:string) {
  const body=table(headers,rows,{
    caption:heading, empty, cardLayout:false, tableClass:'dashboard-breakdown-table', rowHeaders:true,
  });
  return panel(heading,body,{sub,cls:'dashboard-panel',explanation});
}

function workByDepartment(metrics:Record<string,Metric>, query:URLSearchParams) {
  const keys=['open','overdue','work_review'] as const;
  const departments=new Map<string,Record<typeof keys[number],number>>();
  for(const key of keys) {
    for(const record of metrics[key]?.records||[]) {
      const department=record.department||'';
      const counts=departments.get(department)||{open:0,overdue:0,work_review:0};
      counts[key]++;
      departments.set(department,counts);
    }
  }
  const rows=Array.from(departments,([id,counts])=>({
    id,counts,label:id?ref('organisational_unit',id):'Department unspecified',
  })).sort((a,b)=>a.label.localeCompare(b.label)).map(({id,counts,label})=>[
    esc(label),
    ...keys.map(key=>counts[key]&&id?link(metricPath(query,key,id),String(counts[key])):esc(counts[key])),
  ]);
  return oversightTable('Work by department',['Department','Open work','Overdue work','Work awaiting review'],rows,
    'No open work matches these filters.','Overdue work and work awaiting review can also be counted under Open work.',
    'Shows which departments have open work, missed targets or submissions waiting for review. Select a count to open those records.');
}

function obligationsByDomain(portfolio:Metric) {
  const domains=new Map<string,{current:number;active:number;workflow:number;draft:number;approved:number}>();
  for(const obligation of portfolio.records) {
    const domain=obligation.domain||'';
    const counts=domains.get(domain)||{current:0,active:0,workflow:0,draft:0,approved:0};
    counts.current++;
    if(obligation.active)counts.active++;
    else if(reviewStages.has(obligation.stage||''))counts.workflow++;
    else if(obligation.stage==='APPROVED')counts.approved++;
    else counts.draft++;
    domains.set(domain,counts);
  }
  const showApproved=[...domains.values()].some(row=>row.approved>0);
  const headers=['Domain','Current','Active','In workflow','Draft / returned'];
  if(showApproved)headers.push('Other approved');
  const rows=Array.from(domains,([id,counts])=>({id,counts,label:id?ref('regulatory_domain',id):'Domain unspecified'}))
    .sort((a,b)=>a.label.localeCompare(b.label)).map(({id,counts,label})=>{
      const code=state.masters?.regulatory_domain?.find(domain=>domain.id===id)?.code;
      return [esc(label)+(code?`<small>${esc(code)}</small>`:''),...[
        counts.current,counts.active,counts.workflow,counts.draft,...(showApproved?[counts.approved]:[]),
      ].map(esc)];
    });
  return oversightTable('Obligations by regulatory domain',headers,rows,'No obligations match these filters.',
    'Each current obligation is counted once in its primary regulatory domain.',
    'Shows the current obligations in each regulatory domain, grouped by stage. The Current total includes drafts and obligations in review.');
}

function reportRecords(metric:Metric, key:string, selectedExplicitly:boolean) {
  const work=workMeasures.has(key);
  const extension=extensionMeasures.has(key);
  const approved=key==='approved_extensions';
  const headers=extension?['Work','Department','Current internal target','Proposed internal target','Stage',approved?'Approved on':'Waiting on']:
    work?['Work','Accountable owner','Current internal target','Status']:['Record','Department','Owner','Criticality','Status','Relevant date'];
  const rows=extension?metric.records.map(record=>[
    link(record.path,record.code||record.title)+(record.code?`<small>${esc(record.title)}</small>`:''),
    esc(ref('organisational_unit',record.department)),date(record.current_target),date(record.proposed_target),
    esc(stageLabel(record.stage)),approved?date(record.approved_date):esc(record.waiting_on||'—'),
  ]):work?workRows(metric.records):metric.records.map(record=>[
    link(record.path,record.title),esc(record.department_ids?.map(unit=>ref('organisational_unit',unit)).join(', ')||ref('organisational_unit',record.department)),
    esc(record.owner_ids?.map(owner=>ref('user',owner)).join(', ')||ref('user',record.owner)),esc(record.criticality||'—'),
    reviewStages.has(record.stage||'')?statusTag(stageLabel(record.stage),'amber'):badge(record.status),date(record.date),
  ]);
  return `<div id="dashboard-records" role="region" tabindex="-1" aria-label="Dashboard records"${selectedExplicitly?' data-selected-metric':''}>`+panel(metric.label,table(headers,rows,{
    caption:metric.label,pageKey:'team-'+key,columnFilters:false,
  }),{
    sub:metric.definition, action:button('delivery-export','Export these records',`data-metric="${esc(key)}"`,'small'), cls:'dashboard-panel',
  })+'</div>';
}

function reportFilters(query:URLSearchParams) {
  const current=(name:string)=>query.get(name)||'';
  const choices=(values:string[])=>values.map(id=>({id,name:title(id)}));
  return `<form id="view-filter" class="report-filters form-grid" aria-label="Dashboard filters">
    ${input('audience',reportAudience(query),'hidden')}
    ${field('Domains',referenceSelect('domain','regulatory_domain',current('domain'),'','All domains',{draftDomains:true,historical:true}))}
    ${field('Departments',referenceSelect('department','organisational_unit',current('department'),'','All departments'))}
    ${field('Owners',referenceSelect('owner','user',current('owner'),'','All owners',{label:'full_name'}))}
    ${field('Criticalities',select('criticality',choices(['CRITICAL','HIGH','MEDIUM','LOW']),current('criticality'),'name','','All criticalities'))}
    ${field('Statuses',select('status',choices(['ACTIVE','OPEN','IN_PROGRESS','PENDING_VALIDATION','COMPLETED','DRAFT','ACCEPTED','SUBMITTED']),current('status'),'name','','All statuses'))}
    ${guidedField('Relevant date from',input('from',current('from'),'date'),
      'Each measure has a relevant date, such as the current internal target for open work or the approval date for an approved extension. Pending extensions show the current queue.',
      'For Approved extensions, enter 1–30 June to find approvals made in June, including those with a revised target in July.')}
    ${field('Relevant date to',input('to',current('to'),'date'))}
    <div class="actions"><button type="submit" class="btn primary">Apply filters</button>${link('team?audience='+reportAudience(query),'Clear','text-link')}</div>
  </form>`;
}

export async function teamPage(_id, routeQuery=new URLSearchParams()) {
  const request=state.routeNumber;
  const query=new URLSearchParams(routeQuery);
  const audience=reportAudience(query);
  query.set('audience',audience);
  const report=await api('/team-overview?'+query);
  if(request!==state.routeNumber||!state.identity)return '';

  state.view.deliveryReport=report;
  const metrics:Record<string,Metric>=report.metrics;
  const view=reportView(query);
  const requested=query.get('metric')||'';
  const explicit=Object.hasOwn(metrics,requested);
  const selected=explicit?requested:[view.defaultMetric,...view.primary,...Object.keys(metrics)].find(key=>metrics[key])||'';
  const exceptionLink=audience==='cco'&&canNavigate('obligations')
    ?link('obligations?tab=reports',exceptionReportsLabel,'btn')
    :'';
  const secondary=view.secondary;
  const reminders=audience==='operational'
    ?report.delivery.scheduler_enabled?' · In-app reminders enabled':' · In-app reminder scheduler disabled'
    :'';
  const oversight=audience==='cco'
    ?'<div class="dashboard-insights">'+workByDepartment(metrics,query)+(metrics.portfolio?obligationsByDomain(metrics.portfolio):'')+'</div>'
    :audience==='department'?departmentOverview(metrics.portfolio,report.evidence_status,query):'';

  return '<div class="report-dashboard">'+heading(view.label,view.description,exceptionLink+button('delivery-refresh','Refresh dashboard'))+
    reportTiles(metrics,view.primary,selected,query)+reportFilters(query)+
    `<p class="muted report-refresh-time">Refreshed ${esc(dateTime(report.generated_at))} · Business date ${date(report.business_date)} · ${esc(report.timezone)}${reminders}</p>`+
    (secondary.keys.some(key=>metrics[key])?`<section class="dashboard-measure-group" aria-labelledby="dashboard-follow-up"><h2 id="dashboard-follow-up">${esc(secondary.label)}</h2>${
      reportTiles(metrics,secondary.keys,selected,query,secondary.label)
    }</section>`:'')+
    oversight+extensionOverview(metrics,selected,query)+
    (selected?reportRecords(metrics[selected],selected,explicit):'')+'</div>';
}

export function reportHandlers({render}) {
  return {forms:{},actions:{
    'delivery-refresh':async()=>render(),
    'delivery-export':async({metric})=>{
      const report=state.view.deliveryReport;
      const measure=report.metrics[metric];
      const query=new URLSearchParams(report.filters);
      query.set('metric',metric);
      query.set('population_hash',measure.population_hash);
      const path='/team-overview/export?'+query;
      const response=await fetch('/api'+path,{cache:'no-store',headers:apiHeaders(path)});
      if(!response.ok)throwApiError(response.status,await response.json(),path);
      if(response.headers.get('X-Source-Records')!==String(measure.count))
        throw new Error('The export count does not match. Refresh the dashboard.');
      const url=URL.createObjectURL(await response.blob());
      const download=document.createElement('a');
      download.href=url;
      download.download='compliance-'+metric+'.csv';
      download.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    },
  }};
}
