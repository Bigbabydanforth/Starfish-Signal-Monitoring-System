// Test harness only (not part of the product): a fake HubSpot for the backfill scripts.
// Usage: node --import ./test_fake_hubspot_preload.js scripts/<script>.js ...
import fs from 'fs';

const STATE = '/tmp/fake_hubspot_state.json';

function load() {
  if (fs.existsSync(STATE)) return JSON.parse(fs.readFileSync(STATE, 'utf8'));
  const contacts = {};
  for (let i = 1; i <= 250; i++) {
    let status = null; let createdAt = '2026-10-01T00:00:00Z';
    if (i > 200 && i <= 220) status = 'enrolled';
    if (i > 220) createdAt = '2026-11-05T00:00:00Z';   // created AFTER the cutoff
    contacts[i] = { id: String(i), status, createdAt, send_day: i % 2 ? '3' : null };
  }
  return { contacts, batchCalls: 0, rateLimited: false };
}
const st = load();
const save = () => fs.writeFileSync(STATE, JSON.stringify(st));
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) });

global.fetch = async (url, opts = {}) => {
  const method = opts.method || 'GET';
  if (method === 'GET' && url.includes('/crm/v3/objects/contacts?')) {
    const u = new URL(url); const after = Number(u.searchParams.get('after') || 0);
    const ids = Object.keys(st.contacts).map(Number).sort((a, b) => a - b).filter((i) => i > after).slice(0, 100);
    const results = ids.map((i) => ({ id: String(i), createdAt: st.contacts[i].createdAt,
      properties: { signal_enroll_status: st.contacts[i].status, send_day: st.contacts[i].send_day } }));
    const last = ids[ids.length - 1];
    const more = last && last < 250;
    return res(200, { results, paging: more ? { next: { after: String(last) } } : undefined });
  }
  if (method === 'POST' && url.endsWith('/batch/update')) {
    st.batchCalls++;
    if (!st.rateLimited) { st.rateLimited = true; save(); return res(429, {}); }   // first batch call: 429 once
    const inputs = JSON.parse(opts.body).inputs;
    let drop = 0;
    if (process.env.FAKE_PARTIAL && st.batchCalls === 3) drop = 3;                 // 207: 3 records silently fail
    const results = [];
    inputs.forEach((inp, idx) => {
      if (idx < drop) return;
      st.contacts[inp.id].status = inp.properties.signal_enroll_status; results.push({ id: inp.id });
    });
    save();
    return res(drop ? 207 : 200, { status: 'COMPLETE', results, numErrors: drop, errors: drop ? [{ status: 'error' }] : undefined });
  }
  return res(404, { message: 'unexpected ' + method + ' ' + url });
};
process.on('exit', save);
