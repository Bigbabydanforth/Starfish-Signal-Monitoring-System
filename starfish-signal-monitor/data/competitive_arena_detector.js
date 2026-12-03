// data/competitive_arena_detector.js
//
// Standalone Competitive Arena detector.
// Independent from sec_classifier.js — safe to switch off without affecting other signal types.
//
// Signal fires if:
//   market_entry.detected AND market_entry.is_new_this_year
//   OR marketing_budget.kind in ['amount', 'initiative']  (NOT 'decrease' — see Q4 note)
//
// Named competitors alone do NOT fire the signal.
// Low-confidence results do NOT fire.
//
// Mode: CA_MODE env var — off | shadow | live
// Sender: CA_SENDER_MODE env var — cole_only | round_robin

import 'dotenv/config';
import Anthropic from '@anthropic-ai/sdk';
import { getFilingSections } from './sec_edgar.js';
import { getProofClients } from './proof_clients.js';
import { queryInBase, createRecordsInBase } from '../execution/utils/airtable_client.js';

const client = new Anthropic({ apiKey: process.env.CLAUDE_API_KEY });

// ─── Config ──────────────────────────────────────────────────────────────────

const CA_MODE         = (process.env.CA_MODE         || 'shadow').toLowerCase();
const CA_SENDER_MODE  = (process.env.CA_SENDER_MODE  || 'cole_only').toLowerCase();
const CA_MAX_PER_RUN     = parseInt(process.env.CA_MAX_PER_RUN     || '20', 10);
const CA_MAX_MODEL_CALLS = parseInt(process.env.CA_MAX_MODEL_CALLS || '30', 10);
// Cap on total filings evaluated per run (section fetch + keyword gate + model).
// Guards EDGAR download count independently from the model call cap.
const CA_MAX_EVALUATED   = parseInt(process.env.CA_MAX_EVALUATED   || '50', 10);

// Applied as a pre-model gate — 0 = disabled until Zack/Cole confirm the floor
const CA_REVENUE_FLOOR = parseInt(process.env.CA_REVENUE_FLOOR || '0', 10);

// Only 10-K and 10-Q are processed for Competitive Arena (per spec D5)
const ALLOWED_FORMS = new Set(['10-K', '10-Q']);

// Never process filings dated before this
const BACKFILL_FROM = process.env.SEC_BACKFILL_FROM || '2026-01-01';

// ─── Run-log counters ─────────────────────────────────────────────────────────

let runCounters = {
  filingsSeen:          0,
  formFiltered:         0,
  dateFiltered:         0,
  alreadyProcessed:     0,
  sectionsNotFound:     0,
  keywordGateRejected:  0,
  modelCalled:          0,
  modelCallCapReached:  0,
  parseFailed:          0,
  lowConfidence:        0,
  revenueFiltered:      0,
  fired:                0,
  shadowSaved:          0,
};

function resetCounters() {
  Object.keys(runCounters).forEach(k => { runCounters[k] = 0; });
}

// ─── Processed-accessions store ──────────────────────────────────────────────
// Persisted in Airtable table 'CA Processed Filings' between runs.
// Prevents re-fetching and re-calling the model for filings already evaluated.
// Uses the same base as the Signals table (AIRTABLE_BASE_ID).

const CA_TABLE = 'CA Processed Filings';

async function loadProcessedAccessions() {
  try {
    const records = await queryInBase(
      process.env.AIRTABLE_BASE_ID,
      CA_TABLE,
      { fields: ['Accession Number'] }
    );
    const seen = new Set();
    for (const rec of records) {
      const acc = rec.get('Accession Number');
      if (acc) seen.add(acc);
    }
    console.log(`[CA Detector] Loaded ${seen.size} previously processed accession numbers`);
    return seen;
  } catch (err) {
    console.warn(`[CA Detector] Could not load processed accessions from Airtable: ${err.message}`);
    return new Set();
  }
}

async function recordProcessedFiling(accessionNo, fired) {
  try {
    await createRecordsInBase(
      process.env.AIRTABLE_BASE_ID,
      CA_TABLE,
      [{ fields: {
        'Accession Number': accessionNo,
        'Fired':            fired,
        'Processed At':     new Date().toISOString().split('T')[0],
      }}]
    );
  } catch (err) {
    // Non-fatal — a failed write means the filing may be re-processed next run,
    // which is wasteful but safe (the signal will hit the 30-day dedup in workflow_2).
    console.error(`[CA Detector] Failed to record processed filing ${accessionNo}: ${err.message}`);
  }
}

// ─── Step 1: Code-level filters ───────────────────────────────────────────────

function passesCodeFilters(filing, processedAccessions) {
  // filingsSeen counts only filings that pass ALL code filters and are eligible
  // for evaluation. 8-Ks and other non-target forms must NOT count against the
  // CA_MAX_EVALUATED cap — otherwise the cap fires before a single 10-K/10-Q is seen.

  if (!ALLOWED_FORMS.has(filing.filing_type)) {
    runCounters.formFiltered++;
    return false;
  }

  if (filing.filing_date && filing.filing_date < BACKFILL_FROM) {
    runCounters.dateFiltered++;
    return false;
  }

  // accession_no is the field name in rawFilings from sec_edgar.js (not accession_number)
  if (filing.accession_no && processedAccessions.has(filing.accession_no)) {
    runCounters.alreadyProcessed++;
    return false;
  }

  // US-only filtering is already applied in sec_edgar.js — do not duplicate here

  runCounters.filingsSeen++; // only eligible 10-K/10-Q filings count toward the cap
  return true;
}

// ─── Step 2: Keyword gate ─────────────────────────────────────────────────────
// Cheap pre-filter to avoid a model call on filings that clearly don't qualify.
// "advertising expense" and "marketing expense" are intentionally excluded —
// they appear in nearly every MD&A and would produce massive false-positive rates.

const MARKET_ENTRY_KEYWORDS = [
  'entered the', 'entering the', 'launched in', 'launched our', 'launched a new',
  'new market', 'new geography', 'new segment', 'new vertical', 'new product category',
  'expanded into', 'expanding into', 'penetrating', 'introduced in',
];

const BUDGET_KEYWORDS = [
  'marketing budget', 'brand budget', 'advertising budget',
  'marketing investment', 'brand investment',
  'brand campaign', 'brand refresh', 'rebranding initiative',
  'marketing initiative', 'brand initiative',
  'increase in marketing', 'increase in brand', 'increase in advertising',
];

function passesKeywordGate(sectionText) {
  const lower = sectionText.toLowerCase();
  return MARKET_ENTRY_KEYWORDS.some(kw => lower.includes(kw))
      || BUDGET_KEYWORDS.some(kw => lower.includes(kw));
}

// ─── Step 3: System prompt ────────────────────────────────────────────────────
//
// NOTE ON BUDGET RULE (Q2 / Q4): The prompt does NOT fire on a percentage increase
// in marketing expenses unless explicitly tied to brand campaigns or advertising
// programs (not headcount). 'increase' kind is intentionally excluded from shouldFire().
//
// NOTE ON is_new_this_year (Q3): "this year" means the filing's FISCAL year.
// A 10-K filed Feb 2026 covering fiscal year 2025 → "this year" = 2025.
// Confirm with Zack this is the correct interpretation before enabling live mode.

const CA_SYSTEM_PROMPT = `You are a signal detector for a B2B branding agency called Starfish. You read excerpts from SEC 10-K and 10-Q filings and detect two specific types of signals.

SIGNAL DEFINITIONS:

Signal A — New Market Entry:
The filing company (the one that filed this report) is entering a new market, geography, product category, or customer segment for the first time. This must be a concrete, current action that happened during the fiscal year this filing covers — not a historical business line, not a stated intention, and not a competitor's action.

"This year" means the fiscal year this filing covers. A 10-K filed in February 2026 covering fiscal year 2025: "this year" is 2025.

FIRES:
- "We launched our services in the European market during fiscal year 2025"
- "The company entered the enterprise software segment this year"
- "We expanded into healthcare verticals in Q3"

DOES NOT FIRE:
- "We have long operated in the healthcare market" (established, not new)
- "Our competitors have entered the cloud market" (competitor's action, not ours)
- "We plan to consider entering new markets in the future" (intention only)
- "We face competition in our existing markets" (generic competition)
- "We may expand into additional geographies" (future conditional)

Signal B — Significant Brand or Marketing Investment:
The company discloses a specific brand or marketing investment that is more than a routine accounting line. This means: a named brand or marketing initiative with associated spend, OR an explicitly stated dollar amount allocated to brand or marketing campaigns.

A percentage increase in marketing expenses ALONE does not fire this signal unless the increase is explicitly described as driven by brand campaigns, advertising programs, or a named brand initiative — not by headcount, commissions, or general business growth.

A marketing budget decrease does NOT fire this signal.

FIRES:
- "We allocated $12 million to brand awareness campaigns"
- "We launched Project Refresh, a $5M rebranding initiative"
- "Marketing expenses increased 34% due to our national brand launch campaign"

DOES NOT FIRE:
- "Marketing and advertising expenses were $4.2M" (routine expense line — no change or initiative stated)
- "Sales and marketing expenses increased 22% primarily due to higher headcount" (personnel-driven)
- "We expect to increase marketing investment going forward" (future intention only)
- "Competition in our industry requires significant marketing investment" (generic)
- "Marketing expenses decreased year-over-year" (decrease — not a buying signal)

CONTEXT RULE — Named Competitors:
Record named competitors in the named_competitors list. Named competitors alone — without a new market entry or significant brand investment — do NOT fire either signal. They are context only.

INSTRUCTIONS:
- Be conservative. Uncertain = do not fire.
- "new this year" must be confirmed in the filing text, not inferred.
- Return only JSON. No code fences. No explanation outside the JSON object.
- Unknown values: use null, false, or empty string. Never guess.

RESPONSE FORMAT (JSON only):
{
  "market_entry": {
    "detected": false,
    "market_or_category": "",
    "is_new_this_year": false,
    "evidence": ""
  },
  "marketing_budget": {
    "detected": false,
    "kind": "routine_expense_only",
    "evidence": ""
  },
  "named_competitors": [],
  "confidence": "low",
  "reason": ""
}

confidence: "high" | "medium" | "low"
marketing_budget.kind: "amount" | "initiative" | "brand_driven_increase" | "routine_expense_only"
evidence: a direct quote or close paraphrase from the text, under 40 words. Empty string if not found.`;

// ─── Step 4: Model call ───────────────────────────────────────────────────────

function stripCodeFences(text) {
  return text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/, '')
    .trim();
}

async function callDetector(sectionText, filing) {
  // sic_description and sic_code are not present in rawFilings from sec_edgar.js —
  // the submissions API doesn't return SIC data in the current fetch flow.
  const industryHint = filing.sic_description || filing.sic_code || 'unknown';

  const userMessage = `Filing type: ${filing.filing_type}
Company: ${filing.company_name}
Ticker: ${filing.ticker || 'not listed'}
Filing date: ${filing.filing_date}
Industry: ${industryHint}

--- BEGIN FILING SECTIONS ---
${sectionText}
--- END FILING SECTIONS ---`;

  runCounters.modelCalled++;

  let raw = '';
  try {
    const response = await client.messages.create(
      {
        model:      process.env.CLAUDE_MODEL || 'claude-haiku-4-5-20251001',
        max_tokens: 500,
        system: [
          {
            type:          'text',
            text:          CA_SYSTEM_PROMPT,
            cache_control: { type: 'ephemeral' },
            // Verify after first run: cache_read_input_tokens > 0 in response.usage
            // If = 0, the system prompt is below Haiku's ~2048-token cache minimum.
          }
        ],
        messages: [{ role: 'user', content: userMessage }],
      },
      { timeout: 30_000 },
    );

    // Log cache usage on first call so we can verify prompt caching is active
    if (runCounters.modelCalled === 1 && response.usage) {
      console.log('[CA Detector] Cache usage (call 1):', JSON.stringify(response.usage));
    }

    raw = response.content[0]?.text || '';
  } catch (err) {
    console.error(`[CA Detector] Claude API error for ${filing.company_name}: ${err.message}`);
    runCounters.parseFailed++;
    return null;
  }

  const cleaned = stripCodeFences(raw);
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    // Retry: extract the first {...} block from the response
    console.log(`[CA Detector] JSON parse failed for ${filing.company_name}, retrying extraction...`);
    try {
      const firstBrace = cleaned.indexOf('{');
      const lastBrace  = cleaned.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace !== -1) {
        parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      } else {
        throw new Error('No JSON object found');
      }
    } catch {
      console.error(`[CA Detector] Parse failed twice for ${filing.company_name}. Raw: ${raw.slice(0, 300)}`);
      runCounters.parseFailed++;
      return null;
    }
  }

  return parsed;
}

// ─── Step 5: Decision logic ───────────────────────────────────────────────────

function shouldFire(result) {
  if (!result) return false;
  if (result.confidence === 'low') return false;

  const marketFired = result.market_entry?.detected === true
    && result.market_entry?.is_new_this_year === true;

  // NOTE: generic 'increase' (percentage increase alone) is still excluded — only fires
  // when the increase is explicitly brand-driven ('brand_driven_increase' kind).
  const budgetFired = result.marketing_budget?.detected === true
    && ['amount', 'initiative', 'brand_driven_increase'].includes(result.marketing_budget?.kind);

  return marketFired || budgetFired;
}

function getTriggerLabel(result) {
  const marketFired = result.market_entry?.detected && result.market_entry?.is_new_this_year;
  const budgetFired = result.marketing_budget?.detected
    && ['amount', 'initiative', 'brand_driven_increase'].includes(result.marketing_budget?.kind);

  if (marketFired && budgetFired) return 'both';
  if (marketFired) return 'market_entry';
  if (budgetFired) return 'budget';
  return 'none';
}

// ─── Step 6: Revenue floor ────────────────────────────────────────────────────

function passesRevenueFloor(filing) {
  if (CA_REVENUE_FLOOR <= 0) return true; // floor disabled
  const revenue = filing.revenue_estimate;
  if (revenue == null) return true; // unknown — let through; floor applies post-enrichment
  if (revenue < CA_REVENUE_FLOOR) {
    runCounters.revenueFiltered++;
    return false;
  }
  return true;
}

// ─── Step 7: Sender assignment ────────────────────────────────────────────────

function resolveSender() {
  // Default: Cole only. round_robin not yet wired — falls through to cole_only.
  return {
    senderEmail: process.env.COLE_SENDER_EMAIL   || 'cole@starfishco.com',
    ownerId:     process.env.COLE_HUBSPOT_OWNER_ID || '94771514',
    meetingLink: process.env.COLE_MEETING_LINK    || null,
    // COLE_MEETING_LINK is set in .env — verify the value is correct before live mode
  };
}

// ─── Step 8: Build output signal ─────────────────────────────────────────────

function buildCASignal(filing, result, sender) {
  // getProofClients() takes an industry category string (e.g. "financial services").
  // sic_description and sic_code are not in rawFilings from sec_edgar.js (submissions API
  // doesn't return SIC data). Passing empty string returns the default proof clients.
  const proofClients = getProofClients(filing.sic_description || filing.sic_code || '');

  return {
    type:         'Competitive Arena',
    signal_type:  'Competitive Arena',
    source:       'SEC EDGAR',

    company: {
      name:           filing.company_name,
      website:        filing.company_website  || '',
      domain:         filing.company_domain   || '',
      industry:       filing.sic_description  || '',
      revenue:        filing.revenue_estimate || null,
      employee_count: null,
      headquarters:   { country: 'United States', state: filing.state_of_incorporation || '', city: '' },
    },

    detected_date: filing.filing_date,
    description:   `${filing.filing_type} filing by ${filing.company_name}` +
                   (filing.ticker ? ` (${filing.ticker})` : '') +
                   ` — Competitive Arena signal`,

    // Competitive Arena detection fields
    ca_trigger:         getTriggerLabel(result),
    market_entered:     result.market_entry?.market_or_category || '',
    market_evidence:    result.market_entry?.evidence           || '',
    budget_kind:        result.marketing_budget?.kind           || '',
    budget_evidence:    result.marketing_budget?.evidence       || '',
    named_competitors:  result.named_competitors                || [],
    proof_clients:      proofClients,

    // Sender (controlled by CA_SENDER_MODE)
    sender_email:        sender.senderEmail,
    sender_owner_id:     sender.ownerId,
    sender_meeting_link: sender.meetingLink,
    sender_calendly:     sender.meetingLink, // canonical field for email generation

    // Mode tracking
    ca_shadow: CA_MODE === 'shadow',
    ca_mode:   CA_MODE,

    raw_data: {
      filing_type:           filing.filing_type,
      filing_url:            filing.filing_url,
      filing_excerpt:        filing.filing_excerpt || '',
      cik:                   filing.cik,
      ticker:                filing.ticker || '',
      accession_no:          filing.accession_no || '',  // field name from sec_edgar.js rawFilings
      state_of_incorporation: filing.state_of_incorporation || '',
      classifier_confidence: result.confidence,
      classifier_reason:     result.reason || '',
    },
  };
}

// ─── Main export ──────────────────────────────────────────────────────────────

async function detectCompetitiveArenaSignals(allFilings, classifierProcessedAccessions = new Set()) {
  resetCounters();

  if (CA_MODE === 'off') {
    console.log('[CA Detector] CA_MODE=off — skipping Competitive Arena detection');
    return { signals: [], counters: runCounters };
  }

  console.log(`[CA Detector] Starting. Mode: ${CA_MODE.toUpperCase()} | Sender: ${CA_SENDER_MODE} | Max model calls: ${CA_MAX_MODEL_CALLS} | Max fires: ${CA_MAX_PER_RUN}`);

  // Load processed accessions from Airtable (persisted across runs)
  const persistedAccessions = await loadProcessedAccessions();

  // Combine: classifier-processed accessions (this run) + Airtable-persisted (prior runs)
  const processedAccessions = new Set([...classifierProcessedAccessions, ...persistedAccessions]);

  const results = [];

  for (const filing of allFilings) {
    if (results.length >= CA_MAX_PER_RUN) {
      console.log(`[CA Detector] Reached CA_MAX_PER_RUN (${CA_MAX_PER_RUN}) — stopping`);
      break;
    }

    if (runCounters.modelCalled >= CA_MAX_MODEL_CALLS) {
      runCounters.modelCallCapReached++;
      console.log(`[CA Detector] Reached CA_MAX_MODEL_CALLS (${CA_MAX_MODEL_CALLS}) — stopping`);
      break;
    }

    // Step 1: Code-level filters (form type, date, already-processed)
    if (!passesCodeFilters(filing, processedAccessions)) continue;

    // Evaluation cap — guards EDGAR section downloads independently from the model call cap.
    // Checked after code filters so already-processed filings don't count against the cap.
    if (runCounters.filingsSeen > CA_MAX_EVALUATED) {
      console.log(`[CA Detector] Reached CA_MAX_EVALUATED (${CA_MAX_EVALUATED}) — stopping`);
      break;
    }

    // Step 2: Revenue floor (pre-model — skip clearly out-of-scope companies)
    if (!passesRevenueFloor(filing)) continue;

    // Step 3: Fetch sections from the filing document
    const { sections, found } = await getFilingSections(filing.filing_url, filing.filing_type);
    if (!found || !sections) {
      runCounters.sectionsNotFound++;
      // Not recording as processed — a missing section may be a transient network error
      // or a filing format the extractor doesn't handle yet. Let it retry next run.
      continue;
    }

    // Step 4: Keyword gate — skip model call if no relevant keywords found
    if (!passesKeywordGate(sections)) {
      runCounters.keywordGateRejected++;
      if (filing.accession_no) {
        await recordProcessedFiling(filing.accession_no, false);
        processedAccessions.add(filing.accession_no);
      }
      continue;
    }

    // Step 5: Model call
    const result = await callDetector(sections, filing);

    // Transient model failure (API timeout or malformed JSON) — do NOT record as processed.
    // The filing will be retried on the next run.
    if (!result) continue;

    if (result.confidence === 'low') {
      runCounters.lowConfidence++;
      // Definitive outcome: model ran and found nothing worth following up on.
      if (filing.accession_no) {
        await recordProcessedFiling(filing.accession_no, false);
        processedAccessions.add(filing.accession_no);
      }
      continue;
    }

    // Step 6: Decision logic
    if (!shouldFire(result)) {
      // Definitive outcome: model evaluated and decided not to fire.
      if (filing.accession_no) {
        await recordProcessedFiling(filing.accession_no, false);
        processedAccessions.add(filing.accession_no);
      }
      continue;
    }

    // Step 7: Resolve sender — skip the signal if Cole's meeting link is not configured.
    // An email with no CTA booking link is not useful and will confuse the reader.
    // Set COLE_MEETING_LINK in .env before running live mode.
    // Do NOT record as processed — operator error, not a model decision.
    // Once the env var is set, the next run will re-evaluate and fire correctly.
    const sender = resolveSender();
    if (!sender.meetingLink) {
      console.error(`[CA Detector] SKIP: COLE_MEETING_LINK is not set — cannot build CA signal for ${filing.company_name}. Set COLE_MEETING_LINK in .env.`);
      continue;
    }

    // Step 8: Build signal and add to results
    const signal = buildCASignal(filing, result, sender);
    results.push(signal);
    runCounters.fired++;

    // Definitive outcome: model fired — record with fired=true in a single write.
    if (filing.accession_no) {
      await recordProcessedFiling(filing.accession_no, true);
      processedAccessions.add(filing.accession_no);
    }

    if (CA_MODE === 'shadow') runCounters.shadowSaved++;

    console.log(`[CA Detector] FIRED: ${filing.company_name} | ${filing.filing_type} ${filing.filing_date} | trigger: ${signal.ca_trigger} | mode: ${CA_MODE}`);
  }

  console.log('[CA Detector] Run complete:', JSON.stringify(runCounters, null, 2));
  return { signals: results, counters: runCounters };
}

export { detectCompetitiveArenaSignals, runCounters, passesCodeFilters, shouldFire, passesKeywordGate, stripCodeFences };
