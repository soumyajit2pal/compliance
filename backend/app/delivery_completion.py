"""Review readiness for the current work submission, without opening evidence files."""
import json

from fastapi import HTTPException

from . import controls, delivery_cutover


def period_ended(action, day):
    return bool(action['period_to'] and action['period_to'] <= day)


def proof_accepted(reviewer_id, item, evidence, decision):
    return bool(decision and decision['decision']=='ACCEPT' and decision['reviewed_by']==reviewer_id
                and evidence['evidence_status']=='ACCEPTED' and evidence['file_hash']==item['sha256'])


def retained_validation_issue(validations, ranks, reviewer_id):
    if any(ranks.get(result['id']) is None for result in validations):
        message = 'Retained validation is missing its transactional audit record.'
        return 'blocked', message, message
    latest = validations[-1] if validations else None
    if latest and latest['decision']=='ACCEPT' and latest['result']=='PASS' and latest['reviewed_by']!=latest['recorded_by']:
        return None
    error = 'Required testing or certification validation is missing, rejected or failed.'
    if latest and latest['decision']=='PENDING' and latest['result']=='PASS' and latest['recorded_by']!=reviewer_id:
        return 'review-result', 'Review the pending PASS result for required testing or certification.', error
    return 'record-result', 'Ask an independent Author to record a passing result for required testing or certification.', error


def proof_findings(action, reviewer_id, submission, evidence, decisions):
    from .delivery import evidence_valid

    if not submission:
        return ['No submission is available to review. Return the work so the owner can submit it.'], 0, False, True
    proof = json.loads(submission['evidence_snapshot'])
    if not proof:
        return ['The latest submission has no supporting proof. Return the work for correction.'], 0, False, True

    submitted_decisions = {decision['evidence_link_id']: decision for decision in decisions
                           if decision['submission_id']==submission['id']}
    visible_proof = {item['link_id']: item for item in evidence}
    rejected = 0
    pending = 0
    needs_return = False
    messages = []
    for item in proof:
        link = item['link_id']
        decision = submitted_decisions.get(link)
        if decision and decision['decision']=='REJECT':
            rejected += 1
            needs_return = True
            continue
        retained = visible_proof.get(link)
        if not retained or retained['id']!=item['evidence_id']:
            messages.append('A proof item from the latest submission is unavailable for review.')
            continue
        try:
            evidence_valid(action,retained)
        except HTTPException as error:
            messages.append(str(error.detail))
            needs_return = True
            continue
        if retained['file_hash']!=item['sha256']:
            messages.append('A proof item changed since submission. Return the work for correction.')
            needs_return = True
        elif not decision and retained['uploaded_by']!=reviewer_id:
            pending += 1
        elif not proof_accepted(reviewer_id,item,retained,decision):
            messages.append('A proof item needs fresh independent review. Return the work for correction.')
            needs_return = True
    if rejected:
        messages.insert(0, f"{rejected} proof {'item was' if rejected==1 else 'items were'} rejected. Return the work for correction.")
    if pending:
        messages.append(f"{pending} proof {'item is' if pending==1 else 'items are'} awaiting review.")
    return list(dict.fromkeys(messages)), pending, bool(rejected), needs_return


def readiness(db, actor, action, obligation, submission, evidence, decisions,
              control_context, validations, validation_ranks, *, on_hold, cutover):
    from .delivery import require_cutover_resolution, require_work_obligation, today

    blockers = []

    def report(kind, message):
        blockers.append({'kind': kind, 'message': message})

    cutover_blocks_review = cutover and cutover['status'] in {delivery_cutover.PERIOD_SPLIT, delivery_cutover.REPLACEMENT_NEEDED}
    if on_hold:
        report('workflow', 'Work is on hold while cancellation is pending.')
    else:
        try:
            if cutover_blocks_review:
                require_cutover_resolution(cutover)
            else:
                require_work_obligation(db,actor,action,obligation)
        except HTTPException as error:
            if error.status_code not in {403,404,409,422}:
                raise
            report('workflow', str(error.detail))
    if not period_ended(action, today()):
        report('period', 'Wait until the reporting period ends before completing this work.' if action['period_to']
               else 'A reporting period is required before completing this work.')

    proof, pending, rejected, needs_return = proof_findings(action, actor.id, submission, evidence, decisions)
    for message in proof:
        report('proof', message)

    check_steps = set()
    if submission:
        for step, _, name in controls.closure_findings(control_context, submission['id'], actor.id):
            check_steps.add(step)
            if step=='checks':
                report('checks', f'Review the submitted result for {name}.')
            elif step=='return':
                report('checks', f'{name} needs an accepted effective result. Return the work for correction.')
            else:
                report('checks', f'Reassess the approved check and obligation link for {name}.')
    validation = (retained_validation_issue(validations,validation_ranks,actor.id)
                  if action['retained_validation_required_flag'] else None)
    if validation:
        report('validation', validation[1])

    if on_hold or cutover_blocks_review:
        step = 'blocked'
    elif needs_return:
        step = 'return'
    elif pending:
        step = 'proof'
    elif proof:
        step = 'blocked'
    elif 'return' in check_steps:
        step = 'return'
    elif 'checks' in check_steps:
        step = 'checks'
    elif validation and 'blocked' not in check_steps:
        step = validation[0]
    else:
        step = 'blocked' if blockers else 'decide'
    return {'ready': not blockers, 'blockers': blockers, 'next_step': step, 'proof_rejected': rejected}
