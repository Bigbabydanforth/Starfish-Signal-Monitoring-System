// scripts/sync_ooo.js  (v2)
//
// Usage:  node scripts/sync_ooo.js            (DRY RUN: reads only)
//         node scripts/sync_ooo.js --confirm   (sets signal_enroll_status = ready on contacts that are due;
//                                               the existing gated workflow then enrolls them)
//
// Env: OOO_SHEET_ID, OOO_SHEET_RANGE, Google credentials (lib/sheetsClient.js), HUBSPOT_TOKEN,
//      OOO_SKIP_LAST (10)         newest N sheet rows are ignored (bottom of the sheet)
//      OOO_BUFFER_DAYS (1)        days after the Return Date before a contact is due
//      OOO_MAX_REENROLL (1)       follow-ups per contact. 2 means a second round can start right after the first ends
//      OOO_DAILY_MAX (50)         cap per run
//      OOO_NO_DATE_MODE (skip)    skip | first_seen (then OOO_NO_DATE_WAIT_DAYS, default 14)
//      HS_IN_SEQUENCE_PROP        contact property meaning "currently in a sequence" [VERIFY name]
//      HS_AB_GROUP_PROP           contact property holding Claude / Starfish [VERIFY name]
// Also obeys HS_GATE_MODE (needs "on" to write), HS_ENROLL_PAUSE and the circuit breaker.
// Safe to run more often than every two weeks: a contact is released at most once per follow-up.

import 'dotenv/config';
import fs from 'fs';
import { readSheetValues } from '../lib/sheetsClient.js';
import { parseRows } from '../lib/sheetRows.js';
import { withReturnDates, dropNewest } from '../lib/oooDates.js';
import * as api from '../hubspot/contactsApi.js';
import { runOoo, emailPropNames } from '../hubspot/oooReenroll.js';
import { generateMissingEmails } from '../hubspot/generateClaudeEmails.js';
import * as gate from '../hubspot/enrollmentGate.js';

const num = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : d; };

(async () => {
  const confirm = process.argv.includes('--confirm');
  const id = process.env.OOO_SHEET_ID;
  const range = process.env.OOO_SHEET_RANGE;
  if (!id || !range) { console.error('Set OOO_SHEET_ID and OOO_SHEET_RANGE'); process.exit(1); }
  const noDateMode = String(process.env.OOO_NO_DATE_MODE || 'skip').toLowerCase() === 'first_seen' ? 'first_seen' : 'skip';

  const parsed = parseRows(await readSheetValues(id, range));
  if (parsed.headerProblems.length) { console.error('Sheet problem:', parsed.headerProblems.join('; ')); process.exit(1); }
  const dated = withReturnDates(parsed.records);
  const { kept, dropped } = dropNewest(dated, num(process.env.OOO_SKIP_LAST, 10));

  // Every property the script uses must exist, otherwise HubSpot would silently ignore or reject writes.
  const needed = ['signal_enroll_status', 'send_day', 'ooo_reenroll_count', api.IN_SEQUENCE_PROP, api.AB_GROUP_PROP, ...emailPropNames()];
  if (noDateMode === 'first_seen') needed.push('ooo_added_date');
  const missing = [];
  for (const name of needed) if (!(await api.propertyExists(name))) missing.push(name);
  if (missing.length) { console.error(`These HubSpot contact properties do not exist: ${missing.join(', ')}. Create them, or fix the name (HS_IN_SEQUENCE_PROP / HS_AB_GROUP_PROP). Nothing was written.`); process.exit(1); }

  const mode = gate.getMode();
  const paused = gate.isEnrollmentPaused();
  let breakerBlocked = false;
  if (confirm && mode === 'on' && !paused) {
    if (!(await gate.runStartupCheck())) { console.error('Gate startup check failed. Nothing was written.'); process.exit(1); }
    breakerBlocked = (await gate.checkCircuitBreaker()).blocked;
  }

  const summary = await runOoo(kept, api, {
    dryRun: !confirm, mode, paused, breakerBlocked,
    bufferDays: num(process.env.OOO_BUFFER_DAYS, 1),
    maxFollowups: num(process.env.OOO_MAX_REENROLL, 1),
    dailyMax: num(process.env.OOO_DAILY_MAX, 50),
    noDateMode, noDateWaitDays: num(process.env.OOO_NO_DATE_WAIT_DAYS, 14),
    inSequenceProp: api.IN_SEQUENCE_PROP, abGroupProp: api.AB_GROUP_PROP,
    generateMissingEmails,
  });
  summary.skipped_newest = dropped.length;
  fs.writeFileSync('scripts/ooo_report.json', JSON.stringify({ ranAt: new Date().toISOString(), summary, skippedNewestRows: dropped.map((r) => r.rowNumber), rejected: parsed.rejected, duplicates: parsed.duplicates }, null, 2));
  console.log(JSON.stringify({ ...summary, notes: summary.notes.length, errorList: undefined }, null, 2));
  summary.notes.slice(0, 20).forEach((n) => console.log(' -', n));
  process.exit(summary.errors > 0 ? 1 : 0);
})().catch((e) => { console.error('Failed:', e.message); process.exit(1); });
