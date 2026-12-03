// hubspot/oooReenroll.js  (v3 — Way 2: the existing gated workflow does the enrolling)
//
// The OOO Google Sheet lists people who sent an automatic reply. For each one the script asks:
//   1. Is the person in HubSpot with status `enrolled` or `legacy`? (never skip / no_route / empty / ready / in_workflow)
//   2. Is `send_day` filled in? (the workflow trigger needs it; without it the status would sit at `ready` and nothing would happen)
//   3. Is the A/B group Claude or Starfish? Claude contacts must have all 10 emails (subject + body) intact.
//   4. Is the person NOT in a sequence right now? (a running sequence finishes first; checked again next run)
//   5. Has the Return Date (+ buffer) passed?
//   6. Fewer than the allowed follow-ups so far, and today's cap not used up?
// If all are yes, the ONLY write is: signal_enroll_status = `ready` (+ ooo_reenroll_count + 1).
// The gated workflow (Re-enroll must be ON there) picks the contact up and chooses the right sequence.
// Dry run is the default. Writes need: !dryRun AND mode 'on' AND not paused.

import { toMs, iso, DAY_MS } from '../lib/oooDates.js';

const ELIGIBLE = new Set(['enrolled', 'legacy']);

// Names of the 20 email properties. HubSpot internal names are lowercase. [VERIFY in your portal]
function emailPropNames() {
  const out = [];
  for (let n = 1; n <= 10; n++) out.push(`email_${n}_subject`, `email_${n}_body`);
  return out;
}

// Pure. Returns the numbers (1..10) whose subject or body is empty.
function missingEmails(props) {
  const p = props || {};
  const missing = [];
  for (let n = 1; n <= 10; n++) {
    const s = String(p[`email_${n}_subject`] == null ? '' : p[`email_${n}_subject`]).trim();
    const b = String(p[`email_${n}_body`] == null ? '' : p[`email_${n}_body`]).trim();
    if (!s || !b) missing.push(n);
  }
  return missing;
}

const groupOf = (v) => String(v == null ? '' : v).trim().toLowerCase();

// Pure. rec: sheet record. existing: { id, properties } | undefined.
// ctx: { nowMs, bufferDays, maxFollowups, noDateMode, noDateWaitDays, inSequenceProp, abGroupProp }
// Returns { action, reason?, update?, dueMs?, needsEmailCheck? }
function planOoo(rec, existing, ctx) {
  if (!existing) return { action: 'not_in_hubspot', reason: 'not found in HubSpot' };
  const p = existing.properties || {};
  const status = String(p.signal_enroll_status || '').trim();

  if (status === 'skip') return { action: 'blocked', reason: 'skip (manual outreach)' };
  if (status === 'no_route') return { action: 'blocked', reason: 'no_route (never had a sequence)' };
  if (status === '') return { action: 'blocked', reason: 'no status (never processed by the gate)' };
  if (status === 'ready' || status === 'in_workflow') return { action: 'pending', reason: status };
  if (!ELIGIBLE.has(status)) return { action: 'blocked', reason: `unrecognised status "${status}"` };

  const count = Number(p.ooo_reenroll_count || 0) || 0;
  if (count >= ctx.maxFollowups) return { action: 'max_reached', reason: `already followed up ${count} time(s)` };

  if (p.send_day === undefined || p.send_day === null || String(p.send_day).trim() === '') {
    return { action: 'no_send_day', reason: 'send_day is empty, so the workflow would not enroll them' };
  }

  const group = groupOf(p[ctx.abGroupProp]);
  if (group !== 'claude' && group !== 'starfish') {
    return { action: 'blocked', reason: `A/B group is "${group}" (expected Claude or Starfish)` };
  }

  // Is the contact in a sequence right now? Fail closed: only an explicit "false" (or empty) lets them through.
  const inSeq = String(p[ctx.inSequenceProp] == null ? '' : p[ctx.inSequenceProp]).trim().toLowerCase();
  if (inSeq === 'true') return { action: 'in_sequence', reason: 'still in a sequence; will be checked next run' };
  if (inSeq !== 'false' && inSeq !== '') return { action: 'in_sequence_unknown', reason: `unexpected ${ctx.inSequenceProp} value "${inSeq}"` };

  if (rec && rec.returnDateInvalid) return { action: 'bad_date', reason: 'Return Date could not be read (use M/D/YYYY, e.g. 11/24/2026)' };

  let baseMs = rec && Number.isFinite(rec.returnDateMs) ? rec.returnDateMs : null;
  if (baseMs === null) {
    if (ctx.noDateMode === 'first_seen') {
      const added = toMs(p.ooo_added_date);
      if (added === null) return { action: 'register', update: { ooo_added_date: iso(ctx.nowMs) } };
      baseMs = added + ctx.noDateWaitDays * DAY_MS;
    } else {
      return { action: 'no_date', reason: 'no Return Date in the sheet yet' };
    }
  }

  const dueMs = baseMs + ctx.bufferDays * DAY_MS;
  if (ctx.nowMs < dueMs) return { action: 'wait', dueMs };

  return {
    action: 'release', dueMs, needsEmailCheck: group === 'claude', group, prevStatus: status,
    update: { signal_enroll_status: 'ready', ooo_reenroll_count: String(count + 1) },
  };
}

const nn = (v, d) => (Number.isFinite(v) && v >= 0 ? v : d);

// runOoo(records, api, opts). api needs: batchReadByEmail, updateContact, readPropsByIds(ids, props) -> Map<id, props>
async function runOoo(records, api, opts = {}) {
  const o = {
    dryRun: opts.dryRun !== false,
    mode: opts.mode || 'off',
    paused: opts.paused !== false,
    breakerBlocked: !!opts.breakerBlocked,
    nowMs: opts.nowMs || Date.now(),
    bufferDays: nn(opts.bufferDays, 1),
    maxFollowups: nn(opts.maxFollowups, 1),
    dailyMax: nn(opts.dailyMax, 50),
    noDateMode: opts.noDateMode === 'first_seen' ? 'first_seen' : 'skip',
    noDateWaitDays: nn(opts.noDateWaitDays, 14),
    inSequenceProp: opts.inSequenceProp || 'hs_sequences_is_enrolled',
    abGroupProp: opts.abGroupProp || 'ab_test_group',
  };
  const log = opts.log || (() => {});
  const autoGen = typeof opts.generateMissingEmails === 'function' ? opts.generateMissingEmails : null;
  const canWrite = !o.dryRun && o.mode === 'on' && !o.paused;
  const canRelease = canWrite && !o.breakerBlocked;
  const s = {
    total: records.length, released: 0, would_release: 0, deferred_cap: 0, waiting: 0, pending: 0,
    in_sequence: 0, in_sequence_unknown: 0, no_date: 0, bad_date: 0, no_send_day: 0, emails_incomplete: 0,
    emails_generated: 0, blocked: 0, not_in_hubspot: 0, max_reached: 0, registered: 0, errors: 0,
    dryRun: o.dryRun, canWrite, canRelease, notes: [], errorList: [], releasedList: [], needEmailGeneration: [],
  };
  if (!o.dryRun && o.mode !== 'on') s.notes.push(`HS_GATE_MODE is "${o.mode}": no writes were made`);
  if (!o.dryRun && o.paused) s.notes.push('HS_ENROLL_PAUSE is set: no writes were made');
  if (canWrite && o.breakerBlocked) s.notes.push('circuit breaker is blocking: nothing was released');

  const existing = await api.batchReadByEmail(records.map((r) => r.email));
  const plans = records.map((rec) => ({ rec, ex: existing.get(rec.email), plan: planOoo(rec, existing.get(rec.email), o) }));

  // Claude-group contacts that are otherwise ready: check all 10 emails are intact (read only).
  const toCheck = plans.filter((x) => x.plan.action === 'release' && x.plan.needsEmailCheck);
  if (toCheck.length) {
    let emailProps = new Map();
    try {
      emailProps = await api.readPropsByIds(toCheck.map((x) => x.ex.id), emailPropNames());
    } catch (err) {
      // Cannot verify emails -> release none of them (fail closed).
      for (const x of toCheck) x.plan = { action: 'emails_unverified', reason: 'could not read email properties' };
      s.errors++; s.errorList.push({ row: null, email: null, error: `email check failed: ${String(err.message || err).slice(0, 160)}` });
    }
    for (const x of toCheck) {
      if (x.plan.action !== 'release') continue;
      const props = emailProps.get(String(x.ex.id));
      const missing = props ? missingEmails(props) : [1];
      if (missing.length) {
        if (autoGen && canRelease && props) {
          x.plan = { ...x.plan, needsGeneration: true, missingNums: missing };
        } else {
          x.plan = { action: 'emails_incomplete', reason: `Claude group but emails missing: ${props ? missing.join(',') : 'contact not returned'}` };
        }
      }
    }
  }

  // Oldest-due first, so the cap always serves the people who have waited longest.
  const releases = plans.filter((x) => x.plan.action === 'release').sort((a, b) => a.plan.dueMs - b.plan.dueMs);
  const allowed = new Set(releases.slice(0, o.dailyMax));

  for (const x of plans) {
    const { rec, ex, plan } = x;
    try {
      switch (plan.action) {
        case 'not_in_hubspot': s.not_in_hubspot++; s.notes.push(`row ${rec.rowNumber} ${rec.email}: not in HubSpot`); break;
        case 'blocked': s.blocked++; break;
        case 'pending': s.pending++; break;
        case 'wait': s.waiting++; break;
        case 'max_reached': s.max_reached++; break;
        case 'in_sequence': s.in_sequence++; break;
        case 'in_sequence_unknown': s.in_sequence_unknown++; s.notes.push(`row ${rec.rowNumber} ${rec.email}: ${plan.reason}`); break;
        case 'no_date': s.no_date++; break;
        case 'no_send_day': s.no_send_day++; s.notes.push(`row ${rec.rowNumber} ${rec.email}: ${plan.reason}`); break;
        case 'bad_date': s.bad_date++; s.notes.push(`row ${rec.rowNumber} ${rec.email}: ${plan.reason} (raw "${rec.returnDateRaw}")`); break;
        case 'emails_incomplete':
          s.emails_incomplete++; s.needEmailGeneration.push({ row: rec.rowNumber, email: rec.email }); s.notes.push(`row ${rec.rowNumber} ${rec.email}: ${plan.reason}`); break;
        case 'emails_unverified': s.emails_incomplete++; break;
        case 'register':
          if (canWrite) { await api.updateContact(ex.id, plan.update); s.registered++; }
          break;
        case 'release':
          if (!allowed.has(x)) { s.deferred_cap++; break; }
          if (!canRelease) { s.would_release++; break; }
          if (plan.needsGeneration && autoGen) {
            const genResult = await autoGen(
              { firstName: ex.properties?.firstname || '', company: ex.properties?.company || '' },
              plan.missingNums,
              ex.properties?.signal_data || '',
            );
            if (!genResult.success) {
              s.emails_incomplete++;
              s.needEmailGeneration.push({ row: rec.rowNumber, email: rec.email });
              s.notes.push(`row ${rec.rowNumber} ${rec.email}: email generation failed: ${genResult.error}`);
              break;
            }
            await api.updateContact(ex.id, genResult.emails);
            s.emails_generated++;
            s.notes.push(`row ${rec.rowNumber} ${rec.email}: generated emails ${plan.missingNums.join(',')} ✓`);
          }
          await api.updateContact(ex.id, plan.update);
          s.released++;
          s.releasedList.push({ row: rec.rowNumber, email: rec.email, group: plan.group, prevStatus: plan.prevStatus });
          break;
        default: break;
      }
      log(`[OOO] row ${rec.rowNumber} ${plan.action}`);
    } catch (err) {
      s.errors++;
      s.errorList.push({ row: rec.rowNumber, email: rec.email, error: String(err.message || err).slice(0, 200) });
    }
  }
  return s;
}

export { planOoo, runOoo, missingEmails, emailPropNames };
