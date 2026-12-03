/**
 * scripts/fix_meeting_links.js
 *
 * Audits and corrects meeting booking links in email bodies for all pushed
 * claude-group contacts. Handles two failure modes:
 *
 *   1. WRONG LINK  — a meetings.hubspot.com URL is present but belongs to the
 *                    wrong sender (e.g. Andrew's link in a BSI email that should
 *                    have Cole's). Replaces the URL in-place, preserving the
 *                    existing anchor label.
 *
 *   2. MISSING LINK — no meetings.hubspot.com URL at all in the body. Injects
 *                    the correct sender's anchor tag just before "Best,".
 *
 * Routing rules (permanent):
 *   Job Change / M&A Activity / Funding  → David
 *   Website Visitor / Rebrand            → Zack
 *   Brand Strategy Intent                → Cole   ← major affected group
 *   News/Press                           → Andrew ← major affected group
 *
 * Checks Email 1 Body, Email 4 Body, Email 6 Body — the three touches that
 * always carry a booking CTA. Patches both Airtable and HubSpot.
 *
 * Run:
 *   node --env-file=.env scripts/fix_meeting_links.js              (scan only)
 *   node --env-file=.env scripts/fix_meeting_links.js --fix        (fix all)
 *   node --env-file=.env scripts/fix_meeting_links.js --fix --batch=50
 *   node --env-file=.env scripts/fix_meeting_links.js --type="Brand Strategy Intent"
 *   node --env-file=.env scripts/fix_meeting_links.js --type="News/Press"
 */

import 'dotenv/config';
import axios from 'axios';
import { query, updateRecords } from '../execution/utils/airtable_client.js';
import { SENDER_CONFIGS }       from '../hubspot/sequenceRouting.js';

const FIX       = process.argv.includes('--fix');
const batchArg  = process.argv.find(a => a.startsWith('--batch='));
const BATCH     = batchArg ? parseInt(batchArg.split('=')[1], 10) : Infinity;
const typeArg   = process.argv.find(a => a.startsWith('--type='));
const TYPE_FILTER = typeArg ? typeArg.split('=').slice(1).join('=') : null; // e.g. "Brand Strategy Intent"

const HS_TOKEN = process.env.HUBSPOT_PRIVATE_APP_TOKEN;
const HS_BASE  = 'https://api.hubapi.com';

// Touches that always carry a booking CTA
const CTA_FIELDS = ['Email 1 Body', 'Email 4 Body', 'Email 6 Body'];

// ── Correct meeting links per signal type ─────────────────────────────────────
function getCorrectSenderEmail(signalType) {
  if (['Job Change', 'M&A Activity', 'Funding'].includes(signalType))
    return process.env.DAVID_SENDER_EMAIL  || 'david@starfishco.com';
  if (['Website Visitor', 'Rebrand'].includes(signalType))
    return process.env.ZACK_SENDER_EMAIL   || 'zack@starfishco.com';
  if (signalType === 'Brand Strategy Intent')
    return process.env.COLE_SENDER_EMAIL   || 'cole@starfishco.com';
  if (signalType === 'News/Press')
    return process.env.ANDREW_SENDER_EMAIL || 'andrew@starfishco.com';
  return null;
}

function getCorrectLink(signalType) {
  const email = getCorrectSenderEmail(signalType);
  if (!email) return null;
  return SENDER_CONFIGS[email]?.meetingLink || null;
}

// Short identifier for each URL — used in scan output for readability
function linkOwner(url) {
  if (!url) return 'none';
  if (url.includes('david5100'))      return 'David';
  if (url.includes('zack-kessler'))   return 'Zack';
  if (url.includes('cole-straughn'))  return 'Cole';
  if (url.includes('andrew3223'))     return 'Andrew';
  return 'unknown';
}

// ── Body analysis ─────────────────────────────────────────────────────────────
// Extract the first meetings.hubspot.com URL found in a body string
function extractPresentLink(body) {
  if (!body) return null;
  const m = body.match(/https:\/\/meetings\.hubspot\.com\/[^\s"<>\n]+/);
  return m ? m[0] : null;
}

// Returns 'ok' | 'wrong' | 'missing'
function diagnose(body, correctLink) {
  const present = extractPresentLink(body);
  if (!present) return 'missing';
  if (present === correctLink) return 'ok';
  return 'wrong';
}

// ── Body fixers ───────────────────────────────────────────────────────────────
function replaceWrongLink(body, wrongUrl, correctUrl) {
  // Replace all occurrences of the wrong URL (handles edge case of duplicate CTA)
  return body.split(wrongUrl).join(correctUrl);
}

function injectMissingLink(body, correctUrl) {
  const anchor = `<a href="${correctUrl}">Grab 20 minutes with me</a>`;
  const idx    = body.lastIndexOf('\nBest,');
  if (idx !== -1) {
    return body.slice(0, idx) + '\n\n' + anchor + body.slice(idx);
  }
  return body.trim() + '\n\n' + anchor + '\n\nBest,';
}

function fixBody(body, correctLink) {
  const status = diagnose(body, correctLink);
  if (status === 'ok')      return { fixed: body, changed: false, status };
  if (status === 'wrong')   return { fixed: replaceWrongLink(body, extractPresentLink(body), correctLink), changed: true, status };
  if (status === 'missing') return { fixed: injectMissingLink(body, correctLink), changed: true, status };
  return { fixed: body, changed: false, status: 'ok' }; // unreachable — diagnose is exhaustive
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function pause(ms) { return new Promise(r => setTimeout(r, ms)); }

function extractContactEmail(ci) {
  if (!ci) return null;
  const m = ci.match(/[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}/);
  return m ? m[0].toLowerCase() : null;
}

// ── HubSpot ───────────────────────────────────────────────────────────────────
async function findHubSpotContact(email) {
  try {
    const res = await axios({
      method:  'POST',
      url:     `${HS_BASE}/crm/v3/objects/contacts/search`,
      headers: { Authorization: `Bearer ${HS_TOKEN}`, 'Content-Type': 'application/json' },
      data: {
        filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: email }] }],
        properties: ['email'],
        limit: 1,
      },
      timeout: 15000,
    });
    return res.data.results?.[0] || null;
  } catch { return null; }
}

async function patchHubSpot(contactId, fields) {
  await axios({
    method:  'PATCH',
    url:     `${HS_BASE}/crm/v3/objects/contacts/${contactId}`,
    headers: { Authorization: `Bearer ${HS_TOKEN}`, 'Content-Type': 'application/json' },
    data:    { properties: fields },
    timeout: 15000,
  });
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function run() {
  console.log('════════════════════════════════════════════════════════════');
  console.log('MEETING LINK AUDIT & FIX');
  console.log(`Mode        : ${FIX ? 'FIX — patching Airtable + HubSpot' : 'SCAN — no changes'}`);
  if (TYPE_FILTER) console.log(`Signal type : ${TYPE_FILTER} only`);
  if (BATCH < Infinity) console.log(`Batch       : ${BATCH} contacts max`);
  console.log('════════════════════════════════════════════════════════════\n');

  // Build Airtable filter
  let formula = `AND({HubSpot Pushed} = TRUE(), {AB Test Group} = "claude")`;
  if (TYPE_FILTER) {
    formula = `AND({HubSpot Pushed} = TRUE(), {AB Test Group} = "claude", {Signal Type} = "${TYPE_FILTER}")`;
  }

  console.log('Fetching pushed claude-group records from Airtable...');
  let records;
  try {
    records = await query({
      filterByFormula: formula,
      fields: ['Company Name', 'Signal Type', 'Contact Info', ...CTA_FIELDS],
    }, 180000);
  } catch (err) {
    console.error('Airtable fetch failed:', err.message);
    process.exit(1);
  }

  console.log(`  Records fetched: ${records.length}\n`);

  // ── Diagnose every record ──────────────────────────────────────────────────
  // Group by contact email first
  const emailToRecords = new Map();
  for (const r of records) {
    const email = extractContactEmail(r.fields['Contact Info'] || '');
    if (!email) continue;
    if (!emailToRecords.has(email)) emailToRecords.set(email, []);
    emailToRecords.get(email).push(r);
  }

  // For each unique contact, determine what needs fixing
  const toProcess = []; // { email, rList, signalType, correctLink, issues: [{field, status, presentLink}] }

  for (const [email, rList] of emailToRecords) {
    const r          = rList[0];
    const signalType = r.fields['Signal Type'] || '';
    const correctLink = getCorrectLink(signalType);

    if (!correctLink) continue; // unknown signal type — skip

    const issues = [];
    for (const field of CTA_FIELDS) {
      const body = r.fields[field];
      if (typeof body !== 'string' || body.trim() === '') continue;
      const status = diagnose(body, correctLink);
      if (status !== 'ok') {
        issues.push({ field, status, presentLink: extractPresentLink(body) });
      }
    }

    if (issues.length > 0) {
      toProcess.push({ email, rList, signalType, correctLink, issues });
    }
  }

  // ── Summary ────────────────────────────────────────────────────────────────
  const wrongCount   = toProcess.reduce((s, c) => s + c.issues.filter(i => i.status === 'wrong').length,   0);
  const missingCount = toProcess.reduce((s, c) => s + c.issues.filter(i => i.status === 'missing').length, 0);

  console.log(`Contacts needing fixes: ${toProcess.length}`);
  console.log(`  Wrong link (swap)   : ${wrongCount} touch(es) across all contacts`);
  console.log(`  Missing link (inject): ${missingCount} touch(es) across all contacts\n`);

  if (toProcess.length === 0) {
    console.log('✓ All CTA touches have the correct meeting link. Nothing to do.');
    return;
  }

  // ── Scan detail ────────────────────────────────────────────────────────────
  console.log('── Detail (first 30 contacts) ──────────────────────────────');
  for (const c of toProcess.slice(0, 30)) {
    const company = (c.rList[0].fields['Company Name'] || '?').padEnd(28);
    const type    = c.signalType.padEnd(24);
    for (const issue of c.issues) {
      const touch      = issue.field.replace(' Body', '');
      const was        = issue.presentLink ? linkOwner(issue.presentLink) : 'none';
      const shouldBe   = linkOwner(c.correctLink);
      const statusIcon = issue.status === 'wrong' ? '⚠ WRONG' : '✗ MISSING';
      console.log(`  ${company} | ${type} | ${touch} | ${statusIcon}: has=${was} → should=${shouldBe}`);
    }
  }
  if (toProcess.length > 30) console.log(`  ... and ${toProcess.length - 30} more contacts`);

  if (!FIX) {
    console.log(`\nSCAN complete.`);
    console.log(`  ${toProcess.length} contact(s) need fixes.`);
    console.log(`  ${wrongCount} touch(es) have the wrong sender's link.`);
    console.log(`  ${missingCount} touch(es) are missing a link entirely.`);
    console.log('\nRun with --fix to apply all corrections.');
    return;
  }

  // ── FIX MODE ─────────────────────────────────────────────────────────────────
  const batch = toProcess.slice(0, BATCH);
  console.log(`\nFixing ${batch.length} contact(s)...\n`);

  let fixedContacts = 0, failedContacts = 0, skippedContacts = 0;

  for (let i = 0; i < batch.length; i++) {
    const { email, rList, signalType, correctLink, issues } = batch[i];
    const company = rList[0].fields['Company Name'] || '';

    console.log(`[${i + 1}/${batch.length}] ${company} [${signalType}] — ${linkOwner(correctLink)}'s link`);
    issues.forEach(iss => {
      const was = iss.presentLink ? linkOwner(iss.presentLink) : 'none';
      console.log(`  ${iss.field.replace(' Body', '')}: ${iss.status} (has=${was} → should=${linkOwner(correctLink)})`);
    });

    // Build corrected Airtable fields for this contact
    // Use rList[0] as the data source, but apply to ALL records in rList (BSI send_day tiers)
    const correctedAirtable = {};
    const correctedHubSpot  = {};

    for (const field of CTA_FIELDS) {
      const body = rList[0].fields[field];
      if (typeof body !== 'string' || body.trim() === '') continue;
      const { fixed, changed } = fixBody(body, correctLink);
      if (!changed) continue;
      correctedAirtable[field]                       = fixed;
      correctedHubSpot[field.toLowerCase().replace(/ /g, '_')] = fixed;
    }

    if (Object.keys(correctedAirtable).length === 0) {
      console.log('  ⚠️  No changes needed after re-check — skipping\n');
      skippedContacts++;
      continue;
    }

    // Find HubSpot contact
    const hsContact = await findHubSpotContact(email);
    if (!hsContact) {
      console.log('  ⚠️  HubSpot contact not found — Airtable only');
    }

    // Patch HubSpot
    if (hsContact) {
      try {
        await patchHubSpot(hsContact.id, correctedHubSpot);
        console.log(`  ✓ HubSpot patched (id: ${hsContact.id})`);
      } catch (err) {
        const msg = err.response?.data?.message || err.message;
        console.log(`  ⚠️  HubSpot patch failed: ${msg}`);
      }
      await pause(300);
    }

    // Update ALL Airtable records sharing this email (covers BSI send_day tiers)
    const updates = rList.map(rec => {
      const recFields = {};
      for (const field of CTA_FIELDS) {
        const body = rec.fields[field];
        if (typeof body !== 'string' || body.trim() === '') continue;
        const { fixed, changed } = fixBody(body, correctLink);
        if (changed) recFields[field] = fixed;
      }
      return { id: rec.id, fields: recFields };
    }).filter(u => Object.keys(u.fields).length > 0);

    try {
      await updateRecords(updates);
      console.log(`  ✓ Airtable updated (${updates.length} record(s))\n`);
      fixedContacts++;
    } catch (err) {
      console.log(`  ✗ Airtable update failed: ${err.message}\n`);
      failedContacts++;
    }

    await pause(500);
  }

  console.log('════════════════════════════════════════════════════════════');
  console.log('RESULTS');
  console.log('════════════════════════════════════════════════════════════');
  console.log(`  Fixed   : ${fixedContacts}`);
  console.log(`  Skipped : ${skippedContacts}`);
  console.log(`  Failed  : ${failedContacts}`);
  console.log(`  Total   : ${batch.length}`);
  console.log('════════════════════════════════════════════════════════════');
}

run().catch(err => {
  console.error('Fatal error:', err.message);
  process.exit(1);
});
