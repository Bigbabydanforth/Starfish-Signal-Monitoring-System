// hubspot/manualOutreach.js
//
// Imports the "Manual outreach" Google Sheet (people Cole and Andrew contact by hand) into HubSpot
// WITHOUT putting them in any sequence.
//
// How the protection works: every imported contact gets signal_enroll_status = skip and
// manual_outreach = true. The gated workflow only enrolls contacts whose status is `ready`,
// so a `skip` contact can never be enrolled. No send_day, A/B group or signal_type is ever written.
//
// Rules (proven by test_manual_outreach.js):
//   * A contact is only ever moved TOWARD `skip`, from: empty, ready, legacy, no_route.
//   * `in_workflow` and `enrolled` are NEVER changed (only the tag is added). They are reported for a
//     human to unenroll by hand, because a status change cannot pull anyone out of a delay or a sequence.
//   * An unknown status value is never touched.
//   * An existing owner is never overwritten.
//   * Dry run is the default. Nothing is written unless dryRun is false.

// Env var names match the existing project convention (COLE_HUBSPOT_OWNER_ID etc. from .env).
const OWNER_IDS = {
  cole:   process.env.COLE_HUBSPOT_OWNER_ID   || '94771514',
  andrew: process.env.ANDREW_HUBSPOT_OWNER_ID || '94771502',
  david:  process.env.DAVID_HUBSPOT_OWNER_ID  || '93375937',
  zack:   process.env.ZACK_HUBSPOT_OWNER_ID   || '93375939',
};

export function ownerIdFor(name) {
  return OWNER_IDS[String(name || '').trim().toLowerCase().split(/\s+/)[0]] || null;
}

const MOVE_TO_SKIP_FROM = new Set(['', 'ready', 'legacy', 'no_route']);

// Pure. Returns { action, create?, update?, flag? }.
//   action: create | update | noop | tag_only | conflict
export function planManual(rec, existing) {
  const ownerId = ownerIdFor(rec.owner);

  if (!existing) {
    const create = {
      email:                rec.email,
      signal_enroll_status: 'skip',
      manual_outreach:      'true',
    };
    if (rec.firstname) create.firstname = rec.firstname;
    if (rec.lastname)  create.lastname  = rec.lastname;
    if (rec.jobtitle)  create.jobtitle  = rec.jobtitle;
    if (rec.company)   create.company   = rec.company;
    if (rec.website)   create.website   = rec.website;
    if (ownerId)       create.hubspot_owner_id = ownerId;
    return { action: 'create', create };
  }

  const p      = existing.properties || {};
  const status = String(p.signal_enroll_status || '').trim();
  const tagged = p.manual_outreach === 'true';
  const update = {};
  if (!tagged)                   update.manual_outreach  = 'true';
  if (ownerId && !p.hubspot_owner_id) update.hubspot_owner_id = ownerId;

  if (status === 'in_workflow') {
    return {
      action: Object.keys(update).length ? 'tag_only' : 'conflict',
      update,
      flag: 'in_workflow: waiting in a delay. It WILL be enrolled in a sequence. Remove it from the workflow by hand.',
    };
  }
  if (status === 'enrolled') {
    return {
      action: Object.keys(update).length ? 'tag_only' : 'conflict',
      update,
      flag: 'enrolled: already placed in a sequence. Unenroll from the sequence by hand if it is still active.',
    };
  }
  if (MOVE_TO_SKIP_FROM.has(status)) {
    update.signal_enroll_status = 'skip';
    return { action: 'update', update };
  }
  if (status === 'skip') {
    return { action: Object.keys(update).length ? 'update' : 'noop', update };
  }
  return { action: 'conflict', update: {}, flag: `unrecognised status "${status}": left untouched` };
}

// runManualImport(records, api, { dryRun = true, log })
// api: { batchReadByEmail(emails) -> Map, createContact(props), updateContact(id, props) }
export async function runManualImport(records, api, opts = {}) {
  const dryRun = opts.dryRun !== false;
  const log    = opts.log || (() => {});
  const summary = {
    total: records.length, created: 0, updated: 0, tag_only: 0,
    noop: 0, conflicts: 0, errors: 0, dryRun, flags: [], errorList: [],
  };

  const existing = await api.batchReadByEmail(records.map((r) => r.email));

  for (const rec of records) {
    try {
      const plan = planManual(rec, existing.get(rec.email));
      if (plan.flag) summary.flags.push({ row: rec.rowNumber, email: rec.email, flag: plan.flag });

      if (plan.action === 'create') {
        if (!dryRun) await api.createContact(plan.create);
        summary.created++;
      } else if (plan.action === 'update' || plan.action === 'tag_only') {
        if (Object.keys(plan.update).length && !dryRun) {
          await api.updateContact(existing.get(rec.email).id, plan.update);
        }
        if (plan.action === 'update') summary.updated++; else summary.tag_only++;
      } else if (plan.action === 'conflict') {
        summary.conflicts++;
      } else {
        summary.noop++;
      }
      log(`[Manual] row ${rec.rowNumber} ${plan.action}${dryRun ? ' (dry run)' : ''}`);
    } catch (err) {
      summary.errors++;
      summary.errorList.push({
        row:   rec.rowNumber,
        email: rec.email,
        error: String(err.message || err).slice(0, 200),
      });
    }
  }
  return summary;
}

export { OWNER_IDS };
