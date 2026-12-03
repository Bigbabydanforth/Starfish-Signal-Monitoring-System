
import 'dotenv/config';
import fs   from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import cron from 'node-cron';
import express from 'express';

import fetchSignals from './workflow_1_fetch_signals.js';
import { saveCursor } from './utils/audiencelab_client.js';
import filterSignals from './workflow_2_filter_signals.js';
import deduplicateSignals from './workflow_3_deduplicate.js';
import verifyPDLSignals from './workflow_3b_verify_pdl.js';
import saveToAirtable from './workflow_4_save_to_airtable.js';
import syncToSheets from './workflow_4b_sync_sheets.js';
import sendEmail from './workflow_5_send_email.js';
import sendTelegramMonitoring from './workflow_6_telegram_monitoring.js';
import { closeBrowser } from './utils/puppeteer_email_finder.js';
import { resetAllBreakers } from './utils/circuit_breaker.js';
import { validateRoutingTable } from '../hubspot/sequenceRouting.js';
import { pushPendingSignals }   from '../hubspot/pushPendingSignals.js';
import { processEnrollmentQueue } from '../hubspot/enrollmentQueue.js';
import { readSheetValues }      from '../lib/sheetsClient.js';
import { parseRows }            from '../lib/sheetRows.js';
import * as contactsApi         from '../hubspot/contactsApi.js';
import { runManualImport }      from '../hubspot/manualOutreach.js';
import { runOoo }               from '../hubspot/oooReenroll.js';
import { generateMissingEmails } from '../hubspot/generateClaudeEmails.js';
import { withReturnDates, dropNewest } from '../lib/oooDates.js';
import { getMode, isEnrollmentPaused, checkCircuitBreaker, runStartupCheck } from '../hubspot/enrollmentGate.js';

// --- Full-run Log File ---
// Mirrors every console.log/warn/error to .tmp/run_log_YYYYMMDD_HHMMSS.txt
// so the complete output is preserved even after the terminal scrolls.
// The file is created once at startup and closed on process exit.
{
  const logDir  = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.tmp');
  if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });

  const stamp   = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19); // 2026-06-13T05-00-00
  const logPath = path.join(logDir, `run_log_${stamp}.txt`);
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });

  const _write = (level, args) => {
    const line = `[${level}] ${args.map(a => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ')}\n`;
    logStream.write(line);
  };

  const _origLog   = console.log.bind(console);
  const _origWarn  = console.warn.bind(console);
  const _origError = console.error.bind(console);

  console.log   = (...args) => { _origLog(...args);   _write('LOG',   args); };
  console.warn  = (...args) => { _origWarn(...args);  _write('WARN',  args); };
  console.error = (...args) => { _origError(...args); _write('ERROR', args); };

  process.on('exit', () => logStream.end());

  console.log(`[Log] Full output → ${logPath}`);
}

// --- Startup Environment Validation ---
// Fail fast at boot rather than silently mid-pipeline.

const REQUIRED_ENV_VARS = [
  'AIRTABLE_API_KEY',
  'AIRTABLE_BASE_ID',
  'AIRTABLE_TABLE_NAME',
  'SMTP_USER',
  'SMTP_PASS',
];

const OPTIONAL_WARN_VARS = [
  'APOLLO_API_KEY',
  'PDL_API_KEY',
  'PREDICTLEADS_API_KEY',
  'MEDIASTACK_API_KEY',
  'NEWSAPI_API_KEY',
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_CHAT_ID',
  'GOOGLE_SHEET_ID',
  'AUDIENCELAB_API_KEY',
  'AUDIENCELAB_SEGMENT_PIXEL',
  'AUDIENCELAB_SEGMENT_LEADS',
];

const missingRequired = REQUIRED_ENV_VARS.filter(k => !process.env[k]);
if (missingRequired.length > 0) {
  console.error(`[Startup] FATAL — Missing required environment variables:\n  ${missingRequired.join('\n  ')}`);
  console.error('[Startup] Pipeline cannot run without these. Check your .env file.');
  process.exit(1);
}

const missingOptional = OPTIONAL_WARN_VARS.filter(k => !process.env[k]);
if (missingOptional.length > 0) {
  console.warn(`[Startup] WARNING — Optional env vars not set (some signal sources will be skipped):\n  ${missingOptional.join('\n  ')}`);
}

// Validate HubSpot sequence routing table — logs warnings for missing IDs, does not throw.
validateRoutingTable();

// Log current soft-launch throttle state so Railway logs make it immediately visible.
// Caps must match enrollmentQueue.js: Week 1 = 50, Week 2 = 300, Week 3+ = 900.
{
  const LAUNCH_DATE_ENV = process.env.LAUNCH_DATE ? new Date(process.env.LAUNCH_DATE) : null;
  if (LAUNCH_DATE_ENV && !isNaN(LAUNCH_DATE_ENV.getTime())) {
    const daysSinceLaunch = Math.floor((new Date() - LAUNCH_DATE_ENV) / (1000 * 60 * 60 * 24));
    let cap;
    if (daysSinceLaunch < 7)       cap = 50;   // Week 1 pilot
    else if (daysSinceLaunch < 14) cap = 300;  // Week 2 ramp
    else                           cap = 900;  // Full production
    console.log(`[Startup] Launch day ${daysSinceLaunch} — enrollment cap: ${cap}/run (${
      daysSinceLaunch < 7 ? 'pilot' : daysSinceLaunch < 14 ? 'ramp' : 'production'
    })`);
  } else {
    console.log(`[Startup] LAUNCH_DATE not set — enrollment cap: 900/run (full production)`);
  }
}

const TMP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.tmp');

// Delete .tmp files older than 7 days — runs once per daily pipeline execution.
// Prevents indefinite accumulation of raw JSON + log files on disk.
function cleanupTmpFiles() {
  const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
  try {
    if (!fs.existsSync(TMP_DIR)) return;
    const files = fs.readdirSync(TMP_DIR);
    let deleted = 0;
    for (const file of files) {
      const filePath = path.join(TMP_DIR, file);
      try {
        const { mtimeMs } = fs.statSync(filePath);
        if (Date.now() - mtimeMs > MAX_AGE_MS) {
          fs.unlinkSync(filePath);
          deleted++;
        }
      } catch (_) { /* skip files we can't stat or delete */ }
    }
    if (deleted > 0) console.log(`[Cleanup] Deleted ${deleted} .tmp file(s) older than 7 days`);
  } catch (err) {
    console.warn('[Cleanup] .tmp cleanup failed (non-critical):', err.message);
  }
}

// --- Manual Outreach Sync (runs daily after the signal pipeline) ---
// Reads the manual outreach Google Sheet and upserts contacts into HubSpot as skip+manual_outreach.
async function runManualOutreachCron() {
  const sheetId = process.env.MANUAL_SHEET_ID;
  const range   = process.env.MANUAL_SHEET_RANGE;
  if (!sheetId || !range) {
    console.log('[Manual Outreach] MANUAL_SHEET_ID or MANUAL_SHEET_RANGE not set — skipping');
    return;
  }
  const values = await readSheetValues(sheetId, range);
  const parsed = parseRows(values, { requireOwner: false });
  if (parsed.headerProblems.length) {
    console.error('[Manual Outreach] Sheet problem:', parsed.headerProblems.join('; '));
    return;
  }
  console.log(`[Manual Outreach] Sheet: ${parsed.records.length} usable rows, ${parsed.rejected.length} rejected`);
  const summary = await runManualImport(parsed.records, contactsApi, { dryRun: false });
  console.log(`[Manual Outreach] created=${summary.created} updated=${summary.updated} noop=${summary.noop} conflicts=${summary.conflicts} errors=${summary.errors}`);
  if (summary.flags.length) {
    for (const f of summary.flags) console.warn(`[Manual Outreach] Flag row ${f.row} ${f.email}: ${f.flag}`);
  }
}

// --- OOO Re-enrollment Sync (1st and 15th of each month) ---
// Finds OOO contacts whose return date has passed, checks emails are intact (Claude group),
// and sets signal_enroll_status = ready. The gated workflow handles enrollment.
async function runOooCron() {
  const sheetId = process.env.OOO_SHEET_ID;
  const range   = process.env.OOO_SHEET_RANGE;
  if (!sheetId || !range) {
    console.log('[OOO] OOO_SHEET_ID or OOO_SHEET_RANGE not set — skipping');
    return;
  }
  const values = await readSheetValues(sheetId, range);
  const parsed = parseRows(values);
  if (parsed.headerProblems.length) {
    console.error('[OOO] Sheet problem:', parsed.headerProblems.join('; '));
    return;
  }
  const toInt = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : d; };
  const noDateMode = String(process.env.OOO_NO_DATE_MODE || 'skip').toLowerCase() === 'first_seen' ? 'first_seen' : 'skip';
  const dated = withReturnDates(parsed.records);
  const { kept, dropped } = dropNewest(dated, toInt(process.env.OOO_SKIP_LAST, 10));
  const mode   = getMode();
  const paused = isEnrollmentPaused();
  let breakerBlocked = false;
  if (mode === 'on' && !paused) {
    if (!(await runStartupCheck())) {
      console.error('[OOO] Gate startup check failed — skipping OOO sync');
      return;
    }
    breakerBlocked = (await checkCircuitBreaker()).blocked;
  }
  const summary = await runOoo(kept, contactsApi, {
    dryRun: false, mode, paused, breakerBlocked,
    bufferDays:     toInt(process.env.OOO_BUFFER_DAYS,         1),
    maxFollowups:   toInt(process.env.OOO_MAX_REENROLL,         1),
    dailyMax:       toInt(process.env.OOO_DAILY_MAX,           50),
    noDateMode,     noDateWaitDays: toInt(process.env.OOO_NO_DATE_WAIT_DAYS, 14),
    inSequenceProp: contactsApi.IN_SEQUENCE_PROP,
    abGroupProp:    contactsApi.AB_GROUP_PROP,
    generateMissingEmails,
  });
  console.log(`[OOO] skipped=${dropped.length} released=${summary.released} waiting=${summary.waiting} no_date=${summary.no_date} in_sequence=${summary.in_sequence} blocked=${summary.blocked} not_in_hubspot=${summary.not_in_hubspot} errors=${summary.errors}`);
  summary.notes.slice(0, 20).forEach((n) => console.log('[OOO]', n));
}

const app = express();
let lastRunTimestamp = null;
let isRunning = false;

// --- Health Check Endpoint ---

function getNextRunTime() {
  const now = new Date();
  const next = new Date(now);
  next.setHours(5, 0, 0, 0);
  if (now.getHours() >= 5) next.setDate(next.getDate() + 1);
  return next.toISOString();
}

app.get('/health', (_req, res) => {
  res.json({
    status: 'running',
    uptime: process.uptime(),
    lastRun: lastRunTimestamp,
    nextRun: getNextRunTime(),
    environment: process.env.NODE_ENV || 'development',
    version: '1.0.0'
  });
});

// 404 handler
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Global error handler
app.use((err, _req, res, _next) => {
  console.error('[Server] Unhandled error:', err.message);
  res.status(500).json({ error: 'Internal server error' });
});

// --- Main Orchestrator ---

async function runAllWorkflows() {
  if (isRunning) {
    console.log(`[${new Date().toISOString()}] Pipeline already running — skipping this trigger`);
    return;
  }
  isRunning = true;
  const startTime = Date.now();
  console.log(`\n[${new Date().toISOString()}] ========================================`);
  console.log(`[${new Date().toISOString()}] Starting daily signal monitoring run`);

  // Reset circuit breakers so yesterday's API failures don't block today's run.
  // Each daily run gets a clean slate — breakers only protect within a single run.
  resetAllBreakers();

  cleanupTmpFiles();
  console.log(`[${new Date().toISOString()}] ========================================`);

  let allSignals = [];
  let audienceLabPendingCursor = null;
  let filteredSignals = [];
  let deduplicatedSignals = [];
  let totalInserted = 0;
  let claudeEmailsGenerated = 0;
  let emailSuccess = false;
  let pdlPagination = null;

  // M6: outer try/finally guarantees isRunning always resets, even if an unexpected throw
  // escapes one of the inner catch blocks (e.g. a monkey-patched console.error in tests)
  try {

    try {
      // Workflow 1: Fetch raw signals from all 5 sources
      console.log(`\n[${new Date().toISOString()}] --- Workflow 1: Fetch Signals ---`);
      const fetchResult = await fetchSignals();
      allSignals = fetchResult.signals;
      audienceLabPendingCursor = fetchResult.audienceLabPendingCursor;
      pdlPagination = fetchResult.pdlPagination || null;
      const secRunLogData = fetchResult.secRunLogData || null;
      console.log(`[${new Date().toISOString()}] Workflow 1 complete: ${allSignals.length} raw signals`);

      // Workflow 2: Filter + Claude enrichment
      console.log(`\n[${new Date().toISOString()}] --- Workflow 2: Filter Signals ---`);
      filteredSignals = await filterSignals(allSignals);
      console.log(`[${new Date().toISOString()}] Workflow 2 complete: ${filteredSignals.length} filtered signals`);

      // Workflow 3: Deduplicate against last 30 days
      console.log(`\n[${new Date().toISOString()}] --- Workflow 3: Deduplicate ---`);
      deduplicatedSignals = await deduplicateSignals(filteredSignals);
      console.log(`[${new Date().toISOString()}] Workflow 3 complete: ${deduplicatedSignals.length} unique signals`);

      // Workflow 3b: Manual PDL verification via Telegram
      console.log(`\n[${new Date().toISOString()}] --- Workflow 3b: PDL Verification ---`);
      deduplicatedSignals = await verifyPDLSignals(deduplicatedSignals);
      console.log(`[${new Date().toISOString()}] Workflow 3b complete: ${deduplicatedSignals.length} verified signals`);

      // Workflow 4: Save to Airtable
      console.log(`\n[${new Date().toISOString()}] --- Workflow 4: Save to Airtable ---`);
      ({ totalInserted, claudeEmailsGenerated } = await saveToAirtable(deduplicatedSignals, secRunLogData));
      console.log(`[${new Date().toISOString()}] Workflow 4 complete: ${totalInserted} records saved`);

      // Commit AudienceLab cursor ONLY after Airtable save succeeds.
      // If we saved it earlier and the pipeline crashed in Workflow 2–4, those
      // signals would be permanently skipped — cursor already advanced, records never written.
      if (audienceLabPendingCursor) {
        saveCursor(audienceLabPendingCursor);
        console.log(`[${new Date().toISOString()}] AudienceLab cursor committed (Pixel: page ${audienceLabPendingCursor.pixel_start_page}, Leads: page ${audienceLabPendingCursor.leads_start_page})`);
      }

      // Workflow 4b: Sync to Google Sheets (non-critical — never blocks email)
      console.log(`\n[${new Date().toISOString()}] --- Workflow 4b: Sync to Google Sheets ---`);
      const sheetsInserted = await syncToSheets(deduplicatedSignals);
      console.log(`[${new Date().toISOString()}] Workflow 4b complete: ${sheetsInserted} rows synced to Sheets`);

      // Workflow 5: Send email digest
      console.log(`\n[${new Date().toISOString()}] --- Workflow 5: Send Email ---`);
      emailSuccess = await sendEmail(deduplicatedSignals);
      console.log(`[${new Date().toISOString()}] Workflow 5 complete: email ${emailSuccess ? 'sent ✓' : 'failed ✗'}`);

    } catch (err) {
      console.error(`\n[${new Date().toISOString()}] FATAL pipeline error:`, err.message);
      console.error(err.stack);
    }

    // Workflow 6: Telegram monitoring — always runs, even after errors
    try {
      console.log(`\n[${new Date().toISOString()}] --- Workflow 6: Telegram Monitoring ---`);
      await sendTelegramMonitoring(deduplicatedSignals, totalInserted, emailSuccess, startTime, pdlPagination, claudeEmailsGenerated);
    } catch (err) {
      // Should never throw (telegram_client catches internally), but belt-and-suspenders
      console.error('[Telegram] Unexpected error in monitoring workflow:', err.message);
    }

    // Close the shared Puppeteer browser after all workflows complete
    try {
      await closeBrowser();
    } catch (browserErr) {
      console.error('[Puppeteer] Browser close failed — process may still be running in background:', browserErr.message);
    }

    // Manual Outreach sync — runs after every pipeline run (Mon/Wed/Thu)
    try {
      console.log(`\n[${new Date().toISOString()}] --- Manual Outreach Sync ---`);
      await runManualOutreachCron();
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Manual outreach sync error:`, err.message);
    }

    const duration = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`\n[${new Date().toISOString()}] ========================================`);
    console.log(`[${new Date().toISOString()}] Daily run complete in ${duration}s`);
    console.log(`[${new Date().toISOString()}] Signals: ${deduplicatedSignals.length} | Airtable: ${totalInserted} | Email: ${emailSuccess ? 'sent' : 'failed'}`);
    console.log(`[${new Date().toISOString()}] ========================================\n`);

  } finally {
    lastRunTimestamp = new Date().toISOString();
    isRunning = false;
  }
}

// --- Cron Schedule: 6:40 AM EST — Monday, Wednesday, Thursday only ---

const cronSchedule = process.env.CRON_SCHEDULE || '40 6 * * 1,3,4';

// Maximum time a single pipeline run is allowed before it is considered hung.
// If the pipeline exceeds this, the cron guard fires a Telegram alert and
// forcibly resets isRunning so the next scheduled run is not skipped.
const PIPELINE_TIMEOUT_MS = 90 * 60 * 1000 // 90 minutes

function pipelineTimeout() {
  return new Promise((_, reject) =>
    setTimeout(() => reject(new Error('Pipeline timed out after 90 minutes')), PIPELINE_TIMEOUT_MS)
  )
}

// Only register the cron when running as a persistent server (not a one-shot test/manual run).
// In test/manual mode the process exits after the single run — a registered cron would fire
// unexpectedly if the process stayed alive, or confusingly appear in logs alongside the test run.
if (!process.argv.includes('--test') && !process.argv.includes('--manual')) {
  cron.schedule(cronSchedule, async () => {
    console.log(`[${new Date().toISOString()}] Cron triggered`);
    try {
      await Promise.race([runAllWorkflows(), pipelineTimeout()])
    } catch (err) {
      // Timeout path — runAllWorkflows() is STILL running in the background.
      // Do NOT reset isRunning here — the finally block inside runAllWorkflows()
      // will reset it when the run genuinely finishes. Resetting it here would
      // allow the next cron tick to start a second parallel run while the first
      // is still writing to Airtable, causing duplicate records.
      // If the pipeline hangs permanently, Railway will restart the process.
      lastRunTimestamp = new Date().toISOString()
      console.error(`[Cron] TIMEOUT: ${err.message} — pipeline still running in background, waiting for it to finish before allowing next run`)
      try {
        const { sendErrorAlert } = await import('./utils/telegram_client.js')
        await sendErrorAlert(`⚠️ Pipeline TIMED OUT after 90 minutes. Still running in background — next scheduled run will be held until this one finishes. Check Railway logs immediately.`)
      } catch (alertErr) {
        console.error('[Cron] Telegram alert also failed:', alertErr.message)
      }
      // Hard watchdog: if the pipeline is still running 4 hours after the soft timeout
      // fired, something is permanently stuck (e.g. a Promise that never resolves).
      // Force-reset isRunning so the next scheduled cron tick is not blocked forever.
      // Railway will NOT restart a process whose health endpoint is still responding,
      // so this is the only safety net against a permanent isRunning deadlock.
      setTimeout(() => {
        if (isRunning) {
          console.error('[Cron] WATCHDOG: pipeline still stuck after 4 hours — force-resetting isRunning')
          isRunning = false
        }
      }, 4 * 60 * 60 * 1000).unref()
    }
  }, {
    timezone: 'America/New_York'
  });
  console.log(`[Cron] Scheduled: "${cronSchedule}" (America/New_York)`);

  // --- HubSpot Push Cron: 8 AM EST — Tuesday, Wednesday, Thursday only ---
  // Pipeline fetches signals Mon/Wed/Thu at 7:30 AM. Contacts are pushed to HubSpot
  // at 8 AM on Tue/Wed/Thu:
  //   Monday pipeline    → pushed Tuesday 8 AM
  //   Wednesday pipeline → pushed Wednesday 8 AM (same day, after fetch)
  //   Thursday pipeline  → pushed Thursday 8 AM (same day, after fetch)
  //
  // AUTO_PUSH_TO_HUBSPOT must be 'true' for live pushes. Dry-run otherwise.
  let isPushing = false;
  cron.schedule('0 8 * * 2,3,4', async () => {
    if (isPushing) {
      console.log(`[${new Date().toISOString()}] HubSpot push already running — skipping this trigger`);
      return;
    }
    isPushing = true;
    console.log(`[${new Date().toISOString()}] HubSpot push cron triggered`);
    const dryRun = process.env.AUTO_PUSH_TO_HUBSPOT !== 'true';
    try {
      try {
        await pushPendingSignals({ dryRun });
      } catch (err) {
        console.error(`[${new Date().toISOString()}] HubSpot push error:`, err.message);
      }

      // Run the enrollment queue after the push so today's newly queued contacts
      // are eligible for release in the same cron window.
      // The gate (HS_GATE_MODE) controls whether this is off / log / live.
      try {
        console.log(`[${new Date().toISOString()}] --- Enrollment Queue ---`);
        await processEnrollmentQueue({ dryRun });
      } catch (err) {
        console.error(`[${new Date().toISOString()}] Enrollment queue error:`, err.message);
      }
    } finally {
      isPushing = false;
    }
  }, {
    timezone: 'America/New_York'
  });
  console.log(`[Cron] HubSpot push scheduled: "0 8 * * 2,3,4" Tue/Wed/Thu (America/New_York)`);
  console.log(`[Cron] Push mode: ${process.env.AUTO_PUSH_TO_HUBSPOT === 'true' ? 'LIVE' : 'DRY-RUN (set AUTO_PUSH_TO_HUBSPOT=true to enable)'}`);

  // --- OOO Re-enrollment Cron: 8 AM EST — 1st and 15th of each month (every ~2 weeks) ---
  // Checks the OOO Google Sheet; for contacts whose Return Date + buffer has passed,
  // sets signal_enroll_status = ready. The gated HubSpot workflow handles enrollment.
  // ooo_reenroll_count is incremented; contacts are never re-enrolled beyond OOO_MAX_REENROLL times.
  cron.schedule('0 8 1,15 * *', async () => {
    console.log(`[${new Date().toISOString()}] OOO re-enrollment cron triggered`);
    try {
      await runOooCron();
    } catch (err) {
      console.error(`[${new Date().toISOString()}] OOO sync error:`, err.message);
    }
  }, {
    timezone: 'America/New_York'
  });
  console.log(`[Cron] OOO re-enrollment scheduled: "0 8 1,15 * *" (1st and 15th of each month, America/New_York)`);

} else {
  console.log(`[Cron] Test/manual mode — cron NOT registered (one-shot run only)`);
}

// --- Manual / Test Run ---
// Run immediately when called with: node execution/main.js --test
if (process.argv.includes('--test') || process.argv.includes('--manual')) {
  console.log('[Manual] --test flag detected — running pipeline immediately');
  runAllWorkflows().catch(err => {
    console.error('[Manual] Unhandled pipeline error:', err.message);
    process.exit(1);
  });
}

// --- Express Server (health check) ---
// Only start the HTTP server in daemon/cron mode.
// Manual/test runs are one-shot — no need to bind a port, and doing so causes
// SIGTERM conflicts when a previous server instance is already running on the same port.

const isManualRun = process.argv.includes('--manual') || process.argv.includes('--test');
const PORT = process.env.PORT || 3000;
const server = isManualRun ? null : app.listen(PORT, () => {
  console.log(`[Server] Health check available at http://localhost:${PORT}/health`);
});

// Graceful shutdown — let Railway terminate cleanly.
// If the pipeline is mid-run, skip closeBrowser() — closing the pool while enrichment
// is actively using browser slots causes partial Airtable writes with no alert.
// The pipeline's own finally block calls closeBrowser() when the run finishes.
process.on('SIGTERM', async () => {
  console.log('[Server] SIGTERM received — shutting down gracefully');
  if (!isRunning) {
    await closeBrowser();
  } else {
    console.log('[Server] Pipeline mid-run — deferring browser close to pipeline finally block');
  }
  if (server) {
    server.close(() => {
      console.log('[Server] HTTP server closed');
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000);
  } else {
    process.exit(0);
  }
});
process.on('SIGINT', () => process.emit('SIGTERM'));
