/** Present only the authorised links returned with this exact work assignment. */
import {esc,ref,link,badge} from '../ui/components.ts';

const workAndCheckDefinition = '<strong>Work</strong> is the task you assign. A <strong>reusable check</strong> is a set of saved steps you can attach to that task.';
export const workAndCheckGuide = '<p>'+workAndCheckDefinition+'</p>'+
 '<p>For example, assign Rahul to review 10 accounts each month, record any exceptions, and upload proof. If several teams need to follow the same approved review steps, attach the same reusable check to each team’s work item.</p>';
export const workRelationshipExplanation = workAndCheckDefinition+' <strong>Evidence</strong> shows what was done for independent review.';

export function workRelationshipIntro(){
 return `<aside class="work-relationship" aria-label="Checks, work and evidence explained"><p>${workRelationshipExplanation}</p></aside>`;
}

export const workReferenceLink=(d,path,label)=>d.permissions?.work_scope_only?esc(label):link(path,label);

export function workContext(d){
 const a=d.action,o=d.obligation,checks=d.controls||[];
 const evidence=[...new Map<string,any>((d.evidence||[]).map(e=>[e.id,e])).values()];
 const checkLinks=checks.slice(0,3).map(x=>{
  const revision=x.control.version_number?'Check revision '+esc(x.control.version_number):'';
  const mapping=d.permissions?.work_scope_only?'':link('control-mappings/'+encodeURIComponent(x.mapping.id),'View obligation link');
  const detail=[revision,mapping,x.mapping.coverage_type?badge(x.mapping.coverage_type):''].filter(Boolean).join(' · ');
  return `<li>${workReferenceLink(d,'controls/'+encodeURIComponent(x.control.id),x.control.code+' · '+x.control.title)}<small>${detail}</small></li>`;
 }).join('');
 const evidenceLinks=evidence.slice(0,3).map(e=>`<li>${link('evidence/'+encodeURIComponent(e.id),e.code+' · '+e.title)}<small>${badge(e.evidence_status)}</small></li>`).join('');
 const scopeNote=a.control_scope_reason?`<p class="work-context-reason"><strong>Scope note</strong><br>${esc(a.control_scope_reason)}</p>`:'';
 return `<section class="work-context" aria-labelledby="work-context-title"><header><h2 id="work-context-title">How this work connects</h2>${workAndCheckGuide}</header><div class="work-context-grid">
  <article class="work-context-card" data-work-context="obligation"><span class="work-context-label">Linked obligation</span><h3>Why is this work required?</h3>${workReferenceLink(d,'obligations/'+encodeURIComponent(o.id),o.code+(o.title?' · '+o.title:''))}<p>${esc(o.statement)}</p></article>
  <article class="work-context-card" data-work-context="checks">
    ${checks.length?`<span class="work-context-label">Checks and procedures</span><h3>Which checks apply?</h3>
      <ul>${checkLinks}</ul>${checks.length>3?`<p class="muted">${checks.length-3} more linked checks are listed in the results section below.</p>`:''}`:
      '<h3>Assigned directly from the obligation</h3><p>The Compliance reviewer reviews the outcome and supporting proof.</p>'}
    ${scopeNote}
  </article>
  <article class="work-context-card" data-work-context="evidence"><span class="work-context-label">Supporting evidence</span><h3>What evidence is needed?</h3><p>${esc(a.evidence_requirement||'The evidence standard has not been recorded. This work needs assessment before submission.')}</p>${a.evidence_type_id?`<p><strong>Evidence type:</strong> ${esc(ref('evidence_type',a.evidence_type_id))}</p>`:''}${evidence.length?`<p>${evidence.length} visible linked item${evidence.length===1?'':'s'}</p><ul>${evidenceLinks}</ul>${evidence.length>3?`<p class="muted">${evidence.length-3} more visible items are listed below.</p>`:''}`:'<p class="muted">No evidence is available in your view yet.</p>'}</article>
 </div><p class="work-context-review">${a.record_status==='COMPLETED'?'Independent review decisions are retained with this completed work.':'Evidence and any assigned check results require independent review before completion.'} Completing this work does not establish overall compliance.</p></section>`;
}
