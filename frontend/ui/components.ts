import { state } from '../core/state.ts';
import { organisationUnitLabel } from '../core/hierarchy.ts';
import { icon } from './icons.ts';
export { date, dateTime, localDate } from '../core/bank-time.ts';

export const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const checkLabels = new Map([
  ['CONTROL', 'Check'],
  ['CONTROL_REVIEW', 'Check Review Requested'],
  ['CONTROL_RETURN', 'Check Returned for Revision'],
  ['CONTROL_REJECT', 'Check Rejected'],
  ['CONTROL_APPROVE', 'Check Approved'],
  ['CONTROL_WITHDRAW', 'Check Withdrawn'],
  ['CONTROL_RESULT_RECORDED', 'Check Result Recorded'],
  ['CONTROL_RESULT_ACCEPT', 'Check Result Accepted'],
  ['CONTROL_RESULT_REJECT', 'Check Result Rejected'],
  ['NOT_CURRENT', 'Not current'],
  ['NOT_ASSESSED', 'Not assessed'],
  ['NOT_ASSIGNED', 'Not assigned'],
  ['DRAFT_ONLY', 'Draft only'],
]);
export const title = (value) => {
  if (value === 'SUB_DEPARTMENT') return 'Sub-department';
  if (value === 'CONTROL_OWNER') {
    const roleName = state.masters?.role?.find((role) => role.code === value)?.name;
    return roleName && roleName !== value ? roleName : 'Check Owner';
  }
  return checkLabels.get(value) ?? (['LDAP', 'CCO', 'RBI', 'UAT'].includes(value)
    ? value
    : String(value ?? '')
        .replaceAll('_', ' ')
        .toLowerCase()
        .replace(/\b\w/g, (c) => c.toUpperCase()));
};
export const versionLabel = (value) =>
  /^\d+$/.test(String(value ?? '')) ? `${value}.0` : String(value ?? '—');
const badgeTones = new Map([
  ...['APPROVED', 'CURRENT', 'CURRENT_APPROVED', 'LOADED', 'MIGRATION_READY', 'ACTIVE', 'AVAILABLE',
     'RECONCILED', 'COMPLETED', 'NO_IMPACT', 'RESOLVED', 'ACCEPTED', 'READY_FOR_REVIEW'].map(value => [value, 'green'] as const),
  ...['REJECTED', 'CORRECTION_REQUIRED', 'OVERDUE', 'REASSESSMENT_REQUIRED', 'BLOCKED', 'FAILED'].map(value => [value, 'red'] as const),
  ...['NOT_CURRENT', 'NOT_ASSESSED', 'NOT_ASSIGNED', 'UNASSESSED', 'DRAFT_ONLY', 'RETURNED',
     'ACTION_REQUIRED', 'EXCEPTION', 'EXCEPTION_REQUIRED'].map(value => [value, 'amber'] as const),
  ...['UPCOMING', 'SCHEDULED', 'IN_PROGRESS', 'SUBMITTED', 'QUEUED'].map(value => [value, 'blue'] as const),
  ['DRAFT', 'purple'],
]);
/** Explicit human-readable status labels without inventing workflow enum values. */
export const statusTag = (label, tone = 'neutral') => `<span class="tag badge ${['green', 'amber', 'red', 'blue', 'purple', 'neutral'].includes(tone) ? tone : 'neutral'}">${esc(label)}</span>`;
export const badge = (value) => statusTag(title(value), badgeTones.get(value) ??
  (/PENDING|IN_REVIEW|REVIEWED|REVIEW_REQUIRED|AWAITING/.test(value) ? 'amber' : 'neutral'));
export const organisationScopeLabel = (id, fallback = id || '—') => {
  const units = state.masters?.organisational_unit || [];
  const unit = units.find(row => row.id === id);
  return organisationUnitLabel(unit, units.find(row => row.id === unit?.parent_org_unit_id)) || fallback;
};
export const ref = (name, id) => {
  if (name === 'organisational_unit') return organisationScopeLabel(id);
  const item = state.masters?.[name]?.find(row => row.id === id);
  return item?.name || item?.full_name || id || '—';
};
export const businessDepartmentNames = (row) =>
  (row.business_department_ids ?? (row.business_owner_unit_id?[row.business_owner_unit_id]:[]))
    .map(unit=>ref('organisational_unit',unit));
const actionLabel = (label, symbol) => symbol ? `${icon(symbol)}<span>${esc(label)}</span>` : esc(label);
export const link = (url, label, css = '', symbol = '') =>
  /* HTML */ `<a class="${css.replace(/\bbutton\b/, 'btn')}" href="#${url}">${actionLabel(label, symbol)}</a>`;
export const button = (action, label, data = '', css = '', symbol = '') =>
  /* HTML */ `<button type="button" class="btn ${css}" data-action="${action}" ${data}>
    ${actionLabel(label, symbol)}
  </button>`;
export const empty = (heading, text) =>
  /* HTML */ `<div class="empty">
    <h2>${esc(heading)}</h2>
    <p>${esc(text)}</p>
  </div>`;
let fieldSequence = 0;
export const field = (label, control, help = '', css = '', labelAction = '') => {
  if (control.startsWith('<label')) return `<div class="field ${css}">${control}</div>`;
  const id = 'field-' + ++fieldSequence;
  const hint = id + '-hint';
  // Only the control's attributes determine its required marker, never option text.
  const openingControl = /<(?:input|select|textarea)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/i.exec(control)?.[0] || '';
  const required = /\srequired(?=\s|=|\/?>)/i.test(openingControl.replace(/"[^"]*"|'[^']*'/g, '""'));
  control = control
    .replace(/aria-label="[^"]*"/, () => `aria-label="${esc(label)}"`)
    .replace(
      /<(input|select|textarea)\b/,
      `<$1 id="${id}"${help ? ` aria-describedby="${hint}"` : ''}`,
    );
  const labelMarkup = `<label for="${id}">${esc(label)}${required ? '<span aria-hidden="true">*</span>' : ''}</label>`;
  const labelRow = labelAction ? `<div class="field-label-row">${labelMarkup}${labelAction}</div>` : labelMarkup;
  return `<div class="field ${css}">${labelRow}${control}${help ? `<small class="field-hint" id="${hint}">${esc(help)}</small>` : ''}</div>`;
};
export const input = (name, value = '', type = 'text', extra = '') => {
  const explicit = /aria-label="([^"]*)"/.exec(extra);
  const label = explicit ? explicit[1] : title(name);
  extra = extra.replace(/aria-label="[^"]*"/g, '');
  return `<input aria-label="${esc(label)}" name="${esc(name)}" type="${type}" value="${esc(value)}" ${extra}>`;
};
export const options = (rows, value = '', label = 'name', blank = 'Select…') =>
  /* HTML */ `<option value="">${esc(blank)}</option>` +
  (rows || [])
    .map(
      (r) =>
        /* HTML */ `<option value="${esc(r.id)}" data-search="${esc([r.code, r.name, r.full_name, r.username, r.team_name].filter(Boolean).join(' '))}" ${r.id === value ? 'selected' : ''} ${r.option_hidden ? 'hidden' : ''}>
          ${esc(r[label] || r.full_name || r.code)}${r.option_status !== undefined
            ? r.option_status
              ? ' · ' + esc(r.option_status)
              : ''
            : r.active_flag === 0
              ? ' · inactive'
              : ''}
        </option>`,
    )
    .join('');
export const select = (name, rows, value = '', label = 'name', extra = '', blank = 'Select…') => {
  const explicit = /aria-label="([^"]*)"/.exec(extra);
  const accessibleName = explicit ? explicit[1] : title(name);
  extra = extra.replace(/aria-label="[^"]*"/g, '');
  return /* HTML */ `<select aria-label="${esc(accessibleName)}" name="${esc(name)}" ${extra}>
    ${options(rows, value, label, blank)}
  </select>`;
};
export const fixedSelect = (name, items, value, extra = '') =>
  select(
    name,
    items.map((x) => ({ id: x, name: title(x) })),
    value,
    'name',
    extra,
  );
export const area = (name, value = '', extra = '') =>
  `<textarea aria-label="${esc(title(name))}" name="${name}" ${extra}>` +
  esc(value) +
  '</textarea>';
// Preserve source whitespace exactly, without template indentation around it.
export const preservedText = (css, value) => `<div class="${css}">` + esc(value) + '</div>';
export { message } from './feedback.ts';

export function auditActor(event){return esc(event.actor_name||ref('user',event.actor_user_id))+(event.on_behalf_of_user_id?`<small>on behalf of ${esc(event.on_behalf_of_name||ref('user',event.on_behalf_of_user_id))}</small>`:'');}
