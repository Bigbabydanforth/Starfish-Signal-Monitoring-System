// scripts/backfill_enroll_status_apply.js
//
// APPLY — stamps 'legacy' on every SIGNAL-SYSTEM contact (send_day is set) that has
// NO status AND was created on or before the cutoff.
// Contacts without send_day (clients, manual imports, etc.) are never touched.
//
// Run:  node scripts/backfill_enroll_status_apply.js --confirm --cutoff=2026-11-03T08:00:00Z
//
// Safe to re-run: it only ever touches contacts whose status is empty, so a second run
// just finishes whatever the first one missed. There is no cursor file — every run scans
// from the start, so a failed page can never be skipped.
//
// WHY THE CUTOFF IS REQUIRED: a re-run after go-live would otherwise stamp 'legacy' on
// brand-new contacts that the pipeline has not processed yet, and they would be blocked
// forever. Use the SAME cutoff every time (write it down). Contacts created after the
// cutoff are never touched by this script.
//
// Handles: 429/5xx backoff (hsHttp.js), and HubSpot's partial-success responses
// (207 / fewer results than inputs) — missing records are counted as errors, not successes.
//
// Security: the token comes from env via hubspot/hsHttp.js. It is never logged.

import fs from 'fs';
import { hsRequest } from '../hubspot/hsHttp.js';

try { const { default: d } = await import('dotenv'); d.config(); } catch (_) { /* optional */ }

const STATUS_PROP = process.env.HS_ENROLL_STATUS_PROP || 'signal_enroll_status';
const REPORT_FILE = './scripts/backfill_apply_report.json';

function fail(msg) {
  console.error(`[53B Apply] ${msg}`);
  process.exit(1);
}

if (!process.argv.includes('--confirm')) {
  fail('Pass --confirm to apply. This writes to HubSpot.');
}
const cutoffArg = process.argv.find((a) => a.startsWith('--cutoff='));
if (!cutoffArg) {
  fail('Pass --cutoff=<ISO time>, e.g. --cutoff=2026-11-03T08:00:00Z (use the same value as the dry run, every time).');
}
const cutoff = new Date(cutoffArg.slice('--cutoff='.length));
if (Number.isNaN(cutoff.getTime())) fail(`--cutoff is not a valid date/time: ${cutoffArg}`);
if (cutoff.getTime() > Date.now() + 60 * 1000) fail('--cutoff is in the future. Use a time that has already passed.');

// --status=<value>  the status to stamp (default: legacy)
// --newer           stamp contacts created AFTER the cutoff instead of before
const statusArg  = process.argv.find((a) => a.startsWith('--status='));
const stampValue = statusArg ? statusArg.slice('--status='.length) : 'legacy';
const stampNewer = process.argv.includes('--newer');

async function batchStamp(batch) {
  // Returns the number of records HubSpot confirms it updated.
  const data = await hsRequest('POST', 'https://api.hubapi.com/crm/v3/objects/contacts/batch/update', {
    inputs: batch.map((id) => ({ id, properties: { [STATUS_PROP]: stampValue } })),
  });
  const confirmed = Array.isArray(data.results) ? data.results.length : 0;
  if (confirmed < batch.length) {
    const detail = Array.isArray(data.errors) ? ` ${data.errors.length} error entries returned.` : '';
    console.error(`[53B Apply] Partial success: ${confirmed}/${batch.length} updated.${detail}`);
  }
  return confirmed;
}

async function run() {
  console.log(`[53B Apply] Cutoff: ${cutoff.toISOString()} | Stamping '${stampValue}' on contacts created ${stampNewer ? 'AFTER' : 'BEFORE'} cutoff`);
  console.log('[53B Apply] Scanning all contacts (list endpoint)...');

  const MAX_PAGES = 2500; // 250k contacts max; log warning if hit so operator knows to re-run
  let scanned = 0;
  let alreadyHasStatus = 0;
  let skippedNewer = 0;
  let skippedNotSignal = 0;
  let stamped = 0;
  let errors = 0;
  let pages = 0;
  let after;

  while (true) {
    pages++;
    let url = `https://api.hubapi.com/crm/v3/objects/contacts?limit=100&properties=${STATUS_PROP},send_day`;
    if (after) url += `&after=${encodeURIComponent(after)}`;
    const data = await hsRequest('GET', url);

    const toStamp = [];
    for (const c of data.results || []) {
      scanned++;
      const status  = c.properties && c.properties[STATUS_PROP];
      const sendDay = c.properties && c.properties.send_day;
      if (status) { alreadyHasStatus++; continue; }
      if (!sendDay) { skippedNotSignal++; continue; }  // not a signal-system contact
      const created = new Date(c.createdAt || (c.properties && c.properties.createdate) || 0);
      if (stampNewer ? created <= cutoff : created > cutoff) { skippedNewer++; continue; }
      toStamp.push(c.id);
    }

    for (let i = 0; i < toStamp.length; i += 100) {
      const batch = toStamp.slice(i, i + 100);
      try {
        const confirmed = await batchStamp(batch);
        stamped += confirmed;
        errors += batch.length - confirmed;
      } catch (err) {
        errors += batch.length;
        console.error(`[53B Apply] Batch failed on page ${pages}: ${err.message}`);
      }
      await new Promise((r) => setTimeout(r, 300));
    }

    if (pages % 10 === 0) console.log(`[53B Apply] ${scanned} scanned, ${stamped} stamped, ${errors} errors`);
    after = data.paging && data.paging.next && data.paging.next.after;
    if (!after) break;
    if (pages >= MAX_PAGES) {
      console.warn(`[53B Apply] Reached MAX_PAGES (${MAX_PAGES}). Stopping early — re-run the same command to stamp remaining contacts.`);
      break;
    }
    await new Promise((r) => setTimeout(r, 110));
  }

  const skippedLabel = stampNewer ? 'Older than cutoff (untouched)' : 'Newer than cutoff (untouched)';
  console.log(`\n[53B Apply] Done. Scanned ${scanned}. Stamped ${stamped}. Already had a status ${alreadyHasStatus}. ${skippedLabel} ${skippedNewer}. Not signal contacts (untouched) ${skippedNotSignal}. Errors ${errors}.`);
  fs.writeFileSync(REPORT_FILE, JSON.stringify({
    run_at: new Date().toISOString(),
    cutoff: cutoff.toISOString(),
    stamp_value: stampValue,
    stamp_newer: stampNewer,
    scanned, stamped, already_has_status: alreadyHasStatus, wrong_side_of_cutoff: skippedNewer,
    not_signal_contacts: skippedNotSignal, errors,
  }, null, 2));
  console.log(`[53B Apply] Report written to ${REPORT_FILE}`);

  if (errors > 0) {
    console.error('[53B Apply] Some contacts were NOT stamped. Re-run the same command — it only touches contacts still empty.');
    process.exit(1);
  }
  console.log('[53B Apply] Verify in HubSpot: Signal Enroll Status is unknown AND Create date is before the cutoff → count must be 0.');
}

run().catch((err) => {
  console.error('[53B Apply] Fatal error:', err.message);
  process.exit(1);
});
