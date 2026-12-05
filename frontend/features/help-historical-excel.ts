import type { HelpTopic } from './help-content.ts';

export const historicalExcelHelp: HelpTopic = {
  id: 'historical-excel-fields',
  title: 'Historical compliance Excel fields',
  icon: 'upload',
  summary: 'Record completed work for each covered department and provide the proof Compliance needs to verify it.',
  audience: 'Bank-wide Regulatory Author · Bank-wide Compliance Reviewer',
  fieldGroups: [
    {
      heading: 'Link the row to an obligation',
      entries: [
        ['Obligation code', 'Required in a standalone workbook. Copy the exact code from the approved obligation. A download for a selected obligation fills this in.'],
        ['Obligation version', 'Required in a standalone workbook. Enter the revision number that covered the reported period. For example, enter 1 for the approved revision v1.0.'],
        ['Import reference', 'Required in a generated workbook. Keep the prefilled reference so the historical row links to its obligation. When adding rows for the same obligation, copy its reference from the Obligations sheet.'],
        ['Legacy reference', 'Optional. Enter a unique ID from the old tracker, such as IRM-NFB-2026-11. If you leave it blank, the portal assigns a HIST- reference on upload. Keep the reference shown in the preview when correcting the row.'],
        ['Department', 'Identify the department or sub-department responsible for the period. Choose from the dropdown or paste its exact portal code. Earlier workbooks use the heading **Department code**. Confirm any suggested value against the approved coverage and period. Use separate rows for each department.'],
      ],
    },
    {
      heading: 'Record the reporting period and result',
      entries: [
        ['Period starts', 'Required. Enter the first day covered using an Excel date, DD/MM/YYYY or YYYY-MM-DD. For a one-day event, use the same date in both period fields.'],
        ['Period ends', 'Required. Enter the last day covered. It must be on or after the start date. A completed period must have ended.'],
        ['Historical outcome', 'Optional. Choose COMPLETED or leave it blank. The portal treats an entered row as completed and checks its outcome, completion date and proof.'],
        ['Original outcome', 'Required. State what was done. For example, enter “Reviewed the November reconciliation and logged the exceptions”.'],
        ['Original completion date', 'Required. Enter the actual completion date, on or after the period end and no later than today.'],
        ['Original sign-off reference', 'Optional. Enter the old approval or closure record reference if available. For example, use IRM-CLOSURE-2026-11.'],
      ],
    },
    {
      heading: 'Provide existing proof for completed work',
      entries: [
        ['Evidence vault code', 'Use this when existing Evidence Vault proof is accepted, still within its retention period and covers the exact department and reporting dates. Copy the actual code from the portal. A code looks like EVD-2026-000123. With this option, leave Approved proof URL and Proof SHA-256 blank.'],
        ['Approved proof URL', 'Use this with Proof SHA-256 when the original is in an authorised repository. Enter the direct HTTPS link the Compliance Reviewer can open, such as the link to the signed November reconciliation PDF. Leave Evidence vault code blank and keep credentials out of the URL.'],
        ['Proof SHA-256', 'Required with Approved proof URL. Enter the 64-character hexadecimal SHA-256 of the exact file at the link. Use the verified checksum from the repository or compute it from the original file. The portal computes the fingerprint when you attach a PDF to the historical row.'],
      ],
    },
  ],
  steps: [
    ['Use the standalone template for an approved obligation', 'Open **Obligations → Import obligations → Import historical compliance**. Choose **Download Excel template** for several approved revisions, or **Download for an approved obligation** to prefill its code and revision. When the selected revision covers one department, the starter row also fills **Department**. For multiple departments, pick the correct department on each row.'],
    ['Add earlier work to selected obligations', 'Open **Generate Excel from approved document** and select the clauses you want in Excel. Turn on **Include historical compliance**. Tick **Add earlier work** beside each selected clause with completed work and existing proof. The count shows how many of your selections will get historical rows.'],
    ['Select several at once when needed', 'For a large batch, open **Select several at once**. Use **Select all for history** for the whole selection, or **Select shown for history** for selected clauses visible under your current filters. If you already have a list of codes, open **Paste clause codes**, paste the list and choose **Add matching codes**. Check **Unmatched codes** for anything that needs attention.'],
    ['Confirm how many obligations need history', 'For example, select 1,000 primary clauses and mark the 700 with completed work and existing proof. The generator adds 700 historical starter rows. All 1,000 obligations go through the obligation import. Use **Assign work** for the 300 with work still due after approval. When you enter one covered department on **Applicability**, the generated **Historical compliance** starter row can suggest it. For several completed departments or periods, add a row for each department and period using the same **Import reference**. Each workbook supports up to 1,000 historical rows. If you need more rows, use separate workbooks and keep each new obligation with its linked rows.'],
    ['Upload and fix the workbook', 'Choose **Upload historical compliance** for the standalone workbook or **Upload obligations** for the generated workbook. For the standalone upload, enter the name of the original tracker in **Source system**, such as IRM November Compliance Tracker. Use the validation preview to check each row. Read **What to change** and locate the Excel cell or row in the finding. Keep the preview’s **Legacy reference** in your correction. Before Draft loading, correct an obligation group in the obligation import preview and keep its **Import reference**. Once the linked obligation is approved, use **Open historical compliance preview** and **Upload corrected workbook** to fix its historical row.'],
    ['Attach a PDF from your computer', 'For local PDF proof, leave **Evidence vault code**, **Approved proof URL** and **Proof SHA-256** blank in Excel. The Author who uploaded the workbook chooses **Upload historical proof** on the matching row in the historical preview. For a generated workbook, wait until the exact linked obligation revision is approved, then choose **Open historical compliance preview** in the obligation import. Check the obligation, department and period before selecting the PDF. The portal records its SHA-256 automatically. If Compliance returns the row for a proof correction, use **Replace historical proof** on the same row when available.'],
    ['Get Compliance verification', 'For a generated workbook, the obligation import goes through independent review and Draft loading. The new obligation follows its configured approval workflow. The historical row becomes available for a separate decision after its exact linked revision is approved. In both options, an independent Compliance Reviewer opens **View proof and decision** and checks the historical scope, outcome and proof. Choose **Verify selected rows** or **Return selected rows** with a reason. The reviewer must be different from the workbook uploader. Proof the reviewer uploaded to Evidence Vault also needs another reviewer. Verified PDF proof can be opened from the obligation’s **Historical compliance** tab.'],
    ['Assign remaining work', 'Use **Assign work** on the approved obligation for each department and period that still needs work. If an older workbook has an **OUTSTANDING** entry, remove that row from **Historical compliance** and keep its obligation and applicable departments. For recurring work, use **Assign work** for the next uncovered reporting period.'],
  ],
  example: 'IRM completed the 1–30 November 2026 reconciliation on 2 December 2026. Enter one historical row for IRM and use IRM-NFB-2026-11 if that was the tracker ID. If the signed file is on your computer, leave the Excel proof cells blank and attach it from the workbook preview. If Retail also completed the period, give Retail its own row and proof. If Retail’s reconciliation is still due, use **Assign work** for Retail and the November period.',
  outcome: 'Verified work counts as historical coverage for its department and period. Pending work and future uncovered periods follow **Assign work**.',
  keywords: 'historical compliance historical import excel fields legacy reference tracker completed outstanding existing evidence vault proof url pdf attach upload replace sha256 sha-256 department dropdown reporting period generated workbook migration 700 1000',
  links: [
    { label: 'Import historical compliance', path: 'obligations/imports?history=1', permissions: ['obligations'], bankWideRoles: ['AUTHOR', 'REVIEWER'] },
    { label: 'Obligation Excel fields', path: 'help?tab=excel&topic=obligation-excel-fields', permissions: [] },
    { label: 'Excel import overview', path: 'help?tab=excel&topic=imports', permissions: [] },
  ],
};
