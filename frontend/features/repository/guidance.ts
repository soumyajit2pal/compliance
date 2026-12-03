export const instrumentGuidance = {
  reference: [
    'Use the reference assigned by the regulator. The portal assigns a separate permanent instrument ID.',
    'If the circular header reads RBI/2026-27/12, enter RBI/2026-27/12.',
  ],
  effective: [
    'Enter the date the source says this edition takes effect. Approval and the effective date together determine when an edition is current in the library.',
    'For a circular issued on 10 January with effect from 1 February, enter 1 February here.',
  ],
  applicability: [
    'Use this optional field when the source expressly gives a separate date for the requirements to apply.',
    'If the source takes effect on 1 February but gives banks until 1 April before the rules apply to new accounts, record 1 April here.',
  ],
  domain: [
    'Choose the main subject of the instrument. The primary domain forms part of the permanent instrument ID. Record other covered subjects as additional domains.',
    'For a direction mainly about loan approval, choose Credit Facilities. Add a reporting domain if the direction covers it too.',
  ],
  materiality: [
    'Rate the impact of this source using the bank’s materiality criteria. Consider which operations change and the consequences of missing the change.',
    'Assess a change to eligibility checks across all loan channels as a broad operational impact.',
  ],
  confidentiality: [
    'Choose the classification required for the source. Access to restricted source content depends on the classification and the user’s permissions.',
    'For a supervisory letter marked confidential by the bank, choose the corresponding approved classification.',
  ],
  owner: [
    'Choose the department responsible for keeping the notification and its approved editions up to date.',
    'Select Compliance Department if it maintains this notification in the library.',
  ],
  contact: [
    'Name an optional point of contact for questions about the source. Scoped Regulatory Authors can still propose interpretations.',
    'Choose the Author who can explain how the wording was interpreted for the bank.',
  ],
  relationship: [
    'Cite the wording in the newer notification that supports the selected relationship. Include the paragraph number and identify the earlier provision.',
    'Paragraph 6 of the amendment changes the reporting deadline in paragraph 12 of the original circular.',
  ],
} as const;
