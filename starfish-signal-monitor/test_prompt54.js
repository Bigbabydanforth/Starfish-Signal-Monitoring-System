// test_prompt54.js — node test_prompt54.js   (no packages, no network: fetch is stubbed)

import assert from 'node:assert';
import crypto from 'node:crypto';

// Set env vars before any module reads them at call time
process.env.HUBSPOT_PRIVATE_APP_TOKEN = 'test-token-SECRET';
process.env.HS_BACKOFF_BASE_MS = '1';

import { parseRows } from './lib/sheetRows.js';
import { planManual, runManualImport, ownerIdFor } from './hubspot/manualOutreach.js';
import { planOoo, runOoo } from './hubspot/oooReenroll.js';
import { buildJwt, getAccessToken, authMethod } from './lib/sheetsClient.js';
import * as contactsApiModule from './hubspot/contactsApi.js';

let pass = 0, fail = 0;
async function t(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓  ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ✗  ${name}`);
    console.log(`     → ${e.message}`);
  }
}
function section(name) {
  console.log(`\n── ${name} ${'─'.repeat(Math.max(0, 58 - name.length))}`);
}
console.log('Prompt 54 test suite\n');

const DAY = 86400000;
const NOW = Date.parse('2026-11-10T12:00:00Z');
const ex  = (props, id = '1') => ({ id, properties: props });

function fakeApi(existingMap = new Map()) {
  const calls = { created: [], updated: [] };
  return {
    calls,
    batchReadByEmail: async () => existingMap,
    createContact:    async (p)     => { calls.created.push(p); return { id: 'new' }; },
    updateContact:    async (id, p) => { calls.updated.push([id, p]); },
  };
}

// ── sheet parsing ──────────────────────────────────────────────────────────────
section('Sheet parsing — header aliasing, email validation, deduplication');
await t('parseRows maps the real manual-sheet headers', () => {
  const r = parseRows([
    ['First Name', 'Last Name', 'Company Email', 'Job Title', 'Company Name', 'Company website URL', 'Notes'],
    ['Adam', 'Farver', 'Adam@Addition.life ', 'Investor', 'Addition LLC', 'https://addition.life', ''],
  ]);
  assert.strictEqual(r.records.length, 1);
  assert.strictEqual(r.records[0].email, 'adam@addition.life');
  assert.strictEqual(r.records[0].company, 'Addition LLC');
});
await t('parseRows maps the OOO sheet headers', () => {
  const r = parseRows([['First Name', 'Last Name', 'Email Address', 'Company'], ['Frank', 'Albanese', 'f@a.com', '']]);
  assert.strictEqual(r.records[0].email, 'f@a.com');
});
await t('parseRows rejects stray rows, bad emails, and lists duplicates (first wins)', () => {
  const r = parseRows([
    ['First Name', 'Email'],
    ['Harmon', ''],
    ['x', 'not-an-email'],
    ['A', 'a@b.com'],
    ['A2', 'A@B.com'],
    ['', ''],
    ['2026-09-24'],
  ]);
  assert.strictEqual(r.records.length, 1);
  assert.strictEqual(r.records[0].firstname, 'A');
  assert.deepStrictEqual(r.rejected.map((x) => x.reason).sort(), ['bad_email', 'no_email', 'no_email']);
  assert.strictEqual(r.duplicates.length, 1);
});
await t('parseRows reports a missing email column and an empty sheet', () => {
  assert.ok(parseRows([['First Name', 'Last Name']]).headerProblems.length);
  assert.ok(parseRows([]).headerProblems.length);
});
await t('parseRows handles short rows (Google drops trailing blank cells)', () => {
  const r = parseRows([['First Name', 'Last Name', 'Email Address', 'Company'], ['Justin', '', 'j@s.net']]);
  assert.strictEqual(r.records[0].company, '');
});

// ── manual outreach: planning ─────────────────────────────────────────────────
section('Manual outreach — planning (ownerIdFor, planManual per status)');
const rec = { rowNumber: 5, email: 'a@b.com', firstname: 'A', lastname: 'B', jobtitle: 'CMO', company: 'Co', website: 'https://co', owner: 'Cole' };
await t('new contact: created as skip + tagged, with owner, and with NO enrollment properties', () => {
  const p = planManual(rec, undefined);
  assert.strictEqual(p.action, 'create');
  assert.strictEqual(p.create.signal_enroll_status, 'skip');
  assert.strictEqual(p.create.manual_outreach, 'true');
  assert.strictEqual(p.create.hubspot_owner_id, '94771514');
  for (const k of ['send_day', 'ab_test_group', 'signal_type']) assert.ok(!(k in p.create), k);
});
await t('owner mapping: Cole, Andrew, unknown', () => {
  assert.strictEqual(ownerIdFor('Andrew'), '94771502');
  assert.strictEqual(ownerIdFor('Cole Smith'), '94771514');
  assert.strictEqual(ownerIdFor('Somebody'), null);
  assert.strictEqual(ownerIdFor(''), null);
});
for (const st of ['', 'ready', 'legacy', 'no_route']) {
  await t(`existing status "${st}" moves to skip`, () => {
    const p = planManual(rec, ex({ signal_enroll_status: st }));
    assert.strictEqual(p.action, 'update');
    assert.strictEqual(p.update.signal_enroll_status, 'skip');
  });
}
await t('in_workflow is never changed (tag only) and is flagged', () => {
  const p = planManual(rec, ex({ signal_enroll_status: 'in_workflow' }));
  assert.strictEqual(p.action, 'tag_only');
  assert.ok(!('signal_enroll_status' in p.update));
  assert.ok(/in_workflow/.test(p.flag));
});
await t('enrolled is never changed (tag only) and is flagged', () => {
  const p = planManual(rec, ex({ signal_enroll_status: 'enrolled' }));
  assert.ok(!('signal_enroll_status' in p.update));
  assert.ok(/enrolled/.test(p.flag));
});
await t('in_workflow already tagged and owned: conflict with zero writes', () => {
  const p = planManual(rec, ex({ signal_enroll_status: 'in_workflow', manual_outreach: 'true', hubspot_owner_id: '1' }));
  assert.strictEqual(p.action, 'conflict');
  assert.deepStrictEqual(p.update, {});
});
await t('unknown status (e.g. "Ready") is left untouched', () => {
  const p = planManual(rec, ex({ signal_enroll_status: 'Ready' }));
  assert.strictEqual(p.action, 'conflict');
  assert.deepStrictEqual(p.update, {});
});
await t('existing owner is never overwritten; empty owner is filled', () => {
  assert.ok(!('hubspot_owner_id' in planManual(rec, ex({ signal_enroll_status: '', hubspot_owner_id: '999' })).update));
  assert.strictEqual(planManual(rec, ex({ signal_enroll_status: '' })).update.hubspot_owner_id, '94771514');
});
await t('already skip + tagged + owned is a noop', () => {
  assert.strictEqual(planManual(rec, ex({ signal_enroll_status: 'skip', manual_outreach: 'true', hubspot_owner_id: '1' })).action, 'noop');
});

// ── manual outreach: runner ───────────────────────────────────────────────────
section('Manual outreach — runner (dry run, live writes, error isolation)');
await t('dry run (default) makes zero writes', async () => {
  const api = fakeApi(new Map([['b@b.com', ex({ signal_enroll_status: 'legacy' }, '7')]]));
  const s   = await runManualImport([rec, { ...rec, email: 'b@b.com' }], api);
  assert.strictEqual(api.calls.created.length + api.calls.updated.length, 0);
  assert.strictEqual(s.created, 1); assert.strictEqual(s.updated, 1); assert.strictEqual(s.dryRun, true);
});
await t('apply writes creates and updates; flagged contacts get no status change', async () => {
  const api = fakeApi(new Map([
    ['b@b.com', ex({ signal_enroll_status: 'legacy' }, '7')],
    ['c@b.com', ex({ signal_enroll_status: 'in_workflow', manual_outreach: 'true', hubspot_owner_id: '1' }, '8')],
    ['d@b.com', ex({ signal_enroll_status: 'enrolled' }, '9')],
  ]));
  const s = await runManualImport(
    [rec, { ...rec, email: 'b@b.com' }, { ...rec, email: 'c@b.com' }, { ...rec, email: 'd@b.com' }],
    api, { dryRun: false }
  );
  assert.strictEqual(api.calls.created.length, 1);
  assert.deepStrictEqual(api.calls.updated.map((x) => x[0]).sort(), ['7', '9']);
  const nine = api.calls.updated.find((x) => x[0] === '9')[1];
  assert.ok(!('signal_enroll_status' in nine));
  assert.strictEqual(s.conflicts, 1); assert.strictEqual(s.flags.length, 2);
});
await t('a failing write is counted as an error and does not stop the rest', async () => {
  const api = fakeApi();
  let n = 0;
  api.createContact = async (p) => { if (n++ === 0) throw new Error('boom'); api.calls.created.push(p); return { id: 'x' }; };
  const s = await runManualImport([rec, { ...rec, email: 'z@b.com' }], api, { dryRun: false });
  assert.strictEqual(s.errors, 1); assert.strictEqual(s.created, 1); assert.strictEqual(s.errorList[0].row, 5);
});
await t('running the import twice is idempotent (second run finds only noops)', async () => {
  const map = new Map();
  const api = fakeApi(map);
  api.createContact = async (p) => { map.set(p.email, ex({ ...p }, 'n')); return { id: 'n' }; };
  await runManualImport([rec], api, { dryRun: false });
  const s2 = await runManualImport([rec], api, { dryRun: false });
  assert.strictEqual(s2.noop, 1); assert.strictEqual(s2.created, 0);
});

// ── OOO: planning ─────────────────────────────────────────────────────────────
section('OOO — planning (eligibility, register, wait, release, hs_sequences_is_enrolled)');
const ctx = { nowMs: NOW, waitDays: 14, maxReenroll: 2, allowLegacy: false };
const iso  = (ms) => new Date(ms).toISOString().slice(0, 10);
const due  = (extra = {}) => ex({ signal_enroll_status: 'enrolled', send_day: '2', ooo_added_date: iso(NOW - 15 * DAY), ...extra });
await t('OOO: contact not in HubSpot is reported, never created', () => assert.strictEqual(planOoo(undefined, ctx).action, 'not_in_hubspot'));
await t('OOO: first sight registers the date (and does not release the same day)', () => {
  const p = planOoo(ex({ signal_enroll_status: 'enrolled', send_day: '2' }), ctx);
  assert.strictEqual(p.action, 'register');
  assert.strictEqual(p.update.ooo_added_date, iso(NOW));
  assert.ok(!('signal_enroll_status' in p.update));
});
await t('OOO: waits until the wait period has passed', () => {
  assert.strictEqual(planOoo(due({ ooo_added_date: iso(NOW - 13 * DAY) }), ctx).action, 'wait');
  assert.strictEqual(planOoo(due(), ctx).action, 'release');
});
await t('OOO: release sets ready and increments the counter', () => {
  const p = planOoo(due({ ooo_reenroll_count: '1' }), ctx);
  assert.strictEqual(p.update.signal_enroll_status, 'ready');
  assert.strictEqual(p.update.ooo_reenroll_count, '2');
});
await t('OOO: stops at the max number of re-enrollments', () => assert.strictEqual(planOoo(due({ ooo_reenroll_count: '2' }), ctx).action, 'max_reached'));
await t('OOO: accepts HubSpot date as a millisecond timestamp too', () => {
  assert.strictEqual(planOoo(due({ ooo_added_date: String(NOW - 20 * DAY) }), ctx).action, 'release');
});
for (const [st, why] of [['skip', 'manual'], ['no_route', 'none'], ['', 'unprocessed'], ['Enrolled', 'unknown']]) {
  await t(`OOO: status "${st}" (${why}) is never released`, () => assert.strictEqual(planOoo(due({ signal_enroll_status: st }), ctx).action, 'blocked'));
}
await t('OOO: ready/in_workflow are pending, not touched', () => {
  assert.strictEqual(planOoo(due({ signal_enroll_status: 'ready' }), ctx).action, 'pending');
  assert.strictEqual(planOoo(due({ signal_enroll_status: 'in_workflow' }), ctx).action, 'pending');
});
await t('OOO: legacy blocked by default, released only when allowed', () => {
  assert.strictEqual(planOoo(due({ signal_enroll_status: 'legacy' }), ctx).action, 'blocked');
  assert.strictEqual(planOoo(due({ signal_enroll_status: 'legacy' }), { ...ctx, allowLegacy: true }).action, 'release');
});
await t('OOO: empty status rescued by hs_sequences_is_enrolled', () => {
  assert.strictEqual(planOoo(ex({ signal_enroll_status: '', hs_sequences_is_enrolled: 'true', send_day: '2' }), ctx).action, 'register');
});
await t('OOO: legacy rescued by hs_sequences_is_enrolled even when OOO_ALLOW_LEGACY is off', () => {
  assert.strictEqual(planOoo(ex({ signal_enroll_status: 'legacy', hs_sequences_is_enrolled: 'true', send_day: '2' }), ctx).action, 'register');
});
await t('OOO: skip is never rescued by hs_sequences_is_enrolled', () => {
  assert.strictEqual(planOoo(due({ signal_enroll_status: 'skip', hs_sequences_is_enrolled: 'true' }), ctx).action, 'blocked');
});
await t('OOO: no send_day is flagged, not released', () => assert.strictEqual(planOoo(due({ send_day: '' }), ctx).action, 'no_send_day'));

// ── OOO: runner ───────────────────────────────────────────────────────────────
section('OOO — runner (cap, gate mode, pause, circuit breaker, idempotency)');
const mk    = (n, daysAgo) => ({ rec: { rowNumber: n + 1, email: `p${n}@x.com` }, ex: ex({ signal_enroll_status: 'enrolled', send_day: '1', ooo_added_date: iso(NOW - daysAgo * DAY) }, `id${n}`) });
const setup = (list) => ({ records: list.map((x) => x.rec), api: fakeApi(new Map(list.map((x) => [x.rec.email, x.ex]))) });
const base  = { mode: 'on', paused: false, nowMs: NOW, dailyMax: 2 };

await t('OOO runner: dry run (default) never writes', async () => {
  const { records, api } = setup([mk(1, 30), mk(2, 30)]);
  const s = await runOoo(records, api, { ...base });
  assert.strictEqual(api.calls.updated.length, 0); assert.strictEqual(s.would_release, 2);
});
await t('OOO runner: releases oldest-due first and respects the daily cap', async () => {
  const { records, api } = setup([mk(1, 16), mk(2, 40), mk(3, 25), mk(4, 20)]);
  const s = await runOoo(records, api, { ...base, dryRun: false });
  assert.strictEqual(s.released, 2); assert.strictEqual(s.deferred_cap, 2);
  assert.deepStrictEqual(api.calls.updated.map((x) => x[0]).sort(), ['id2', 'id3']);
});
await t('OOO runner: mode log or off makes zero writes', async () => {
  for (const mode of ['log', 'off', 'garbage']) {
    const { records, api } = setup([mk(1, 30)]);
    const s = await runOoo(records, api, { ...base, dryRun: false, mode });
    assert.strictEqual(api.calls.updated.length, 0, mode); assert.strictEqual(s.released, 0);
  }
});
await t('OOO runner: paused makes zero writes; unknown pause value fails closed', async () => {
  const { records, api } = setup([mk(1, 30)]);
  await runOoo(records, api, { ...base, dryRun: false, paused: true });
  await runOoo(records, api, { mode: 'on', nowMs: NOW, dryRun: false }); // paused omitted → treated as paused
  assert.strictEqual(api.calls.updated.length, 0);
});
await t('OOO runner: circuit breaker blocks releases but still registers dates', async () => {
  const list = [
    mk(1, 30),
    { rec: { rowNumber: 9, email: 'new@x.com' }, ex: ex({ signal_enroll_status: 'enrolled', send_day: '1' }, 'idn') },
  ];
  const { records, api } = setup(list);
  const s = await runOoo(records, api, { ...base, dryRun: false, breakerBlocked: true });
  assert.strictEqual(s.released, 0); assert.strictEqual(s.registered, 1);
  assert.deepStrictEqual(api.calls.updated.map((x) => x[0]), ['idn']);
});
await t('OOO runner: one failed write is an error, others continue', async () => {
  const { records, api } = setup([mk(1, 30), mk(2, 30)]);
  let n = 0; const orig = api.updateContact;
  api.updateContact = async (id, p) => { if (n++ === 0) throw new Error('boom'); return orig(id, p); };
  const s = await runOoo(records, api, { ...base, dryRun: false });
  assert.strictEqual(s.errors, 1); assert.strictEqual(s.released, 1);
});
await t('OOO runner: running twice does not double-release (count and status change)', async () => {
  const list = [mk(1, 30)];
  const { records, api } = setup(list);
  const map = new Map([[list[0].rec.email, list[0].ex]]);
  api.batchReadByEmail = async () => map;
  api.updateContact    = async (_id, p) => { Object.assign(map.get(list[0].rec.email).properties, p); };
  await runOoo(records, api, { ...base, dryRun: false });
  const s2 = await runOoo(records, api, { ...base, dryRun: false });
  assert.strictEqual(s2.released, 0); assert.strictEqual(s2.pending, 1);
});

// ── contacts API + auth (stubbed fetch) ───────────────────────────────────────
section('Contacts API + Google auth (stubbed fetch, no network)');
await t('contactsApi: batch read uses the email idProperty and chunks of 100', async () => {
  const seen = [];
  global.fetch = async (_url, init) => {
    seen.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ results: [{ id: '5', properties: { email: 'A@B.com', signal_enroll_status: 'skip' } }] }) };
  };
  const emails = Array.from({ length: 150 }, (_, i) => `e${i}@x.com`);
  const m = await contactsApiModule.batchReadByEmail(emails);
  assert.strictEqual(seen.length, 2);
  assert.strictEqual(seen[0].inputs.length, 100);
  assert.strictEqual(seen[0].idProperty, 'email');
  assert.strictEqual(m.get('a@b.com').id, '5');
});
await t('contactsApi: token never appears in a thrown error', async () => {
  global.fetch = async () => ({ ok: false, status: 400, headers: { get: () => null }, text: async () => 'bad request' });
  try {
    await contactsApiModule.updateContact('1', { a: 'b' });
    assert.fail('should throw');
  } catch (e) {
    assert.ok(!/SECRET/.test(e.message));
    assert.ok(/400/.test(e.message));
  }
});
await t('sheetsClient: JWT is a valid RS256 token for the right scope', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwt = buildJwt({ client_email: 'sa@p.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }, 1000);
  const [h, c, s] = jwt.split('.');
  const claim = JSON.parse(Buffer.from(c, 'base64').toString());
  assert.strictEqual(claim.scope, 'https://www.googleapis.com/auth/spreadsheets.readonly');
  assert.strictEqual(claim.exp, 4000);
  const v = crypto.createVerify('RSA-SHA256');
  v.update(`${h}.${c}`);
  assert.ok(v.verify(publicKey, Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64')));
});

const ENV      = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN', 'GOOGLE_SERVICE_ACCOUNT_JSON'];
const clearEnv = () => ENV.forEach((k) => delete process.env[k]);

await t('auth: OAuth refresh-token grant sends the right fields and returns the access token', async () => {
  clearEnv();
  process.env.GOOGLE_CLIENT_ID = 'cid'; process.env.GOOGLE_CLIENT_SECRET = 'csecret'; process.env.GOOGLE_REFRESH_TOKEN = 'rtoken';
  let sent;
  global.fetch = async (url, init) => { sent = { url, body: init.body.toString() }; return { ok: true, status: 200, json: async () => ({ access_token: 'AT' }) }; };
  assert.strictEqual(authMethod(), 'oauth');
  assert.strictEqual(await getAccessToken(), 'AT');
  assert.ok(/grant_type=refresh_token/.test(sent.body) && /client_id=cid/.test(sent.body) && /refresh_token=rtoken/.test(sent.body));
  assert.ok(/oauth2\.googleapis\.com\/token/.test(sent.url));
  clearEnv();
});
await t('auth: a failed OAuth refresh gives a clear error that leaks no secret', async () => {
  clearEnv();
  process.env.GOOGLE_CLIENT_ID = 'cid'; process.env.GOOGLE_CLIENT_SECRET = 'csecret-LEAK'; process.env.GOOGLE_REFRESH_TOKEN = 'rtoken-LEAK';
  global.fetch = async () => ({ ok: false, status: 400, text: async () => 'invalid_grant csecret-LEAK', json: async () => ({}) });
  try { await getAccessToken(); assert.fail('should throw'); } catch (e) {
    assert.ok(!/LEAK/.test(e.message));
    assert.ok(/400/.test(e.message));
    assert.ok(/regenerate/.test(e.message));
  }
  clearEnv();
});
await t('auth: no credentials at all is a clear error; service account is used when OAuth is incomplete', async () => {
  clearEnv();
  assert.strictEqual(authMethod(), null);
  await assert.rejects(getAccessToken(), /No Google credentials/);
  process.env.GOOGLE_CLIENT_ID = 'cid'; // incomplete OAuth: not used
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({
    client_email: 'sa@p.iam.gserviceaccount.com',
    private_key:  privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  assert.strictEqual(authMethod(), 'service_account');
  let body;
  global.fetch = async (_u, init) => { body = init.body.toString(); return { ok: true, status: 200, json: async () => ({ access_token: 'SA' }) }; };
  assert.strictEqual(await getAccessToken(), 'SA');
  assert.ok(/jwt-bearer/.test(body));
  clearEnv();
});

const total = pass + fail;
console.log(`\n${'─'.repeat(60)}`);
console.log(`  ${total} tests   ${pass} passed   ${fail ? fail + ' FAILED' : '0 failed ✓'}`);
if (fail) console.log(`  ✗ Fix the failing tests above before deploying.`);
console.log(`${'─'.repeat(60)}\n`);
process.exit(fail ? 1 : 0);
