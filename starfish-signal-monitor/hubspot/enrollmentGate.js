// hubspot/enrollmentGate.js
//
// HubSpot Enrollment Gate (v3)
//
// What it does, in the order it does it:
//   1. Startup check   — the property and all six values must exist in HubSpot.
//   2. Circuit breaker — too many contacts stuck as 'ready' means the workflow is not
//                        running. Block the run.
//   3. Per-run cap     — never release more than HS_GATE_RUN_MAX contacts in one run.
//   4. CHECK FIRST     — read the contact's status BEFORE touching anything. Protected
//                        contacts are never written to (no property writes, no status).
//   5. Properties, then 'ready' — only a contact that passed the check gets its
//                        properties written, and only after that is it set to 'ready'.
//                        (The workflow trigger is: status = ready AND send_day known.)
//
// HS_GATE_MODE (anything else is treated as 'off' — fails closed):
//   off = the queue does NOTHING. No reads, no writes, nothing marked processed.
//   log = reads and logs decisions. ZERO writes: no HubSpot properties, no status,
//         and markProcessed is always false so the caller writes nothing to Airtable.
//   on  = full gate.
//
// HS_ENROLL_PAUSE: anything except false / 0 / no / (empty) pauses. Fails closed.
//
// Security: the HubSpot token is handled in hubspot/hsHttp.js only. Never logged here.

import { hsRequest } from './hsHttp.js';

try { const { default: d } = await import('dotenv'); d.config(); } catch (_) { /* optional */ }

// ─── Config (all read at call time so env changes and tests behave) ──────────

const VALID_MODES = new Set(['off', 'log', 'on']);
const VALID_STATUSES = new Set(['ready', 'in_workflow', 'enrolled', 'no_route', 'legacy', 'skip']);
// Never overwritten by the gate. ('ready' is handled separately as already_ready.)
const PROTECTED_STATUSES = new Set(['legacy', 'skip', 'enrolled', 'in_workflow', 'no_route']);

function statusProp() {
  return process.env.HS_ENROLL_STATUS_PROP || 'signal_enroll_status';
}

export function getMode() {
  if (startupForcedOff) return 'off';
  const raw = (process.env.HS_GATE_MODE || 'off').trim().toLowerCase();
  if (VALID_MODES.has(raw)) return raw;
  console.error(`[Gate] Unknown HS_GATE_MODE '${process.env.HS_GATE_MODE}'. Treating as 'off' (fails closed).`);
  return 'off';
}

export function isEnrollmentPaused() {
  const v = (process.env.HS_ENROLL_PAUSE || 'false').trim().toLowerCase();
  return !(v === 'false' || v === '0' || v === 'no' || v === '');
}

// A bad number must never silently disable a safety limit (parseInt('abc') is NaN and
// every comparison with NaN is false).
function safeInt(raw, fallback, min) {
  const n = parseInt(raw, 10);
  if (Number.isFinite(n) && n >= min) return n;
  if (raw !== undefined && raw !== '') {
    console.error(`[Gate] Invalid number '${raw}' (need an integer >= ${min}). Using ${fallback}.`);
  }
  return fallback;
}

function runMax() { return safeInt(process.env.HS_GATE_RUN_MAX, 10, 0); }
function breakerMax() { return safeInt(process.env.HS_GATE_BREAKER_READY_MAX, 100, 1); }

// ─── Run state ───────────────────────────────────────────────────────────────

function freshCounters() {
  return {
    released: 0,          // 'on': status set to ready
    would_release: 0,     // 'log': would have been released
    already_ready: 0,
    skipped_protected: 0,
    skipped_run_cap: 0,
    paused: 0,
    gate_off: 0,
    errors: 0,
  };
}

let runCounters = freshCounters();
let runCapRemaining = runMax();
let startupCheckPassed = false;
let startupForcedOff = false; // set by failStartup(); never touches process.env

export function resetRunState() {
  runCounters = freshCounters();
  runCapRemaining = runMax();
  startupCheckPassed = false;
  startupForcedOff = false;
}

export function getCounters() {
  return { ...runCounters, runCapRemaining };
}

// Resets all module-level mutable state for tests. startupPassed defaults to false.
export function _resetForTesting(startupPassed = false) {
  runCounters = freshCounters();
  runCapRemaining = runMax();
  startupCheckPassed = startupPassed;
  startupForcedOff = false;
}

// ─── Telegram alert ──────────────────────────────────────────────────────────
// Never throws — a missing/misconfigured Telegram bot only logs, never blocks the gate.
export async function sendTelegramAlert(message) {
  console.warn('[Gate Telegram Alert]', message);
  if (process.env.TELEGRAM_DISABLED === 'true') return;
  try {
    const { sendErrorAlert } = await import('../execution/utils/telegram_client.js');
    await sendErrorAlert(`[Starfish Gate]\n${message}`);
  } catch (err) {
    console.warn('[Gate Telegram Alert] Could not send to Telegram:', err.message);
  }
}

// ─── Startup check ───────────────────────────────────────────────────────────

async function failStartup(msg) {
  console.error(msg);
  startupForcedOff = true;   // blocks all future getMode() calls for this process lifetime
  startupCheckPassed = false;
  await sendTelegramAlert(msg);
  return false;
}

export async function runStartupCheck() {
  startupCheckPassed = false;
  try {
    const data = await hsRequest('GET', `https://api.hubapi.com/crm/v3/properties/contacts/${statusProp()}`);
    const options = (data.options || []).map((o) => o.value);
    const missing = [...VALID_STATUSES].filter((v) => !options.includes(v));
    if (missing.length > 0) {
      return failStartup(`[Gate] STARTUP FAILED: property '${statusProp()}' is missing values: ${missing.join(', ')}. Gate forced to off.`);
    }
  } catch (err) {
    return failStartup(`[Gate] STARTUP FAILED: cannot read property '${statusProp()}': ${err.message}. Gate forced to off.`);
  }
  startupCheckPassed = true;
  console.log(`[Gate] Startup check passed. Mode: ${getMode()}, Paused: ${isEnrollmentPaused()}, RunMax: ${runMax()}, BreakerMax: ${breakerMax()}`);
  return true;
}

// ─── Circuit breaker ─────────────────────────────────────────────────────────
// Counts only 'ready' contacts: they should be picked up by the workflow within minutes.
// 'in_workflow' (the delay queue) is expected to be large and is NOT counted.
// Blocks when count >= max. If the check itself fails, block (fail safe).

export async function checkCircuitBreaker() {
  try {
    const data = await hsRequest('POST', 'https://api.hubapi.com/crm/v3/objects/contacts/search', {
      limit: 1,
      filterGroups: [{ filters: [{ propertyName: statusProp(), operator: 'EQ', value: 'ready' }] }],
      properties: [statusProp()],
    });
    const count = data.total || 0;
    const max = breakerMax();
    if (count >= max) {
      await sendTelegramAlert(`[Gate] Circuit breaker: ${count} contacts stuck as 'ready' (max ${max}). Workflow may be off. No releases this run.`);
      return { blocked: true, count };
    }
    return { blocked: false, count };
  } catch (err) {
    await sendTelegramAlert(`[Gate] Circuit breaker check failed: ${err.message}. Blocking as a precaution.`);
    return { blocked: true, count: -1 };
  }
}

// ─── Read status ─────────────────────────────────────────────────────────────

async function getContactStatus(contactId) {
  const data = await hsRequest(
    'GET',
    `https://api.hubapi.com/crm/v3/objects/contacts/${contactId}?properties=${statusProp()}`
  );
  return (data.properties && data.properties[statusProp()]) || null;
}

// ─── Step 1 of release: CHECK (reads only, writes nothing) ───────────────────
// Returns { outcome, status? } where outcome is one of:
//   'release' | 'already_ready' | 'skipped_protected' | 'skipped_run_cap'
//   | 'paused' | 'gate_off' | 'error'

export async function checkRelease(contactId, signalType) {
  if (getMode() === 'off') return { outcome: 'gate_off' };
  if (isEnrollmentPaused()) return { outcome: 'paused' };
  if (!startupCheckPassed) {
    console.error(`[Gate] Startup check has not passed. Cannot release ${contactId}.`);
    return { outcome: 'error', reason: 'startup_not_passed' };
  }
  if (runCapRemaining <= 0) return { outcome: 'skipped_run_cap' };

  let status;
  try {
    status = await getContactStatus(contactId);
  } catch (err) {
    console.error(`[Gate] Cannot read status for ${contactId}: ${err.message}`);
    return { outcome: 'error', reason: 'status_read_failed' };
  }

  if (!status) return { outcome: 'release', status: null };
  if (status === 'ready') return { outcome: 'already_ready', status };
  if (PROTECTED_STATUSES.has(status)) return { outcome: 'skipped_protected', status };

  console.error(`[Gate] Contact ${contactId} (${signalType}) has an unrecognised status '${status}'. Not touching it.`);
  return { outcome: 'error', reason: 'unknown_status', status };
}

// ─── Release a contact: check → properties → 'ready' ─────────────────────────
// writeProperties: async function the caller supplies. It writes send_day, A/B group,
// signal_type and tokens exactly as the queue does today. The gate calls it ONLY for a
// contact that passed the check, and ONLY in 'on' mode.
//
// Returns { outcome, markProcessed, reason }
//   markProcessed is true ONLY in 'on' mode and only when the contact is finished with
//   (released, already_ready, or permanently blocked as protected). It is never true in
//   log/off/paused/run-cap/error. The caller marks the contact processed in Airtable
//   if and only if markProcessed is true.

export async function releaseWithProperties(contactId, signalType, writeProperties) {
  const mode = getMode();
  const check = await checkRelease(contactId, signalType);

  switch (check.outcome) {
    case 'gate_off':
      runCounters.gate_off++;
      return { outcome: 'gate_off', markProcessed: false, reason: 'gate_off' };

    case 'paused':
      console.log(`[Gate] PAUSED. ${contactId} (${signalType}) not released.`);
      runCounters.paused++;
      return { outcome: 'paused', markProcessed: false, reason: 'paused' };

    case 'skipped_run_cap':
      console.log(`[Gate] Per-run cap reached. ${contactId} will be retried next run.`);
      runCounters.skipped_run_cap++;
      return { outcome: 'skipped_run_cap', markProcessed: false, reason: 'run_cap' };

    case 'error':
      runCounters.errors++;
      return { outcome: 'error', markProcessed: false, reason: check.reason || 'error' };

    case 'skipped_protected':
      console.log(`[Gate] ${contactId} (${signalType}) status is '${check.status}' — left alone, no writes.`);
      runCounters.skipped_protected++;
      return { outcome: 'skipped_protected', markProcessed: mode === 'on', reason: `blocked_protected:${check.status}` };

    case 'already_ready':
      console.log(`[Gate] ${contactId} (${signalType}) is already 'ready' (earlier run released it).`);
      runCounters.already_ready++;
      return { outcome: 'already_ready', markProcessed: mode === 'on', reason: 'already_ready' };

    case 'release':
      break;

    default:
      runCounters.errors++;
      return { outcome: 'error', markProcessed: false, reason: 'unexpected_check_outcome' };
  }

  // Passed the check.
  if (mode === 'log') {
    console.log(`[Gate][LOG] Would write properties and set 'ready' for ${contactId} (${signalType}). No writes made.`);
    runCounters.would_release++;
    runCapRemaining--;
    return { outcome: 'would_release', markProcessed: false, reason: 'log_mode' };
  }

  // mode === 'on'
  try {
    await writeProperties();
  } catch (err) {
    console.error(`[Gate] Property write failed for ${contactId}: ${err.message}. NOT released.`);
    runCounters.errors++;
    return { outcome: 'error', markProcessed: false, reason: 'properties_write_failed' };
  }

  try {
    await hsRequest('PATCH', `https://api.hubapi.com/crm/v3/objects/contacts/${contactId}`, {
      properties: { [statusProp()]: 'ready' },
    });
  } catch (err) {
    console.error(`[Gate] Could not set 'ready' for ${contactId}: ${err.message}`);
    runCounters.errors++;
    return { outcome: 'error', markProcessed: false, reason: 'ready_write_failed' };
  }

  console.log(`[Gate] Released ${contactId} (${signalType}) → 'ready'`);
  runCounters.released++;
  runCapRemaining--;
  return { outcome: 'released', markProcessed: true, reason: 'released' };
}

// ─── Direct enrollment path (Claude 25% group — D9) ──────────────────────────
// Returns { allow, reason }. allow is true ONLY when: mode is 'on', not paused, startup
// check passed, and the contact has NO status at all. In 'log' mode it reads and logs but
// returns allow:false so no real enrollment happens. 'ready' also blocks: the workflow
// would pick that contact up and enroll it a second time.

export async function checkDirectEnroll(contactId) {
  const mode = getMode();
  if (mode === 'off') return { allow: false, reason: 'gate_off' };
  if (isEnrollmentPaused()) return { allow: false, reason: 'paused' };

  if (!startupCheckPassed) {
    const ok = await runStartupCheck();
    if (!ok) return { allow: false, reason: 'startup_failed' };
  }
  if (getMode() === 'off') return { allow: false, reason: 'gate_off' }; // startup may have forced off

  let status;
  try {
    status = await getContactStatus(contactId);
  } catch (err) {
    console.error(`[Gate] Cannot read status before direct enroll for ${contactId}: ${err.message}`);
    return { allow: false, reason: 'status_read_failed' };
  }

  if (status) return { allow: false, reason: `status_${status}` };
  if (mode === 'log') {
    console.log(`[Gate][LOG] Would allow direct enroll for ${contactId}. Returning allow:false in log mode.`);
    return { allow: false, reason: 'log_mode' };
  }
  return { allow: true, reason: 'ok' };
}

// Call after a SUCCESSFUL direct enrollment. Returns true if the stamp was written.
// A failed stamp is alerted, not swallowed.
export async function stampEnrolledAfterDirect(contactId) {
  if (getMode() !== 'on') return false;
  try {
    await hsRequest('PATCH', `https://api.hubapi.com/crm/v3/objects/contacts/${contactId}`, {
      properties: { [statusProp()]: 'enrolled' },
    });
    console.log(`[Gate] Stamped 'enrolled' for direct-enrolled contact ${contactId}`);
    return true;
  } catch (err) {
    await sendTelegramAlert(`[Gate] Direct enroll succeeded but stamping 'enrolled' FAILED for ${contactId}: ${err.message}. Fix by hand.`);
    return false;
  }
}
