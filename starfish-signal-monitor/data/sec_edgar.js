/**
 * data/sec_edgar.js
 *
 * Fetches SEC EDGAR filings via the Full-Text Search API (EFTS), enriches
 * them with company metadata from the Submissions API, filters to US companies,
 * deduplicates by CIK (keeping the most recent filing per company), classifies
 * all filings in one batch via classifyAllFilings(), and returns an array of
 * pipeline-ready signal objects.
 *
 * Rate-limit contract: max 10 req/sec from EDGAR. All EDGAR HTTP calls are
 * sequential with a 110ms pause between them. Promise.all is never used for
 * EDGAR requests.
 *
 * Retry policy: 429 or 503 → wait 5s, retry once. Never throws; pipeline
 * continues if EDGAR is unavailable.
 *
 * Date range:
 *   First run  — set SEC_BACKFILL_FROM=YYYY-MM-DD in .env
 *   Normal run — last 3 calendar days (rolling window)
 *
 * Usage:
 *   import { fetchSECSignals } from '../data/sec_edgar.js';
 *   const signals = await fetchSECSignals();  // array of pipeline signal objects
 */

import 'dotenv/config';
import axios from 'axios';
import Airtable from 'airtable';
import { classifyAllFilings } from './sec_classifier.js';

const EFTS_BASE  = 'https://efts.sec.gov/LATEST/search-index';
const SUBS_BASE  = 'https://data.sec.gov/submissions/CIK';
const DELAY_MS   = 110; // 110ms between EDGAR requests — stays under 10 req/sec

const USER_AGENT = process.env.SEC_EDGAR_USER_AGENT
  || 'Starfish Signal Monitor contact@starfishco.com';

// Two-letter USPS state/territory codes + DC
const US_STATE_CODES = new Set([
  'AL','AK','AZ','AR','CA','CO','CT','DE','FL','GA','HI','ID','IL','IN','IA',
  'KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ',
  'NM','NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT',
  'VA','WA','WV','WI','WY','DC',
]);

const FILING_TYPES = ['S-1', '8-K', '10-Q', '10-K'];

// The classifier returns 'M&A' but the pipeline uses 'M&A Activity' throughout.
// Normalize here so downstream routing + email generation always sees the canonical name.
const SIGNAL_TYPE_NORMALIZE = {
  'M&A': 'M&A Activity',
};

function normalizeSignalType(type) {
  return SIGNAL_TYPE_NORMALIZE[type] || type;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function pause(ms) { return new Promise(r => setTimeout(r, ms)); }

function padCik(cik) { return String(cik).padStart(10, '0'); }

function getDateRange() {
  if (process.env.SEC_BACKFILL_FROM) {
    return {
      from: process.env.SEC_BACKFILL_FROM,
      to:   new Date().toISOString().slice(0, 10),
    };
  }
  const to   = new Date();
  const from = new Date(to);
  from.setDate(from.getDate() - 3);
  return {
    from: from.toISOString().slice(0, 10),
    to:   to.toISOString().slice(0, 10),
  };
}

async function edgarGet(url, params = {}) {
  const doRequest = () => axios.get(url, {
    params,
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    timeout: 20_000,
  });
  try {
    const res = await doRequest();
    return res.data;
  } catch (err) {
    const status = err.response?.status;
    if (status === 429 || status === 503) {
      await pause(5_000);
      const res = await doRequest();
      return res.data;
    }
    throw err;
  }
}

// ── Phase 1: Search EFTS for recent filings ───────────────────────────────────

async function searchEFTS(formType, from, to) {
  await pause(DELAY_MS);
  try {
    return await edgarGet(EFTS_BASE, {
      forms:     formType,
      dateRange: 'custom',
      startdt:   from,
      enddt:     to,
    });
  } catch (err) {
    console.error(`[SEC EDGAR] EFTS search failed for ${formType}: ${err.message}`);
    return null;
  }
}

// ── Phase 2: Fetch company metadata from the Submissions API ─────────────────

async function fetchSubmissions(cik) {
  await pause(DELAY_MS);
  try {
    return await edgarGet(`${SUBS_BASE}${padCik(cik)}.json`);
  } catch (_) {
    return null;
  }
}

// ── Phase 2.5: Fetch filing excerpt (first 3,000 chars of primary document) ──
// Uses primaryDocument filename from the submissions API — no extra index request.
// Strips HTML tags before returning plain text.
async function fetchFilingExcerpt(cik, accessionNo, primaryDoc) {
  if (!primaryDoc) return '';
  const accessionNoDashes = accessionNo.replace(/-/g, '');
  const docUrl = `https://www.sec.gov/Archives/edgar/data/${cik}/${accessionNoDashes}/${primaryDoc}`;
  await pause(DELAY_MS);
  try {
    const res = await axios.get(docUrl, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,text/plain,*/*' },
      timeout: 20_000,
      responseType: 'text',
    });
    const text = (res.data || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return text.slice(0, 3000);
  } catch (err) {
    console.warn(`[SEC EDGAR] Could not fetch excerpt for CIK ${cik}: ${err.message}`);
    return '';
  }
}

// ── Airtable Run Log ──────────────────────────────────────────────────────────
// Writes one record to the SEC Run Log table after each run.
// Non-fatal — a write failure never crashes the pipeline.
async function writeSecRunLog(filingsFetched, errors, caCounters = null) {
  const tableId = process.env.AIRTABLE_SEC_RUN_LOG_TABLE_ID;
  if (!tableId) {
    console.warn('[SEC Run Log] AIRTABLE_SEC_RUN_LOG_TABLE_ID not set — skipping run log');
    return;
  }
  try {
    const base = new Airtable({ apiKey: process.env.AIRTABLE_API_KEY })
      .base(process.env.AIRTABLE_BASE_ID);
    await base(tableId).create([{
      fields: {
        'Last Run Date':    new Date().toISOString().slice(0, 10),
        'Filings Fetched':  filingsFetched,
        'Errors':           errors.length > 0 ? errors.join('\n') : '',
        // CA detector counters — only written when the detector ran this run
        ...(caCounters ? {
          'CA Filings Seen':         caCounters.filingsSeen         ?? null,
          'CA Gate Rejected':         caCounters.keywordGateRejected ?? null,
          'CA Model Called':         caCounters.modelCalled         ?? null,
          'CA Fired':                caCounters.fired               ?? null,
          'CA Shadow Saved':         caCounters.shadowSaved         ?? null,
          'CA Low Confidence':       caCounters.lowConfidence       ?? null,
          'CA Parse Failed':         caCounters.parseFailed         ?? null,
          'CA Already Processed':    caCounters.alreadyProcessed    ?? null,
        } : {}),
      },
    }]);
    console.log('[SEC Run Log] Run log written to Airtable');
  } catch (err) {
    console.warn(`[SEC Run Log] Failed to write run log: ${err.message}`);
  }
}

// ── Phase 4: Build pipeline signal from a classified filing ──────────────────

function buildSignal(classifiedFiling) {
  const {
    signal_type,
    company_name,
    company_website,
    company_domain,
    ticker,
    cik,
    filing_type,
    filing_date,
    filing_url,
    filing_excerpt,
    state_of_incorporation,
    accession_no,
    classifier_confidence,
    classifier_reason,
    acquired_company,
    acquirer_company,
    job_title_departed,
    job_title_joined,
    funding_amount,
    ipo_expected_date,
  } = classifiedFiling;

  return {
    type:   normalizeSignalType(signal_type),
    source: 'SEC EDGAR',
    company: {
      name:           company_name,
      website:        company_website,
      domain:         company_domain,
      industry:       '',
      revenue:        null,
      employee_count: null,
      headquarters:   { country: 'United States', state: state_of_incorporation, city: '' },
    },
    detected_date: filing_date,
    description:   `${filing_type} filing by ${company_name}` +
                   (ticker ? ` (${ticker})` : '') +
                   ` — CIK ${cik}`,
    // M&A extracted fields — surfaced at top level for pushSignalToHubSpot.js compatibility
    ...(acquired_company ? { acquired_company }  : {}),
    ...(acquirer_company ? { acquirer_company }  : {}),
    raw_data: {
      filing_type,
      filing_url,
      filing_excerpt,
      cik,
      ticker,
      accession_no,
      state_of_incorporation,
      ipo_expected_date:    ipo_expected_date    || null,
      job_title_departed:   job_title_departed   || null,
      job_title_joined:     job_title_joined     || null,
      funding_amount:       funding_amount       || null,
      classifier_confidence,
      classifier_reason,
    },
  };
}

// ── Main export ───────────────────────────────────────────────────────────────

async function fetchSECSignals() {
  const { from, to } = getDateRange();
  console.log(`[SEC EDGAR] Scanning filings ${from} → ${to}`);
  const runErrors = [];

  // Phase 1: collect one (most recent) filing per unique CIK across all form types
  const seenCiks = new Map(); // cik → intermediate filing metadata

  for (const formType of FILING_TYPES) {
    const data = await searchEFTS(formType, from, to);
    if (!data) runErrors.push(`EFTS search failed for ${formType}`);
    const hits  = data?.hits?.hits || [];
    console.log(`[SEC EDGAR] ${formType}: ${hits.length} result(s)`);

    for (const hit of hits) {
      const src = hit._source || {};

      const rawCik = String(src.entity_id || src.ciks?.[0] || '').replace(/^0+/, '');
      if (!rawCik) continue;

      const filingDate  = (src.file_date || '').slice(0, 10);
      // hit._id may be formatted as "XXXXXXXXXX-YY-ZZZZZZ:primarydoc.htm" — extract only the accession part.
      const rawHitId    = hit._id || '';
      if (rawHitId) console.debug(`[SEC EDGAR] hit._id sample: ${rawHitId}`);
      const accessionNo = src.accession_no || (rawHitId ? rawHitId.split(':')[0] : '');

      // Keep only the most recent filing per company in this run
      const existing = seenCiks.get(rawCik);
      if (existing && filingDate <= existing.filing_date) continue;

      // Strip "(CIK XXXXXXXXXX)" suffix from EFTS display names
      const rawDisplayName = (src.display_names?.[0] || '').replace(/\s*\(CIK\s+\d+\)$/i, '').trim();

      seenCiks.set(rawCik, {
        cik:          rawCik,
        filing_type:  formType,
        filing_date:  filingDate,
        accession_no: accessionNo,
        efts_name:    rawDisplayName,
        inc_states:   src.inc_states || '',
      });
    }
  }

  console.log(`[SEC EDGAR] ${seenCiks.size} unique CIK(s) after dedup`);
  if (seenCiks.size === 0) return { signals: [], rawFilings: [], runErrors };

  // Phase 2: enrich with submissions metadata and apply US filter
  const rawFilings = [];

  for (const meta of seenCiks.values()) {
    const { cik, filing_type, filing_date, accession_no, efts_name, inc_states } = meta;

    const subs = await fetchSubmissions(cik);
    if (!subs) { runErrors.push(`Submissions fetch failed for CIK ${cik}`); continue; }

    const stateCode = subs.stateOfIncorporation || inc_states || '';
    // US filter: must be a recognised US state/DC or unset. 'X2' = Canada, etc.
    if (stateCode && !US_STATE_CODES.has(stateCode)) continue;

    const companyName   = subs.name || efts_name || '';
    const tickers       = subs.tickers || [];
    const ticker        = tickers[0] || '';
    const website       = subs.website || '';
    const companyDomain = website.replace(/^https?:\/\/(www\.)?/, '').split('/')[0];

    // ── IPO code pre-filter — runs before classifier to save model calls ─────
    // If this is an S-1 and the company is already listed (ticker exists) or
    // has prior 10-K/10-Q filings (already reports as public), it is an uplisting
    // or secondary offering — not a first-time IPO. Skip it.
    if (filing_type === 'S-1') {
      if (ticker) {
        console.log(`[SEC EDGAR] Skipping S-1 for ${companyName} — already has ticker (${ticker}), not a first-time IPO`);
        continue;
      }
      const recentForms = subs.filings?.recent?.form || [];
      const alreadyPublic = recentForms.some(f => f === '10-K' || f === '10-Q');
      if (alreadyPublic) {
        console.log(`[SEC EDGAR] Skipping S-1 for ${companyName} — has prior 10-K/10-Q filings, already a reporting company`);
        continue;
      }
    }

    // Find primary document filename from submissions data (avoids an extra index request)
    const recentAccessions = subs.filings?.recent?.accessionNumber || [];
    const accIdx           = recentAccessions.indexOf(accession_no);
    const primaryDoc       = accIdx >= 0 ? (subs.filings.recent.primaryDocument?.[accIdx] || '') : '';

    // Point directly to the actual filing document when we have the filename.
    // Falling back to the browse-edgar search page caused sectionsNotFound: 10 because
    // getFilingSections() downloaded the results table instead of the real 10-K/10-Q text.
    const filingUrl = primaryDoc
      ? `https://www.sec.gov/Archives/edgar/data/${cik}/${accession_no.replace(/-/g, '')}/${primaryDoc}`
      : `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${padCik(cik)}&type=${encodeURIComponent(filing_type)}&dateb=&owner=include&count=5`;

    // Fetch first 3,000 chars of the filing document so Claude has text to classify
    const filing_excerpt = await fetchFilingExcerpt(cik, accession_no, primaryDoc);

    rawFilings.push({
      company_name:           companyName,
      company_website:        website,
      company_domain:         companyDomain,
      ticker,
      cik,
      filing_type,
      filing_date,
      filing_url:             filingUrl,
      filing_excerpt,
      state_of_incorporation: stateCode,
      accession_no,
    });
  }

  console.log(`[SEC EDGAR] Fetched ${rawFilings.length} US filings`);
  if (rawFilings.length === 0) return { signals: [], rawFilings: [], runErrors };

  // Phase 3: classify all filings in one batch (drops Skip + low-confidence internally)
  const classifiedFilings = await classifyAllFilings(rawFilings);

  // Phase 4: build pipeline signal objects
  const signals = classifiedFilings.map(buildSignal);

  console.log(`[SEC EDGAR] ${signals.length} classified signal(s) returning to pipeline`);

  // Return classified signals, raw filings, and run errors.
  // writeSecRunLog is called from workflow_4 after the CA detector runs so CA counters
  // can be included in the same run log record.
  return { signals, rawFilings, runErrors };
}

// ── Section extractor for Competitive Arena detector ─────────────────────────
// Used by data/competitive_arena_detector.js — NOT by the classifier.
// Do NOT modify getFilingExcerpt() — the classifier still uses that separately.
//
// filingType: '10-K' | '10-Q'
// Returns { sections: string, found: boolean }
//   sections — combined text of matched section bodies (capped at 12,000 chars)
//   found    — false when nothing usable was extracted (caller should skip CA scoring)
async function getFilingSections(filingUrl, filingType) {
  let fullText = '';
  try {
    const html = await edgarGet(filingUrl);
    fullText = (typeof html === 'string' ? html : JSON.stringify(html))
      // Preserve paragraph breaks — block closing tags → newline before stripping all tags
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|h[1-6]|li|tr|section|article)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/[^\S\n]+/g, ' ')  // collapse horizontal whitespace only — preserve newlines
      .replace(/\n[ \t]+/g, '\n') // strip leading horizontal space from each line
      .replace(/\n{3,}/g, '\n\n') // at most two consecutive blank lines
      .trim();
  } catch (err) {
    console.log(`[SEC EDGAR] Could not fetch filing for section extraction: ${filingUrl} — ${err.message}`);
    return { sections: '', found: false };
  }

  if (fullText.length < 500) {
    console.log(`[SEC EDGAR] Filing text too short to extract sections: ${filingUrl}`);
    return { sections: '', found: false };
  }

  // Section patterns by form type.
  // 10-K: Item 1 (Business) and Item 7 (MD&A).
  // 10-Q: Item 2 (MD&A — 10-Qs use Item 2, not Item 7).
  // We find ALL matches of each pattern and take the longest span to skip TOC entries
  // (TOC entries are short — under 200 chars — real section bodies are much longer).
  // Keywords for window extraction — mirrors the gate in competitive_arena_detector.js.
  // Windows of ±600 chars around each hit surface the relevant context without cutting
  // off a keyword that appears at char 7,000+ of a long section.
  const WINDOW_KEYWORDS = [
    'entered the', 'entering the', 'launched in', 'launched our', 'launched a new',
    'new market', 'new geography', 'new segment', 'new vertical', 'new product category',
    'expanded into', 'expanding into', 'penetrating', 'introduced in',
    'marketing budget', 'brand budget', 'advertising budget',
    'marketing investment', 'brand investment',
    'brand campaign', 'brand refresh', 'rebranding initiative',
    'marketing initiative', 'brand initiative',
    'increase in marketing', 'increase in brand', 'increase in advertising',
  ];
  const WINDOW_CHARS = 600;

  function extractKeywordWindows(text) {
    if (!text) return '';
    const lower = text.toLowerCase();
    const windows = [];
    const bucketsSeen = new Set();

    for (const kw of WINDOW_KEYWORDS) {
      let pos = 0;
      while (pos < lower.length) {
        const idx = lower.indexOf(kw, pos);
        if (idx === -1) break;
        // Bucket by window size to deduplicate overlapping hits
        const bucketKey = Math.floor(idx / WINDOW_CHARS);
        if (!bucketsSeen.has(bucketKey)) {
          bucketsSeen.add(bucketKey);
          const start = Math.max(0, idx - WINDOW_CHARS);
          const end   = Math.min(text.length, idx + kw.length + WINDOW_CHARS);
          windows.push(text.slice(start, end).trim());
        }
        pos = idx + 1;
      }
    }

    return windows.join('\n\n---\n\n');
  }

  const patterns = filingType === '10-Q'
    ? [
        /item\s+2[\s.\-]+management.{0,60}discussion/i,
      ]
    : [
        /item\s+1[\s.\-]+business/i,
        /item\s+7[\s.\-]+management.{0,60}discussion/i,
      ];

  // Require "Item" at the start of a line — prevents "see Item 1A" cross-references
  // mid-sentence from being mistaken for the start of a new section.
  const nextItemPattern = /(?:^|\n)\s*item\s+\d+[a-z]?[\s.\-:]/i;

  function extractLongestSection(text, startPattern) {
    const matches = [];
    let searchFrom = 0;
    while (searchFrom < text.length) {
      const slice = text.slice(searchFrom);
      const idx = slice.search(startPattern);
      if (idx === -1) break;
      matches.push(searchFrom + idx);
      searchFrom += idx + 50;
    }

    if (matches.length === 0) return '';

    let bestText = '';
    for (const startPos of matches) {
      const afterHeader = text.slice(startPos);
      const bodyStart   = afterHeader.slice(100);
      const nextMatch   = bodyStart.search(nextItemPattern);
      // No char cap here — keyword windowing below keeps the final output bounded
      const rawSection  = nextMatch === -1
        ? afterHeader.slice(100)
        : afterHeader.slice(100, 100 + nextMatch);

      if (rawSection.length > bestText.length) bestText = rawSection;
    }

    // Reject TOC entries — real section bodies are at least 500 characters
    if (bestText.length < 500) return '';

    return bestText.trim();
  }

  const extractedSections = [];
  for (const pattern of patterns) {
    const rawSection = extractLongestSection(fullText, pattern);
    if (!rawSection) continue;

    const windowed = extractKeywordWindows(rawSection);
    if (windowed) {
      extractedSections.push(windowed);
      console.log(`[SEC EDGAR] Section extracted: ${rawSection.length} chars raw → ${windowed.length} chars windowed (${filingType})`);
    } else {
      // No keyword hits in this section — pass the first 2,000 chars as minimal context
      extractedSections.push(rawSection.slice(0, 2000));
      console.log(`[SEC EDGAR] Section extracted: ${rawSection.length} chars raw → no keyword hits, passing 2,000 char lead (${filingType})`);
    }
  }

  if (extractedSections.length === 0) {
    console.log(`[SEC EDGAR] No usable sections found in ${filingType} filing: ${filingUrl}`);
    return { sections: '', found: false };
  }

  const combined = extractedSections.join('\n\n').slice(0, 12000);
  console.log(`[SEC EDGAR] Final combined section: ${combined.length} chars sent to detector`);
  return { sections: combined, found: true };
}

export { fetchSECSignals, getFilingSections, writeSecRunLog };
