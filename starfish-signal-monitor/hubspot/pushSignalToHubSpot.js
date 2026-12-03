/**
 * hubspot/pushSignalToHubSpot.js
 *
 * Pushes one signal contact into HubSpot CRM:
 *   Step 1 — Validate all required fields; report anything missing
 *   Step 2 — A/B group assignment + Claude email generation (25% Claude / 75% Starfish)
 *   Step 3 — Upsert Contact + Company + association
 *   Step 4 — Bespoke guard (blocks sequence enrollment permanently)
 *   Step 5 — Stage contact for enrollment queue (Prompts 31/32 will process)
 *   Step 6 — Airtable backfill for Claude-group contacts
 *
 * Routing (sequence ID + sender) is read from hubspot/sequenceRouting.js.
 * Email generation is handled by hubspot/generateClaudeEmails.js.
 *
 * CUSTOM PROPERTIES — must exist in HubSpot before this runs:
 *   Signal props:   signal_data, signal_priority, signal_brief, signal_source,
 *                   signal_date, send_day, contact_source, sequence_enrolled,
 *                   hubspot_pushed_date
 *   Proof props:    proof_clients
 *   Contact props:  bespoke, bespoke_reason, linkedinbio
 *   M&A props:      acquired_company, acquired_company_industry
 *   A/B props:      ab_test_group, claude_generated, claude_generated_at
 *   Email props:    email_1_subject through email_10_subject, email_1_body through email_10_body (20 total)
 *
 * ENV VARS REQUIRED:
 *   HUBSPOT_PRIVATE_APP_TOKEN
 *
 * ENV VARS READ FROM sequenceRouting.js:
 *   DAVID/ZACK/ANDREW/COLE_SENDER_EMAIL
 *   DAVID/ZACK/ANDREW/COLE_HUBSPOT_OWNER_ID
 *   HS_SEQ_*_STARFISH / HS_SEQ_*_CLAUDE
 */

import 'dotenv/config';
import axios from 'axios';
import { getProofClients }    from '../data/proof_clients.js';
import { generateClaudeEmails } from './generateClaudeEmails.js';
import { getSequenceRoute, getSenderConfig } from './sequenceRouting.js';
import { updateRecords }      from '../execution/utils/airtable_client.js';
import { addToEnrollmentQueue } from './enrollmentQueue.js';

const HUBSPOT_BASE_URL = 'https://api.hubapi.com';

// ── Signal type → HubSpot enum value ─────────────────────────────────────────
// signal_data in HubSpot is a dropdown with fixed internal values.
const SIGNAL_TYPE_MAP = {
  'Job Change':            'job_change',
  'M&A Activity':          'm_and_a',
  'News/Press':            'news_press_release',
  'Rebrand':               'rebrand',
  'Website Visitor':       'website_visitor',
  'Brand Strategy Intent': 'brand_strategy_intent',
  'Funding':               'funding',
};

// ── Signal source → HubSpot signal_source enum value ─────────────────────────
// HubSpot signal_source allowed values: PDL, NewsAPI, MediaStack, PredictLeads,
// AudienceLab SuperPixel, AudienceLab Intent
// Apollo is an enrichment tool, not a signal source — Job Change signals sourced
// from Apollo map to PDL (both are people-data providers for job change detection).
const SIGNAL_SOURCE_MAP = {
  'Apollo':       'PDL',
  'PDL':          'PDL',
  'NewsAPI':      'NewsAPI',
  'MediaStack':   'MediaStack',
  'PredictLeads': 'PredictLeads',
  'AudienceLab':  'AudienceLab SuperPixel', // pixel segment default
};

// ── Signal type → signal_source (takes priority over source field) ────────────
// Derives the correct source from the signal type so BSI and Website Visitor
// are never confused (both have source='AudienceLab' but map to different enums).
// NewsAPI is ignored per product decision — all news/funding signals → MediaStack.
const SIGNAL_TYPE_SOURCE_MAP = {
  'Job Change':            'PDL',
  'M&A Activity':          'PredictLeads',
  'News/Press':            'MediaStack',
  'Rebrand':               'MediaStack',
  'Funding':               'MediaStack',
  'Website Visitor':       'AudienceLab SuperPixel',
  'Brand Strategy Intent': 'AudienceLab Intent',
};

// ── Token substitution ────────────────────────────────────────────────────────
// Replaces all HubSpot/Claude tokens in a generated email string with real values.
// HubSpot does NOT perform a second-pass substitution inside contact property values,
// so we pre-fill everything before saving — the stored email is already fully written.
function substituteTokens(text, { contactFirstName, contactCompany, meetingLink, targetCo, sector }) {
  if (!text) return text;
  return text
    .replace(/\{\{\s*contact\.firstname\s*\}\}/gi,    contactFirstName || 'there')
    .replace(/\{\{\s*contact\.first_name\s*\}\}/gi,   contactFirstName || 'there')
    .replace(/\{\{\s*contact\.company\s*\}\}/gi,      contactCompany   || 'your company')
    .replace(/\{\{\s*sender\.firstname\s*\}\}/gi,     '') // removed — sign-off is "Best," only, no name
    .replace(/\{\{\s*owner\.meetings_link\s*\}\}/gi,  meetingLink      || '')
    .replace(/\{\{\s*TargetCo\s*\}\}/gi,              targetCo         || 'the acquired company')
    .replace(/\{\{\s*Sector\s*\}\}/gi,                sector           || 'your category')
    // Sign-off guard: strip any sender name that appears after "Best," — belt-and-suspenders.
    .replace(/\nBest,[ \t]*\n\s*[A-Z][a-z]+\s*$/, '\nBest,');
}

// ── Revenue parser ────────────────────────────────────────────────────────────
// Handles numeric values AND string formats like "$5M", "$1.2B", "500,000".
// Returns a rounded integer or null — never NaN.
function parseRevenue(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return isNaN(value) ? null : Math.round(value);
  const str = String(value).replace(/[$,\s]/g, '');
  const match = str.match(/^([\d.]+)\s*([kmb])?$/i);
  if (!match) return null;
  const multipliers = { k: 1e3, m: 1e6, b: 1e9 };
  const num = parseFloat(match[1]);
  const mult = multipliers[(match[2] || '').toLowerCase()] || 1;
  const result = Math.round(num * mult);
  return isNaN(result) ? null : result;
}

// ── A/B group assignment ──────────────────────────────────────────────────────
// Default:  25% Claude / 75% Starfish.
// BSI:      50% Claude / 50% Starfish (higher personalisation budget for intent signals).
// Bespoke:  always Starfish (manual outreach only — no AI emails).
// Exported for unit testing.
export function assignAbGroup(isBespoke, signalType = '') {
  if (isBespoke) return 'starfish';
  if (signalType === 'Brand Strategy Intent') return Math.random() < 0.5 ? 'claude' : 'starfish';
  return Math.random() < 0.25 ? 'claude' : 'starfish';
}

// ── Centralized Axios wrapper ─────────────────────────────────────────────────
async function hubspotRequest(method, endpoint, data = null) {
  const token = process.env.HUBSPOT_PRIVATE_APP_TOKEN;
  if (!token) throw new Error('HUBSPOT_PRIVATE_APP_TOKEN is not set');
  const config = {
    method,
    url: `${HUBSPOT_BASE_URL}${endpoint}`,
    headers: {
      Authorization:  `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    timeout: 15000,
  };
  if (data) config.data = data;
  return axios(config);
}

// ── Find or create contact ────────────────────────────────────────────────────
async function findOrCreateContact(email, properties) {
  let existingId = null;

  try {
    const searchRes = await hubspotRequest('POST', '/crm/v3/objects/contacts/search', {
      filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: email }] }],
      limit: 1,
      properties: ['email', 'firstname', 'lastname'],
    });

    if (searchRes.data.results.length > 0) {
      existingId = searchRes.data.results[0].id;
      console.log(`  [HubSpot] Found existing contact for ${email} (id: ${existingId}) — updating`);
      try {
        await hubspotRequest('PATCH', `/crm/v3/objects/contacts/${existingId}`, { properties });
      } catch (patchErr) {
        // PATCH can fail with 400 if a property value is invalid — contact still exists and is usable.
        console.log(`  [HubSpot] Update warning for ${email}: ${patchErr.message} — contact retained`);
      }
      return existingId;
    }
  } catch (searchErr) {
    console.log(`  [HubSpot] Contact search failed for ${email}: ${searchErr.message} — attempting create`);
  }

  try {
    const createRes = await hubspotRequest('POST', '/crm/v3/objects/contacts', { properties });
    const newId = createRes.data.id;
    console.log(`  [HubSpot] Created new contact for ${email} (id: ${newId})`);
    return newId;
  } catch (createErr) {
    if (createErr.response?.status === 409) {
      // Contact was created by a concurrent request between our search and create — re-search to get the ID.
      console.log(`  [HubSpot] 409 on create for ${email} — re-searching to retrieve existing ID`);
      try {
        const retryRes = await hubspotRequest('POST', '/crm/v3/objects/contacts/search', {
          filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: email }] }],
          limit: 1,
          properties: ['email'],
        });
        const retryId = retryRes.data.results?.[0]?.id || null;
        if (retryId) {
          console.log(`  [HubSpot] Retrieved existing contact after 409: ${email} (id: ${retryId})`);
          return retryId;
        }
      } catch (_) {}
    }
    throw createErr;
  }
}

// ── Find or create company ────────────────────────────────────────────────────
async function findOrCreateCompany(companyName, companyProperties) {
  try {
    const searchRes = await hubspotRequest('POST', '/crm/v3/objects/companies/search', {
      filterGroups: [{ filters: [{ propertyName: 'name', operator: 'EQ', value: companyName }] }],
      limit: 1,
    });

    if (searchRes.data.results.length > 0) {
      const companyId = searchRes.data.results[0].id;
      await hubspotRequest('PATCH', `/crm/v3/objects/companies/${companyId}`, { properties: companyProperties });
      console.log(`  [HubSpot] Updated existing company: ${companyName} (id: ${companyId})`);
      return companyId;
    }

    const createRes = await hubspotRequest('POST', '/crm/v3/objects/companies', { properties: companyProperties });
    const newId = createRes.data.id;
    console.log(`  [HubSpot] Created new company: ${companyName} (id: ${newId})`);
    return newId;
  } catch (err) {
    console.log(`  [HubSpot] Company create/update warning for ${companyName}: ${err.message}`);
    return null;
  }
}

// ── Associate contact with company ────────────────────────────────────────────
async function associateContactWithCompany(contactId, companyId) {
  try {
    await hubspotRequest(
      'PUT',
      `/crm/v3/objects/contacts/${contactId}/associations/companies/${companyId}/contact_to_company`
    );
    console.log(`  [HubSpot] Associated contact ${contactId} ↔ company ${companyId}`);
  } catch (err) {
    console.log(`  [HubSpot] Association warning: ${err.message}`);
  }
}

// ── Parse full name ───────────────────────────────────────────────────────────
function parseContactName(fullName) {
  if (!fullName || typeof fullName !== 'string') return { firstname: '', lastname: '' };
  const parts = fullName.trim().split(' ');
  if (parts.length === 1) return { firstname: parts[0], lastname: '' };
  return { firstname: parts[0], lastname: parts.slice(1).join(' ') };
}

// ── Main export ───────────────────────────────────────────────────────────────
/**
 * Pushes one signal + contact into HubSpot CRM.
 *
 * @param {object} signal          - Full signal object
 * @param {object} contact         - { name, email, title, send_day, email_source,
 *                                    linkedin_url?, linkedin? }
 * @param {string} airtableRecordId - Airtable record ID for Claude email backfill (optional)
 * @returns {Promise<{ success: boolean, contactId?, route?, reason?, error? }>}
 *   Never throws — all errors caught and returned in the result object.
 */
export async function pushSignalToHubSpot(signal, contact, airtableRecordId = null) {
  const companyName = signal.company_name || signal.company?.name || '';
  console.log(`  [HubSpot Push] Starting push: ${companyName} — ${contact?.email}`);

  // ── Step 1: Validate required fields ───────────────────────────────────────
  const missing = [];
  if (!contact?.email)  missing.push('contact.email');
  if (!companyName)     missing.push('company name');

  if (missing.length > 0) {
    console.log(`  [HubSpot Push] ✗ Missing required fields: ${missing.join(', ')} — aborting`);
    return { success: false, reason: 'missing_fields', missing };
  }

  const signalType = signal.signal_type || signal.type || '';
  // For PE Acquisition, proof clients must come from the acquired company's industry,
  // never the PE firm's industry. Fall back to the standard industry fields for all other types.
  const industry   = (signalType === 'PE Acquisition' ? signal.acquired_company_industry : null)
                     || signal.industry
                     || signal.company?.industry
                     || '';
  const { firstname, lastname } = parseContactName(contact.name);
  const linkedinUrl = contact.linkedin_url || contact.linkedin || '';

  // ── Step 2: A/B group assignment + Claude email generation ─────────────────
  // Priority: 1) contact.abGroup (explicit override from dashboard/tests)
  //           2) signal.ab_test_group (already assigned for this company this run)
  //           3) assignAbGroup() random roll (first contact for this signal)
  // This ensures all broadcast contacts for the same company get the same A/B group.
  let abGroup = (contact.abGroup === 'starfish' || contact.abGroup === 'claude')
    ? contact.abGroup
    : (signal.ab_test_group === 'starfish' || signal.ab_test_group === 'claude')
    ? signal.ab_test_group
    : assignAbGroup(signal.bespoke === true, signalType);
  let claudeEmails = null;

  // Resolve the sender route BEFORE email generation so we know the sender's
  // name and meeting link to pre-fill into the generated emails.
  const route = getSequenceRoute(signalType, abGroup);

  // CA signals carry pre-resolved sender fields from the detector (via CA_SENDER_MODE).
  // The routing table intentionally has ownerEmail=null for CA — use signal fields instead.
  const effectiveOwnerEmail = (signalType === 'Competitive Arena' && signal.sender_email)
    ? signal.sender_email
    : (route?.ownerEmail || '');
  const effectiveOwnerId = (signalType === 'Competitive Arena' && signal.sender_owner_id)
    ? signal.sender_owner_id
    : (route?.ownerId || null);
  const effectiveMeetingLink = (signalType === 'Competitive Arena' && signal.sender_calendly)
    ? signal.sender_calendly
    : null;

  const senderConfig = getSenderConfig(effectiveOwnerEmail);
  // For CA signals, meeting link comes from the signal; for all others, from SENDER_CONFIGS.
  const resolvedMeetingLink = effectiveMeetingLink || senderConfig.meetingLink || null;

  if (abGroup === 'claude') {
    // Short-circuit: if emails are already pre-generated on the signal (backlog push path),
    // use them directly — do NOT call Claude again and waste tokens.
    const preGenerated = signal.email_1_body && signal.email_1_subject;

    if (preGenerated) {
      console.log(`  [HubSpot Push] Using pre-generated Claude emails from Airtable`);
      // Safety-net substitution — Airtable emails may still contain {{ }} tokens if they were
      // generated before substitution was applied. Run substituteTokens on every field so nothing
      // slips through to HubSpot as a raw template token.
      const tokenVars = {
        contactFirstName: firstname,
        contactCompany:   companyName,
        meetingLink:      resolvedMeetingLink,
        targetCo:         signal.acquired_company || signal.deal?.seller || null,
        sector:           industry,
      };
      const sub = (t) => substituteTokens(t, tokenVars);
      claudeEmails = {
        email_1_subject:  sub(signal.email_1_subject)  || null,
        email_1_body:     sub(signal.email_1_body)     || null,
        email_2_subject:  sub(signal.email_2_subject)  || null,
        email_2_body:     sub(signal.email_2_body)     || null,
        email_3_subject:  sub(signal.email_3_subject)  || null,
        email_3_body:     sub(signal.email_3_body)     || null,
        email_4_subject:  sub(signal.email_4_subject)  || null,
        email_4_body:     sub(signal.email_4_body)     || null,
        email_5_subject:  sub(signal.email_5_subject)  || null,
        email_5_body:     sub(signal.email_5_body)     || null,
        email_6_subject:  sub(signal.email_6_subject)  || null,
        email_6_body:     sub(signal.email_6_body)     || null,
        email_7_subject:  sub(signal.email_7_subject)  || null,
        email_7_body:     sub(signal.email_7_body)     || null,
        email_8_subject:  sub(signal.email_8_subject)  || null,
        email_8_body:     sub(signal.email_8_body)     || null,
        email_9_subject:  sub(signal.email_9_subject)  || null,
        email_9_body:     sub(signal.email_9_body)     || null,
        email_10_subject: sub(signal.email_10_subject) || null,
        email_10_body:    sub(signal.email_10_body)    || null,
      };
    } else {
      const senderForGeneration = {
        name:        senderConfig.firstName,
        email:       effectiveOwnerEmail,
        meetingLink: resolvedMeetingLink,
      };
      const emailResult = await generateClaudeEmails(signal, contact, senderForGeneration);
      if (emailResult.success) {
        // Pre-fill all tokens with real values — HubSpot does not substitute tokens
        // inside contact property values, so we do it here before saving.
        const tokenVars = {
          contactFirstName: firstname,
          contactCompany:   companyName,
          meetingLink:      resolvedMeetingLink,
          targetCo:         signal.acquired_company || signal.deal?.seller || null,
          sector:           industry,
        };
        const emails = emailResult.emails;
        claudeEmails = {
          email_1_subject:  substituteTokens(emails.email_1_subject,  tokenVars) || null,
          email_1_body:     substituteTokens(emails.email_1_body,     tokenVars) || null,
          email_2_subject:  substituteTokens(emails.email_2_subject,  tokenVars) || null,
          email_2_body:     substituteTokens(emails.email_2_body,     tokenVars) || null,
          email_3_subject:  substituteTokens(emails.email_3_subject,  tokenVars) || null,
          email_3_body:     substituteTokens(emails.email_3_body,     tokenVars) || null,
          email_4_subject:  substituteTokens(emails.email_4_subject,  tokenVars) || null,
          email_4_body:     substituteTokens(emails.email_4_body,     tokenVars) || null,
          email_5_subject:  substituteTokens(emails.email_5_subject,  tokenVars) || null,
          email_5_body:     substituteTokens(emails.email_5_body,     tokenVars) || null,
          email_6_subject:  substituteTokens(emails.email_6_subject,  tokenVars) || null,
          email_6_body:     substituteTokens(emails.email_6_body,     tokenVars) || null,
          email_7_subject:  substituteTokens(emails.email_7_subject,  tokenVars) || null,
          email_7_body:     substituteTokens(emails.email_7_body,     tokenVars) || null,
          email_8_subject:  substituteTokens(emails.email_8_subject,  tokenVars) || null,
          email_8_body:     substituteTokens(emails.email_8_body,     tokenVars) || null,
          email_9_subject:  substituteTokens(emails.email_9_subject,  tokenVars) || null,
          email_9_body:     substituteTokens(emails.email_9_body,     tokenVars) || null,
          // Website Visitor uses 9 emails — email_10 is intentionally null for that type
          email_10_subject: substituteTokens(emails.email_10_subject, tokenVars) || null,
          email_10_body:    substituteTokens(emails.email_10_body,    tokenVars) || null,
        };
        const cs        = emailResult.cacheStats || {};
        const cacheNote = cs.cacheRead  > 0
          ? ` | cache HIT (${cs.cacheRead} tokens)`
          : cs.cacheWrite > 0
            ? ` | cache WRITE (${cs.cacheWrite} tokens)`
            : ` | no cache`;
        console.log(`  [HubSpot Push] Claude emails generated (${emailResult.touchCount} touches${cacheNote})`);
      } else {
        console.log(`  [HubSpot Push] ⚠️  Claude generation failed: ${emailResult.error} — falling back to Starfish`);
        abGroup = 'starfish';
      }
    }
  }

  // ── Step 3: Build contact + company properties ─────────────────────────────
  const contactProperties = {
    // Standard HubSpot fields
    firstname,
    lastname,
    email:    contact.email,
    jobtitle: contact.title   || '',
    company:  companyName,
    website:  signal.company_website || signal.company?.website || '',

    // LinkedIn — hs_linkedin_url is the standard HubSpot field that renders as a clickable
    // link on the contact record. linkedinbio is a custom field used for sequence personalisation.
    // Both are populated from the same source so either lookup path works.
    // Populated from Apollo/PDL — C7 verified.
    ...(linkedinUrl ? { hs_linkedin_url: linkedinUrl } : {}),
    linkedinbio: linkedinUrl, // Populated from Apollo/PDL — C7 verified

    // Custom signal properties
    signal_data:          SIGNAL_TYPE_MAP[signalType] || signalType,
    signal_priority:      signal.priority      || 'MEDIUM',
    signal_brief:         (signal.brief        || '').slice(0, 1000),
    signal_source:        SIGNAL_TYPE_SOURCE_MAP[signalType] || SIGNAL_SOURCE_MAP[signal.source] || signal.source || '',
    signal_date:          signal.date_detected || new Date().toISOString().split('T')[0],
    send_day:             String(contact.send_day   || '1'),
    // Map PDL → Apollo — HubSpot contact_source only allows: Apollo, Hunter, Puppeteer, AudienceLab.
    // PDL is used as a supplementary enrichment source alongside Apollo for Job Change signals.
    contact_source:       (contact.email_source === 'PDL' ? 'Apollo' : contact.email_source) || 'Apollo',
    sequence_enrolled:    'false',
    hubspot_pushed_date:  new Date().toISOString().split('T')[0],

    // Proof clients token
    proof_clients: getProofClients(industry) || '',

    // Bespoke flag
    bespoke:        signal.bespoke ? 'true' : 'false',
    bespoke_reason: signal.bespoke_reason || '',

    // A/B test group — always sent so HubSpot knows which sequence type to use.
    // 'starfish' = pre-built HubSpot sequences. 'claude' = AI-generated personalised emails.
    ab_test_group: abGroup,

    // Claude email content — only sent when Claude emails were generated (claude group).
    ...(claudeEmails ? {
      email_1_subject:     claudeEmails.email_1_subject,
      email_1_body:        claudeEmails.email_1_body,
      email_2_subject:     claudeEmails.email_2_subject,
      email_2_body:        claudeEmails.email_2_body,
      email_3_subject:     claudeEmails.email_3_subject,
      email_3_body:        claudeEmails.email_3_body,
      email_4_subject:     claudeEmails.email_4_subject,
      email_4_body:        claudeEmails.email_4_body,
      email_5_subject:     claudeEmails.email_5_subject,
      email_5_body:        claudeEmails.email_5_body,
      email_6_subject:     claudeEmails.email_6_subject,
      email_6_body:        claudeEmails.email_6_body,
      email_7_subject:     claudeEmails.email_7_subject,
      email_7_body:        claudeEmails.email_7_body,
      email_8_subject:     claudeEmails.email_8_subject,
      email_8_body:        claudeEmails.email_8_body,
      email_9_subject:     claudeEmails.email_9_subject,
      email_9_body:        claudeEmails.email_9_body,
      // Website Visitor uses 9 emails — omit email_10 to avoid clearing an empty field unnecessarily
      ...(signalType !== 'Website Visitor' ? {
        email_10_subject: claudeEmails.email_10_subject,
        email_10_body:    claudeEmails.email_10_body,
      } : {}),
      claude_generated:    'true',
      // Preserve the original generation timestamp when using pre-generated emails.
      // Only fall back to now() when no timestamp was recorded (e.g. very old records).
      claude_generated_at: signal.claude_generated_at || new Date().toISOString(),
    } : {}),

    // M&A and PE Acquisition: acquired company name + industry
    ...((signalType === 'M&A Activity' || signalType === 'PE Acquisition') && {
      acquired_company:           signal.acquired_company || signal.deal?.seller || null,
      acquired_company_industry:  signal.acquired_company_industry || null,
    }),
  };

  const companyProperties = {
    name:    companyName,
    website: signal.company_website || signal.company?.website || '',
    ...((() => {
      const rev = parseRevenue(signal.company_revenue ?? signal.company?.revenue);
      return rev !== null ? { annualrevenue: String(rev) } : {};
    })()),
    ...(signal.employee_count || signal.company?.employee_count
      ? { numberofemployees: String(signal.employee_count || signal.company.employee_count) }
      : {}),
  };

  try {
    // Step 3a: Upsert contact
    const contactId = await findOrCreateContact(contact.email, contactProperties);

    // Step 3b: Upsert company + associate (non-fatal)
    if (companyName) {
      const companyId = await findOrCreateCompany(companyName, companyProperties);
      if (companyId) await associateContactWithCompany(contactId, companyId);
    }

    // Step 4: Bespoke guard — data pushed, but sequence enrollment permanently blocked.
    if (signal.bespoke === true) {
      await hubspotRequest('PATCH', `/crm/v3/objects/contacts/${contactId}`, {
        properties: { sequence_enrolled: 'false', bespoke: 'true' },
      });
      console.log(`  [HubSpot Push] ⚠️  Bespoke contact — enrollment blocked: ${contact.email}`);
      return { success: true, contactId, bespoke: true, reason: 'bespoke_no_enrollment' };
    }

    // Step 4b: Cross-type bespoke suppression guard.
    // This signal is not bespoke itself, but another signal for the same company IS bespoke
    // this run. Enrolling would cause double-outreach — bespoke manual touch + auto sequence.
    if (signal.bespoke_cross_type_suppressed === true) {
      await hubspotRequest('PATCH', `/crm/v3/objects/contacts/${contactId}`, {
        properties: { sequence_enrolled: 'false' },
      });
      console.log(`  [HubSpot Push] ⚠️  Cross-type bespoke suppression — enrollment blocked: ${contact.email} (company has a bespoke signal this run)`);
      return { success: true, contactId, bespoke: false, reason: 'cross_type_bespoke_suppressed' };
    }

    // Step 5: Stage for enrollment queue.
    // addToEnrollmentQueue writes a Pending row to Airtable. processEnrollmentQueue
    // (run daily via cron in main.js) reads those rows, runs the gate check, and sets
    // signal_enroll_status = 'ready' — which triggers the HubSpot workflow enrollment.
    if (route?.sequenceId) {
      const queueResult = await addToEnrollmentQueue({
        contactEmail:     contact.email,
        hubspotContactId: contactId,
        signalType,
        abGroup,
        companyName,
      });
      if (queueResult.success) {
        console.log(`  [HubSpot Push] Queued for enrollment: ${contact.email} → seq ${route.sequenceId} via ${effectiveOwnerEmail} [${abGroup}]`);
      } else {
        console.warn(`  [HubSpot Push] ⚠️  Queue failed for ${contact.email}: ${queueResult.error}`);
      }
    } else {
      console.log(`  [HubSpot Push] ⚠️  No sequence ID for ${signalType}/${abGroup} — enrollment skipped`);
    }

    // Step 6: Airtable backfill — write Claude email fields back to the Airtable record.
    // Only when emails were generated AND we know the Airtable record ID.
    // Non-fatal — HubSpot push is already done.
    if (claudeEmails && airtableRecordId) {
      try {
        await updateRecords([{
          id: airtableRecordId,
          fields: {
            'Claude Generated':    true,
            'Claude Generated At': new Date().toISOString(),
            'AB Test Group':       'claude',
            'Email 1 Subject':     claudeEmails.email_1_subject  || null,
            'Email 1 Body':        claudeEmails.email_1_body     || null,
            'Email 2 Subject':     claudeEmails.email_2_subject  || null,
            'Email 2 Body':        claudeEmails.email_2_body     || null,
            'Email 3 Subject':     claudeEmails.email_3_subject  || null,
            'Email 3 Body':        claudeEmails.email_3_body     || null,
            'Email 4 Subject':     claudeEmails.email_4_subject  || null,
            'Email 4 Body':        claudeEmails.email_4_body     || null,
            'Email 5 Subject':     claudeEmails.email_5_subject  || null,
            'Email 5 Body':        claudeEmails.email_5_body     || null,
            'Email 6 Subject':     claudeEmails.email_6_subject  || null,
            'Email 6 Body':        claudeEmails.email_6_body     || null,
            'Email 7 Subject':     claudeEmails.email_7_subject  || null,
            'Email 7 Body':        claudeEmails.email_7_body     || null,
            'Email 8 Subject':     claudeEmails.email_8_subject  || null,
            'Email 8 Body':        claudeEmails.email_8_body     || null,
            'Email 9 Subject':     claudeEmails.email_9_subject  || null,
            'Email 9 Body':        claudeEmails.email_9_body     || null,
            // Website Visitor uses 9 emails — omit Email 10 fields to avoid writing null over any existing value
            ...(signalType !== 'Website Visitor' ? {
              'Email 10 Subject': claudeEmails.email_10_subject || null,
              'Email 10 Body':    claudeEmails.email_10_body    || null,
            } : {}),
          },
        }]);
        console.log(`  [HubSpot Push] ✓ Airtable record ${airtableRecordId} updated with Claude emails`);
      } catch (atErr) {
        console.error(`  [HubSpot Push] ⚠️  Airtable backfill failed (non-fatal): ${atErr.message}`);
      }
    }

    console.log(`  [HubSpot Push] ✓ ${contact.email} → HubSpot (id: ${contactId}) [${abGroup} group]`);
    return {
      success:   true,
      contactId,
      signalType,
      abGroup,
      route,
    };

  } catch (err) {
    const status  = err.response?.status;
    const hsError = err.response?.data?.message || err.message;

    if (status === 409) {
      console.log(`  [HubSpot Push] Contact already exists (409) for ${contact.email} — treating as success`);
      return { success: true, reason: 'already_exists' };
    }
    if (status === 401) {
      console.error('  [HubSpot Push] ✗ Auth failed — check HUBSPOT_PRIVATE_APP_TOKEN');
      return { success: false, error: 'HubSpot authentication failed.', reason: 'auth_failed' };
    }
    if (status === 429) {
      console.error('  [HubSpot Push] ✗ Rate limit — try again in a few minutes');
      return { success: false, error: 'HubSpot rate limit. Try again later.', reason: 'rate_limited' };
    }

    console.error(`  [HubSpot Push] ✗ Failed for ${contact.email}: ${hsError}`);
    return { success: false, error: hsError, reason: 'hubspot_error' };
  }
}

export default pushSignalToHubSpot;
