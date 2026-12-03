// scripts/backfill_enroll_status_dry_run.js
//
// DRY RUN — scans signal-system contacts and reports what backfill_enroll_status_apply.js
// WOULD stamp, without writing anything to HubSpot.
//
// Only contacts with send_day set are stamped — those are the contacts pushed through the
// signal pipeline. Contacts from other sources (clients, manual imports, etc.) are skipped.
//
// Run:  node scripts/backfill_enroll_status_dry_run.js --cutoff=<ISO time>
//
// Use the SAME cutoff you will pass to the apply script. Contacts created after the cutoff
// are never touched by either script.
//
// Outputs a summary table and writes scripts/backfill_dryrun_report.json.

import fs from 'fs';
import { hsRequest } from '../hubspot/hsHttp.js';

try { const { default: d } = await import('dotenv'); d.config(); } catch (_) { /* optional */ }

const STATUS_PROP = process.env.HS_ENROLL_STATUS_PROP || 'signal_enroll_status';
const REPORT_FILE = './scripts/backfill_dryrun_report.json';

function fail(msg) {
  console.error(`[53B Dry Run] ${msg}`);
  process.exit(1);
}

const cutoffArg = process.argv.find((a) => a.startsWith('--cutoff='));
if (!cutoffArg) {
  fail('Pass --cutoff=<ISO time>, e.g. --cutoff=2026-11-03T08:00:00Z');
}
const cutoff = new Date(cutoffArg.slice('--cutoff='.length));
if (Number.isNaN(cutoff.getTime())) fail(`--cutoff is not a valid date/time: ${cutoffArg}`);
if (cutoff.getTime() > Date.now() + 60 * 1000) fail('--cutoff is in the future. Use a time that has already passed.');

const statusArg  = process.argv.find((a) => a.startsWith('--status='));
const stampValue = statusArg ? statusArg.slice('--status='.length) : 'legacy';
const stampNewer = process.argv.includes('--newer');

async function run() {
  console.log(`[53B Dry Run] Cutoff: ${cutoff.toISOString()} | Would stamp '${stampValue}' on contacts created ${stampNewer ? 'AFTER' : 'BEFORE'} cutoff`);
  console.log('[53B Dry Run] Scanning all contacts (no writes)...');

  const MAX_PAGES = 2500; // 250k contacts max; log warning if hit so operator knows to re-run
  let scanned = 0;
  let wouldStamp = 0;
  let alreadyHasStatus = 0;
  let skippedNewer = 0;
  let skippedNotSignal = 0;
  let pages = 0;
  let after;

  // Collect a sample of IDs that would be stamped (first 20, for verification)
  const sample = [];

  while (true) {
    pages++;
    let url = `https://api.hubapi.com/crm/v3/objects/contacts?limit=100&properties=${STATUS_PROP},send_day`;
    if (after) url += `&after=${encodeURIComponent(after)}`;
    const data = await hsRequest('GET', url);

    for (const c of data.results || []) {
      scanned++;
      const status  = c.properties && c.properties[STATUS_PROP];
      const sendDay = c.properties && c.properties.send_day;
      if (status) { alreadyHasStatus++; continue; }
      if (!sendDay) { skippedNotSignal++; continue; }  // not a signal-system contact
      const created = new Date(c.createdAt || (c.properties && c.properties.createdate) || 0);
      if (stampNewer ? created <= cutoff : created > cutoff) { skippedNewer++; continue; }
      wouldStamp++;
      if (sample.length < 20) sample.push({ id: c.id, createdAt: c.createdAt });
    }

    if (pages % 10 === 0) console.log(`[53B Dry Run] ${scanned} scanned, ${wouldStamp} would be stamped (${skippedNotSignal} non-signal skipped)`);
    after = data.paging && data.paging.next && data.paging.next.after;
    if (!after) break;
    if (pages >= MAX_PAGES) {
      console.warn(`[53B Dry Run] Reached MAX_PAGES (${MAX_PAGES}). Stopping early — re-run to continue from where this left off.`);
      break;
    }
    await new Promise((r) => setTimeout(r, 110));
  }

  console.log(`\n[53B Dry Run] Done.`);
  console.log(`  Scanned              : ${scanned}`);
  console.log(`  Would stamp '${stampValue}' : ${wouldStamp}`);
  console.log(`  Already has status   : ${alreadyHasStatus}`);
  console.log(`  Newer than cutoff    : ${skippedNewer}`);
  console.log(`  Not signal contacts  : ${skippedNotSignal} (no send_day — left untouched)`);

  if (sample.length > 0) {
    console.log(`\n  Sample of contacts that WOULD be stamped (first ${sample.length}):`);
    for (const s of sample) console.log(`    id=${s.id}  createdAt=${s.createdAt}`);
  }

  const report = {
    run_at: new Date().toISOString(),
    cutoff: cutoff.toISOString(),
    scanned,
    would_stamp: wouldStamp,
    already_has_status: alreadyHasStatus,
    newer_than_cutoff: skippedNewer,
    not_signal_contacts: skippedNotSignal,
    sample,
  };
  fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2));
  console.log(`\n[53B Dry Run] Report written to ${REPORT_FILE}`);
  console.log('[53B Dry Run] If the numbers look right, run the apply script with --confirm to write.');
}

run().catch((err) => {
  console.error('[53B Dry Run] Fatal error:', err.message);
  process.exit(1);
});
