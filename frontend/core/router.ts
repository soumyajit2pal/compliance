import {dropdownsPage} from '../features/dropdowns.ts';
import { state } from './state.ts';
import { loginView } from '../features/auth.ts';
import { homePage } from '../features/home.ts';
import { repositoryPage } from '../features/repository.ts';
import { clausesPage } from '../features/clauses.ts';
import { regulationRegistersPage } from '../features/regulation-registers.ts';
import { obligationsPage } from '../features/obligations.ts';
import { workbookTitle } from '../features/obligation-workbook.ts';
import { historicalComplianceTitle } from '../features/historical-compliance.ts';
import { notificationFamiliesPage } from '../features/notification-families.ts';
import { migrationPage } from '../features/migration.ts';
import { tasksPage, notificationsPage } from '../features/work.ts';
import { usersPage } from '../features/users.ts';
import { renderMasters } from '../features/masters.ts';
import { ldapPage, applicationsPage } from '../features/settings.ts';
import { auditTrailPage } from '../features/audit-trail.ts';
import { renderHelp, renderPublicHelp } from '../features/help.ts';
import { canNavigate, shell } from '../ui/layout.ts';
import { panel, note } from '../ui/widgets.ts';
import { icon } from '../ui/icons.ts';
import { esc, empty, link, title } from '../ui/components.ts';
import { reportError } from '../ui/feedback.ts';
import { SessionExpired, api } from './api.ts';
import { beginNavigation } from '../ui/loading.ts';
import { obligationView, workspaceAlias } from './obligation-workspace.ts';
import { actionsPage, libraryPage } from '../features/delivery.ts';
import { teamPage } from '../features/report-dashboard.ts';

import {ccoViewAllowed,navigationLabel} from './navigation.ts';
import {controlsPage,controlMappingsPage,evidencePage} from '../features/controls.ts';

import {delegationsPage} from '../features/delegations.ts';
import {employeeSettingsPage} from '../features/employee-settings.ts';
import {emailSettingsPage} from '../features/email-settings.ts';
import {uploadSettingsPage} from '../features/upload-settings.ts';
import {workflowAdministrationPage} from '../features/workflow-administration.ts';
const pages = {
  'workflow-administration':workflowAdministrationPage,
  'email-settings':emailSettingsPage,
  'upload-settings':uploadSettingsPage,
  'employee-api':employeeSettingsPage,
  'audit-trail': (_id, query) => auditTrailPage(query),
  'approval-workflow-log': (_id, query) => auditTrailPage(query, true),
  delegations:delegationsPage,
  controls:controlsPage,
  'control-mappings':controlMappingsPage,
  evidence:evidencePage,
  actions: actionsPage,
  team: teamPage,
  library: libraryPage,
  home: homePage,
  repository: repositoryPage,
  clauses: clausesPage,
  obligations: obligationsPage,
  'clause-relationships': (_id,q)=>regulationRegistersPage('clause-relationships',q),
  'notification-families': notificationFamiliesPage,
  migration: migrationPage,
  tasks: (_id, q) => tasksPage('tasks', q),
  approvals: (_id, q) => tasksPage('approvals', q),
  notifications: notificationsPage,
  masters: renderMasters,
  dropdowns: dropdownsPage,
  users: usersPage,
  ldap: ldapPage,
  applications: applicationsPage,
  help: renderHelp,
};

export function route() {
  const [path, query = ''] = (location.hash.slice(1) || 'home').split('?');
  const [page, id] = path.split('/');
  return { page, id, query: new URLSearchParams(query) };
}

let displayedPath = '';

export async function render() {
  let { page, id, query } = route();
  if (!state.identity) {
    if (page === 'help' && !id) return renderPublicHelp(query);
    return loginView();
  }
  // Password change and LDAP profile confirmation finish before navigation.
  if (!state.ready) return;
  const request = ++state.routeNumber;
  if (page === 'baseline') {
    history.replaceState(history.state, '', '#home');
    ({ page, id, query } = route());
  }
  const alias = workspaceAlias(page, query);
  if(alias && !id) {
    history.replaceState(history.state, '', '#' + alias);
    page='obligations';
    query=new URLSearchParams(alias.split('?')[1]);
  }
  const view=obligationView(query);
  const path = id ? `${page}/${id}` : page;
  const label = navigationLabel(page,query)||state.identity.menu.find(item => item.id === page)?.label || title(page);
  const finish = beginNavigation('Loading ' + label.toLowerCase() + '…', path !== displayedPath);
  try {
    if (
      !pages[page] || (page==='team'&&!ccoViewAllowed(state.identity.roles,query)) ||
      (!canNavigate(page) && page !== 'notifications') ||
      (page==='audit-trail'&&!state.identity.roles.includes('ADMIN')) ||
      ((page==='tasks'||page==='approvals')&&query.get('queue')==='rbi'&&!canNavigate('repository')) ||
      (page==='obligations'&&!id&&view!=='register'&&!canNavigate(view))
    ) {
      displayedPath = path;
      return shell(
        `<div class="access-boundary">${panel('This area is outside your role scope', note('Your approved role does not permit this workspace. No record details are shown.', 'warn') + '<div class="mt24">' + link('home', 'Return to Home', 'btn primary') + '</div>')}</div>`,
        page,
      );
    }
    const [work, notifications, access] = await Promise.all([api('/tasks'), api('/notifications'),
      state.identity.roles.includes('ADMIN') ? api('/admin/access-summary') : Promise.resolve(null)]);
    if (request !== state.routeNumber || !state.identity) return;
    state.work = work;
    state.notifications = notifications;
    state.adminAccess = access;
    const contents = await pages[page](id, query);
    if (request !== state.routeNumber || !state.identity) return;
    displayedPath = path;
    shell(contents, page);
    const workbookPage = page === 'obligations' && id === 'imports' && query.get('generate') === '1';
    const historicalPage = page === 'obligations' && id === 'imports' && query.get('history') === '1';
    if (page === 'team') {
      const records = document.querySelector<HTMLElement>('#dashboard-records[data-selected-metric]');
      records?.focus({ preventScroll: true });
      records?.scrollIntoView({ block: 'start' });
    }
    document.title =
      (historicalPage ? historicalComplianceTitle : workbookPage ? workbookTitle : page === 'actions' && !id ? 'Compliance work tracker' : page === 'repository' && id && id !== 'new'
        ? state.record.instrument.code
        : page === 'obligations' && !id ? view==='register'&&query.get('tab')==='reports'?label:'Obligations · '+title(view)
        : page === 'team' ? label : page === 'clauses'
          ? query.get('view') === 'register' ? 'Clause register' : 'Clause workspace'
        : page === 'migration'
          ? 'Import existing regulatory records'
          : navigationLabel(page,query)||title(page)) + ' · Compliance by Design';
  } catch (error) {
    if (error instanceof SessionExpired) return;
    if (request === state.routeNumber && state.identity) {
      displayedPath = path;
      shell(
        /* HTML */ `<div class="notice error" role="alert">${esc(error.message)}</div>
          ${link('home', 'Return home', 'button')}`,
        page,
      );
      reportError(error);
    }
  } finally {
    finish();
  }
}
