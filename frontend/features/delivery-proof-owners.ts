import { workProofRequests, type WorkProofRequest } from '../core/delivery-progress.ts';
import { area, button, esc, field, input, statusTag } from '../ui/components.ts';
import { modal } from '../ui/dialog.ts';
import { guidedField } from '../ui/field-guidance.ts';
import { note, panel } from '../ui/widgets.ts';

type EvidenceOwnerOption = {
  id: string;
  full_name: string;
  username?: string;
  suggested?: boolean;
  unavailable?: boolean;
};

const requestStatus = {
  OPEN: ['Awaiting proof', 'amber'],
  READY: ['Proof sent', 'green'],
  WITHDRAWN: ['Withdrawn', 'neutral'],
};

export function proofRequestPanel(detail) {
  const requests = workProofRequests(detail);
  const canManage = detail.permissions.can_request_proof;
  if (!requests.length && !canManage) return '';
  const waiting = requests.some(request => request.record_status === 'OPEN');
  const sent = requests.some(request => request.record_status === 'READY');
  const list = requests.map(request => {
    const [label, tone] = requestStatus[request.record_status];
    return `<li data-proof-request-id="${esc(request.id)}">
      <div><strong>${esc(request.assignee_name)}</strong> ${statusTag(label,tone)}
        ${request.record_status === 'OPEN' && request.instructions
          ? `<details><summary>Request instructions</summary><p>${esc(request.instructions)}</p></details>` : ''}
      </div>
      ${canManage && request.record_status === 'OPEN'
        ? button('delivery-withdraw-proof','Withdraw proof request',
          `data-request="${esc(request.id)}" aria-label="Withdraw proof request for ${esc(request.assignee_name)}"`,'small') : ''}
    </li>`;
  }).join('');

  const guidance = !canManage || waiting ? '' : sent
    ? '<p>Check the proof received, then submit your outcome for independent review.</p>'
    : '<p>Request proof from eligible Evidence Owners or add it yourself.</p>';
  const manage = canManage ? `<div class="actions">${button('delivery-manage-proof',waiting?'Change evidence owners':'Request proof','','btn')}</div>` : '';
  return panel('Providing proof', (list ? `<ul class="delivery-proof-requests">${list}</ul>` : '') + guidance + manage);
}

export function proofOwnersDialog(action, pending: WorkProofRequest[], people: EvidenceOwnerOption[], trigger: HTMLElement) {
  const editing = pending.length > 0;
  const title = editing ? 'Change evidence owners' : 'Request proof';
  if (!people.length) {
    const guidance = editing
      ? 'No eligible Evidence Owner is available in this department. Use Withdraw proof request beside a contributor to remove a pending request.'
      : 'No eligible Evidence Owner is available in this department. You can add the proof yourself.';
    modal(title, note(guidance), undefined, undefined, '', trigger);
    return;
  }
  const existing = new Set(pending.map(request => request.assignee_user_id));
  const suggested = people.filter(person => person.suggested);
  const selected = editing ? existing : new Set(suggested.length === 1 ? [suggested[0].id] : []);
  const available = new Set(people.map(person => person.id));
  const missing = pending.filter(request => !available.has(request.assignee_user_id)).map(request => ({
    id: request.assignee_user_id, full_name: request.assignee_name, unavailable: true,
  }));
  const options = [...missing, ...people].map((person: EvidenceOwnerOption) => {
    const qualifier = person.unavailable ? 'Access unavailable' : person.suggested ? 'Suggested on the obligation' : '';
    return `<label class="delivery-proof-choice">
      <input type="checkbox" name="assignee_user_ids" value="${esc(person.id)}"
        ${selected.has(person.id) ? 'checked' : ''} ${person.unavailable ? 'data-proof-unavailable' : ''}>
      <span>${esc(person.full_name)}${person.username ? ` <small>${esc(person.username)}</small>` : ''}
        ${qualifier ? `<small class="delivery-proof-qualifier">${esc(qualifier)}</small>` : ''}</span>
    </label>`;
  }).join('');
  modal(title,`<fieldset class="delivery-proof-picker" aria-describedby="delivery-proof-picker-help">
    <legend>Evidence Owners</legend>
    <p id="delivery-proof-picker-help">${editing
      ? 'Add people to send them a proof request. Deselecting someone withdraws their pending request.'
      : 'Select one or more eligible people. Each receives a separate task to provide proof.'}</p>
    ${field('Search evidence owners',input('','','search','data-proof-owner-search autocomplete="off"'))}
    <div class="delivery-proof-options">${options}</div>
    <p data-proof-no-matches hidden>No matching Evidence Owners.</p>
    <p class="field-hint" data-proof-selection aria-live="polite"></p>
  </fieldset>`+
  guidedField(editing?'Instructions for new requests':'Request instructions',area('instructions','','maxlength="1000"'),
    'Describe the proof to collect and its reporting period. Each selected person who receives a new request sees these instructions.',
    'Upload the 1–31 January reconciliation and identify outstanding items in the signed exception sheet.')+
  input('expected_revision',action.edit_revision,'hidden'),
  'delivery-manage-proof-form','Send proof request','',trigger);

  const form=document.querySelector<HTMLFormElement>('#delivery-manage-proof-form');
  const search=form.querySelector<HTMLInputElement>('[data-proof-owner-search]');
  const choices=Array.from(form.querySelectorAll<HTMLInputElement>('[name="assignee_user_ids"]'));
  const feedback=form.querySelector('[data-proof-selection]');
  const noMatches=form.querySelector<HTMLElement>('[data-proof-no-matches]');
  const submit=form.querySelector<HTMLButtonElement>('button[type=submit]');
  const instructions=form.querySelector<HTMLTextAreaElement>('[name=instructions]');
  const sync=()=>{
    const picked=choices.filter(choice=>choice.checked);
    const unavailable=picked.some(choice=>choice.hasAttribute('data-proof-unavailable'));
    const additions=picked.some(choice=>!existing.has(choice.value));
    const changed=additions || picked.length!==existing.size;
    instructions.disabled=editing&&!additions;
    submit.disabled=!picked.length||unavailable||(editing&&!changed);
    submit.textContent=editing&&!additions?'Save changes':'Send proof request';
    feedback.textContent=unavailable?'Deselect the owner whose access is unavailable.'
      : editing&&!changed?'Add or remove a pending Evidence Owner to change the requests.'
      : `${picked.length} selected`;
  };
  search.addEventListener('input',()=>{
    const query=search.value.trim().toLowerCase();
    let visible=0;
    for(const choice of choices){
      const label=choice.closest('label');
      label.hidden=!label.textContent.toLowerCase().includes(query);
      if(!label.hidden)visible++;
    }
    noMatches.hidden=visible>0;
  });
  form.addEventListener('change',sync);
  sync();
}
