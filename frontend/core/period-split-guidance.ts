export const periodSplitTitle = 'Review a period split';
export const periodSplitHelpPath = 'help?topic=review-period-split';
export const periodSplitMeaning = 'A reporting period spans a clause change. The earlier clause applies before the effective date, and the replacement applies from that date onward.';
export const periodSplitScenario = 'IRM has one credit-file review assignment for 1–31 January. Clause 1.1 replaces Clause 1 on 16 January and introduces a revised checklist.';

export const periodSplitExample = [
  ['1–15 January · Clause 1', 'Use the earlier checklist and review the proof attached to the original assignment.'],
  ['16–31 January · Clause 1.1', 'Assign work for these dates using the revised checklist. The new period starts on the effective date itself.'],
] as const;

export const periodSplitInfo = [
  ['When it appears', periodSplitMeaning],
  ['Example', periodSplitScenario],
  ...periodSplitExample,
  ['Who acts next', 'Compliance records the basis for both date ranges. An authorised assigner creates the later assignment if required. The original retains its proof and decision.'],
] as const;
