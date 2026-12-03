export const clauseRelationshipTypes = [
  {
    id: 'AMENDS', name: 'Amends',
    definition: 'The newer clause changes part of the earlier clause.',
    example: 'Paragraph 4 changes paragraph 12’s reporting deadline from 15 to 30 days.',
    basis: {
      instruction: 'Cite both paragraphs. State what changes, the old and new requirements, and the effective date stated in the newer source.',
      example: 'Paragraph 4 of Illustrative Amendment A changes the deadline in paragraph 12 of the Quarterly Returns Direction from 15 to 30 days after quarter-end, effective 1 January 2027.',
    },
  },
  {
    id: 'SUPERSEDES', name: 'Supersedes',
    definition: 'The newer clause replaces the earlier clause.',
    example: 'Paragraph 7 replaces the whole reporting process in paragraph 12 with a new process.',
    basis: {
      instruction: 'Cite both paragraphs. Identify the earlier provision replaced in full, summarize its replacement, and give the effective date stated in the newer source.',
      example: 'Paragraph 7 of Illustrative Amendment B replaces the entire reporting procedure in paragraph 12 of the Returns Direction. It requires quarterly portal submissions in place of monthly email returns, effective 1 January 2027.',
    },
  },
  {
    id: 'REFERS_TO', name: 'Refers to',
    definition: 'The newer clause cites the earlier clause.',
    example: 'Paragraph 6 uses the definition of customer in paragraph 2.',
    basis: {
      instruction: 'Cite both paragraphs and explain which definition, rule or instruction the newer clause uses.',
      example: 'Paragraph 6 of the Illustrative Account Opening Amendment uses the definition of customer in paragraph 2 of the Account Opening Direction to identify whose identity must be verified.',
    },
  },
  {
    id: 'DEPENDS_ON', name: 'Depends on',
    definition: 'Applying the newer clause requires meeting a condition in the earlier clause.',
    example: 'Paragraph 9 requires the verification checks in paragraph 3 before opening an account.',
    basis: {
      instruction: 'Cite both paragraphs and state the condition in the earlier clause that must be met for the newer clause to apply.',
      example: 'Paragraph 9 of the Illustrative Account Opening Amendment requires the identity checks in paragraph 3 of the Account Opening Direction to be completed before the bank opens an account.',
    },
  },
  {
    id: 'REPEALS', name: 'Repeals',
    definition: 'The newer clause removes the earlier provision.',
    example: 'Paragraph 5 ends the monthly return requirement in paragraph 12.',
    basis: {
      instruction: 'Cite the newer paragraph that expressly removes the earlier provision. Name the provision removed and give the effective date stated in the newer source.',
      example: 'Paragraph 5 of Illustrative Amendment C removes the monthly return requirement in paragraph 12 of the Returns Direction with effect from 1 January 2027.',
    },
  },
];
