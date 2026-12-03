// scripts/gate_monitor.js
//
// Daily gate health check. Run after the enrollment queue on Railway.
//
// Run:  node scripts/gate_monitor.js
//
// Exit 0 = all clear. Exit 1 = at least one warning (check logs).
//
// Env vars (all optional):
//   HS_ENROLL_STATUS_PROP        — property name (default: signal_enroll_status)
//   HS_MONITOR_STALE_READY_HOURS — warn if 'ready' contact not picked up within N hours (default: 24)
//   HS_MONITOR_STALE_WORKFLOW_DAYS — warn if 'in_workflow' contact not updated in N days (default: 14)
//   HS_DAILY_ENROLL_CAP          — warn if recent enrollments exceed cap * 1.2 (default: 0 = skip)
//   HUBSPOT_PRIVATE_APP_TOKEN    — read by hubspot/hsHttp.js

import { fileURLToPath } from 'url';
import { hsRequest } from '../hubspot/hsHttp.js';

try { const { default: d } = await import('dotenv'); d.config(); } catch (_) { /* optional; Railway injects env directly */ }

const SEARCH_URL = 'https://api.hubapi.com/crm/v3/objects/contacts/search';
const STATUSES = ['ready', 'in_workflow', 'enrolled', 'no_route', 'legacy', 'skip'];

function statusProp() {
  return process.env.HS_ENROLL_STATUS_PROP || 'signal_enroll_status';
}

function staleReadyHours() {
  const n = parseInt(process.env.HS_MONITOR_STALE_READY_HOURS || '24', 10);
  return Number.isFinite(n) && n > 0 ? n : 24;
}

function staleWorkflowDays() {
  const n = parseInt(process.env.HS_MONITOR_STALE_WORKFLOW_DAYS || '14', 10);
  return Number.isFinite(n) && n > 0 ? n : 14;
}

function dailyEnrollCap() {
  const n = parseInt(process.env.HS_DAILY_ENROLL_CAP || '0', 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

async function countSearch(filters) {
  const data = await hsRequest('POST', SEARCH_URL, {
    limit: 1,
    filterGroups: [{ filters }],
    properties: [statusProp()],
  });
  return data.total || 0;
}

// Check 1: counts per status + null
async function checkStatusCounts(results) {
  const prop = statusProp();
  const counts = {};
  for (const s of STATUSES) {
    counts[s] = await countSearch([{ propertyName: prop, operator: 'EQ', value: s }]);
  }
  counts.none = await countSearch([{ propertyName: prop, operator: 'NOT_HAS_PROPERTY' }]);

  const summary = STATUSES.map((s) => `${s}=${counts[s]}`).join(', ') + `, none=${counts.none}`;
  results.push({ level: 'info', check: 'status_counts', message: `Status breakdown: ${summary}`, value: counts });

  if (counts.no_route > 0) {
    results.push({
      level: 'info',
      check: 'no_route',
      message: `${counts.no_route} contact(s) have status=no_route — review sequenceRouting.js`,
      value: counts.no_route,
    });
  }
}

// Check 2: contacts stuck as 'ready' for > N hours (hs_lastmodifieddate is the proxy)
async function checkStaleReady(results) {
  const prop = statusProp();
  const hours = staleReadyHours();
  const cutoffMs = Date.now() - hours * 60 * 60 * 1000;
  const count = await countSearch([
    { propertyName: prop, operator: 'EQ', value: 'ready' },
    { propertyName: 'hs_lastmodifieddate', operator: 'LTE', value: String(cutoffMs) },
  ]);
  if (count > 0) {
    results.push({
      level: 'warning',
      check: 'stale_ready',
      message: `${count} contact(s) stuck as 'ready' for >${hours}h — HubSpot enrollment workflow may be paused or misconfigured`,
      value: count,
    });
  } else {
    results.push({ level: 'info', check: 'stale_ready', message: `No contacts stuck as 'ready' for >${hours}h`, value: 0 });
  }
}

// Check 3: contacts stuck as 'in_workflow' for > N days
async function checkStaleInWorkflow(results) {
  const prop = statusProp();
  const days = staleWorkflowDays();
  const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
  const count = await countSearch([
    { propertyName: prop, operator: 'EQ', value: 'in_workflow' },
    { propertyName: 'hs_lastmodifieddate', operator: 'LTE', value: String(cutoffMs) },
  ]);
  if (count > 0) {
    results.push({
      level: 'warning',
      check: 'stale_in_workflow',
      message: `${count} contact(s) stuck as 'in_workflow' for >${days}d — sequence may not be updating the status when it finishes`,
      value: count,
    });
  } else {
    results.push({ level: 'info', check: 'stale_in_workflow', message: `No contacts stuck as 'in_workflow' for >${days}d`, value: 0 });
  }
}

// Check 4: recent enrollments in last 24h vs daily cap
// Proxy: contacts whose status changed to in_workflow|enrolled recently (via hs_lastmodifieddate).
async function checkRecentEnrollments(results) {
  const cap = dailyEnrollCap();
  if (!cap) {
    results.push({ level: 'info', check: 'recent_enrollments', message: 'HS_DAILY_ENROLL_CAP not set — skipping enrollment cap check' });
    return;
  }
  const prop = statusProp();
  const sinceMs = Date.now() - 24 * 60 * 60 * 1000;
  let total = 0;
  for (const s of ['in_workflow', 'enrolled']) {
    total += await countSearch([
      { propertyName: prop, operator: 'EQ', value: s },
      { propertyName: 'hs_lastmodifieddate', operator: 'GTE', value: String(sinceMs) },
    ]);
  }
  const threshold = Math.floor(cap * 1.2);
  if (total > threshold) {
    results.push({
      level: 'warning',
      check: 'recent_enrollments',
      message: `${total} enrollments in last 24h exceeds daily cap + 20% (${cap} * 1.2 = ${threshold}) — check for runaway releases`,
      value: total,
    });
  } else {
    results.push({
      level: 'info',
      check: 'recent_enrollments',
      message: `${total} enrollments in last 24h (daily cap: ${cap}, warning threshold: ${threshold})`,
      value: total,
    });
  }
}

// Check 5: contacts with send_day set but no status (pipeline-pending or missed backfill)
async function checkSendDayNoStatus(results) {
  const prop = statusProp();
  const count = await countSearch([
    { propertyName: 'send_day', operator: 'HAS_PROPERTY' },
    { propertyName: prop, operator: 'NOT_HAS_PROPERTY' },
  ]);
  results.push({
    level: 'info',
    check: 'send_day_no_status',
    message: `${count} contact(s) have send_day set but no ${prop} — pipeline-pending or pre-backfill contacts`,
    value: count,
  });
}

// Run all checks. Returns { results, warnings, errors }.
// Does NOT call process.exit() — only the script entry point does. Tests call audit() directly.
export async function audit() {
  const results = [];
  console.log(`[Monitor] Gate status audit. PROP=${statusProp()}, STALE_READY=${staleReadyHours()}h, STALE_WORKFLOW=${staleWorkflowDays()}d`);

  const checks = [
    { name: 'status_counts',      fn: () => checkStatusCounts(results) },
    { name: 'stale_ready',        fn: () => checkStaleReady(results) },
    { name: 'stale_in_workflow',  fn: () => checkStaleInWorkflow(results) },
    { name: 'recent_enrollments', fn: () => checkRecentEnrollments(results) },
    { name: 'send_day_no_status', fn: () => checkSendDayNoStatus(results) },
  ];

  for (const { name, fn } of checks) {
    try {
      await fn();
    } catch (err) {
      results.push({ level: 'warning', check: name, message: `Check '${name}' could not run: ${err.message}` });
      console.error(`[Monitor] [WARN] Check '${name}' failed: ${err.message}`);
    }
  }

  const warnings = results.filter((r) => r.level === 'warning').length;
  const errors = results.filter((r) => r.level === 'error').length;

  console.log('\n[Monitor] Results:');
  for (const r of results) {
    const tag = r.level === 'warning' ? 'WARN' : r.level === 'error' ? 'ERR ' : 'INFO';
    console.log(`  [${tag}] [${r.check}] ${r.message}`);
  }
  console.log(`\n[Monitor] Done. ${results.length - warnings - errors} info, ${warnings} warning(s), ${errors} error(s).`);

  return { results, warnings, errors };
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  audit()
    .then(({ warnings, errors }) => process.exit(warnings > 0 || errors > 0 ? 1 : 0))
    .catch((err) => {
      console.error('[Monitor] Fatal:', err.message);
      process.exit(1);
    });
}
