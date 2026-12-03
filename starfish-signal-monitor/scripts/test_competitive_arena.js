// scripts/test_competitive_arena.js
// Run: node scripts/test_competitive_arena.js
// Must not touch the live pipeline, Airtable, or HubSpot.

import 'dotenv/config';
import { getFilingSections } from '../data/sec_edgar.js';
import { detectCompetitiveArenaSignals, passesCodeFilters, shouldFire, passesKeywordGate, stripCodeFences } from '../data/competitive_arena_detector.js';
import { getSequenceRoute, validateRoutingTable } from '../hubspot/sequenceRouting.js';
import { getSignalBlock } from '../hubspot/generateClaudeEmails.js';

let passed = 0;
let failed = 0;

function assert(condition, label) {
  if (!condition) {
    console.error(`  FAIL: ${label}`);
    failed++;
  } else {
    console.log(`  ✓ ${label}`);
    passed++;
  }
}

// ─── Test 1: Section extractor — real EDGAR URLs ───────────────────────────
// Makes real HTTP calls. Requires TEST_EDGAR_10K_URL and TEST_EDGAR_10Q_URL env vars.

async function test1_sectionExtractor() {
  console.log('\nTest 1: Section extractor (real EDGAR calls)');

  const TEST_10K_URL = process.env.TEST_EDGAR_10K_URL;
  const TEST_10Q_URL = process.env.TEST_EDGAR_10Q_URL;

  if (!TEST_10K_URL || !TEST_10Q_URL) {
    console.log('  SKIP: Set TEST_EDGAR_10K_URL and TEST_EDGAR_10Q_URL env vars to run this test');
    return;
  }

  const tenK = await getFilingSections(TEST_10K_URL, '10-K');
  assert(tenK.found === true, '10-K: sections found');
  assert(typeof tenK.sections === 'string' && tenK.sections.length >= 500, `10-K: extracted text at least 500 chars (got ${tenK.sections?.length ?? 0})`);
  assert(!/^Item\s+1[.\s]/i.test(tenK.sections.trim()), '10-K: does not start at TOC entry (TOC-skip working)');

  const tenQ = await getFilingSections(TEST_10Q_URL, '10-Q');
  assert(tenQ.found === true, '10-Q: sections found');
  assert(typeof tenQ.sections === 'string' && tenQ.sections.length >= 500, `10-Q: extracted text at least 500 chars (got ${tenQ.sections?.length ?? 0})`);

  console.log(`  [10-K preview]: ${tenK.sections.slice(0, 120).replace(/\s+/g, ' ')}...`);
  console.log(`  [10-Q preview]: ${tenQ.sections.slice(0, 120).replace(/\s+/g, ' ')}...`);
}

// ─── Test 2: Keyword gate — labeled fixtures ──────────────────────────────

function test2_keywordGate() {
  console.log('\nTest 2: Keyword gate — labeled fixtures');

  const PASS = [
    { label: 'explicit new market entry',        text: 'We entered the European market for the first time in fiscal 2025.' },
    { label: 'new product category',             text: 'We launched a new product category targeting enterprise customers.' },
    { label: 'brand campaign',                   text: 'We invested $8M in a brand campaign to support our expansion.' },
    { label: 'brand refresh initiative',          text: 'We launched a brand refresh initiative in Q3.' },
    { label: 'increase in advertising tied to brand', text: 'Increase in advertising driven by our brand initiative.' },
  ];

  const FAIL = [
    { label: 'generic competition mention',       text: 'We face intense competition from many established players in our markets.' },
    { label: 'routine marketing expense line',    text: 'Marketing and advertising expenses were $4.2 million for the year.' },
    { label: 'future intention only',             text: 'We may expand into additional markets in the future.' },
    // NOTE: "Our competitors have entered the cloud segment." would PASS the keyword gate
    // because "entered the" is in MARKET_ENTRY_KEYWORDS — the model handles subject
    // disambiguation, not the gate. Use text with zero keyword overlap to test a true block.
    { label: 'competitor entered market (no keyword overlap)', text: 'Rival companies have begun serving enterprise clients in this region.' },
    { label: 'personnel-driven marketing increase',text: 'Sales and marketing expenses increased 22% primarily due to higher headcount and commissions.' },
  ];

  for (const f of PASS) {
    assert(passesKeywordGate(f.text) === true,  `PASS fixture: ${f.label}`);
  }
  for (const f of FAIL) {
    assert(passesKeywordGate(f.text) === false, `FAIL fixture (should be blocked): ${f.label}`);
  }
}

// ─── Test 3: JSON parse resilience ───────────────────────────────────────

function test3_parseResilience() {
  console.log('\nTest 3: JSON parse resilience');

  function stripAndParse(raw) {
    const cleaned = stripCodeFences(raw);
    try {
      return JSON.parse(cleaned);
    } catch {
      const firstBrace = cleaned.indexOf('{');
      const lastBrace  = cleaned.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace !== -1) {
        try { return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)); } catch { return null; }
      }
      return null;
    }
  }

  const fixtures = [
    { label: 'clean JSON',                  raw: '{"market_entry":{"detected":false}}',                          expectNull: false },
    { label: 'json code fence',             raw: '```json\n{"market_entry":{"detected":true}}\n```',             expectNull: false },
    { label: 'plain code fence',            raw: '```\n{"market_entry":{"detected":true}}\n```',                 expectNull: false },
    { label: 'JSON with surrounding prose', raw: 'Here is the result: {"market_entry":{"detected":true}} OK!',  expectNull: false },
    { label: 'completely invalid output',   raw: 'I cannot determine this from the provided text.',             expectNull: true  },
  ];

  for (const f of fixtures) {
    const result = stripAndParse(f.raw);
    if (f.expectNull) {
      assert(result === null, `Parse: ${f.label} → null`);
    } else {
      assert(result !== null && typeof result === 'object', `Parse: ${f.label} → object`);
    }
  }
}

// ─── Test 4: Decision logic — labeled fixtures ────────────────────────────

function test4_decisionLogic() {
  console.log('\nTest 4: Decision logic — labeled fixtures');

  const fixtures = [
    {
      label:  'high-confidence new market entry fires',
      result: { confidence: 'high', market_entry: { detected: true, is_new_this_year: true }, marketing_budget: { detected: false, kind: 'routine_expense_only' } },
      expect: true,
    },
    {
      label:  'high-confidence named initiative fires',
      result: { confidence: 'high', market_entry: { detected: false, is_new_this_year: false }, marketing_budget: { detected: true, kind: 'initiative' } },
      expect: true,
    },
    {
      label:  'high-confidence dollar amount fires',
      result: { confidence: 'high', market_entry: { detected: false, is_new_this_year: false }, marketing_budget: { detected: true, kind: 'amount' } },
      expect: true,
    },
    {
      label:  'brand-driven increase fires',
      result: { confidence: 'high', market_entry: { detected: false, is_new_this_year: false }, marketing_budget: { detected: true, kind: 'brand_driven_increase' } },
      expect: true,
    },
    {
      label:  'low confidence does NOT fire',
      result: { confidence: 'low', market_entry: { detected: true, is_new_this_year: true }, marketing_budget: { detected: false } },
      expect: false,
    },
    {
      label:  'named competitors only does NOT fire',
      result: { confidence: 'high', market_entry: { detected: false, is_new_this_year: false }, marketing_budget: { detected: false, kind: 'routine_expense_only' }, named_competitors: ['Google', 'Microsoft'] },
      expect: false,
    },
    {
      label:  'routine expense only does NOT fire',
      result: { confidence: 'high', market_entry: { detected: false, is_new_this_year: false }, marketing_budget: { detected: true, kind: 'routine_expense_only' } },
      expect: false,
    },
    {
      label:  'market entry detected but is_new_this_year false does NOT fire',
      result: { confidence: 'high', market_entry: { detected: true, is_new_this_year: false }, marketing_budget: { detected: false } },
      expect: false,
    },
    {
      label:  'null result does NOT fire',
      result: null,
      expect: false,
    },
  ];

  for (const f of fixtures) {
    assert(shouldFire(f.result) === f.expect, f.label);
  }
}

// ─── Test 5: CA_MODE=off returns empty ───────────────────────────────────
// CA_MODE is a module-level const read at import time — changing process.env after
// import has no effect. Run this test with: CA_MODE=off node scripts/test_competitive_arena.js

async function test5_modeOff() {
  console.log('\nTest 5: CA_MODE=off returns no signals');

  const currentMode = (process.env.CA_MODE || 'shadow').toLowerCase();
  if (currentMode !== 'off') {
    console.log(`  SKIP: CA_MODE is "${currentMode}" (not "off"). Re-run with CA_MODE=off to test this path.`);
    return;
  }

  const { signals } = await detectCompetitiveArenaSignals([{ company_name: 'TestCo', filing_type: '10-K', filing_date: '2026-05-01', filing_url: 'https://example.com', accession_no: 'TEST-001' }]);
  assert(signals.length === 0, 'CA_MODE=off returns zero signals');
}

// ─── Test 6: Code filters — form type and date ────────────────────────────

function test6_codeFilters() {
  console.log('\nTest 6: Code-level filters');

  // accession_no is the correct field name in rawFilings (not accession_number)
  const base    = { filing_type: '10-K', filing_date: '2026-05-01', accession_no: 'X001' };
  const emptySet = new Set();
  const seenSet  = new Set(['X001']);

  assert(passesCodeFilters({ ...base }, emptySet)                              === true,  '10-K, new accession → passes');
  assert(passesCodeFilters({ ...base, filing_type: '8-K'  }, emptySet)        === false, '8-K → filtered');
  assert(passesCodeFilters({ ...base, filing_type: '10-Q' }, emptySet)        === true,  '10-Q → passes');
  assert(passesCodeFilters({ ...base, filing_date: '2024-01-01' }, emptySet)  === false, 'Filing before BACKFILL_FROM → filtered');
  assert(passesCodeFilters({ ...base }, seenSet)                               === false, 'Already-seen accession → filtered');
}

// ─── Test 7: validateRoutingTable passes in off and shadow modes ──────────

function test7_validateRouting() {
  console.log('\nTest 7: validateRoutingTable — off/shadow pass, live throws');

  const savedMode     = process.env.CA_MODE;
  const savedStarfish = process.env.COMPETITIVE_ARENA_STARFISH_SEQ_ID;
  const savedClaude   = process.env.COMPETITIVE_ARENA_CLAUDE_SEQ_ID;

  // Note: validateRoutingTable() reads CA_MODE at call time, so env var changes take effect.

  try {
    process.env.CA_MODE = 'off';
    delete process.env.COMPETITIVE_ARENA_STARFISH_SEQ_ID;
    delete process.env.COMPETITIVE_ARENA_CLAUDE_SEQ_ID;
    let threw = false;
    try { validateRoutingTable(); } catch { threw = true; }
    assert(threw === false, 'validateRoutingTable does not throw when CA_MODE=off and IDs unset');

    process.env.CA_MODE = 'shadow';
    threw = false;
    try { validateRoutingTable(); } catch { threw = true; }
    assert(threw === false, 'validateRoutingTable does not throw when CA_MODE=shadow and IDs unset');

    process.env.CA_MODE = 'live';
    threw = false;
    try { validateRoutingTable(); } catch { threw = true; }
    assert(threw === true, 'validateRoutingTable throws when CA_MODE=live and IDs unset');
  } finally {
    if (savedMode)     process.env.CA_MODE = savedMode;
    else               delete process.env.CA_MODE;
    if (savedStarfish) process.env.COMPETITIVE_ARENA_STARFISH_SEQ_ID = savedStarfish;
    if (savedClaude)   process.env.COMPETITIVE_ARENA_CLAUDE_SEQ_ID   = savedClaude;
  }
}

// ─── Test 8: Signal Block — no placeholder or invented claims ─────────────

function test8_signalBlock() {
  console.log('\nTest 8: Signal Block');

  const blockText = getSignalBlock('Competitive Arena');

  assert(typeof blockText === 'string' && blockText.length > 200, 'Signal Block is a non-empty string');
  assert(!blockText.includes('PLACEHOLDER'),       'Signal Block has no PLACEHOLDER text');
  assert(!blockText.includes('TODO'),              'Signal Block has no TODO text');
  assert(!blockText.includes('DEFINITION PENDING'),'Signal Block has no DEFINITION PENDING text');
  assert(blockText.includes('market_entered'),     'Signal Block references market_entered field');
  // "Best," sign-off rule lives in the master prompt, not the signal block.
  // The CA block instead carries an em-dash prohibition that governs sign-off style.
  assert(blockText.includes('em dashes'),          'Signal Block has em-dash prohibition');
  assert(!blockText.toLowerCase().includes('close more deals'),   'Signal Block has no invented claims ("close more deals")');
  assert(!blockText.toLowerCase().includes('close deals faster'), 'Signal Block has no invented claims ("close deals faster")');
  // "10-K" and "EDGAR" appear in the CA block as explicit prohibitions ("Do NOT reference…")
  // — that is correct behaviour. Assert the prohibition exists rather than checking for absence.
  assert(blockText.toLowerCase().includes('do not reference'),    'Signal Block explicitly prohibits SEC/EDGAR language');
}

// ─── Test 9: Regression — existing signal types unaffected ───────────────

function test9_regression() {
  console.log('\nTest 9: Regression — existing routing unchanged');

  // Use canonical signal type names (abbreviated forms like 'M&A' are not in NORMALISE_MAP)
  const existingTypes = [
    'Job Change', 'M&A Activity', 'Funding', 'News/Press',
    'Brand Strategy Intent', 'Website Visitor', 'IPO', 'PE Acquisition',
  ];

  for (const type of existingTypes) {
    let threw = false;
    let route;
    try {
      route = getSequenceRoute(type, 'claude');
    } catch (err) {
      threw = true;
      console.error(`  Error getting route for ${type}:`, err.message);
    }
    assert(!threw && route !== null, `${type} routing returns a result without throwing`);
  }
}

// ─── Run all tests ────────────────────────────────────────────────────────

async function runAll() {
  console.log('=== Competitive Arena Detection Tests ===\n');

  await test1_sectionExtractor();
  test2_keywordGate();
  test3_parseResilience();
  test4_decisionLogic();
  await test5_modeOff();
  test6_codeFilters();
  test7_validateRouting();
  test8_signalBlock();
  test9_regression();

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) {
    console.error('Fix all failures before running shadow mode.');
    process.exit(1);
  } else {
    console.log('All tests passed. Proceed to Phase 2 verification (real EDGAR URL test).');
  }
}

runAll().catch(err => {
  console.error('Test runner crashed:', err);
  process.exit(1);
});
