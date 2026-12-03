import { rbiWorkflowPath, showRbiWorkflowGuide } from './task-queues.ts';

/** Sidebar destinations reuse existing menu permissions and governed routes. */
type Identity={menu:Array<{id:string}>,roles:string[]};
export type NavItem={id:string,label:string,href:string,icon:string,permission:string,roles?:string[]};
export const reportViews={
 operational:{
  label:'Operational dashboard',
  description:'Track open work, upcoming reporting periods and submissions that need review.',
  defaultMetric:'open',
  primary:['open','overdue','upcoming','work_review'],
  secondary:{label:'Evidence and check follow-up',keys:['evidence','control_results','gaps']},
 },
 department:{
  label:'Department dashboard',
  description:'Choose a department to see its applicable obligations, upcoming deadlines, owner validation and reviews.',
  defaultMetric:'applicable',
  primary:['applicable','due_30','owners','reviews'],
  secondary:{label:'Check coverage and reviews',keys:['control_coverage','control_reviews']},
 },
 cco:{
  label:'CCO dashboard',
  description:'Oversee the obligation portfolio, approvals and escalated work within your approved scope.',
  defaultMetric:'portfolio',
  primary:['portfolio','portfolio_high','approval','escalated'],
  secondary:{label:'Regulatory follow-up',keys:['instruments','regulatory','high_owner_validation']},
 },
};
export function reportAudience(query:URLSearchParams):keyof typeof reportViews {
 const audience=query.get('audience');
 const metric=query.get('metric');
 if(!audience&&(metric==='pending_extensions'||metric==='approved_extensions'))return 'department';
 return audience==='department'||audience==='cco'?audience:'operational';
}
export function reportView(query:URLSearchParams){return reportViews[reportAudience(query)];}
export const exceptionReportsLabel='Exception reports';
const item=(id,label,href,icon,permission,roles?):NavItem=>({id,label,href,icon,permission,roles});
const primary=[item('home','Compliance at a glance','home','home','home')];
const groups=[
 {id:'regulations',label:'Regulations',icon:'book',items:[
  item('repository','Regulatory library','repository','book','repository'),
  item('notification-families','Notification families','notification-families','org','notification-families'),
  item('clauses','Clauses','clauses','layers','clauses'),
  item('clause-relationships','Clause relationships','clause-relationships','link','clause-relationships'),
  item('obligations','Obligations','obligations','file','obligations'),
  item('applicability','Applicability','obligations?view=applicability','target','applicability'),
  item('accountability','Accountability','obligations?view=accountability','users','accountability'),
 ]},
 {id:'work',label:'Work and evidence',icon:'checkSquare',items:[
  item('tasks','My tasks','tasks','checkSquare','tasks'),
  item('actions','Compliance work tracker','actions','clock','actions'),
  item('evidence','Evidence','evidence','folder','evidence'),
  item('controls','Checks and procedures','controls','shield','controls'),
  item('rbi-workflow','RBI notification workflow',rbiWorkflowPath,'org','repository'),
  item('delegation','Delegation','delegations','arrowRightLeft','delegations'),
 ]},
 {id:'reports',label:'Reports and history',icon:'chart',items:[
  item('operational',reportViews.operational.label,'team?audience=operational','activity','team'),
  item('department',reportViews.department.label,'team?audience=department','org','team'),
  item('exceptions',exceptionReportsLabel,'obligations?tab=reports','alert','obligations'),
  item('cco',reportViews.cco.label,'team?audience=cco','grid','team',['CCO']),
  item('approval-workflow-log','Approval Workflow Log','approval-workflow-log','checkSquare','approval-workflow-log'),
  item('audit-trail','Audit Log','audit-trail','activity','audit-trail',['ADMIN']),
  item('notifications','Notifications','notifications','bell','tasks'),
 ]},
 {id:'administration',label:'Administration',icon:'settings',items:[
  item('workflow-administration','Workflow Administration','workflow-administration','activity','workflow-administration',['WORKFLOW_ADMIN']),
  item('users','Users & access','users','users','users'),
  item('dropdowns','Dropdowns','dropdowns','settings','dropdowns'),
  item('masters','Master data','masters','settings','masters'),
  item('organisation','Organisation hierarchy','masters?tab=organisation','org','masters'),
  item('ldap','LDAP settings','ldap','lock','ldap'),
  item('employee-api','Employee profile API','employee-api','users','employee-api'),
  item('email-settings','Email settings','email-settings','bell','email-settings',['ADMIN']),
  item('upload-settings','Upload settings','upload-settings','upload','upload-settings',['ADMIN']),
  item('migration','Import existing regulatory records','migration','upload','migration'),
  item('applications','Connected applications','applications','external','applications'),
 ]},
];
export function navigationSelection(page:string,query=new URLSearchParams()){
 if(page==='applicability'||page==='accountability')return page;
 if(page==='obligations')return ['applicability','accountability'].includes(query.get('view'))?query.get('view'):query.get('tab')==='reports'?'exceptions':'obligations';
 if(page==='library')return 'repository';
 if(page==='control-mappings')return 'controls';
 if(page==='approvals'||page==='tasks')return query.get('queue')==='rbi'?'rbi-workflow':'tasks';
 if(page==='delegations')return 'delegation';
 if(page==='team')return reportAudience(query);
 if(page==='masters'&&query.get('tab')==='organisation')return 'organisation';
 return page;
}
export function navigationModel(identity:Identity,page:string,query=new URLSearchParams()){
 const permissions=new Set(identity.menu.map(m=>m.id));
 const allowed=(i:NavItem)=>permissions.has(i.permission)&&(!i.roles||i.roles.some(r=>identity.roles.includes(r)))&&
  (i.id!=='rbi-workflow'||permissions.has('tasks'))&&
  (!['applicability','accountability'].includes(i.id)||permissions.has('obligations'));
 return {selected:navigationSelection(page,query),primary:primary.filter(allowed),groups:groups.map(g=>({...g,items:g.items.filter(allowed)})).filter(g=>g.items.length)};
}
export function navigationLabel(page:string,query=new URLSearchParams()){
 const selected=navigationSelection(page,query);
 if(page==='approvals')return selected==='rbi-workflow'?'My RBI decisions':'My decisions';
 if(page==='tasks'&&selected==='rbi-workflow'&&!showRbiWorkflowGuide(query))return 'My RBI assignments';
 if(page==='control-mappings')return 'Obligation links';
 return [...primary,...groups.flatMap(g=>g.items)].find(i=>i.id===selected)?.label;
}

export function ccoViewAllowed(roles:string[],query:URLSearchParams){return query.get('audience')!=='cco'||roles.includes('CCO');}
