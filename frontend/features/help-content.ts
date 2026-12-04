import { clauseRelationshipTypes } from '../core/clause-relationships.ts';
import { notificationRelationshipTypes } from '../core/notification-relationships.ts';
import { obligationGroupingGuide, assessmentActivitiesLabel, assessmentActivitiesExample } from '../core/obligation-setup.ts';
import { periodSplitTitle, periodSplitHelpPath, periodSplitMeaning, periodSplitScenario, periodSplitExample } from '../core/period-split-guidance.ts';

export type HelpLink = { label: string; path: string; permissions: string[]; role?: string };
type Step = [title: string, description: string];

export interface HelpTopic {
  id: string;
  title: string;
  icon: string;
  summary: string;
  audience: string;
  steps: Step[];
  definitions?: { heading: string; entries: [term: string, definition: string][] };
  outcome: string;
  example?: string;
  keywords?: string;
  links: HelpLink[];
}

export const helpTopics: HelpTopic[] = [
  {
    id: 'getting-started', title: 'Getting started', icon: 'book',
    summary: 'Finish sign-in, check your access and find your first assignment.', audience: 'All portal users',
    steps: [
      ['Finish account setup', 'Standard users change their temporary portal password. LDAP users sign in with their bank directory credentials and complete email and Home organisation confirmation when prompted. Follow the profile screen for any independent Admin review or access approval.'],
      ['Check your assigned roles', 'Open My role in the sidebar or select your name in the header. Check each role and the organisation scope shown beside it. Your Home organisation and each role’s scope are recorded separately.'],
      ['Open your personal queue', 'Use My tasks to find work and owner responses assigned to you. Use My decisions for review and approval assignments. Open the specific record and read its next step.'],
      ['Find and narrow records', 'Search by notification or task reference. In a table, open the filter icon beside a column, search the available values and select those you need. Remove individual values above the table or use Clear all to reset column filters.'],
      ['Read guidance beside a field', 'Open the **info icon** beside a work or approval label to see when to use it and an example. Hover or move keyboard focus to read it, or click or tap to keep it open. Press **Escape** to close it.'],
    ],
    outcome: 'You know which work needs your action and which records you can browse within your scope.',
    keywords: 'first login password ldap pending access department navigation filters chips pagination 25',
    links: [{label: 'My tasks', path: 'tasks', permissions: ['tasks']}, {label: 'My decisions', path: 'approvals', permissions: ['approvals']}],
  },
  {
    id: 'regulatory-domains', title: 'Regulatory domains and department ownership', icon: 'org',
    summary: 'Find out who looks after a requirement, which departments carry out the work and where to record each assignment.',
    audience: 'Admins, Regulatory Authors, Compliance Reviewers and Business Owners',
    definitions: {
      heading: 'What the labels mean',
      entries: [
        ['Regulatory domain', 'The subject of the rule, such as Credit Facilities or Know Your Customer.'],
        ['Bank-approved owning department', 'The department the bank assigns to look after the subject across the portal. An Admin sets this in Master data.'],
        ['Regulatory owner department', 'The department responsible for maintaining one notification. In the notification summary, it appears as Lead regulatory department.'],
        ['Lead regulatory department', 'On an obligation, the department that looks after the requirement. New obligations use the selected domain’s current approved owner, or Compliance Department if that domain has no current owner.'],
        ['Business departments', 'Departments or sub-departments that carry out a covered requirement. Each covered department has a named Business owner.'],
        ['Where it applies', 'The approved decisions about which departments or sub-departments must follow the requirement and which activities are covered.'],
      ],
    },
    steps: [
      ['Admin | Set the owner of a regulatory domain', 'Go to **Administration → Master data → Regulatory domains**. Find the domain and choose **Set owner**. Select the **Bank-approved owning department**. When the domain is ready, tick **Allow submissions for Compliance review** and choose **Save master configuration**.'],
      ['Regulatory Author | Classify a new notification', 'Go to **Regulations → Regulatory library → New instrument**. On **Classification**, choose the **Primary regulatory domain**. On **Accountability**, choose the **Regulatory owner department** for that notification. You can leave **Interpretation contact** blank.'],
      ['Regulatory Author | Record who carries out an obligation', 'In **Obligations → Add obligation**, check the **Regulatory domain** beside **Category** on **Requirement**. Assess each team on **Departments**. In **People**, select **Business owner** and the **Named owner** for every covered team.'],
      ['Anyone with access | Check the approved record', 'Use **Regulations → Applicability → Open applicability** to see **Where it applies**. Use **Regulations → Accountability → View owner details** to see **Owners**. The obligation’s **Overview** shows the **Lead regulatory department** and the **Business departments**.'],
      ['Regulatory Author | Change the lead on an approved obligation', 'Open **Owners → Assign / reassign owner**. Change **Regulatory department**, confirm the relevant named owners and reviewer, select an **Independent final Approver**, and enter a reason. Choose **Submit ownership change**. The current assignments stay in effect until the request completes review, owner acceptance and final approval.'],
    ],
    outcome: 'A domain marked **Ready for review** can be used in notifications submitted for Compliance review. On each approved obligation, **Where it applies** tells you which teams are covered, and **Owners** tells you who is responsible.',
    example: 'For the sample IRM credit documentation review, **Regulatory domain** is Credit Facilities. **Lead regulatory department** is Compliance Department. **Business departments** includes IRM. In **Where it applies**, IRM shows **Applies** and **Approved**. Open **Owners** to see the named Business Owner who is responsible for delivery.',
    keywords: 'department mapping classification domain owner regulatory scope business ownership organisational unit IRM Credit Facilities approval draft only who owns which department',
    links: [
      {label: 'Regulatory domains', path: 'masters?tab=domains', permissions: ['masters'], role: 'ADMIN'},
      {label: 'Regulatory library', path: 'repository', permissions: ['repository']},
      {label: 'Applicability', path: 'obligations?view=applicability', permissions: ['obligations', 'applicability']},
      {label: 'Accountability', path: 'obligations?view=accountability', permissions: ['obligations', 'accountability']},
      {label: 'Obligation setup steps', path: 'help?topic=obligations', permissions: []},
    ],
  },
  {
    id: 'regulatory-sources', title: 'Register and approve a notification', icon: 'file',
    summary: 'Register a source, capture its clauses and follow the independent approval stages.', audience: 'Regulatory Author · Compliance Reviewer · Final Approver',
    steps: [
      ['Register the source', 'In **Regulatory library**, choose **New instrument**. Enter the **Instrument title** and official reference, select the **Primary regulatory domain** in **Classification**, and choose the **Regulatory owner department** in **Accountability**. **Interpretation contact** is optional. Attach the official document in **Source & version** and check **Review & create** before creating the Draft.'],
      ['Capture Clauses / Para', 'Open the Draft edition and choose **Add clause**. Choose **Use source hierarchy** to build the path from the printed structure. With **Enter manually**, start with **Parent clause (optional)**. Choosing a parent fills in **Chapter (inherited)**. For direct placement, keep **No parent clause** and use **Chapter (optional)** or **Add chapter**. Enter **Source page reference**, then the printed **Source clause / para number**. **Placement preview** shows where the clause will be saved. **Document hierarchy** shows the chapter, source page reference and clause number in reading order. Record the bank’s interpretation in its own field.'],
      ['Send for Compliance review', 'Open Workflow and check Next step. Add any missing bank interpretations before submitting, or choose Request interpretation exception, enter a reason and confirm it. Assign different people for review and final approval.'],
      ['Record the final decision', 'The Reviewer checks the source and records the review. The named Final Approver then opens the edition from My decisions. An approved effective edition can become current when eligible.'],
      ['Approve a pending interpretation', 'Open the approved clause in Clauses / Para and use Open bank interpretation review. The Author submits the interpretation for a separate Compliance review and final approval on that clause. An obligation citing it can be saved as a Draft and sent for review once its interpretation is approved.'],
      ['Handle a later change', 'Use New version for changed source wording or edition dates. Link a separately issued amendment through Notification families. Use Request metadata correction for eligible approved register fields, such as a title typo or missing keyword.'],
      ['Carry clauses into the new edition', 'In New version, pick Supersedes version and review the selected clauses under Carry forward clauses. A carried clause keeps its permanent code. If you missed a clause from the same source, reuse the selected edition’s source document and add the missed clause once the Draft opens. Check the carried-forward and added counts in Workflow. The Compliance reviewer verifies the full applicable clause set before recording review.'],
    ],
    outcome: 'The library retains the approved edition, original clauses and decision history. Use Implementation progress to see the records behind each stage count.',
    example: 'If RBI issues a separate amendment, register it with its own official reference and link it to the original notification. Open the family to see the two sources and their implementation together.',
    keywords: 'rbi circular amendment edition freeze original wording maker checker draft only paragraph para family supersede metadata citation',
    links: [
      {label: 'Regulatory library', path: 'repository', permissions: ['repository']},
      {label: 'Notification families', path: 'notification-families', permissions: ['notification-families']},
      {label: 'RBI notification workflow', path: 'tasks?queue=rbi', permissions: ['tasks', 'repository']},
      {label: 'Regulatory domain and department guide', path: 'help?topic=regulatory-domains', permissions: []},
    ],
  },
  {
    id: 'notification-relationships', title: 'Register an amendment or link a notification', icon: 'org',
    summary: 'A notification relationship records how a separately issued notification changes, explains, replaces or withdraws an earlier one. The family groups the linked notifications and preserves each source.',
    audience: 'Regulatory Author · Compliance Reviewer · Final Approver',
    definitions: {
      heading: 'Choose the relationship type',
      entries: notificationRelationshipTypes.map(({name, definition, example}) => [name, `${definition} ${example}`]),
    },
    steps: [
      ['Open the earlier notification', 'In Notification families, select the notification affected by the newer document. Choose Register amendment to create a Draft with its own official reference and source file. If the newer notification is already registered, choose Link existing notification and select it.'],
      ['Record what the newer notification does', 'Choose the relationship supported by the official source. Use the date the change takes effect. In Register amendment, the proposal uses the new notification’s Effective date. In Link existing notification, check Effective from before you submit. In Relationship basis, cite the part of the source that explains the change.'],
      ['Send for independent review', 'Choose a Compliance Reviewer and a different Final Approver. The Reviewer checks the two sources and records the review in My decisions. The named Final Approver then decides on the proposal. Submit any new Draft source edition for its separate review and approval.'],
    ],
    outcome: 'Once the proposal is approved, the notifications appear together in the family. Each keeps its own source editions, implementation records and linked obligations.',
    example: 'If a separately issued amendment changes the reporting deadline in an original direction from 15 to 30 days, open the original and choose Amends for the newer notification. Cite the paragraph that changes the deadline and enter the date it takes effect.',
    keywords: 'register amendment notification family link existing notification amends clarifies supersedes repeals parent original circular effective date',
    links: [
      {label: 'Notification families', path: 'notification-families', permissions: ['notification-families']},
      {label: 'My decisions', path: 'approvals', permissions: ['approvals']},
    ],
  },
  {
    id: 'clause-relationships', title: 'Understand clause relationships', icon: 'link',
    summary: 'A clause relationship records how a paragraph relates to an earlier approved paragraph in the same notification family. The link identifies the exact source editions, so users can trace a change or reference to the right wording.',
    audience: 'Regulatory Author · Compliance Reviewer · Final Approver',
    definitions: {
      heading: 'Choose the relationship type',
      entries: clauseRelationshipTypes.map(({name, definition}) => [name, definition]),
    },
    steps: [
      ['Start from the newer clause', 'Choose Link earlier clause in Clauses / Para or in the Clause / Para relationships register. In **Related approved clause**, search for the clause number, heading, document or edition. Check the document and edition shown below your selection. To add a child within your Draft edition, select its parent in the tree and choose Add child clause.'],
      ['Record the basis and date', 'Select the relationship type, enter Effective from, and use Regulatory relationship basis to explain how the clauses are connected.'],
      ['Send for independent review', 'Choose different people for Compliance review and final approval. The named Reviewer checks both clauses in My decisions. The named Approver acts after the review is recorded.'],
    ],
    outcome: 'After approval, the Clause / Para relationships register shows both clauses, the relationship type, its basis and its effective period. An approved **Supersedes** link flags affected active obligations and notifies the Regulatory Author with the effective date. Each clause keeps its original wording and place in its edition.',
    example: 'Suppose paragraph 4 of an RBI amendment changes the reporting deadline in paragraph 12 of the original direction from 15 to 30 days. Link Amendment paragraph 4 → Amends → Original paragraph 12. Enter the date the change takes effect and explain the revised deadline in the basis.',
    keywords: 'clause para relationship paragraph link earlier clause amends supersedes repeals refers to depends on parent hierarchy amendments rbi source edition',
    links: [
      {label: 'Clause / Para relationships', path: 'clause-relationships', permissions: ['clause-relationships']},
      {label: 'My decisions', path: 'approvals', permissions: ['approvals']},
    ],
  },
  {
    id: 'obligations', title: 'Set up obligations and ownership', icon: 'target',
    summary: 'Turn one or more source clauses into a requirement and record where it applies and who owns it.', audience: 'Regulatory Author · Compliance Reviewer · Named owners · Final Approver',
    definitions: obligationGroupingGuide,
    steps: [
      ['Capture the requirement', 'In **Obligations**, choose **Add obligation**. On **Rule**, select the **Approved document** and **Primary clause**. In **Requirement**, fill in **What needs to be done?**, select **Category** and check the prefilled **Regulatory domain** beside it. Open **Review details** to check the suggested title and bank approach. Fill in any title or bank approach shown on the main form.'],
      ['Decide where the requirement applies', 'On **Departments**, choose **Add department** for each team you assess. For **Applies**, use **Add reason (optional)** if extra context is useful. Explain partial applicability and proposed exclusions. For **Applies to some activities**, also describe which activities are included and excluded. **People** lists each department or sub-department recorded as **Applies** or **Applies to some activities**.'],
      ['Name the people responsible', 'On **People**, select **Assigned role** and **Named owner** for each covered department. Name one Business owner for every covered department before sending for review. Choose **Add assignment** for an Evidence, Data or Check owner where needed. Name the Regulatory owner once for the obligation. You can save a Draft before finishing the assignments.'],
      ['Describe the proof and timing', 'On **Evidence & dates**, fill in **What records will prove the task was done?** and **When must the task be carried out?**. **Effective from** is when the duty begins. **Next obligation review** is when to reassess the obligation itself. Set the target for completing a particular period in **Assign work**.'],
      ['Send for review and follow the decision', 'In **Check & send**, answer **What happens if this is missed?** and confirm **Obligation criticality**. Choose the **Compliance reviewer** and **Independent final approver**. Select **Send for review** once the bank interpretation of each cited clause is approved. After Compliance review, the named owners confirm their responsibilities. When a proposal contains only exclusions, it proceeds to final approval after Compliance review.'],
    ],
    outcome: 'An approved, effective obligation can be used to assign work in an approved applicability scope.',
    example: 'Suppose the same requirement applies to IRM and Retail Banking. On **Departments**, mark both **Applies**. On **People**, choose Meera as IRM’s Business owner and Rahul as Retail Banking’s Business owner. Each named Business owner accepts their assignment after Compliance review.',
    keywords: 'group multiple clauses primary supporting citations link earlier clause amends separate obligations department subdepartment check owner control owner responsibility business acceptance impact applicability accountability active',
    links: [
      {label: 'Obligations', path: 'obligations', permissions: ['obligations']},
      {label: 'Applicability', path: 'obligations?view=applicability', permissions: ['obligations', 'applicability']},
      {label: 'Accountability', path: 'obligations?view=accountability', permissions: ['obligations', 'accountability']},
      {label: 'Regulatory domain and department guide', path: 'help?topic=regulatory-domains', permissions: []},
      {label: 'Record which department activities are covered', path: 'help?topic=department-activity-scope', permissions: []},
    ],
  },
  {
    id: 'department-activity-scope', title: 'Record which department activities are covered', icon: 'target',
    summary: 'Describe the activity directly on the department assessment. For example, a rule may cover online account opening within Retail Banking.',
    audience: 'Regulatory Authors, Business Owners and Compliance reviewers',
    steps: [
      ['Add the department assessment', 'In **Add obligation** or **Edit Draft**, open **Departments** and select **Add department**. Choose the bank or legal entity and the department or sub-department.'],
      ['Choose the decision and give the reason', 'Under **Does this department need to follow the requirement?**, choose **Applies to some activities** when only part of the department’s work is covered. Under **Why have you made this decision?**, explain why the requirement covers that part of the department’s work.'],
      ['Describe the boundary', 'In **'+assessmentActivitiesLabel+'**, name the activities inside and outside the assessment. For example, **'+assessmentActivitiesExample+'**'],
      ['Review the scope before sending', 'Check **Departments** on **Check & send**. After approval, open **Where it applies** on the obligation to read the approved assessment. **Assign work** and the resulting work item show the assessment text under **Covered activities and limits** when it is recorded.'],
    ],
    outcome: 'The approved department wording stays with the obligation revision. Use **Create revision** when a change affects which activities the requirement covers.',
    example: 'If the rule requires **identity checks for online account opening**, choose **Retail Banking → Applies to some activities**. For the reason, enter “Retail Banking handles online applications and the rule covers identity verification for those applications.” Then state that online applications are included and branch applications are outside this assessment.',
    keywords: 'process mapping linked processes process limit scope applicable partially applicable included excluded activities online application',
    links: [
      {label: 'Obligations', path: 'obligations', permissions: ['obligations']},
      {label: 'Obligation setup steps', path: 'help?topic=obligations', permissions: []},
    ],
  },
  {
    id: 'assign-work', title: 'Assign work to departments', icon: 'checkSquare',
    summary: 'Choose who will do the work, the dates it covers and whether to include a reusable check.',
    audience: 'Staff who can assign work for an approved obligation',
    steps: [
      ['Open Assign work', 'Open an approved, active obligation and choose **Assign work** under **Work linked to this requirement**. You can also start from the **Compliance work tracker**. When more than one department is eligible, tick the departments in **Choose departments** and select **Continue**. Each selected department gets its own work item.'],
      ['Check each department’s people and dates', 'Check **Named owner**, **Independent Compliance reviewer** and **Escalate to**. **What needs to be done** and **Proof needed** come from the obligation. Confirm **Period starts**, **Period ends** and **Internal target date**. Monthly, Quarterly and Annual obligations suggest reporting dates you can edit. For **Ongoing**, enter the dates for this assignment.'],
      ['Include a reusable check when its saved steps are needed', 'For routine work, continue with the obligation’s instructions and proof. If the assignment needs a separate, repeatable procedure, open **Add a reusable check (optional)** when it is available and select the approved check. Its result will be reviewed as part of the work. A separate notice appears when the obligation requires formal testing or certification.'],
      ['Reuse common details across departments', 'On the tab you have filled in, choose **Copy to other departments**. Select the fields and destinations, choose **Preview copy**, then **Apply copy**. Open each destination tab to check its dates and choose its own people and checks.'],
      ['Review and send the assignments', 'Choose **Review assignments**. Check who will receive the work and which dates it covers. Follow any links to assignments that already exist for the same scope, period and work type. Choose **Assign and notify owner** for one new assignment or **Assign work to … departments** for several.'],
    ],
    outcome: 'Every new work item gets its own reference and owner notification. The owner opens it from **My tasks** when its reporting period starts.',
    example: 'Create direct work to verify customer identity and keep proof. For a separate monthly review of 10 completed verifications, attach a reusable check if the same sampling steps will be used each month. Record the exceptions and attach the sample sheet on that month’s work item.',
    keywords: 'assign work multiple departments direct work optional checks reusable copy assignment reporting period monthly quarterly annual ongoing internal target checks to perform',
    links: [
      {label: 'Compliance work tracker', path: 'actions', permissions: ['actions']},
      {label: 'Obligations', path: 'obligations', permissions: ['obligations']},
      {label: 'Checks and procedures', path: 'controls', permissions: ['controls']},
      {label: 'Work and proof steps', path: 'help?topic=work-evidence', permissions: []},
    ],
  },
  {
    id: 'work-evidence', title: 'Deliver work and submit evidence', icon: 'checkSquare',
    summary: 'Start an assignment, record what was done, add or request proof and send it for review.', audience: 'Named work owners, Evidence Owners and Compliance Reviewers',
    steps: [
      ['Work owner | Start and record the result', 'Open the assignment in **My tasks**. Check **Current stage**, **Waiting on** and **Next step**. Choose **Start work** when it is available. In **What was done?**, describe the result and any exceptions, then choose **Save progress** if you need to come back.'],
      ['Work owner | Add proof or ask for help', 'Use **Add proof** to upload a file or **Reuse existing proof** to select an eligible record. To ask someone to supply it, open **Providing proof → Request proof**, select an **Evidence Owner**, and choose **Send proof request**. You can keep recording your outcome while they gather the proof.'],
      ['Evidence Owner | Send the requested proof', 'Open **Provide proof** from **My tasks**. Read **Proof needed** and any **Request instructions**. Choose **Add proof**, then **Send proof to work owner**. The work owner checks the proof and sends the assignment to the reviewer.'],
      ['Work owner | Choose early or final review', 'Before the end of the period, use **Send for early review** when available to share proof for the work done so far. The tracker shows the **Reviewed through** date after the reviewer selects **Mark early review complete**. At period end, add any remaining proof and results. Follow the message under **Submit for independent review** to see what is still needed.'],
      ['Compliance Reviewer | Review and record a decision', 'Open the assignment from **My decisions** and follow **Next step**. Check the submitted outcome, proof and any required results. If early review took place, compare what changed. Choose **Complete this period** when ready, or **Return for correction** and tell the owner what to fix.'],
      ['Compliance Reviewer | Resolve work affected by a clause change', 'Once the replacement obligation is Active, check the effective date on the original assignment. For **Pre-cutover work**, confirm that the earlier period is still required and record why when completing it. If the period was waived, use **Request cancellation** and cite the waiver for the independent approver. Use **Record split review** when the period spans the change. Explain the requirements for each date range and choose whether to assign post-cutover work. An authorised assigner can then use **Assign post-cutover work**. The earlier proof stays with the original assignment.'],
      ['Work owner | Request a later internal target', 'Choose **Request deadline extension** on the assignment, enter a later internal target and select the independent final approver. Keep following the current target until the request is reviewed and approved. The reporting period and the approved regulatory deadline stay the same.'],
    ],
    outcome: 'Independent review closes that period’s work. The outcome, proof and review decision stay on the assignment. The obligation remains available for future periods.',
    example: 'Rahul completes the monthly credit file review. He selects **Request proof** and asks Priya for the review sheet. Priya uploads it and selects **Send proof to work owner**. Rahul checks the sheet and selects **Submit for independent review** once the remaining items are ready.',
    keywords: 'upload evidence document proof submit control result pending validation procedure frequency work item action deadline internal target extension cutover repeal supersession replacement period split waived cancellation',
    links: [
      {label: 'My tasks', path: 'tasks', permissions: ['tasks']},
      {label: 'Compliance work tracker', path: 'actions', permissions: ['actions']},
      {label: 'Checks and procedures', path: 'controls', permissions: ['controls']},
      {label: 'Evidence', path: 'evidence', permissions: ['evidence']},
      {label: 'Assignment setup steps', path: 'help?topic=assign-work', permissions: []},
      {label: periodSplitTitle, path: periodSplitHelpPath, permissions: []},
    ],
  },
  {
    id: 'review-period-split', title: periodSplitTitle, icon: 'calendar',
    summary: periodSplitMeaning, audience: 'Compliance reviewers and authorised work assigners',
    definitions: { heading: 'Example · January credit-file review', entries: [
      ['Original assignment', periodSplitScenario],
      ...periodSplitExample.map(([period, basis]): [string, string] => [period, basis]),
    ] },
    steps: [
      ['Open the split review', 'In **My decisions**, choose **Open period split** and then **Record split review**. Check the effective date and the two reporting ranges.'],
      ['Record the requirements for each range', 'In **Earlier period basis**, explain what Clause 1 still required and which original proof covers it. In **Post-cutover basis**, explain what Clause 1.1 requires from 16 January. For this example, select **Yes, assign post-cutover work** and save the review.'],
      ['Assign the later work', 'An authorised assigner uses **Assign post-cutover work** to create the **16–31 January** assignment under the replacement obligation with its revised checklist.'],
    ],
    outcome: 'The original **1–31 January** assignment retains its dates, proof and split decision. If the original is obsolete, Compliance can request cancellation with a reason for an independent approver to decide.',
    keywords: 'period split cutover effective date supersedes repeals before after amendment January IRM Clause 1.1 later reporting period',
    links: [
      {label: 'My decisions', path: 'approvals', permissions: ['approvals']},
      {label: 'Work and proof steps', path: 'help?topic=work-evidence', permissions: []},
    ],
  },
  {
    id: 'decisions', title: 'Review, approve, return or reject', icon: 'shield',
    summary: 'Find your decision, understand each choice and see where the record goes next.', audience: 'Named reviewers, approvers and owners',
    steps: [
      ['Open your assigned decision', 'Use My decisions. For a source edition, Open Compliance review or Open final approval takes you to its Workflow tab and Next step. Check the exact revision, evidence and previous decisions before acting.'],
      ['Review or approve', 'Record the Compliance review once the record meets the review requirements. Final Approve records a separate decision after the required reviews and owner responses. Each workflow shows the actions available at your stage.'],
      ['Return for correction', 'Use Return when the author or owner should make changes and resubmit. Write what needs to change and where. The corrected record goes through the required stages again.'],
      ['Reject the submission', 'Use Reject when the proposal should end. Record the reason. Check the record’s history for the outcome and follow the applicable workflow if a new submission is needed.'],
    ],
    outcome: 'The decision and reason are retained on the record. Open Approval Workflow Log to find decisions you are authorised to see.',
    example: 'If a required source page is missing, return the submission and name the missing page. The Author can attach it and resubmit.',
    keywords: 'approve review reject return rejection send back approver reviewer maker checker remarks comment reason missing decision',
    links: [{label: 'My decisions', path: 'approvals', permissions: ['approvals']}, {label: 'Approval Workflow Log', path: 'approval-workflow-log', permissions: ['approval-workflow-log']}],
  },
  {
    id: 'imports', title: 'Import records from Excel', icon: 'upload',
    summary: 'Download current templates, check the preview and correct rows before importing.', audience: 'Regulatory Author · Compliance Reviewer · Admin for organisation units',
    steps: [
      ['Download the latest template before each upload', 'Use Import existing regulatory records for source registers, Import obligations in Obligations, or Upload Excel in Organisation hierarchy. The upload dialog links to the latest template. Check its dropdown choices and reference values, then confirm you used it before uploading. Confirm again when you upload a corrected workbook.'],
      ['Generate an obligation workbook from clauses', 'In **Import obligations**, choose **Download blank Excel template** for manual entry or **Generate Excel from approved document** to start from an approved edition. Use **Full screen** to enlarge the chooser or **Open in new tab** to copy your edition and clause selections to a full page. Select one primary clause per obligation row and add supporting clauses as needed. Use **Show linked supporting clauses → Add as separate obligation** when a supporting clause has a requirement of its own. Review any overlaps before generating. Complete the highlighted fields and match the **Import reference** across **Obligations**, **Owners** and **Applicability**. Use **Upload obligations** to preview the citations. An independent Reviewer validates the import before the Author loads ready Drafts.'],
      ['Prepare linked records', 'For a source import, fill **Regulatory records** and **Clauses** and match their **Import reference**. To place a clause such as 14.2 under Chapter II, choose **Enter manually** in **Clause placement** (T), fill **Chapter** (B), **Source page reference** (H) and **Clause import reference** (K), then put **14.2** in **Source clause / para number** (N). Use **Parent clause reference** (M) to nest a row under a clause in that chapter. Supply the matching source files. For organisation units, use the parent unit’s code and verify each unit type.'],
      ['Check the preview', 'For a source import, choose **Upload and profile** to check which rows are ready to save. For a combined workbook, fix the flagged values in Excel and choose **Upload corrected workbook** in **Validation preview**. The corrected file opens as a new batch. Use **Refresh validation preview** to recheck the original upload after a change to the Draft or master data. In the organisation preview, check the parent and child positions before adding the units.'],
      ['Discard or replace a staged source import', 'The uploading Author can use **Discard upload** for an abandoned combined workbook, or **Discard selected groups** to remove only groups that are still unloaded. If the earlier upload should be replaced, choose **Replace this upload**, use the same **Import references** in the corrected workbook, and confirm after checking the replacement preview. Drafts already loaded remain in Regulatory Library.'],
      ['Save the ready records as Drafts', 'The uploading Regulatory Author chooses **Save as Draft**. In a combined source workbook, choose which complete groups to save and confirm **Save Drafts**. The saved records open in Regulatory Library for editing.'],
      ['Send each Draft for review when ready', 'Use **Send for review** on the saved row to open that Draft’s **Workflow** tab. Confirm the details and submit the edition from there for independent Compliance review and final approval. Use **Link notification** separately for an imported notification relationship when that action is available.'],
    ],
    outcome: 'The preview identifies records ready to import and rows that need correction. Open the target register to check what was created.',
    keywords: 'spreadsheet xlsx csv bulk upload import template dropdown parent hierarchy failed rows invalid duplicate',
    links: [
      {label: 'Import existing regulatory records', path: 'migration', permissions: ['migration']},
      {label: 'Obligations', path: 'obligations', permissions: ['obligations']},
      {label: 'Organisation hierarchy', path: 'masters?tab=organisation', permissions: ['masters']},
    ],
  },
  {
    id: 'reports-history', title: 'Track progress and find decisions', icon: 'chart',
    summary: 'Find the records behind dashboard counts and choose the right history view.', audience: 'Department leads · CCO · Other scoped users · Admin for full audit',
    steps: [
      ['Track work and evidence', 'Use **Operational dashboard** for Open work, Overdue work, Upcoming reporting periods and Work awaiting review. For example, open **Work awaiting review** to find assignments already submitted for review.'],
      ['Review a department’s obligations', 'Use **Department dashboard** to check applicability, work due in 30 days, owner validation, obligation review dates and check coverage. For example, filter by Credit Operations, then open **Work due in 30 days** to see its upcoming internal targets.'],
      ['Find exceptions and their next steps', 'Use **Exception reports** to find gaps, pending decisions and monitoring items. Select **Covered department needs one Business owner** to see which obligations need a named owner.'],
      ['Oversee the portfolio', 'Use **CCO dashboard** for portfolio and approval counts, escalated work, and breakdowns by department and regulatory domain. Select an overdue count in **Work by department** to see the assignments for that department.'],
      ['Open and export matching records', 'Hover over or focus the info icon for a measure’s definition. Check which date each measure uses. For example, the date range for Approved extensions applies to the approval date. Open the count and use **Export these records** to download the matching list.'],
      ['Find a workflow decision', 'Open **Approval Workflow Log** to search the decisions you can access. On a record, open its history to see who acted, when, why and which fields changed. Look for **View all … changes** on longer entries and **View earlier events in this request** to open the related decisions.'],
      ['Inspect system access history', 'Admins use Audit Log for full system activity. Open Details to inspect actor, timestamp and available request information such as client IP.'],
    ],
    outcome: 'You can identify the records behind a count and find who recorded an authorised decision and when.',
    keywords: 'audit log approval workflow log client IP monitoring search dashboard CCO report export due date overdue',
    links: [
      {label: 'Operational dashboard', path: 'team?audience=operational', permissions: ['team']},
      {label: 'Department dashboard', path: 'team?audience=department', permissions: ['team']},
      {label: 'Exception reports', path: 'obligations?tab=reports', permissions: ['obligations']},
      {label: 'CCO dashboard', path: 'team?audience=cco', permissions: ['team'], role: 'CCO'},
      {label: 'Approval Workflow Log', path: 'approval-workflow-log', permissions: ['approval-workflow-log']},
      {label: 'Audit Log', path: 'audit-trail', permissions: ['audit-trail'], role: 'ADMIN'},
    ],
  },
  {
    id: 'leave-cover', title: 'Arrange leave cover', icon: 'arrowRightLeft',
    summary: 'Set up temporary cover, complete the approvals and act on behalf of a colleague.', audience: 'Users with an eligible role and scope',
    steps: [
      ['Request cover', 'In Delegation, choose New delegation. Select the existing role and department, an eligible delegate and an inclusive date range of 1–90 calendar days.'],
      ['Complete independent decisions', 'The principal, delegate, reviewer and final approver must be four different people. The delegate waits for both decisions and the start date.'],
      ['Start or stop acting on behalf', 'The delegate signs in with their own account and selects Act on behalf. The banner shows both people. Use Stop leave cover to return to personal work. Revoke the cover with a reason if it should end early.'],
    ],
    outcome: 'Only eligible assignments are available during the approved period, and decisions retain both names.',
    keywords: 'acting delegation proxy alternate out of office temporary leave assignment',
    links: [{label: 'Delegation', path: 'delegations', permissions: ['delegations']}],
  },
  {
    id: 'administration', title: 'Manage access and portal settings', icon: 'settings',
    summary: 'Set up people, departments, domain ownership and integrations.', audience: 'Admin',
    steps: [
      ['Review a profile or assign access', 'Use Users & access to review pending employee details and manage accounts. Record Home organisation and assign each approved role with its global or organisation scope. Staff sign in again after profile approval or access changes.'],
      ['Maintain departments and reference data', 'Use **Organisation hierarchy** for departments and sub-departments. In **Master data → Regulatory domains**, use **Set owner** to choose the **Bank-approved owning department**. The regulatory domain and department guide explains who uses that setting.'],
      ['Configure integrations', 'Use **LDAP settings** or **Employee profile API** to test the respective connection. In **Email settings**, save the SMTP settings and select **Send test email**. In **Notification jobs**, select **Refresh**, then open **Details** to see what failed and what to check. **Sent** means the relay accepted the message. Check the test mailbox for arrival.'],
    ],
    outcome: 'Staff can use the approved parts of the portal, and configured domains can accept notifications for review.',
    keywords: 'admin role SSO LDAP TLS smtp jobs notification mail directory profile designation connected applications domain owner draft only',
    links: [
      {label: 'Users & access', path: 'users', permissions: ['users']}, {label: 'Master data', path: 'masters', permissions: ['masters']},
      {label: 'Employee profile API', path: 'employee-api', permissions: ['employee-api']}, {label: 'Email settings', path: 'email-settings', permissions: ['email-settings']},
      {label: 'Upload settings', path: 'upload-settings', permissions: ['upload-settings']},
      {label: 'Connected applications', path: 'applications', permissions: ['applications'], role: 'ADMIN'},
      {label: 'Regulatory domain and department guide', path: 'help?topic=regulatory-domains', permissions: []},
    ],
  },
];

export const roleHelp = [
  {
    code: 'AUTHOR', title: 'Regulatory Author', topic: 'regulatory-sources',
    duty: 'Prepare source editions, clauses, interpretations and obligation Drafts. Propose metadata or ownership changes and nominate independent decision makers.',
    limit: 'Edit authorised Drafts. A separate Reviewer and Final Approver act on your submissions.',
    example: 'Anjali opens **Obligations → Add obligation** to record a monthly review of customer identity checks. She selects the **Primary clause**, records Retail Banking as the accountable department and describes the proof needed. She selects **Send for review** to pass the Draft to Compliance.',
  },
  {
    code: 'REVIEWER', title: 'Compliance Reviewer', topic: 'decisions',
    duty: 'Use **My decisions** to inspect named submissions, including cited source, scope and evidence. Record Compliance review or return or reject when available.',
    limit: 'Review only eligible assignments. Another person gives final approval on the source or obligation you reviewed.',
    example: 'Farah opens Rahul’s monthly review in **My decisions**. She checks that the sample sheet covers the assigned reporting period and that the check result matches the proof. If the sheet leaves out exceptions, she returns the work with a reason so Rahul can correct it.',
  },
  {
    code: 'APPROVER', title: 'Final Approver', topic: 'decisions',
    duty: 'Use **My decisions** after the required review and responses. Approve, return or reject the assigned version or proposal.',
    limit: 'The Author, Reviewer and Final Approver are different people. The departments demonstrate implementation through their assigned work and proof.',
    example: 'Vivek opens the identity-check obligation in **My decisions** after Compliance review and Rahul’s owner acceptance. He checks which department is responsible, what it must do and what proof it must keep. He then selects **Approve obligation**.',
  },
  {
    code: 'BUSINESS_OWNER', title: 'Business Owner', topic: 'work-evidence',
    duty: 'Confirm the obligation responsibilities assigned to you. On your work items, record the outcome and add proof or use **Request proof**. You send the work for independent review.',
    limit: 'Your role scope determines the departments you can work in. Open **My tasks** to find your named assignments. Use **Request deadline extension** when you need a later internal target date.',
    example: 'Rahul accepts responsibility for Retail Banking’s monthly review. As this month’s **Named owner**, he selects **Start work**, records the result and uses **Request proof** to ask Priya for the completed sample sheet. Once the result and proof are ready, he selects **Submit for independent review**.',
  },
  {
    code: 'CONTROL_OWNER', title: 'Check Owner', topic: 'work-evidence',
    duty: 'Keep the reusable checks you own accurate and usable. In **Checks and procedures**, specify what to check, how often to check it, what counts as a pass and what proof to keep. Accept any separate obligation oversight assignment you are named on.',
    limit: 'Independent review applies to check changes and required results. Source decisions need a separate authorised role and assignment.',
    example: 'Meera owns the reusable check **“Review 10 completed customer identity verifications each month”** and keeps its instructions current. Rahul, the **Named owner** of this month’s work, follows those instructions and records the result. The **Independent Compliance reviewer** decides whether to accept the result and proof.',
  },
  {
    code: 'EVIDENCE_OWNER', title: 'Evidence Owner', topic: 'work-evidence',
    duty: 'Open your proof request from **My tasks**, upload the requested proof and select **Send proof to work owner**.',
    limit: 'The named work owner checks what you uploaded and submits the outcome and proof for independent review.',
    example: 'Priya opens **Provide proof** in **My tasks** after Rahul asks for the completed sample sheet. She uses **Add proof** to attach it, then selects **Send proof to work owner**. Rahul checks the sheet against the recorded outcome and submits the work for review.',
  },
  {
    code: 'CCO', title: 'CCO', topic: 'reports-history',
    duty: 'Use the **CCO dashboard** and decision history to monitor implementation, overdue work and escalations within scope.',
    limit: 'Decisions remain with the named Reviewer or Final Approver unless a separate eligible role and assignment apply.',
    example: 'Kavita opens the **CCO dashboard** and selects the **Overdue work** count for a department in **Work by department**. She opens the matching assignments to see who needs to act.',
  },
  {
    code: 'ZONE_VIEWER', title: 'Zone Viewer', topic: 'reports-history',
    duty: 'Read authorised sources and records for the assigned zone and its eligible descendants.',
    limit: 'Read-only scope covers the assigned area. Create, edit and workflow decisions require a separate eligible role.',
    example: 'Nikhil has Zone Viewer access for Pune Zone. Before a status meeting, he uses the **Compliance work tracker** to check the status and internal target dates of monthly reviews in Pune Zone and its authorised branches. He shares the work references with the people responsible for follow-up.',
  },
  {
    code: 'ADMIN', title: 'Admin', topic: 'administration',
    duty: 'Manage users and access, master data, organisation structure, domain setup and integrations. Review system activity in Audit Log.',
    limit: 'Source and business decisions require a separate eligible role and assignment. The portal protects your own access and the last active Admin.',
    example: 'Sana opens **Users & access** and adds the **Evidence Owner** role for Priya with Retail Banking as the **Organisation scope**. Once the access takes effect and Rahul names Priya on a proof request, Priya can open it in **My tasks**.',
  },
  {
    code: 'WORKFLOW_ADMIN', title: 'Workflow Administrator', topic: 'administration',
    duty: 'Inspect stuck work and route recovery in **Administration → Workflow Administration**. Bank-wide Workflow Administrators can publish approval templates for new submissions.',
    limit: 'Recovery follows the selected organisation and its active descendants. Workflow decisions require the current assignment or template role, access to the record, and independence.',
    example: 'Rahul goes on leave while the monthly review is in progress. Arjun opens **Workflow Administration**, searches for the work reference and uses **Reassign work owner** to hand it to an eligible colleague. The colleague continues with the same reference, internal target, progress and proof, then sends it for independent review.',
  },
];

export const helpQuestions = [
  {id: 'approval-template', title: 'How does an approval template route a submission?', answer: 'A bank-wide Workflow Administrator publishes templates in **Workflow Administration → Approval templates**. The portal records the template version when you submit and routes each decision to the required stage. Final approval goes to an eligible independent user in the **Approver** or **CCO** role queue. For example, a Critical obligation can require Compliance review, Business Owner acceptance and final approval by the CCO role.', keywords: 'template workflow routing cco role queue approver publish critical optional stage'},
  {id: 'missing-action', title: 'Why is Approve, Return or Reject missing?', answer: 'Open the record from My decisions and check Next step and the current stage. Verify that your account has the required role and scope, plus the named assignment if the task is assigned to a person. A later decision opens after earlier required decisions are recorded. You cannot act on your own submission.', keywords: 'missing button approve reject return 403 prohibited reviewer no access next action'},
  {id: 'draft-only', title: 'Why does a regulatory domain say Draft only?', answer: 'You can save the notification as a Draft. Ask an Admin to open **Master data → Regulatory domains → Set owner** and check **Bank-approved owning department** and **Allow submissions for Compliance review**. After the domain shows **Ready for review**, the notification can go through its own review and approval.', keywords: 'bank approved owning department domain not listed review regulatory owner department submit'},
  {id: 'lead-and-applicability', title: 'Why is Compliance on Owners and IRM on Where it applies?', answer: 'On the sample credit documentation obligation, Compliance Department looks after the regulatory requirement as **Lead regulatory department**. IRM is the **Accountable business department** that carries out the work. A team appears as covered in **Where it applies** when it has an approved applicability decision that covers the activity.', keywords: 'department mapping lead regulatory department same department regulatory owner accountable business department applicability accountability'},
  {id: 'start-work', title: 'Why is Start work unavailable?', answer: 'Look at **Current stage** and **Waiting on** in the assignment. **Upcoming** work opens once its reporting period starts. **Cancellation pending** pauses work while the approver decides. The named owner finds the assignment in **My tasks** when it is available to start.', keywords: 'start work disabled paused cancellation future period waiting next step'},
  {id: 'submit-work', title: 'Why is Submit for independent review disabled?', answer: 'Read the message under **Submit for independent review**. Check that you have started the work, entered **What was done?**, and added or received proof. Record any selected check results and confirm full-period coverage if prompted. If the reporting period is still open, use **Send for early review** when it is available.', keywords: 'submit work disabled empty proof missing evidence save progress early review end date'},
  {id: 'fix-assignment', title: 'How do I correct an assignment or change its owner?', answer: 'Use **Edit assignment** to correct details such as reporting dates before work starts or proof is attached. Use **Reassign work** to choose a new owner for eligible open or in-progress work and carry forward the progress and proof. For a replacement, use **Copy as new assignment**, then **Request cancellation** for the original. Work on the original pauses while the independent approver decides.', keywords: 'change owner reassign period wrong dates copy replace cancel cancellation pending leave handover'},
  {id: 'empty-queue', title: 'Why can I see a record but not find it in My tasks?', answer: 'A register shows the records available to your role and organisation scope. My tasks shows work assigned to you. Check the named owner and current stage, or open My decisions if you are assigned a review or approval.', keywords: 'missing assignment task no results search filter department'},
  {id: 'returned-record', title: 'What do I do when a record is returned?', answer: 'Open the returned assignment or Draft and read the reason in its workflow or history. Address the requested changes and resubmit when ready. Keep the original reference and use the existing record for the correction.', keywords: 'send back rework reopen correction returned proof'},
  {id: 'validation-error', title: 'What do 400, 403 or 422 errors mean?', answer: 'For 400 or 422, read the specific message and complete the missing field or prerequisite. For 403, check your role, department scope, assignment and independent decision rules. Ask an Admin to review access if the assignment looks correct.', keywords: 'HTTP status popup error forbidden invalid form unauthorized bad request'},
  {id: 'missing-record', title: 'What if a linked record cannot be opened?', answer: 'Check the full notification, obligation or work reference and clear any filters in the register. Ask the record owner or Admin to confirm that the record is still available and your account can see it.', keywords: '404 not found empty register hidden search record'},
  {id: 'employee-profile', title: 'Why is my employee profile waiting for review?', answer: 'A new or changed employee snapshot needs an independent Admin review. Check the status on your profile screen. If the lookup is unavailable, the portal can use approved details when the access checks allow it. Sign in again after approval when prompted.', keywords: 'LDAP login pending user access email designation department TLS employee API unavailable'},
  {id: 'due-date', title: 'Which date changes when I request a deadline extension?', answer: 'Use **Request deadline extension** on the work item to propose a new **Internal target date**. If approved, the new target appears on the work item and the original stays in its history. The regulatory deadline is recorded separately against the approved source.', keywords: 'date extension overdue notification family internal target regulatory deadline'},
];
