// lib/sheetRows.js — pure functions: turn sheet rows into clean records. No network.

const EMAIL_RE = /^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/;

const HEADER_ALIASES = {
  firstname: ['first name', 'firstname', 'first'],
  lastname: ['last name', 'lastname', 'last'],
  email: ['company email', 'email address', 'email', 'e-mail'],
  jobtitle: ['job title', 'title'],
  company: ['company name', 'company'],
  website: ['company website url', 'website', 'company website', 'website url'],
  owner: ['owner', 'sender', 'assigned to'],
  notes: ['notes', 'note'],
  returndate: ['return date', 'return-to-office date', 'return to office date', 'expected return date', 'return', 'back on', 'date back'],
};

function normalizeEmail(v) {
  return String(v == null ? '' : v).trim().toLowerCase();
}

function mapHeaders(headerRow) {
  const idx = {};
  const lowered = (headerRow || []).map((h) => String(h == null ? '' : h).trim().toLowerCase());
  for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
    const i = lowered.findIndex((h) => aliases.includes(h));
    if (i >= 0) idx[field] = i;
  }
  return idx;
}

// parseRows(values, { requireOwner })
// Returns { records, rejected, duplicates, headerProblems }.
//   records: [{ rowNumber, email, firstname, lastname, jobtitle, company, website, owner, notes }]
//   rejected: [{ rowNumber, reason, raw }]  (no email, bad email, stray rows such as a bare date)
//   duplicates: emails seen more than once (the first row wins; later rows are listed here)
function parseRows(values, opts = {}) {
  const out = { records: [], rejected: [], duplicates: [], headerProblems: [] };
  if (!Array.isArray(values) || values.length === 0) { out.headerProblems.push('sheet is empty'); return out; }
  const idx = mapHeaders(values[0]);
  if (idx.email === undefined) { out.headerProblems.push('no email column found (expected "Company Email", "Email Address" or "Email")'); return out; }
  if (opts.requireOwner && idx.owner === undefined) out.headerProblems.push('no Owner column found');
  const seen = new Set();
  for (let r = 1; r < values.length; r++) {
    const row = values[r] || [];
    const get = (f) => (idx[f] === undefined || row[idx[f]] == null ? '' : String(row[idx[f]]).trim());
    const rowNumber = r + 1;
    if (row.every((c) => String(c == null ? '' : c).trim() === '')) continue; // blank row
    const email = normalizeEmail(get('email'));
    if (!email) { out.rejected.push({ rowNumber, reason: 'no_email', raw: row.slice(0, 3) }); continue; }
    if (!EMAIL_RE.test(email)) { out.rejected.push({ rowNumber, reason: 'bad_email', raw: row.slice(0, 3) }); continue; }
    if (seen.has(email)) { out.duplicates.push({ rowNumber, email }); continue; }
    seen.add(email);
    out.records.push({
      rowNumber, email,
      firstname: get('firstname'), lastname: get('lastname'), jobtitle: get('jobtitle'),
      company: get('company'), website: get('website'), owner: get('owner'), notes: get('notes'),
      returnDateRaw: get('returndate'),
    });
  }
  return out;
}

export { parseRows, normalizeEmail, mapHeaders, EMAIL_RE };
