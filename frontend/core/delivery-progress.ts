import { localDate } from './bank-time.ts';

export type WorkProofRequest = {
  id: string;
  record_status: 'OPEN' | 'READY' | 'WITHDRAWN';
  assignee_user_id: string;
  assignee_name: string;
  instructions?: string | null;
};

export function workProofRequests(detail): WorkProofRequest[] {
  return detail.proof_requests ?? (detail.proof_request ? [detail.proof_request] : []);
}

const phases = {
  UPCOMING: {label:'Upcoming', step:0, tone:'blue', role:'owner', next:'Start when the period opens'},
  OPEN: {label:'Ready to start', step:0, tone:'blue', role:'owner', next:'Start work'},
  CANCELLATION_PENDING: {label:'Cancellation pending', step:0, tone:'amber', role:'approver', next:'Wait for the cancellation decision'},
  IN_PROGRESS: {label:'In progress', step:1, tone:'blue', role:'owner', next:'Record outcome and proof'},
  EARLY_REVIEW: {label:'Early review', step:1, tone:'blue', role:'reviewer', next:'Review available proof'},
  RETURNED: {label:'Returned for correction', step:1, tone:'amber', role:'owner', next:'Correct and resubmit'},
  PENDING_VALIDATION: {label:'In independent review', step:2, tone:'amber', role:'reviewer', next:'Review outcome and proof'},
  COMPLETED: {label:'Completed', step:3, tone:'green', role:null, next:'Review the retained outcome'},
  CANCELLED: {label:'Cancelled', step:-1, tone:'neutral', role:null, next:'View the retained assignment'},
  DRAFT: {label:'Draft', step:-1, tone:'purple', role:null, next:'Confirm the assignment details'},
  LEGACY: {label:'Assignment details needed', step:-1, tone:'amber', role:null, next:'Confirm the reporting period and reviewer'},
} as const;

export function deliveryPhase(action, day=localDate()) {
  let key=action.record_status as keyof typeof phases;
  if(key==='OPEN'||key==='IN_PROGRESS'||key==='PENDING_VALIDATION'){
    if(action.cancellation_pending)key='CANCELLATION_PENDING';
    else if(!action.period_from||!action.period_to||!action.reviewer_user_id)key='LEGACY';
    else if(key==='OPEN'&&action.period_from.slice(0,10)>day)key='UPCOMING';
    else if(key==='IN_PROGRESS'&&action.evidence_status==='CHANGES_REQUIRED')key='RETURNED';
    else if(key==='IN_PROGRESS'&&action.early_review_pending)key='EARLY_REVIEW';
  }
  if(!Object.hasOwn(phases,key))key='LEGACY';
  const phase=phases[key];
  const step=key==='CANCELLATION_PENDING'?
    ({OPEN:0,IN_PROGRESS:1,PENDING_VALIDATION:2}[action.record_status]??phase.step):phase.step;
  return {key,...phase,step};
}

/** Describe the next review action from the retained decisions on this submission. */
export function deliveryReviewStep(detail, submission, proof) {
  if(detail.completion_readiness)return detail.completion_readiness.next_step;
  if(!submission||!proof.length)return 'return';
  const {action,evidence_decisions,controls,validations}=detail;
  const proofDecisions=new Map(evidence_decisions.filter(item=>item.submission_id===submission?.id)
    .map(item=>[item.evidence_link_id,item.decision]));
  const checkDecisions=(controls||[]).map(link=>link.results.find(result=>result.submission_id===submission?.id));
  if(proof.some(item=>proofDecisions.get(item.link_id)==='REJECT')||
    checkDecisions.some(result=>result?.decision==='REJECT'||(result?.decision==='ACCEPT'&&result.execution?.result!=='EFFECTIVE')))return 'return';
  if(proof.some(item=>proofDecisions.get(item.link_id)!=='ACCEPT'))return 'proof';
  if(checkDecisions.some(result=>result?.decision!=='ACCEPT'))return 'checks';
  if(action.retained_validation_required_flag){
    const latest=validations.at(-1);
    if(latest?.decision==='PENDING')return 'review-result';
    if(latest?.decision!=='ACCEPT'||latest.result!=='PASS')return 'record-result';
  }
  return 'decide';
}
