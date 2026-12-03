// test_enrollment_gate.js
// Run: node test_enrollment_gate.js
// Makes NO real API calls. Every HubSpot call goes through a stubbed fetch that records
// what was called, so "no writes" is proven, not assumed.
// Needs Node 18+ (global fetch). No dependencies.

import {
  getMode, isEnrollmentPaused, runStartupCheck, checkCircuitBreaker,
  checkRelease, releaseWithProperties, checkDirectEnroll, stampEnrolledAfterDirect,
  resetRunState, getCounters, sendTelegramAlert, _resetForTesting,
} from './hubspot/enrollmentGate.js';
import { hsRequest } from './hubspot/hsHttp.js';

let passed = 0;
let failed = 0;

function assert(condition, label) {
  if (condition) { console.log(`  PASS: ${label}`); passed++; }
  else { console.error(`  FAIL: ${label}`); failed++; }
}

// ─── Fetch stub ───────────────────────────────────────────────────────────────

const ALL_VALUES = ['ready', 'in_workflow', 'enrolled', 'no_route', 'legacy', 'skip'];

let calls;           // every fetch call: { method, url, body }
let world;           // what the fake HubSpot "contains"

function resetWorld(overrides = {}) {
  calls = [];
  world = {
    propertyValues: ALL_VALUES,   // dropdown options returned by the property check
    statuses: {},                 // contactId -> status string | undefined (empty)
    statusReadFails: new Set(),   // contactIds whose GET returns 500
    patchFails: new Set(),        // contactIds whose PATCH returns 500
    readyTotal: 0,                // search total
    searchFails: false,
    ...overrides,
  };
}

function res(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

global.fetch = async (url, options = {}) => {
  const method = options.method || 'GET';
  const body = options.body ? JSON.parse(options.body) : undefined;
  calls.push({ method, url, body });

  if (method === 'GET' && url.includes('/crm/v3/properties/contacts/')) {
    return res(200, { options: world.propertyValues.map((v) => ({ value: v })) });
  }
  if (method === 'POST' && url.endsWith('/contacts/search')) {
    if (world.searchFails) return res(500, { message: 'boom' });
    return res(200, { total: world.readyTotal, results: [] });
  }
  const m = url.match(/\/crm\/v3\/objects\/contacts\/([^/?]+)/);
  if (m) {
    const id = m[1];
    if (method === 'GET') {
      if (world.statusReadFails.has(id)) return res(500, { message: 'read failed' });
      return res(200, { properties: { signal_enroll_status: world.statuses[id] || null } });
    }
    if (method === 'PATCH') {
      if (world.patchFails.has(id)) return res(500, { message: 'write failed' });
      return res(200, {});
    }
  }
  return res(404, { message: `unexpected call ${method} ${url}` });
};

const writesOnly = () => calls.filter((c) => c.method !== 'GET' && !c.url.endsWith('/contacts/search'));
const patches = () => calls.filter((c) => c.method === 'PATCH');

// In ESM, the gate module is loaded once. freshGate resets module-level state via
// _resetForTesting() instead of require.cache busting.
function freshGate(env = {}) {
  const defaults = {
    HS_GATE_MODE: 'on',
    HS_ENROLL_PAUSE: 'false',
    HS_GATE_BREAKER_READY_MAX: '100',
    HS_GATE_RUN_MAX: '50',
    HS_ENROLL_STATUS_PROP: 'signal_enroll_status',
    HUBSPOT_PRIVATE_APP_TOKEN: 'test-token',
    HS_BACKOFF_BASE_MS: '1',
    TELEGRAM_DISABLED: 'true',
  };
  Object.assign(process.env, defaults, env);
  _resetForTesting(false);
  return { getMode, isEnrollmentPaused, runStartupCheck, checkCircuitBreaker,
    checkRelease, releaseWithProperties, checkDirectEnroll, stampEnrolledAfterDirect,
    resetRunState, getCounters, sendTelegramAlert };
}

// A writeProperties callback that records when it was called relative to the PATCH.
function makeWriter() {
  const w = async () => { w.called = true; w.callsBeforeCall = calls.length; };
  w.called = false;
  return w;
}

function captureWarnings(fn) {
  const original = console.warn;
  const lines = [];
  console.warn = (...args) => lines.push(args.join(' '));
  return fn().then((r) => { console.warn = original; return { r, lines }; },
                   (e) => { console.warn = original; throw e; });
}

async function readyGate(env, worldOverrides) {
  resetWorld(worldOverrides);
  const gate = freshGate(env);
  await gate.runStartupCheck();
  return gate;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

async function t01_protectedNeverTouched() {
  console.log('\nT1: protected statuses are never written to — no properties, no status');
  for (const status of ['legacy', 'skip', 'enrolled', 'in_workflow', 'no_route']) {
    const gate = await readyGate({}, { statuses: { c1: status } });
    const w = makeWriter();
    const r = await gate.releaseWithProperties('c1', 'Job Change', w);
    assert(r.outcome === 'skipped_protected', `'${status}': outcome skipped_protected`);
    assert(r.markProcessed === true, `'${status}': marked processed (so the queue does not retry it forever)`);
    assert(r.reason === `blocked_protected:${status}`, `'${status}': reason recorded`);
    assert(!w.called, `'${status}': writeProperties was NOT called`);
    assert(writesOnly().length === 0, `'${status}': zero HubSpot writes`);
  }
}

async function t02_emptyStatusReleased_orderMatters() {
  console.log('\nT2: empty status → properties written FIRST, then status = ready');
  const gate = await readyGate({}, { statuses: {} });
  const w = makeWriter();
  const r = await gate.releaseWithProperties('c2', 'M&A', w);
  assert(r.outcome === 'released' && r.markProcessed === true, 'released and markProcessed true');
  assert(w.called, 'writeProperties was called');
  const patchIndex = calls.findIndex((c) => c.method === 'PATCH');
  assert(patchIndex >= 0 && w.callsBeforeCall <= patchIndex, 'properties were written before the ready PATCH');
  assert(patches().length === 1 && patches()[0].body.properties.signal_enroll_status === 'ready', 'exactly one PATCH, status = ready');
  assert(gate.getCounters().released === 1, 'counter: released = 1');
}

async function t03_logModeZeroWrites() {
  console.log('\nT3: log mode — ZERO writes, never marks processed');
  let gate = await readyGate({ HS_GATE_MODE: 'log' }, { statuses: {} });
  let w = makeWriter();
  let r = await gate.releaseWithProperties('c3', 'Funding', w);
  assert(r.outcome === 'would_release', 'outcome would_release');
  assert(r.markProcessed === false, 'markProcessed false');
  assert(!w.called, 'writeProperties NOT called');
  assert(writesOnly().length === 0, 'zero HubSpot writes');
  assert(gate.getCounters().would_release === 1 && gate.getCounters().released === 0, 'counters: would_release 1, released 0');

  gate = await readyGate({ HS_GATE_MODE: 'log' }, { statuses: { c3: 'legacy' } });
  w = makeWriter();
  r = await gate.releaseWithProperties('c3', 'Funding', w);
  assert(r.outcome === 'skipped_protected' && r.markProcessed === false, 'log mode: protected contact is NOT marked processed either');
  assert(writesOnly().length === 0, 'log mode protected: zero writes');
}

async function t04_offMeansOff() {
  console.log('\nT4: off mode — queue does nothing, zero calls, nothing marked processed');
  resetWorld({ statuses: {} });
  const gate = freshGate({ HS_GATE_MODE: 'off' });
  const w = makeWriter();
  const r = await gate.releaseWithProperties('c4', 'News/Press', w);
  assert(r.outcome === 'gate_off' && r.markProcessed === false, 'gate_off, markProcessed false');
  assert(!w.called, 'writeProperties NOT called');
  assert(calls.length === 0, 'zero fetch calls of any kind');
  const d = await gate.checkDirectEnroll('c4');
  assert(d.allow === false && d.reason === 'gate_off', 'direct enroll is also blocked when off (fails closed)');
  assert(calls.length === 0, 'still zero fetch calls');
}

async function t05_typoModeFailsClosed() {
  console.log('\nT5: unknown HS_GATE_MODE value is treated as off');
  for (const bad of ['enabled', 'live', 'true', 'ON!', 'shadow']) {
    resetWorld({ statuses: {} });
    const gate = freshGate({ HS_GATE_MODE: bad });
    const w = makeWriter();
    const r = await gate.releaseWithProperties('c5', 'M&A', w);
    assert(gate.getMode() === 'off' && r.outcome === 'gate_off', `'${bad}' → off`);
    assert(!w.called && calls.length === 0, `'${bad}': no writes, no calls`);
  }
  const gate = freshGate({ HS_GATE_MODE: '  On ' });
  assert(gate.getMode() === 'on', "' On ' (spaces/case) → on");
}

async function t06_pauseFailsClosed() {
  console.log('\nT6: HS_ENROLL_PAUSE — anything except false/0/no/empty pauses');
  for (const v of ['true', 'TRUE', '1', 'yes', 'ture', 'on']) {
    const gate = await readyGate({ HS_ENROLL_PAUSE: v }, { statuses: {} });
    const w = makeWriter();
    const r = await gate.releaseWithProperties('c6', 'M&A', w);
    assert(gate.isEnrollmentPaused() === true && r.outcome === 'paused', `'${v}' → paused`);
    assert(!w.called && writesOnly().length === 0 && r.markProcessed === false, `'${v}': no writes, not processed`);
  }
  for (const v of ['false', 'FALSE', '0', 'no', '']) {
    const gate = freshGate({ HS_ENROLL_PAUSE: v });
    assert(gate.isEnrollmentPaused() === false, `'${v}' → not paused`);
  }
}

async function t07_runCap() {
  console.log('\nT7: per-run cap (protected contacts do not consume it)');
  const gate = await readyGate({ HS_GATE_RUN_MAX: '2' }, { statuses: { cp: 'legacy' } });
  const r0 = await gate.releaseWithProperties('cp', 'Job Change', makeWriter());
  const r1 = await gate.releaseWithProperties('c1', 'Job Change', makeWriter());
  const r2 = await gate.releaseWithProperties('c2', 'Funding', makeWriter());
  const w3 = makeWriter();
  const r3 = await gate.releaseWithProperties('c3', 'M&A', w3);
  assert(r0.outcome === 'skipped_protected', 'protected contact skipped');
  assert(r1.outcome === 'released' && r2.outcome === 'released', 'first two real releases succeed');
  assert(r3.outcome === 'skipped_run_cap' && r3.markProcessed === false, 'third is capped and NOT marked processed (retried next run)');
  assert(!w3.called, 'capped contact: writeProperties NOT called');
  const c = gate.getCounters();
  assert(c.released === 2 && c.skipped_run_cap === 1 && c.skipped_protected === 1 && c.runCapRemaining === 0, 'counters correct');
  gate.resetRunState();
  assert(gate.getCounters().runCapRemaining === 2 && gate.getCounters().released === 0, 'resetRunState restores the cap and zeroes counters');
}

async function t08_badNumbersDoNotDisableLimits() {
  console.log('\nT8: a garbage number never silently removes a safety limit');
  const gate = await readyGate({ HS_GATE_RUN_MAX: 'abc' }, { statuses: {} });
  let released = 0;
  for (let i = 0; i < 12; i++) {
    const r = await gate.releaseWithProperties(`n${i}`, 'M&A', makeWriter());
    if (r.outcome === 'released') released++;
  }
  assert(released === 10, "HS_GATE_RUN_MAX='abc' falls back to 10 (not unlimited)");

  const g2 = await readyGate({ HS_GATE_BREAKER_READY_MAX: 'abc' }, { readyTotal: 150 });
  const b = await g2.checkCircuitBreaker();
  assert(b.blocked === true, "HS_GATE_BREAKER_READY_MAX='abc' falls back to 100 — still blocks at 150");
}

async function t09_circuitBreaker() {
  console.log('\nT9: circuit breaker (ready only, blocks at >= max, fails safe)');
  let gate = await readyGate({ HS_GATE_BREAKER_READY_MAX: '100' }, { readyTotal: 99 });
  assert((await gate.checkCircuitBreaker()).blocked === false, '99 ready → not blocked');
  gate = await readyGate({ HS_GATE_BREAKER_READY_MAX: '100' }, { readyTotal: 100 });
  assert((await gate.checkCircuitBreaker()).blocked === true, '100 ready → blocked (boundary)');
  gate = await readyGate({ HS_GATE_BREAKER_READY_MAX: '100' }, { readyTotal: 150 });
  const { r, lines } = await captureWarnings(() => gate.checkCircuitBreaker());
  assert(r.blocked === true && r.count === 150, '150 ready → blocked, count returned');
  assert(lines.some((l) => l.includes('[Gate Telegram Alert]') && l.includes('Circuit breaker')), 'Telegram alert sent');
  const search = calls.filter((c) => c.method === 'POST')[0];
  assert(search && JSON.stringify(search.body).includes('"value":"ready"') && !JSON.stringify(search.body).includes('in_workflow'), "breaker query counts 'ready' only");
  gate = await readyGate({}, { searchFails: true });
  const f = await captureWarnings(() => gate.checkCircuitBreaker());
  assert(f.r.blocked === true && f.r.count === -1, 'search failure → blocked (fail safe)');
}

async function t10_startupCheck() {
  console.log('\nT10: startup check');
  resetWorld({ propertyValues: ['ready', 'in_workflow', 'enrolled', 'legacy'] });
  let gate = freshGate({ HS_GATE_MODE: 'on' });
  const { r: ok, lines } = await captureWarnings(() => gate.runStartupCheck());
  assert(ok === false, 'returns false when values are missing');
  assert(process.env.HS_GATE_MODE === 'off', 'gate forced to off');
  assert(lines.some((l) => l.includes('[Gate Telegram Alert]')), 'Telegram alert sent');
  const w = makeWriter();
  const r = await gate.releaseWithProperties('c10', 'M&A', w);
  assert(r.outcome === 'gate_off' && !w.called, 'after a failed startup, nothing is released');

  resetWorld();
  gate = freshGate({ HS_GATE_MODE: 'on', HUBSPOT_PRIVATE_APP_TOKEN: '' });
  delete process.env.HUBSPOT_PRIVATE_APP_TOKEN;
  const t = await captureWarnings(() => gate.runStartupCheck());
  assert(t.r === false && calls.length === 0, 'missing token → false, no HTTP call attempted');

  resetWorld();
  gate = freshGate({ HS_GATE_MODE: 'on' });
  const w2 = makeWriter();
  const r2 = await gate.releaseWithProperties('c10b', 'M&A', w2);
  assert(r2.outcome === 'error' && r2.reason === 'startup_not_passed' && !w2.called, 'release before startup check → error, no writes');
}

async function t11_alreadyReady() {
  console.log("\nT11: contact already 'ready' (earlier run released it, Airtable mark failed)");
  let gate = await readyGate({}, { statuses: { c11: 'ready' } });
  let w = makeWriter();
  let r = await gate.releaseWithProperties('c11', 'Funding', w);
  assert(r.outcome === 'already_ready' && r.markProcessed === true, 'on: already_ready, marked processed');
  assert(!w.called && writesOnly().length === 0, 'no property write, no PATCH');
  gate = await readyGate({ HS_GATE_MODE: 'log' }, { statuses: { c11: 'ready' } });
  r = await gate.releaseWithProperties('c11', 'Funding', makeWriter());
  assert(r.outcome === 'already_ready' && r.markProcessed === false, 'log: not marked processed');
}

async function t12_unknownStatus() {
  console.log('\nT12: unrecognised status value is never touched');
  const gate = await readyGate({}, { statuses: { c12: 'Ready' } });
  const w = makeWriter();
  const r = await gate.releaseWithProperties('c12', 'M&A', w);
  assert(r.outcome === 'error' && r.reason === 'unknown_status' && r.markProcessed === false, "'Ready' (capital R) → error, not processed");
  assert(!w.called && writesOnly().length === 0, 'no writes');
}

async function t13_failures() {
  console.log('\nT13: failures never mark a contact processed and never leave it half-released');
  let gate = await readyGate({}, { statusReadFails: new Set(['c13']) });
  let w = makeWriter();
  let r = await gate.releaseWithProperties('c13', 'M&A', w);
  assert(r.outcome === 'error' && r.markProcessed === false && !w.called, 'status read fails → error, no writes');

  gate = await readyGate({}, { statuses: {} });
  const bad = async () => { throw new Error('properties write blew up'); };
  const origErr = console.error; console.error = () => {};
  r = await gate.releaseWithProperties('c13b', 'M&A', bad);
  console.error = origErr;
  assert(r.outcome === 'error' && r.reason === 'properties_write_failed' && r.markProcessed === false, 'property write throws → error');
  assert(patches().length === 0, "no 'ready' PATCH after a failed property write");
  assert(gate.getCounters().released === 0 && gate.getCounters().runCapRemaining === 50, 'cap not consumed by a failure');

  gate = await readyGate({}, { statuses: {}, patchFails: new Set(['c13c']) });
  w = makeWriter();
  console.error = () => {};
  r = await gate.releaseWithProperties('c13c', 'M&A', w);
  console.error = origErr;
  assert(r.outcome === 'error' && r.reason === 'ready_write_failed' && r.markProcessed === false, "'ready' PATCH fails → error, not processed");
  assert(gate.getCounters().released === 0, 'not counted as released');
}

async function t14_directEnroll() {
  console.log('\nT14: direct enrollment (Claude 25% path)');
  let gate = await readyGate({}, { statuses: { cl: 'legacy', cr: 'ready', ce: undefined } });
  assert((await gate.checkDirectEnroll('cl')).allow === false, 'legacy → blocked');
  const rd = await gate.checkDirectEnroll('cr');
  assert(rd.allow === false && rd.reason === 'status_ready', "'ready' → blocked (workflow would double-enroll)");
  const ok = await gate.checkDirectEnroll('ce');
  assert(ok.allow === true, 'empty status, on mode → allowed');

  gate = await readyGate({ HS_GATE_MODE: 'log' }, { statuses: {} });
  const lg = await gate.checkDirectEnroll('ce');
  assert(lg.allow === false && lg.reason === 'log_mode', 'LOG mode → allow:false (no real enrollment in log mode)');

  gate = await readyGate({ HS_ENROLL_PAUSE: 'true' }, { statuses: {} });
  assert((await gate.checkDirectEnroll('ce')).reason === 'paused', 'paused → blocked');

  resetWorld({ statuses: {}, statusReadFails: new Set(['cf']) });
  gate = freshGate({});            // startup check NOT run yet — checkDirectEnroll must run it itself
  assert((await gate.checkDirectEnroll('ce')).allow === true, 'runs the startup check itself when needed');
  assert((await gate.checkDirectEnroll('cf')).reason === 'status_read_failed', 'read failure → blocked');

  resetWorld({ propertyValues: ['ready'] });
  gate = freshGate({});
  const origErr = console.error; console.error = () => {};
  const sf = await captureWarnings(() => gate.checkDirectEnroll('ce'));
  console.error = origErr;
  assert(sf.r.allow === false && sf.r.reason === 'startup_failed', 'startup failure → blocked');
}

async function t15_stampAfterDirect() {
  console.log("\nT15: stamping 'enrolled' after a direct enrollment");
  let gate = await readyGate({}, {});
  assert((await gate.stampEnrolledAfterDirect('cs')) === true, 'on: stamped');
  assert(patches().length === 1 && patches()[0].body.properties.signal_enroll_status === 'enrolled', "PATCH wrote 'enrolled'");

  gate = await readyGate({ HS_GATE_MODE: 'log' }, {});
  assert((await gate.stampEnrolledAfterDirect('cs')) === false && patches().length === 0, 'log: no write');

  gate = await readyGate({}, { patchFails: new Set(['cs']) });
  const f = await captureWarnings(() => gate.stampEnrolledAfterDirect('cs'));
  assert(f.r === false && f.lines.some((l) => l.includes('stamping') && l.includes('FAILED')), 'failed stamp → returns false AND alerts (not swallowed)');
}

async function t16_backoff() {
  console.log('\nT16: HubSpot helper retries 429/5xx and does not retry 4xx');
  freshGate({});
  // In ESM we use the top-level imported hsRequest directly
  const realFetch = global.fetch;
  const origWarn = console.warn; console.warn = () => {};

  let n = 0;
  global.fetch = async () => { n++; return n <= 2 ? res(429, { message: 'slow down' }) : res(200, { ok: true }); };
  const out = await hsRequest('GET', 'https://api.hubapi.com/x');
  assert(out.ok === true && n === 3, '429, 429, then success → 3 attempts, returns data');

  n = 0;
  global.fetch = async () => { n++; return res(400, { message: 'bad' }); };
  let threw = false;
  try { await hsRequest('GET', 'https://api.hubapi.com/x'); } catch (e) { threw = true; }
  assert(threw && n === 1, '400 → throws immediately, no retry');

  n = 0;
  global.fetch = async () => { n++; return res(429, {}); };
  threw = false;
  try { await hsRequest('GET', 'https://api.hubapi.com/x'); } catch (e) { threw = true; }
  assert(threw && n === 6, 'always 429 → gives up after 5 retries (6 attempts)');

  n = 0;
  global.fetch = async () => { n++; return res(503, {}); };
  try { await hsRequest('GET', 'https://api.hubapi.com/x', undefined, { retries: 1 }); } catch (e) { /* expected */ }
  assert(n === 2, '503 retried');

  let leaked = false;
  global.fetch = async () => res(400, { message: 'bad' });
  try { await hsRequest('GET', 'https://api.hubapi.com/x'); } catch (e) { leaked = e.message.includes('test-token'); }
  assert(leaked === false, 'error message never contains the token');

  console.warn = origWarn;
  global.fetch = realFetch;
}

// ─── Run ──────────────────────────────────────────────────────────────────────

async function runAll() {
  console.log('=== Enrollment Gate Tests (Prompt 53C, v3) ===');
  const tests = [t01_protectedNeverTouched, t02_emptyStatusReleased_orderMatters, t03_logModeZeroWrites,
    t04_offMeansOff, t05_typoModeFailsClosed, t06_pauseFailsClosed, t07_runCap,
    t08_badNumbersDoNotDisableLimits, t09_circuitBreaker, t10_startupCheck, t11_alreadyReady,
    t12_unknownStatus, t13_failures, t14_directEnroll, t15_stampAfterDirect, t16_backoff];
  for (const t of tests) await t();

  console.log(`\n=== ${passed} passed, ${failed} failed (${tests.length} test groups) ===`);
  if (failed > 0) {
    console.error('Fix all failures before deploying.');
    process.exit(1);
  }
  console.log('All tests passed.');
}

await runAll();
