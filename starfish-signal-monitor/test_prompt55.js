// test_prompt55.js — node test_prompt55.js   (no packages, no network: fetch is stubbed)

import assert from 'node:assert';
import crypto from 'node:crypto';

process.env.HUBSPOT_TOKEN = 'test-token-SECRET';
process.env.HS_BACKOFF_BASE_MS = '1';

import { parseRows } from './lib/sheetRows.js';
import { planManual, runManualImport, ownerIdFor } from './hubspot/manualOutreach.js';
import { planOoo, runOoo, missingEmails, emailPropNames } from './hubspot/oooReenroll.js';
import { buildJwt, getAccessToken, authMethod } from './lib/sheetsClient.js';
import * as D from './lib/oooDates.js';
import * as contactsApiModule from './hubspot/contactsApi.js';

let pass = 0, fail = 0;
async function t(name, fn) { try { await fn(); pass++; } catch (e) { fail++; console.log('FAIL:', name, '\n   ', e.message); } }
const DAY = 86400000;
const NOW = Date.parse('2026-11-10T12:00:00Z');
const ex = (props, id = '1') => ({ id, properties: props });

function fakeApi(existingMap = new Map()) {
  const calls = { created: [], updated: [] };
  return {
    calls,
    batchReadByEmail: async () => existingMap,
    createContact: async (p) => { calls.created.push(p); return { id: 'new' }; },
    updateContact: async (id, p) => { calls.updated.push([id, p]); },
    // default: every contact has all 10 emails intact (tests override this)
    readPropsByIds: async (ids) => new Map(ids.map((id) => [String(id), fullEmails()])),
  };
}
function fullEmails(skip = []) {
  const o = {};
  for (let n = 1; n <= 10; n++) { if (!skip.includes(n)) { o[`email_${n}_subject`] = `Subject ${n}`; o[`email_${n}_body`] = `Body ${n}`; } }
  return o;
}

(async () => {
  // ---------- sheet parsing ----------
  await t('parseRows maps the real manual-sheet headers', () => {
    const r = parseRows([['First Name', 'Last Name', 'Company Email', 'Job Title', 'Company Name', 'Company website URL', 'Notes'],
      ['Adam', 'Farver', 'Adam@Addition.life ', 'Investor', 'Addition LLC', 'https://addition.life', '']]);
    assert.strictEqual(r.records.length, 1);
    assert.strictEqual(r.records[0].email, 'adam@addition.life');
    assert.strictEqual(r.records[0].company, 'Addition LLC');
  });
  await t('parseRows maps the OOO sheet headers', () => {
    const r = parseRows([['First Name', 'Last Name', 'Email Address', 'Company'], ['Frank', 'Albanese', 'f@a.com', '']]);
    assert.strictEqual(r.records[0].email, 'f@a.com');
  });
  await t('parseRows rejects stray rows, bad emails, and lists duplicates (first wins)', () => {
    const r = parseRows([['First Name', 'Email'], ['Harmon', ''], ['x', 'not-an-email'], ['A', 'a@b.com'], ['A2', 'A@B.com'], ['', ''], ['2026-09-24']]);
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

  // ---------- manual outreach: planning ----------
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

  // ---------- manual outreach: runner ----------
  await t('dry run (default) makes zero writes', async () => {
    const api = fakeApi(new Map([['b@b.com', ex({ signal_enroll_status: 'legacy' }, '7')]]));
    const s = await runManualImport([rec, { ...rec, email: 'b@b.com' }], api);
    assert.strictEqual(api.calls.created.length + api.calls.updated.length, 0);
    assert.strictEqual(s.created, 1); assert.strictEqual(s.updated, 1); assert.strictEqual(s.dryRun, true);
  });
  await t('apply writes creates and updates; flagged contacts get no status change', async () => {
    const api = fakeApi(new Map([
      ['b@b.com', ex({ signal_enroll_status: 'legacy' }, '7')],
      ['c@b.com', ex({ signal_enroll_status: 'in_workflow', manual_outreach: 'true', hubspot_owner_id: '1' }, '8')],
      ['d@b.com', ex({ signal_enroll_status: 'enrolled' }, '9')],
    ]));
    const s = await runManualImport([rec, { ...rec, email: 'b@b.com' }, { ...rec, email: 'c@b.com' }, { ...rec, email: 'd@b.com' }], api, { dryRun: false });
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

  // ---------- OOO v2: dates ----------
  const ms = (s) => Date.parse(`${s}T00:00:00Z`);
  await t('sheet date: accepted formats', () => {
    for (const [raw, want] of [['11/24/2026', '2026-11-24'], ['1/5/2027', '2027-01-05'], ['11/24/26', '2026-11-24'], ['2026-11-24', '2026-11-24'],
      ['Nov 24, 2026', '2026-11-24'], ['November 24 2026', '2026-11-24'], ['24 November 2026', '2026-11-24'], ['  11/24/2026 ', '2026-11-24'], ['Dec 1st, 2026', '2026-12-01']]) {
      assert.strictEqual(D.parseSheetDate(raw).ms, ms(want), raw);
    }
  });
  await t('sheet date: blank is blank; day-first, impossible and junk dates are invalid (never guessed)', () => {
    assert.ok(D.parseSheetDate('').blank); assert.ok(D.parseSheetDate('   ').blank); assert.ok(D.parseSheetDate(undefined).blank);
    for (const raw of ['24/11/2026', '2/30/2026', '13/1/2026', 'soon', 'next week', '11/24', '2026-13-01', 'TBD']) assert.ok(D.parseSheetDate(raw).invalid, raw);
  });
  await t('withReturnDates adds ms or invalid flag', () => {
    const r = D.withReturnDates([{ returnDateRaw: '11/24/2026' }, { returnDateRaw: '' }, { returnDateRaw: 'x' }]);
    assert.strictEqual(r[0].returnDateMs, ms('2026-11-24')); assert.strictEqual(r[1].returnDateMs, null); assert.ok(!r[1].returnDateInvalid);
    assert.strictEqual(r[2].returnDateMs, null); assert.ok(r[2].returnDateInvalid);
  });
  await t('parseRows reads the Return Date column (and its aliases)', () => {
    const r = parseRows([['First Name', 'Email Address', 'Return Date'], ['A', 'a@b.com', '11/24/2026']]);
    assert.strictEqual(r.records[0].returnDateRaw, '11/24/2026');
    assert.strictEqual(parseRows([['Email', 'Return-to-office date'], ['a@b.com', '1/2/2027']]).records[0].returnDateRaw, '1/2/2027');
    assert.strictEqual(parseRows([['Email'], ['a@b.com']]).records[0].returnDateRaw, '');
  });
  await t('dropNewest drops the N highest row numbers, whatever the order', () => {
    const recs = [{ rowNumber: 5 }, { rowNumber: 2 }, { rowNumber: 9 }, { rowNumber: 3 }];
    const { kept, dropped } = D.dropNewest(recs, 2);
    assert.deepStrictEqual(dropped.map((x) => x.rowNumber).sort((a, b) => a - b), [5, 9]);
    assert.deepStrictEqual(kept.map((x) => x.rowNumber).sort((a, b) => a - b), [2, 3]);
    assert.strictEqual(D.dropNewest(recs, 0).kept.length, 4);
    assert.strictEqual(D.dropNewest(recs, 10).kept.length, 0);
    assert.strictEqual(D.dropNewest(recs, -3).kept.length, 4);
  });
  // ---------- OOO v2: planning ----------
  const ctx = { nowMs: NOW, bufferDays: 1, maxFollowups: 2, noDateMode: 'skip', noDateWaitDays: 14, inSequenceProp: 'hs_sequences_is_enrolled', abGroupProp: 'ab_test_group' };
  const iso = (m) => new Date(m).toISOString().slice(0, 10);
  const sheet = (daysAgo, extra = {}) => ({ rowNumber: 3, email: 'a@b.com', returnDateMs: NOW - daysAgo * DAY, returnDateInvalid: false, returnDateRaw: 'x', ...extra });
  const hs = (extra = {}) => ex({ signal_enroll_status: 'enrolled', send_day: '2', ab_test_group: 'Starfish', hs_sequences_is_enrolled: 'false', ...extra });
  await t('OOO: not in HubSpot is reported, never created', () => assert.strictEqual(planOoo(sheet(5), undefined, ctx).action, 'not_in_hubspot'));
  await t('OOO: past return date + not in a sequence = release (status -> ready, count+1, nothing else)', () => {
    const p = planOoo(sheet(5), hs(), ctx);
    assert.strictEqual(p.action, 'release');
    assert.deepStrictEqual(p.update, { signal_enroll_status: 'ready', ooo_reenroll_count: '1' });
  });
  await t('OOO: future return date waits; buffer day is respected', () => {
    assert.strictEqual(planOoo(sheet(-3), hs(), ctx).action, 'wait');
    assert.strictEqual(planOoo(sheet(0.5), hs(), ctx).action, 'wait');   // return date is today-ish: buffer 1 day not over
    assert.strictEqual(planOoo(sheet(1), hs(), ctx).action, 'release');  // exactly buffer days later
    assert.strictEqual(planOoo(sheet(0), hs(), { ...ctx, bufferDays: 0 }).action, 'release');
  });
  await t('OOO: still in a sequence = nothing happens (picked up next run)', () => {
    assert.strictEqual(planOoo(sheet(5), hs({ hs_sequences_is_enrolled: 'true' }), ctx).action, 'in_sequence');
    assert.strictEqual(planOoo(sheet(5), hs({ hs_sequences_is_enrolled: 'TRUE' }), ctx).action, 'in_sequence');
  });
  await t('OOO: unexpected in-sequence value fails closed; empty is treated as not in a sequence', () => {
    assert.strictEqual(planOoo(sheet(5), hs({ hs_sequences_is_enrolled: 'maybe' }), ctx).action, 'in_sequence_unknown');
    assert.strictEqual(planOoo(sheet(5), hs({ hs_sequences_is_enrolled: '' }), ctx).action, 'release');
  });
  await t('OOO: uses the configured in-sequence property name', () => {
    const c = { ...ctx, inSequenceProp: 'my_prop' };
    assert.strictEqual(planOoo(sheet(5), hs({ my_prop: 'true', hs_sequences_is_enrolled: 'false' }), c).action, 'in_sequence');
    assert.strictEqual(planOoo(sheet(5), hs({ hs_sequences_is_enrolled: 'true', my_prop: 'false' }), c).action, 'release');
  });
  await t('OOO: stops at the max number of follow-ups', () => {
    assert.strictEqual(planOoo(sheet(5), hs({ ooo_reenroll_count: '2' }), ctx).action, 'max_reached');
    assert.strictEqual(planOoo(sheet(5), hs({ ooo_reenroll_count: '1' }), ctx).update.ooo_reenroll_count, '2');
    assert.strictEqual(planOoo(sheet(5), hs({ ooo_reenroll_count: '1' }), { ...ctx, maxFollowups: 1 }).action, 'max_reached');
  });
  await t('OOO: blank sheet date -> nothing happens (default), even if an old HubSpot date property exists', () => {
    assert.strictEqual(planOoo(sheet(0, { returnDateMs: null }), hs(), ctx).action, 'no_date');
    assert.strictEqual(planOoo(sheet(0, { returnDateMs: null }), hs({ ooo_return_date: iso(NOW - 5 * DAY) }), ctx).action, 'no_date');
  });
  await t('OOO: only the sheet date counts (a HubSpot date is ignored)', () => {
    assert.strictEqual(planOoo(sheet(-10), hs({ ooo_return_date: iso(NOW - 20 * DAY) }), ctx).action, 'wait');
    assert.strictEqual(planOoo(sheet(5), hs({ ooo_return_date: iso(NOW + 20 * DAY) }), ctx).action, 'release');
  });
  await t('OOO: unreadable sheet date is reported, not guessed, not released', () => {
    assert.strictEqual(planOoo(sheet(0, { returnDateMs: null, returnDateInvalid: true }), hs(), ctx).action, 'bad_date');
  });
  await t('OOO: first_seen mode registers, then waits the days, then releases', () => {
    const c = { ...ctx, noDateMode: 'first_seen' };
    const r = sheet(0, { returnDateMs: null });
    assert.strictEqual(planOoo(r, hs(), c).action, 'register');
    assert.strictEqual(planOoo(r, hs(), c).update.ooo_added_date, iso(NOW));
    assert.strictEqual(planOoo(r, hs({ ooo_added_date: iso(NOW - 10 * DAY) }), c).action, 'wait');
    assert.strictEqual(planOoo(r, hs({ ooo_added_date: iso(NOW - 16 * DAY) }), c).action, 'release');
  });
  for (const [st, why] of [['skip', 'manual outreach'], ['no_route', 'no sequence'], ['', 'never processed'], ['weird', 'unknown']]) {
    await t(`OOO: status "${st}" (${why}) is never released`, () => assert.strictEqual(planOoo(sheet(5), hs({ signal_enroll_status: st }), ctx).action, 'blocked'));
  }
  await t('OOO: ready / in_workflow are pending, untouched', () => {
    assert.strictEqual(planOoo(sheet(5), hs({ signal_enroll_status: 'ready' }), ctx).action, 'pending');
    assert.strictEqual(planOoo(sheet(5), hs({ signal_enroll_status: 'in_workflow' }), ctx).action, 'pending');
  });
  await t('OOO: legacy contacts ARE released (legacy -> ready), and the old status is remembered for the report', () => {
    const p = planOoo(sheet(5), hs({ signal_enroll_status: 'legacy' }), ctx);
    assert.strictEqual(p.action, 'release'); assert.strictEqual(p.prevStatus, 'legacy');
    assert.strictEqual(planOoo(sheet(5), hs(), ctx).prevStatus, 'enrolled');
  });
  await t('OOO: empty send_day is flagged, not released (workflow would not enroll them)', () => {
    assert.strictEqual(planOoo(sheet(5), hs({ send_day: '' }), ctx).action, 'no_send_day');
    assert.strictEqual(planOoo(sheet(5), hs({ send_day: undefined }), ctx).action, 'no_send_day');
  });
  await t('OOO: A/B group must be Claude or Starfish (any case); anything else is blocked', () => {
    assert.strictEqual(planOoo(sheet(5), hs({ ab_test_group: 'claude' }), ctx).action, 'release');
    assert.strictEqual(planOoo(sheet(5), hs({ ab_test_group: ' STARFISH ' }), ctx).action, 'release');
    assert.strictEqual(planOoo(sheet(5), hs({ ab_test_group: '' }), ctx).action, 'blocked');
    assert.strictEqual(planOoo(sheet(5), hs({ ab_test_group: 'Other' }), ctx).action, 'blocked');
    assert.strictEqual(planOoo(sheet(5), hs({ ab_test_group: undefined }), ctx).action, 'blocked');
  });
  await t('OOO: only Claude-group contacts need the email check', () => {
    assert.strictEqual(planOoo(sheet(5), hs({ ab_test_group: 'Claude' }), ctx).needsEmailCheck, true);
    assert.strictEqual(planOoo(sheet(5), hs({ ab_test_group: 'Starfish' }), ctx).needsEmailCheck, false);
  });
  await t('emails: 20 property names, numbers 1-10, subject and body', () => {
    const n = emailPropNames();
    assert.strictEqual(n.length, 20); assert.ok(n.includes('email_1_subject') && n.includes('email_10_body') && n.includes('email_7_body'));
  });
  await t('emails: missingEmails finds empty, blank, null and absent ones', () => {
    assert.deepStrictEqual(missingEmails(fullEmails()), []);
    assert.deepStrictEqual(missingEmails(fullEmails([3])), [3]);
    assert.deepStrictEqual(missingEmails({ ...fullEmails(), email_4_body: '   ' }), [4]);
    assert.deepStrictEqual(missingEmails({ ...fullEmails(), email_6_subject: ' \n ' }), [6]);
    assert.deepStrictEqual(missingEmails({ ...fullEmails(), email_10_subject: null }), [10]);
    assert.deepStrictEqual(missingEmails({ ...fullEmails(), email_2_subject: '' , email_9_body: ''}), [2, 9]);
    assert.strictEqual(missingEmails({}).length, 10); assert.strictEqual(missingEmails(undefined).length, 10);
  });

  await t('OOO: blocked reasons are the specific ones (guards are real, not just the catch-all)', () => {
    assert.ok(/manual/.test(planOoo(sheet(5), hs({ signal_enroll_status: 'skip' }), ctx).reason));
    assert.ok(/never had a sequence/.test(planOoo(sheet(5), hs({ signal_enroll_status: 'no_route' }), ctx).reason));
    assert.ok(/never processed/.test(planOoo(sheet(5), hs({ signal_enroll_status: '' }), ctx).reason));
    assert.ok(/unrecognised/.test(planOoo(sheet(5), hs({ signal_enroll_status: 'weird' }), ctx).reason));
  });
  // ---------- OOO v2: runner ----------
  const mkRecs = (n, daysAgoFn = (i) => 5 + i) => Array.from({ length: n }, (_, i) => ({ rowNumber: i + 2, email: `p${i}@x.com`, returnDateMs: NOW - daysAgoFn(i) * DAY, returnDateInvalid: false, returnDateRaw: 'x' }));
  const mkMap = (recs, props = {}) => new Map(recs.map((r, i) => [r.email, ex({ signal_enroll_status: 'enrolled', send_day: '2', ab_test_group: 'Starfish', hs_sequences_is_enrolled: 'false', ...props }, String(i))]));
  const base = { mode: 'on', paused: false, nowMs: NOW, dryRun: false };
  await t('OOO runner: dry run (default) never writes and counts would_release', async () => {
    const recs = mkRecs(3); const api = fakeApi(mkMap(recs));
    const s = await runOoo(recs, api, { mode: 'on', paused: false, nowMs: NOW });
    assert.strictEqual(api.calls.updated.length, 0); assert.strictEqual(s.would_release, 3); assert.strictEqual(s.released, 0); assert.ok(s.dryRun);
  });
  await t('OOO runner: confirm releases due contacts with the right properties', async () => {
    const recs = mkRecs(2); const api = fakeApi(mkMap(recs));
    const s = await runOoo(recs, api, base);
    assert.strictEqual(s.released, 2); assert.strictEqual(api.calls.updated.length, 2);
    assert.deepStrictEqual(api.calls.updated[0][1], { signal_enroll_status: 'ready', ooo_reenroll_count: '1' });
  });
  await t('OOO runner: oldest return date first, and the daily cap holds', async () => {
    const recs = mkRecs(6, (i) => 5 + i * 3); const api = fakeApi(mkMap(recs));
    const s = await runOoo(recs, api, { ...base, dailyMax: 2 });
    assert.strictEqual(s.released, 2); assert.strictEqual(s.deferred_cap, 4);
    assert.deepStrictEqual(api.calls.updated.map((c) => c[0]).sort(), ['4', '5']); // the two longest-past return dates
  });
  await t('OOO runner: dailyMax 0 releases nobody', async () => {
    const recs = mkRecs(2); const api = fakeApi(mkMap(recs));
    const s = await runOoo(recs, api, { ...base, dailyMax: 0 });
    assert.strictEqual(api.calls.updated.length, 0); assert.strictEqual(s.deferred_cap, 2);
  });
  await t('OOO runner: mode log or off makes zero writes', async () => {
    for (const mode of ['log', 'off', 'bogus', undefined]) {
      const recs = mkRecs(2); const api = fakeApi(mkMap(recs));
      const s = await runOoo(recs, api, { ...base, mode });
      assert.strictEqual(api.calls.updated.length, 0, String(mode)); assert.strictEqual(s.would_release, 2);
    }
  });
  await t('OOO runner: paused makes zero writes; paused omitted fails closed', async () => {
    const recs = mkRecs(2); const api = fakeApi(mkMap(recs));
    await runOoo(recs, api, { ...base, paused: true });
    await runOoo(recs, api, { mode: 'on', nowMs: NOW, dryRun: false });
    assert.strictEqual(api.calls.updated.length, 0);
  });
  await t('OOO runner: circuit breaker blocks releases', async () => {
    const recs = mkRecs(2); const api = fakeApi(mkMap(recs));
    const s = await runOoo(recs, api, { ...base, breakerBlocked: true });
    assert.strictEqual(api.calls.updated.length, 0); assert.strictEqual(s.would_release, 2);
  });
  await t('OOO runner: only people outside a sequence are released; in-sequence people are counted', async () => {
    const recs = mkRecs(3); const m = mkMap(recs); m.get('p1@x.com').properties.hs_sequences_is_enrolled = 'true';
    const api = fakeApi(m); const s = await runOoo(recs, api, base);
    assert.strictEqual(s.released, 2); assert.strictEqual(s.in_sequence, 1);
    assert.ok(!api.calls.updated.some((c) => c[0] === '1'));
  });
  await t('OOO runner: future dates wait, blank dates counted, bad dates reported', async () => {
    const recs = mkRecs(4, (i) => [5, -5, 0, 5][i]);
    recs[2].returnDateMs = null; recs[3].returnDateMs = null; recs[3].returnDateInvalid = true; recs[3].returnDateRaw = '24/11/2026';
    const api = fakeApi(mkMap(recs)); const s = await runOoo(recs, api, base);
    assert.strictEqual(s.released, 1); assert.strictEqual(s.waiting, 1); assert.strictEqual(s.no_date, 1); assert.strictEqual(s.bad_date, 1);
    assert.ok(s.notes.some((n) => /24\/11\/2026/.test(n)));
  });
  await t('OOO runner: not-in-HubSpot contacts are reported, nothing created', async () => {
    const recs = mkRecs(2); const api = fakeApi(new Map());
    const s = await runOoo(recs, api, base);
    assert.strictEqual(s.not_in_hubspot, 2); assert.strictEqual(api.calls.created.length, 0); assert.strictEqual(api.calls.updated.length, 0);
  });
  await t('OOO runner: one failed write is an error, others continue', async () => {
    const recs = mkRecs(3); const api = fakeApi(mkMap(recs));
    let n = 0; api.updateContact = async (id, p) => { n++; if (n === 2) throw new Error('boom'); api.calls.updated.push([id, p]); };
    const s = await runOoo(recs, api, base);
    assert.strictEqual(s.errors, 1); assert.strictEqual(s.released, 2); assert.strictEqual(s.errorList[0].error, 'boom');
  });
  await t('OOO runner: running twice does not double-release (status is now ready -> pending)', async () => {
    const recs = mkRecs(1); const map = mkMap(recs); const api = fakeApi(map);
    api.updateContact = async (id, p) => { api.calls.updated.push([id, p]); Object.assign(map.get('p0@x.com').properties, p); };
    await runOoo(recs, api, base);
    const s2 = await runOoo(recs, api, base);
    assert.strictEqual(api.calls.updated.length, 1); assert.strictEqual(s2.pending, 1); assert.strictEqual(s2.released, 0);
  });
  await t('OOO runner: after the workflow unticks the box and the sequence ends, count blocks a repeat at the default max of 1', async () => {
    const recs = mkRecs(1); const m = mkMap(recs, { ooo_reenroll_count: '1' });
    const s = await runOoo(recs, fakeApi(m), { ...base, maxFollowups: 1 });
    assert.strictEqual(s.max_reached, 1); assert.strictEqual(s.released, 0);
  });
  await t('OOO runner: first_seen register only writes in confirm mode', async () => {
    const recs = mkRecs(1); recs[0].returnDateMs = null;
    const a1 = fakeApi(mkMap(recs)); await runOoo(recs, a1, { mode: 'on', paused: false, nowMs: NOW, noDateMode: 'first_seen' });
    assert.strictEqual(a1.calls.updated.length, 0);
    const a2 = fakeApi(mkMap(recs)); const s = await runOoo(recs, a2, { ...base, noDateMode: 'first_seen' });
    assert.strictEqual(s.registered, 1); assert.deepStrictEqual(a2.calls.updated[0][1], { ooo_added_date: iso(NOW) });
  });

  await t('OOO runner: Claude contacts with all 10 emails are released; with a missing email they are held back and listed', async () => {
    const recs = mkRecs(3); const m = mkMap(recs, { ab_test_group: 'Claude' }); const api = fakeApi(m);
    api.readPropsByIds = async (ids) => new Map(ids.map((id) => [String(id), id === '1' ? fullEmails([5]) : fullEmails()]));
    const s = await runOoo(recs, api, base);
    assert.strictEqual(s.released, 2); assert.strictEqual(s.emails_incomplete, 1);
    assert.deepStrictEqual(s.needEmailGeneration.map((x) => x.email), ['p1@x.com']);
    assert.ok(!api.calls.updated.some((c) => c[0] === '1'));
    assert.ok(s.notes.some((n) => /emails missing: 5/.test(n)));
  });
  await t('OOO runner: Starfish contacts are never email-checked (emails live in the sequence)', async () => {
    const recs = mkRecs(2); const api = fakeApi(mkMap(recs)); let asked = 0;
    api.readPropsByIds = async () => { asked++; return new Map(); };
    const s = await runOoo(recs, api, base);
    assert.strictEqual(asked, 0); assert.strictEqual(s.released, 2);
  });
  await t('OOO runner: only release candidates are email-checked (not waiting / in-sequence people)', async () => {
    const recs = mkRecs(3, (i) => [5, -5, 5][i]); const m = mkMap(recs, { ab_test_group: 'Claude' }); m.get('p2@x.com').properties.hs_sequences_is_enrolled = 'true';
    const api = fakeApi(m); let asked = [];
    api.readPropsByIds = async (ids) => { asked = ids; return new Map(ids.map((id) => [String(id), fullEmails()])); };
    await runOoo(recs, api, base);
    assert.deepStrictEqual(asked, ['0']);
  });
  await t('OOO runner: if the email check itself fails, no Claude contact is released (fail closed)', async () => {
    const recs = mkRecs(2); const api = fakeApi(mkMap(recs, { ab_test_group: 'Claude' }));
    api.readPropsByIds = async () => { throw new Error('HubSpot 500'); };
    const s = await runOoo(recs, api, base);
    assert.strictEqual(api.calls.updated.length, 0); assert.strictEqual(s.released, 0); assert.ok(s.errors >= 1);
  });
  await t('OOO runner: a contact missing from the email answer is not released', async () => {
    const recs = mkRecs(1); const api = fakeApi(mkMap(recs, { ab_test_group: 'Claude' }));
    api.readPropsByIds = async () => new Map();
    const s = await runOoo(recs, api, base);
    assert.strictEqual(s.released, 0); assert.strictEqual(s.emails_incomplete, 1);
  });
  await t('OOO runner: held-back (incomplete) Claude contacts do not use up the daily cap', async () => {
    const recs = mkRecs(3, (i) => 20 - i); const m = mkMap(recs, { ab_test_group: 'Claude' }); const api = fakeApi(m);
    api.readPropsByIds = async (ids) => new Map(ids.map((id) => [String(id), id === '0' ? fullEmails([1]) : fullEmails()]));
    const s = await runOoo(recs, api, { ...base, dailyMax: 1 });
    assert.strictEqual(s.released, 1); assert.strictEqual(s.deferred_cap, 1); assert.strictEqual(s.emails_incomplete, 1);
  });
  await t('OOO runner: dry run still checks emails but writes nothing', async () => {
    const recs = mkRecs(2); const api = fakeApi(mkMap(recs, { ab_test_group: 'Claude' }));
    const s = await runOoo(recs, api, { mode: 'on', paused: false, nowMs: NOW });
    assert.strictEqual(api.calls.updated.length, 0); assert.strictEqual(s.would_release, 2);
  });
  await t('OOO runner: legacy and enrolled are both released; skip / no_route / empty are not; report remembers the old status', async () => {
    const recs = mkRecs(5); const m = mkMap(recs);
    ['legacy', 'enrolled', 'skip', 'no_route', ''].forEach((st, i) => { m.get(`p${i}@x.com`).properties.signal_enroll_status = st; });
    const api = fakeApi(m); const s = await runOoo(recs, api, base);
    assert.strictEqual(s.released, 2); assert.strictEqual(s.blocked, 3);
    assert.deepStrictEqual(s.releasedList.map((x) => x.prevStatus).sort(), ['enrolled', 'legacy']);
  });
  await t('OOO runner: empty send_day is reported and not released', async () => {
    const recs = mkRecs(2); const m = mkMap(recs); m.get('p0@x.com').properties.send_day = '';
    const api = fakeApi(m); const s = await runOoo(recs, api, base);
    assert.strictEqual(s.no_send_day, 1); assert.strictEqual(s.released, 1);
  });

  await t('contactsApi: propertyExists is true on 200, false on 404, and throws on anything else', async () => {
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ name: 'x' }) });
    assert.strictEqual(await contactsApiModule.propertyExists('x'), true);
    global.fetch = async () => ({ ok: false, status: 404, headers: { get: () => null }, text: async () => 'nope' });
    assert.strictEqual(await contactsApiModule.propertyExists('x'), false);
    global.fetch = async () => ({ ok: false, status: 403, headers: { get: () => null }, text: async () => 'missing scope' });
    await assert.rejects(contactsApiModule.propertyExists('x'), /403/);
  });
  await t('contactsApi: readPropsByIds reads by id in chunks of 100 and returns a Map by id', async () => {
    const seen = [];
    global.fetch = async (url, init) => { const b = JSON.parse(init.body); seen.push(b); return { ok: true, status: 200, json: async () => ({ results: b.inputs.map((x) => ({ id: x.id, properties: { email_1_subject: 'S' + x.id } })) }) }; };
    const m = await contactsApiModule.readPropsByIds(Array.from({ length: 120 }, (_, i) => i), ['email_1_subject']);
    assert.strictEqual(seen.length, 2); assert.strictEqual(seen[0].inputs.length, 100); assert.ok(!('idProperty' in seen[0]));
    assert.deepStrictEqual(seen[0].properties, ['email_1_subject']); assert.strictEqual(m.get('7').email_1_subject, 'S7'); assert.strictEqual(m.size, 120);
  });
  await t('contactsApi: batch read asks for the OOO properties', () => {
    for (const p of ['ooo_reenroll_count', contactsApiModule.IN_SEQUENCE_PROP, contactsApiModule.AB_GROUP_PROP, 'send_day', 'signal_enroll_status']) assert.ok(contactsApiModule.READ_PROPS.includes(p), p);
  });

  // ---------- contacts API + auth (stubbed fetch) ----------
  await t('contactsApi: batch read uses the email idProperty and chunks of 100', async () => {
    const seen = [];
    global.fetch = async (url, init) => { seen.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ results: [{ id: '5', properties: { email: 'A@B.com', signal_enroll_status: 'skip' } }] }) }; };
    const emails = Array.from({ length: 150 }, (_, i) => `e${i}@x.com`);
    const m = await contactsApiModule.batchReadByEmail(emails);
    assert.strictEqual(seen.length, 2); assert.strictEqual(seen[0].inputs.length, 100); assert.strictEqual(seen[0].idProperty, 'email');
    assert.strictEqual(m.get('a@b.com').id, '5');
  });
  await t('contactsApi: token never appears in a thrown error', async () => {
    global.fetch = async () => ({ ok: false, status: 400, headers: { get: () => null }, text: async () => 'bad request' });
    try { await contactsApiModule.updateContact('1', { a: 'b' }); assert.fail('should throw'); } catch (e) { assert.ok(!/SECRET/.test(e.message)); assert.ok(/400/.test(e.message)); }
  });
  await t('sheetsClient: JWT is a valid RS256 token for the right scope', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwt = buildJwt({ client_email: 'sa@p.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }, 1000);
    const [h, c, s] = jwt.split('.');
    const claim = JSON.parse(Buffer.from(c, 'base64').toString());
    assert.strictEqual(claim.scope, 'https://www.googleapis.com/auth/spreadsheets.readonly');
    assert.strictEqual(claim.exp, 4000);
    const v = crypto.createVerify('RSA-SHA256'); v.update(`${h}.${c}`);
    assert.ok(v.verify(publicKey, Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64')));
  });

  const ENV = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN', 'GOOGLE_SERVICE_ACCOUNT_JSON'];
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
    try { await getAccessToken(); assert.fail('should throw'); } catch (e) { assert.ok(!/LEAK/.test(e.message)); assert.ok(/400/.test(e.message)); assert.ok(/7 days/.test(e.message)); }
    clearEnv();
  });
  await t('auth: no credentials at all is a clear error; service account is used when OAuth is incomplete', async () => {
    clearEnv();
    assert.strictEqual(authMethod(), null);
    await assert.rejects(getAccessToken(), /No Google credentials/);
    process.env.GOOGLE_CLIENT_ID = 'cid'; // incomplete OAuth set: not used
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: 'sa@p.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
    assert.strictEqual(authMethod(), 'service_account');
    let body;
    global.fetch = async (u, init) => { body = init.body.toString(); return { ok: true, status: 200, json: async () => ({ access_token: 'SA' }) }; };
    assert.strictEqual(await getAccessToken(), 'SA');
    assert.ok(/jwt-bearer/.test(body));
    clearEnv();
  });

  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
