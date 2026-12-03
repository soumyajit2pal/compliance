import { statusTag } from '../ui/components.ts';
import { dashboardInfo } from '../ui/dashboard-info.ts';
import { periodSplitInfo, periodSplitTitle } from '../core/period-split-guidance.ts';

const presentations = {
  PRE_CUTOVER: { label: 'Pre-cutover work', tone: 'blue', next: '' },
  REPLACEMENT_NEEDED: { label: 'Replacement needed', tone: 'amber', next: 'Review replacement options' },
  PERIOD_SPLIT: { label: 'Review period split', tone: 'amber', next: 'Open period split' },
};

export interface WorkCutover {
  status: keyof typeof presentations;
  effective_from: string | null;
  replacement_obligation_id?: string | null;
}

export function workCutoverLabel(cutover?: WorkCutover | null) {
  return cutover ? presentations[cutover.status]?.label || '' : '';
}

export function workCutoverBadge(cutover?: WorkCutover | null) {
  const presentation = cutover && presentations[cutover.status];
  if (!presentation) return '';
  const info = cutover?.status === 'PERIOD_SPLIT' ? dashboardInfo(periodSplitTitle, periodSplitInfo) : '';
  return `<span class="work-cutover-status">${statusTag(presentation.label, presentation.tone)}${info}</span>`;
}

export function workCutoverNextStep(cutover?: WorkCutover | null) {
  return cutover ? presentations[cutover.status]?.next || '' : '';
}
