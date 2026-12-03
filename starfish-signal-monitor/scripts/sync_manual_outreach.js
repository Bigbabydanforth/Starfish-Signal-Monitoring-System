// scripts/sync_manual_outreach.js
//
// Usage:  node scripts/sync_manual_outreach.js            (DRY RUN: reads only, writes one local report)
//         node scripts/sync_manual_outreach.js --confirm   (writes to HubSpot)
//
// Env: MANUAL_SHEET_ID, MANUAL_SHEET_RANGE (e.g. "'as of 5.11'!A:H"), Google credentials
//      (see lib/sheetsClient.js), HUBSPOT_PRIVATE_APP_TOKEN.
//
// Safe to run again and again: it only ever moves contacts toward `skip` (see hubspot/manualOutreach.js).
// Exit code 1 if anything errored, the sheet could not be read, or the header row is wrong.

import 'dotenv/config';
import fs from 'fs';
import { readSheetValues } from '../lib/sheetsClient.js';
import { parseRows } from '../lib/sheetRows.js';
import * as api from '../hubspot/contactsApi.js';
import { runManualImport } from '../hubspot/manualOutreach.js';

const confirm = process.argv.includes('--confirm');
const sheetId = process.env.MANUAL_SHEET_ID;
const range   = process.env.MANUAL_SHEET_RANGE;

if (!sheetId || !range) {
  console.error('Set MANUAL_SHEET_ID and MANUAL_SHEET_RANGE in .env');
  process.exit(1);
}

let values;
try {
  values = await readSheetValues(sheetId, range);
} catch (err) {
  console.error('Failed to read sheet:', err.message);
  process.exit(1);
}

const parsed = parseRows(values, { requireOwner: false });
if (parsed.headerProblems.length) {
  console.error('Sheet problem:', parsed.headerProblems.join('; '));
  process.exit(1);
}
console.log(`Sheet: ${parsed.records.length} usable rows, ${parsed.rejected.length} rejected, ${parsed.duplicates.length} duplicate emails`);

const summary = await runManualImport(parsed.records, api, { dryRun: !confirm, log: () => {} });

const report = {
  ranAt:      new Date().toISOString(),
  mode:       confirm ? 'APPLY' : 'DRY RUN',
  summary,
  rejected:   parsed.rejected,
  duplicates: parsed.duplicates,
};
fs.writeFileSync('./scripts/manual_outreach_report.json', JSON.stringify(report, null, 2));

console.log(JSON.stringify({ ...summary, flags: summary.flags.length, errorList: undefined }, null, 2));
if (summary.flags.length) {
  console.log(`Needs a human (see scripts/manual_outreach_report.json): ${summary.flags.length} contact(s)`);
  for (const f of summary.flags) console.log(`  row ${f.row} ${f.email}: ${f.flag}`);
}
if (!confirm) console.log('\nDRY RUN: nothing was written. Re-run with --confirm to apply.');

process.exit(summary.errors > 0 ? 1 : 0);
