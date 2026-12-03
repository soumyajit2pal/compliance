/** Plain-language preparation questions; indices also resolve existing edit-section links. */
export const obligationSetupSteps = [
  {label:'Rule',title:'Which rule is this based on?',hint:'Choose an approved document and clause. You can save a Draft while the bank interpretation is pending.'},
  {label:'Requirement',title:'What must your team do?',hint:'Describe one clear task and choose its category. You can review details carried forward from the selected clause.'},
  {label:'Departments',title:'Which departments does this apply to?',hint:'Record a proposed decision for each department. Explain partial applicability and proposed exclusions.'},
  {label:'People',title:'Who will take responsibility?',hint:'Name a Business owner for each covered department and assign other roles as needed.'},
  {label:'Evidence & dates',title:'What records and dates are needed?',hint:'Describe the evidence, when the task is carried out and the dates for this obligation.'},
  {label:'Check & send',title:'Ready to send for review?',hint:'Check the summary, record the consequence and confirm criticality. Choose an independent Compliance reviewer and final approver.'},
];

export const obligationGroupingGuide: { heading: string; entries: [string, string][] } = {
  heading: 'One obligation per requirement you can track and prove',
  entries: [
    ['Add supporting clauses', 'Choose the clause that states the main duty in Primary clause. Under Supporting clauses (optional), choose Browse supporting clauses to see clauses from the selected approved document. Read the wording, check the clauses that support the same duty and choose Apply selection.'],
    ['Use Link earlier clause', 'In Clauses / Para, this action links the newer clause to an earlier approved clause in the same notification family. Use it when the newer clause amends, replaces, cites, depends on or repeals the earlier clause.'],
    ['Create separate obligations', 'Use one obligation when departments carry out the same requirement. Separate duties that have materially different actions, deadlines, evidence or compliance decisions.'],
    ['Reporting example', 'Create one obligation to prepare, validate and file a monthly report. Use the filing clause as the primary clause and link the clauses on report contents and checks. Track a separate annual Board review as its own obligation.'],
    ['If a later circular changes the deadline', 'Open the newer clause and choose Link earlier clause. Select the original filing clause, choose Amends, and submit for review and approval. Once the new source is approved, revise the obligation to cite it and reflect the new deadline.'],
  ],
};

export const setupSectionSteps = {source:0,requirement:1,applicability:2,processes:2,owners:3,evidence:4,history:5,review:5};
export const assessmentChoices = [
  {id:'APPLICABLE',name:'Applies'},
  {id:'PARTIALLY_APPLICABLE',name:'Applies to some activities'},
  {id:'NOT_APPLICABLE',name:'Does not apply — exclusion proposed'},
];
export const assessmentLabel=value=>assessmentChoices.find(row=>row.id===value)?.name || 'Not assessed';
export const assessmentActivitiesLabel = 'Which activities are included, and which are excluded?';
export const assessmentActivitiesExample = 'Online account applications are included. Applications submitted at a branch are excluded from this assessment.';
