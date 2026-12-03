// test_gate_monitor.js
//
// Run: node test_gate_monitor.js
// Expected: 15 passed, 0 failed
//
// Tests the gate_monitor audit() function against a fake HubSpot search API.
// No real network calls are made.

import { audit } from './scripts/gate_monitor.js';

let passed = 0;
let failed = 0;

function assert(condition, name) {
  if (condition) {
    console.log(`  PASS: ${name}`);
    passed++;
  } else {
    console.error(`  FAIL: ${name}`);
    failed++;
  }
}

function jsonRes(body) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

// Builds a mock fetch that dispatches search requests based on filter content.
// Counts per-status defaults to 0; stale/recent/sendDay counts must be explicit.
function makeFetch({
  counts = {},
  staleReady = 0,
  staleWorkflow = 0,
  recentInWorkflow = 0,
  recentEnrolled = 0,
  sendDayNoStatus = 0,
  throwOn = null,   // check name — throw an error for that check's call
} = {}) {
  let callIndex = 0;
  return async (url, opts = {}) => {
    callIndex++;
    if (!url.includes('/search')) return jsonRes({});
    if (throwOn && callIndex === 1 && throwOn === 'first') throw new Error('Fake API error');

    const body = JSON.parse(opts.body || '{}');
    const filters = (body.filterGroups && body.filterGroups[0] && body.filterGroups[0].filters) || [];

    const prop = process.env.HS_ENROLL_STATUS_PROP || 'signal_enroll_status';
    const eqFilter = filters.find((f) => f.propertyName === prop && f.operator === 'EQ');
    const eqVal = eqFilter ? eqFilter.value : null;
    const hasLTE = filters.some((f) => f.propertyName === 'hs_lastmodifieddate' && f.operator === 'LTE');
    const hasGTE = filters.some((f) => f.propertyName === 'hs_lastmodifieddate' && f.operator === 'GTE');
    const hasNotStatus = filters.some((f) => f.propertyName === prop && f.operator === 'NOT_HAS_PROPERTY');
    const hasSendDay = filters.some((f) => f.propertyName === 'send_day');

    // Stale checks have a date LTE filter
    if (eqVal === 'ready' && hasLTE) return jsonRes({ total: staleReady });
    if (eqVal === 'in_workflow' && hasLTE) return jsonRes({ total: staleWorkflow });

    // Recent enrollment checks have a date GTE filter
    if (eqVal === 'in_workflow' && hasGTE) return jsonRes({ total: recentInWorkflow });
    if (eqVal === 'enrolled' && hasGTE) return jsonRes({ total: recentEnrolled });

    // send_day + no status
    if (hasSendDay && hasNotStatus) return jsonRes({ total: sendDayNoStatus });

    // Status counts — single EQ filter, no date filter
    if (eqVal && !hasLTE && !hasGTE) return jsonRes({ total: counts[eqVal] || 0 });

    // NOT_HAS_PROPERTY (none status)
    if (hasNotStatus && !hasSendDay) return jsonRes({ total: counts.none || 0 });

    return jsonRes({ total: 0 });
  };
}

// In ESM, the monitor module is loaded once. freshMonitor just sets env and injects the
// mock fetch — there is no module-level state to reset in gate_monitor.js.
function freshMonitor(env = {}) {
  Object.assign(process.env, {
    HS_ENROLL_STATUS_PROP: 'signal_enroll_status',
    HUBSPOT_PRIVATE_APP_TOKEN: 'test-token',
    HS_BACKOFF_BASE_MS: '1',
    HS_DAILY_ENROLL_CAP: '0',
    HS_MONITOR_STALE_READY_HOURS: '24',
    HS_MONITOR_STALE_WORKFLOW_DAYS: '14',
    ...env,
  });
  return { audit };
}

// ── Tests ────────────────────────────────────────────────────────────────────

// 1. All zeros → 0 warnings
{
  global.fetch = makeFetch();
  const { audit: a } = freshMonitor();
  const { warnings } = await a();
  assert(warnings === 0, 'All-zero data → 0 warnings');
}

// 2. status_counts check runs and is present in results
{
  global.fetch = makeFetch();
  const { audit: a } = freshMonitor();
  const { results } = await a();
  assert(results.some((r) => r.check === 'status_counts'), 'status_counts check is present in results');
}

// 3. Correct status count values are reported
{
  global.fetch = makeFetch({ counts: { ready: 5, enrolled: 10 } });
  const { audit: a } = freshMonitor();
  const { results } = await a();
  const sc = results.find((r) => r.check === 'status_counts');
  assert(sc && sc.value && sc.value.ready === 5 && sc.value.enrolled === 10, 'Status counts reflect mocked values (ready=5, enrolled=10)');
}

// 4. staleReady > 0 → warning
{
  global.fetch = makeFetch({ staleReady: 2 });
  const { audit: a } = freshMonitor();
  const { results } = await a();
  const r = results.find((x) => x.check === 'stale_ready');
  assert(r && r.level === 'warning', 'staleReady=2 → warning on stale_ready check');
}

// 5. staleReady = 0 → info (no warning)
{
  global.fetch = makeFetch({ staleReady: 0 });
  const { audit: a } = freshMonitor();
  const { results } = await a();
  const r = results.find((x) => x.check === 'stale_ready');
  assert(r && r.level === 'info', 'staleReady=0 → info (not a warning)');
}

// 6. staleWorkflow > 0 → warning
{
  global.fetch = makeFetch({ staleWorkflow: 3 });
  const { audit: a } = freshMonitor();
  const { results } = await a();
  const r = results.find((x) => x.check === 'stale_in_workflow');
  assert(r && r.level === 'warning', 'staleWorkflow=3 → warning on stale_in_workflow check');
}

// 7. staleWorkflow = 0 → info (no warning)
{
  global.fetch = makeFetch({ staleWorkflow: 0 });
  const { audit: a } = freshMonitor();
  const { results } = await a();
  const r = results.find((x) => x.check === 'stale_in_workflow');
  assert(r && r.level === 'info', 'staleWorkflow=0 → info (not a warning)');
}

// 8. no_route > 0 → extra info result with check='no_route'
{
  global.fetch = makeFetch({ counts: { no_route: 5 } });
  const { audit: a } = freshMonitor();
  const { results } = await a();
  const r = results.find((x) => x.check === 'no_route');
  assert(r && r.level === 'info' && r.value === 5, 'no_route=5 → info result with value=5');
}

// 9. no_route = 0 → no no_route result (only status_counts present)
{
  global.fetch = makeFetch({ counts: { no_route: 0 } });
  const { audit: a } = freshMonitor();
  const { results } = await a();
  assert(!results.some((r) => r.check === 'no_route'), 'no_route=0 → no no_route result emitted');
}

// 10. sendDayNoStatus count is reflected in result value
{
  global.fetch = makeFetch({ sendDayNoStatus: 7 });
  const { audit: a } = freshMonitor();
  const { results } = await a();
  const r = results.find((x) => x.check === 'send_day_no_status');
  assert(r && r.value === 7, 'sendDayNoStatus=7 → send_day_no_status result value is 7');
}

// 11. HS_DAILY_ENROLL_CAP not set → skip message
{
  global.fetch = makeFetch({ recentInWorkflow: 50, recentEnrolled: 20 });
  const { audit: a } = freshMonitor({ HS_DAILY_ENROLL_CAP: '0' });
  const { results } = await a();
  const r = results.find((x) => x.check === 'recent_enrollments');
  assert(r && r.message.includes('not set'), 'Cap=0 → recent_enrollments message says "not set"');
}

// 12. Recent enrollments under cap → info (no warning)
{
  global.fetch = makeFetch({ recentInWorkflow: 5, recentEnrolled: 5 });   // total=10, threshold=24
  const { audit: a } = freshMonitor({ HS_DAILY_ENROLL_CAP: '20' });
  const { results } = await a();
  const r = results.find((x) => x.check === 'recent_enrollments');
  assert(r && r.level === 'info', 'recent=10, cap=20 → info (10 < 24)');
}

// 13. Recent enrollments over cap + 20% → warning
{
  global.fetch = makeFetch({ recentInWorkflow: 20, recentEnrolled: 10 }); // total=30, threshold=24
  const { audit: a } = freshMonitor({ HS_DAILY_ENROLL_CAP: '20' });
  const { results } = await a();
  const r = results.find((x) => x.check === 'recent_enrollments');
  assert(r && r.level === 'warning', 'recent=30, cap=20 → warning (30 > floor(20*1.2)=24)');
}

// 14. Search API throws → warning with check name in message
{
  let callCount = 0;
  global.fetch = async () => {
    callCount++;
    if (callCount === 1) throw new Error('Simulated network failure');
    return jsonRes({ total: 0 });
  };
  const { audit: a } = freshMonitor();
  const { results, warnings } = await a();
  const r = results.find((x) => x.check === 'status_counts' && x.level === 'warning');
  assert(r && r.message.includes('status_counts') && warnings >= 1, 'Search API throws → warning with check name in message');
}

// 15. Audit with multiple warnings returns warnings > 0; all-clear returns warnings === 0
{
  global.fetch = makeFetch({ staleReady: 1, staleWorkflow: 2 });
  const { audit: a } = freshMonitor();
  const { warnings } = await a();
  assert(warnings >= 2, 'staleReady=1 + staleWorkflow=2 → warnings >= 2');
}

// ── Summary ────────────────────────────────────────────────────────────────
console.log(`\n[test_gate_monitor] ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
