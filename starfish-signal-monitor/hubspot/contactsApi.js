// hubspot/contactsApi.js — thin HubSpot contact helpers on top of hsHttp.js (retry/backoff, token).
// The runners take this object as an argument so tests can pass a fake instead.
import { hsRequest } from './hsHttp.js';

const BASE = 'https://api.hubapi.com/crm/v3/objects/contacts';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// "Is this contact in a sequence right now?" property. [VERIFY] the internal name in your portal
// (Settings > Properties > Contacts, search "sequence"). Override with env HS_IN_SEQUENCE_PROP.
const IN_SEQUENCE_PROP = process.env.HS_IN_SEQUENCE_PROP || 'hs_sequences_is_enrolled';

// The A/B group property (values Claude / Starfish). [VERIFY] the internal name; override with HS_AB_GROUP_PROP.
const AB_GROUP_PROP = process.env.HS_AB_GROUP_PROP || 'ab_test_group';

const READ_PROPS = [
  'email', 'signal_enroll_status', 'hubspot_owner_id', 'manual_outreach',
  'send_day', 'ooo_added_date', 'ooo_reenroll_count',
  'firstname', 'company', 'signal_data',
  IN_SEQUENCE_PROP, AB_GROUP_PROP,
];

// Returns Map<lowercased email, { id, properties }> for the emails that exist.
async function batchReadByEmail(emails) {
  const found = new Map();
  for (let i = 0; i < emails.length; i += 100) {
    const chunk = emails.slice(i, i + 100);
    const res = await hsRequest('POST', `${BASE}/batch/read`, {
      idProperty: 'email', properties: READ_PROPS, inputs: chunk.map((id) => ({ id })),
    });
    for (const r of res.results || []) {
      const email = String((r.properties && r.properties.email) || '').toLowerCase();
      if (email) found.set(email, { id: r.id, properties: r.properties || {} });
    }
    await sleep(250); // stay well under the search/read rate limits
  }
  return found;
}

// Read chosen properties for contacts by HubSpot id. Returns Map<id string, properties>.
// Used for the email check, so the long email bodies are only fetched for contacts about to be released.
async function readPropsByIds(ids, properties) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const res = await hsRequest('POST', `${BASE}/batch/read`, { properties, inputs: chunk.map((id) => ({ id: String(id) })) });
    for (const r of res.results || []) out.set(String(r.id), r.properties || {});
    await sleep(250);
  }
  return out;
}

async function createContact(properties) {
  const res = await hsRequest('POST', BASE, { properties });
  return { id: res.id };
}

async function updateContact(id, properties) {
  await hsRequest('PATCH', `${BASE}/${encodeURIComponent(id)}`, { properties });
}

// Does a contact property exist? 404 -> false. Any other error is thrown (never guess).
async function propertyExists(name) {
  try {
    await hsRequest('GET', `https://api.hubapi.com/crm/v3/properties/contacts/${encodeURIComponent(name)}`);
    return true;
  } catch (err) {
    if (/→ 404:/.test(String(err && err.message))) return false;
    throw err;
  }
}

export { batchReadByEmail, readPropsByIds, createContact, updateContact, propertyExists, READ_PROPS, IN_SEQUENCE_PROP, AB_GROUP_PROP };
