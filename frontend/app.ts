import {dropdownHandlers} from './features/dropdowns.ts';
import { installEvents } from './core/events.ts';
import { render } from './core/router.ts';
import { state } from './core/state.ts';
import { SessionExpired } from './core/api.ts';
import { reportError } from './ui/feedback.ts';
import { close } from './ui/dialog.ts';
import { loginView, loadIdentity, authHandlers } from './features/auth.ts';
import { repositoryHandlers } from './features/repository.ts';
import { migrationHandlers } from './features/migration.ts';
import { workHandlers } from './features/work.ts';
import { userHandlers } from './features/users.ts';
import { masterHandlers } from './features/masters.ts';
import { settingsHandlers } from './features/settings.ts';
import { workspaceHandlers } from './features/workspace.ts';
import { clauseHandlers } from './features/clauses.ts';
import { notificationFamilyHandlers } from './features/notification-families.ts';
import { installSearchableSelects } from './ui/searchable-select.ts';
import { regulationRegisterHandlers } from './features/regulation-registers.ts';
import { obligationHandlers,installObligationEditorEvents } from './features/obligations.ts';
import { historicalComplianceHandlers } from './features/historical-compliance.ts';
import { deliveryHandlers } from './features/delivery.ts';
import { reportHandlers } from './features/report-dashboard.ts';
import { auditTrailHandlers } from './features/audit-trail.ts';

import {controlHandlers} from './features/controls.ts';
import {employeeSettingsHandlers} from './features/employee-settings.ts';
import {emailSettingsHandlers} from './features/email-settings.ts';
import {uploadSettingsHandlers} from './features/upload-settings.ts';
import {workflowAdministrationHandlers} from './features/workflow-administration.ts';
import {updateApprovalTemplatePreview} from './features/approval-templates.ts';

installSearchableSelects();
installObligationEditorEvents();
document.addEventListener('change', updateApprovalTemplatePreview);

const context = { render, loadIdentity, loginView };
import {delegationHandlers} from './features/delegations.ts';
const features = [
  workflowAdministrationHandlers,
  auditTrailHandlers,
  employeeSettingsHandlers,
  emailSettingsHandlers,
  uploadSettingsHandlers,
  delegationHandlers,
  controlHandlers,
  deliveryHandlers,
  reportHandlers,
  authHandlers,
  repositoryHandlers,
  migrationHandlers,
  workHandlers,
  userHandlers,
  masterHandlers,
  dropdownHandlers,
  settingsHandlers,
  workspaceHandlers,
  clauseHandlers,
  notificationFamilyHandlers,
  obligationHandlers,
  historicalComplianceHandlers,
  regulationRegisterHandlers,
].map((factory) => factory(context));

installEvents({
  actions: Object.assign({}, ...features.map((feature) => feature.actions)),
  forms: Object.assign({}, ...features.map((feature) => feature.forms)),
});
window.addEventListener('portal:session-expired', () => { close(); void render(); });

try {
  if (await loadIdentity()) await render();
} catch (error) {
  if (state.identity) loginView();
  else await render();
  if (!(error instanceof SessionExpired)) reportError(error);
}
