import { state } from './state.ts';

export type ApprovalWorkflow = 'SOURCE_EDITION' | 'OBLIGATION' | 'ACTION_CANCELLATION';
export type FinalApprovalRole = 'APPROVER' | 'CCO';
export type ApprovalStage = 'AUTHOR' | 'COMPLIANCE_REVIEW' | 'BUSINESS_VALIDATION' | 'FINAL_APPROVAL';

export interface ApprovalRoute {
  id: string;
  workflow_type: ApprovalWorkflow;
  criticality: string | null;
  version: number;
  review_required: boolean;
  final_role: FinalApprovalRole;
}

export function approvalRoute(workflow: ApprovalWorkflow, criticality?: string): ApprovalRoute | undefined {
  const routes = (state.masters?.approval_routes || []) as ApprovalRoute[];
  return (criticality ? routes.find(row => row.workflow_type === workflow && row.criticality === criticality) : undefined)
    || routes.find(row => row.workflow_type === workflow && !row.criticality);
}

export const approvalRoleLabel = (role?: string) => role === 'CCO' ? 'CCO' : role === 'REVIEWER' ? 'Compliance reviewer' : 'Approver';

export function approvalTemplateLink(route?: ApprovalRoute) {
  return route ? { approval_template_version_id: route.id } : {};
}
