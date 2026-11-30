import { timestamp } from '../core/bank-time.ts';
import { state } from '../core/state.ts';
import { auditActor, date, dateTime, esc, title } from './components.ts';
import { pagedCollection } from './pagination.ts';

type Values = Record<string, unknown>;
type Format = (value: unknown) => string | undefined;
type Field = [label: string, format?: Format];
export type ActivityFields = Record<string, Field>;

export interface ActivityEvent {
  action?: string;
  entity_type?: string;
  entity_id?: string;
  event_at?: string;
  created_at?: string;
  changed_at?: string;
  changed_by?: string;
  actor_user_id?: string;
  actor_name?: string;
  on_behalf_of_user_id?: string;
  on_behalf_of_name?: string;
  reason?: string;
  comments?: string;
  field_name?: string;
  old_value?: unknown;
  new_value?: unknown;
  previous_status?: string;
  new_status?: string;
}

interface ActivityOptions {
  pageKey: string;
  fields: ActivityFields;
  label?: (event: ActivityEvent) => string;
  context?: (event: ActivityEvent, after: Values) => string | undefined;
  requestKey?: (event: ActivityEvent, after: Values) => string | undefined;
}

const textValue: Format = value => ['string', 'number', 'boolean'].includes(typeof value) ? String(value) : undefined;
const statusValue: Format = value => typeof value === 'string' ? ({
  IN_REVIEW: 'In review', REVIEWED: 'Review complete', PENDING_VALIDATION: 'Awaiting independent review',
  IN_PROGRESS: 'In progress', COMPLIANCE_REVIEW: 'Compliance review',
  BUSINESS_VALIDATION: 'Owner acceptance', FINAL_APPROVAL: 'Final approval',
})[value] || title(value) : undefined;
const yesNo: Format = value => value === true || value === 1 || value === '1' ? 'Yes' :
  value === false || value === 0 || value === '0' ? 'No' : undefined;
const dateField: Format = value => typeof value === 'string' && timestamp(value) ? date(value) : undefined;

function nameFor(source: string, value: unknown) {
  if (typeof value !== 'string') return undefined;
  const item = state.masters?.[source]?.find(row => row.id === value);
  return item?.name || item?.full_name || item?.code || 'Name unavailable';
}

export const activityReference = (label: string, source: string): Field => [label, value => nameFor(source, value)];
export const activityDate = (label: string): Field => [label, dateField];
export const activityStatus = (label: string): Field => [label, statusValue];
export const activityFlag = (label: string): Field => [label, yesNo];

export function activityReferenceList(label: string, source: string): Field {
  return [label, value => Array.isArray(value) ? [...new Set(value.map(id => nameFor(source, id)).filter(Boolean))].sort().join(', ') || 'None' : undefined];
}

function decode(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return /^[\s]*[\[{]/.test(value) ? undefined : value; }
}

function isObject(value: unknown): value is Values {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function snapshot(value: unknown, field?: string): Values {
  const decoded = decode(value);
  if (isObject(decoded)) return decoded;
  // A null value in the database means the snapshot is absent. A JSON null is an explicit value.
  return field && value != null ? { [field]: decoded } : {};
}

export function activityValues(event: ActivityEvent) {
  const before = snapshot(event.old_value, event.field_name);
  const saved = snapshot(event.new_value, event.field_name);
  if (event.new_status) return {
    before: event.previous_status ? { status: event.previous_status } : {},
    after: { status: event.new_status },
  };
  return { before, after: isObject(saved.proposed) && event.action === 'CORRECTION_SUBMITTED' ? saved.proposed : saved };
}

function equal(a: unknown, b: unknown) {
  if (Array.isArray(a) && Array.isArray(b)) {
    return JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  }
  return a === b;
}

export function activityChanges(event: ActivityEvent, fields: ActivityFields) {
  const { before, after } = activityValues(event);
  return Object.entries(fields).flatMap(([key, [label, format = textValue]]) => {
    if (!Object.hasOwn(after, key) || equal(before[key], after[key])) return [];
    const prior = before[key];
    const next = after[key];
    if (prior === undefined && (next === null || next === '')) return [];
    const from = prior === undefined ? 'Not recorded' : prior === null || prior === '' ? 'None' : format(prior);
    const to = next === null || next === '' ? 'Cleared' : format(next);
    return to === undefined ? [] : [{ label, from: from ?? 'Not recorded', to }];
  });
}

const decisionLabels: Record<string, string> = {
  REVIEW: 'Compliance review completed', APPROVE: 'Approved', REJECT: 'Rejected',
  RETURN: 'Returned for correction', ACCEPT: 'Accepted', WITHDRAW: 'Withdrawn',
  DELEGATE: 'Decision reassigned', SUBMITTED: 'Submitted for review', DRAFT_EDITED: 'Draft updated',
};

export function activityLabel(event: ActivityEvent) {
  if (event.action && decisionLabels[event.action]) return decisionLabels[event.action];
  return event.action ? title(event.action) : 'Status changed';
}

function changeDetails(changes: ReturnType<typeof activityChanges>, proposed: boolean) {
  if (!changes.length) return '';
  const compact = changes.slice(0, 2).filter(({ from, to }) => from.length <= 80 && to.length <= 80);
  const label = proposed ? 'Proposed changes' : 'Recorded changes';
  return `<div class="record-activity-changes" aria-label="${label}">
    ${proposed ? '<p class="record-activity-caption">Proposed changes</p>' : ''}
    ${compact.length ? `<dl class="record-activity-preview">${compact.map(({ label, from, to }) =>
      `<div><dt>${esc(label)}</dt><dd><span class="sr-only">Before: </span>${esc(from)} <span aria-hidden="true">→</span>
        <span class="sr-only">${proposed ? 'Proposed: ' : 'After: '}</span><strong>${esc(to)}</strong></dd></div>`).join('')}</dl>` : ''}
    ${changes.length > compact.length ? `<details class="record-activity-details"><summary>${changes.length === 1 ? 'View change' : 'View all ' + changes.length + ' changes'}</summary>
      <dl class="record-activity-comparison">${changes.map(({ label, from, to }) =>
        `<div><dt>${esc(label)}</dt><dd><div><small>Before</small><p>${esc(from)}</p></div>
          <div><small>${proposed ? 'Proposed' : 'After'}</small><p>${esc(to)}</p></div></dd></div>`).join('')}</dl></details>` : ''}
  </div>`;
}

function eventTime(event: ActivityEvent) {
  return timestamp(event.event_at || event.changed_at || event.created_at);
}

function eventMarkup(event: ActivityEvent, options: ActivityOptions) {
  const time = eventTime(event);
  const context = options.context?.(event, activityValues(event).after);
  const user = event.actor_user_id || event.changed_by;
  const person = event.actor_name || nameFor('user', user);
  const actor = auditActor({ ...event, actor_name: person || 'Actor not recorded',
    on_behalf_of_name: event.on_behalf_of_name || nameFor('user', event.on_behalf_of_user_id) });
  const reason = event.reason || event.comments;
  return `<div class="record-activity-event">
    <div class="record-activity-title"><strong>${esc(options.label?.(event) || activityLabel(event))}</strong>${context ? `<span>${esc(context)}</span>` : ''}</div>
    <div class="record-activity-meta">${actor} · ${time ? `<time datetime="${time.toISOString()}">${esc(dateTime(time))}</time>` : 'Date not recorded'}</div>
    ${changeDetails(activityChanges(event, options.fields), ['CORRECTION_SUBMITTED', 'OWNERSHIP_CHANGE_REQUESTED'].includes(event.action))}
    ${reason ? `<p class="record-activity-reason"><small>Reason provided</small><span>${esc(reason)}</span></p>` : ''}
  </div>`;
}

export function recordActivity(events: ActivityEvent[], options: ActivityOptions) {
  const ordered = [...events].sort((a, b) => (eventTime(b)?.getTime() ?? 0) - (eventTime(a)?.getTime() ?? 0) ||
    Number(Boolean(b.action?.endsWith('_APPLIED'))) - Number(Boolean(a.action?.endsWith('_APPLIED'))));
  const groups: ActivityEvent[][] = [];
  const requests = new Map<string, ActivityEvent[]>();
  for (const event of ordered) {
    const key = options.requestKey?.(event, activityValues(event).after);
    const existing = key ? requests.get(key) : undefined;
    if (existing) existing.push(event);
    else {
      const group = [event];
      groups.push(group);
      if (key) requests.set(key, group);
    }
  }
  return pagedCollection(groups.map(([latest, ...earlier]) => `<article class="record-activity-item">
    ${eventMarkup(latest, options)}
    ${earlier.length ? `<details class="record-activity-details record-activity-request">
      <summary>View earlier events in this request (${earlier.length})</summary>
      ${earlier.map(event => eventMarkup(event, options)).join('')}</details>` : ''}
    </article>`), {
      pageKey: options.pageKey, className: 'record-activity-list', label: 'history entries', summary: false,
      empty: '<p class="small muted">No activity recorded in this view.</p>',
    });
}
