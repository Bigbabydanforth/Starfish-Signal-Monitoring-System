import 'dotenv/config';
import fs from 'fs';
import axios from 'axios';
import { fileURLToPath as toPath } from 'url';
import { dirname as dirOf, resolve } from 'path';

import { enrichSignal, inferIndustry, classifyMaSignal } from './utils/claude_client.js';
import { getTodayStamp, getDateDaysAgo } from './utils/date_helpers.js';
import { query } from './utils/airtable_client.js';
import { formatRevenue, formatNumber, isGarbageName, sanitizeApiInput } from './utils/text_parsing.js';
import { sendErrorAlert } from './utils/telegram_client.js';
import { isTitleApproved, isTitleCSuite } from './workflow_4_save_to_airtable.js';
import { isPEFirm } from '../data/pe_firms.js';
import { getProofClients } from '../data/proof_clients.js';

const __filename_w2 = toPath(import.meta.url);
const __dirname_w2 = dirOf(__filename_w2);
const TMP_DIR = resolve(__dirname_w2, '../.tmp');

// ── Apollo geo-verification for News/Press signals with no country data ───────
// Called ONLY when the standard geography filter auto-passes a signal due to
// missing country. Queries Apollo org enrichment to confirm US headquarters.
// Returns true (keep) or false (drop). Never throws.
async function verifyUSHeadquarters(signal) {
  try {
    const baseUrl = process.env.APOLLO_API_URL || 'https://api.apollo.io/v1';
    const companyName = signal.company?.name;
    const website = signal.company?.website;

    if (!companyName && !website) return true; // can't verify — give benefit of doubt

    const body = {};
    if (website) {
      body.domain = website.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/.*$/, '');
    } else {
      body.name = companyName;
    }

    const res = await axios.post(`${baseUrl}/organizations/enrich`, body, {
      headers: { 'X-Api-Key': process.env.APOLLO_API_KEY, 'Content-Type': 'application/json' },
      timeout: 15000
    });

    const org = res.data?.organization || res.data || {};
    const country = (org.country || '').toLowerCase().trim();
    const state = (org.state || '').toLowerCase().trim();

    if (!country && !state) return true; // Apollo has nothing — keep signal

    const stateIsUS = US_STATES.has(state); // shared constant defined below
    const countryIsUS = ['united states', 'usa', 'us', 'u.s.', 'u.s.a.'].includes(country);

    if (stateIsUS || countryIsUS) return true; // confirmed US

    if (!country) return true; // state not US but no country data — keep (benefit of doubt)

    // Both country and state point non-US — drop it
    console.log(`  [GeoCheck] ❌ ${companyName} — Apollo says "${org.state || ''}, ${org.country || ''}" — dropping`);
    return false;
  } catch (err) {
    // Apollo is down or rate-limited — log a warning so operators know geo-verify is bypassed
    console.warn(`  [GeoCheck] ⚠️ Apollo error for ${signal.company?.name} — keeping signal (benefit of doubt): ${err.message}`);
    return true;
  }
}

// ── Detect if a News/Press article is about an executive job change ───────────
// Looks for appointment/hire keywords in the article title and description.
// Returns true if the article is about a person being appointed/hired/promoted.
function isJobChangeArticle(signal) {
  const text = [
    signal.article?.title || '',
    signal.article?.description || ''
  ].join(' ').toLowerCase();

  const JOB_CHANGE_KEYWORDS = [
    'appointed', 'appoints', 'names ', 'named ', 'joins as', 'hired as',
    'promoted to', 'new cmo', 'new ceo', 'new coo', 'new chief',
    'new vp ', 'new vice president', 'welcomes new', 'announces new',
    'taps ', 'brings on', 'onboards'
  ];

  return JOB_CHANGE_KEYWORDS.some(kw => text.includes(kw));
}

// ── Step 2.10: Reclassify News/Press signals (A2 Rebrand + A3 Funding + A4 Job Change) ──
// Runs AFTER Claude enrichment. Order matters:
//   A2 (rebrand) first — a genuine rebrand article rarely also has funding language
//   A3 (funding) before A4 (job change) — "New CFO joins after $50M raise" → Funding not Job Change
// Only mutates signal.type — never discards or duplicates the signal.

// A2: Rebrand reclassification keywords — only explicit rebrand language.
// Broad terms like 'brand identity', 'brand refresh', 'visual identity' were removed because
// they fire on funding and product stories ("raised to fund brand identity overhaul").
// Only terms that unambiguously signal a company-level name/identity change are kept.
const REBRAND_KEYWORDS = [
  'rebrand', 'rebranding', 'rebranded',
  'renamed', 'renamed to',
  'new name',
  'new logo',
  'new brand identity',
  'name change',
];

const FUNDING_KEYWORDS = [
  // Named rounds — most reliable signal
  'series a', 'series b', 'series c', 'series d', 'series e', 'series f',
  'seed round', 'pre-seed', 'seed funding',
  // Dollar-amount raises — common headline formats
  'raises $', 'raised $',
  'secures $', 'secured $',
  'closes $', 'closed $',
  'announces $', 'announced $',
  'receives $', 'received $',
  'completes $', 'completed $',
  // Funding language without dollar sign
  'new funding', 'secures funding', 'secured funding',
  'closes funding', 'closed funding', 'announce funding',
  'funding round', 'investment round',
  'capital raise', 'raises capital',
  'in new capital', 'new capital',
  'angel investment', 'angel round',
  'oversubscribed round',
  'growth equity', 'growth capital',
  'venture capital', 'vc-backed',
  'receives financing', 'strategic investment',
  'total funding', 'post-money',
  // Removed: 'backed by', 'led by' — too broad, match non-funding articles constantly
];

const APPOINTMENT_KEYWORDS = [
  'appoints', 'appointed', 'names', 'named',
  'hires', 'hired', 'joins as',
  'promoted to', 'promotion to',
  'named as', 'appointed as',
  'announces appointment',
  'welcomes', 'succeeds',
  'takes over as', 'steps into the role',
  'steps into role',
  'new cmo', 'new vp of marketing', 'new vp marketing',
  'new chief marketing officer', 'new chief brand officer',
  'new head of marketing', 'new director of marketing',
  'new vice president'
];

// Appointment must involve a marketing/brand/comms ROLE to qualify as Job Change.
// Bare words like 'marketing' or 'brand' are too common in article body text
// (e.g. "no marketing mention") — only compound role phrases are safe to match.
const APPOINTMENT_TITLE_KEYWORDS = [
  // CMO / C-suite brand & comms
  'cmo', 'chief marketing', 'chief brand', 'chief communications',
  // VP-level
  'vp of marketing', 'vp marketing', 'vp brand', 'vp of brand',
  'vp communications', 'vp of communications',
  'vice president marketing', 'vice president brand',
  'vice president of marketing', 'vice president of brand',
  // SVP / EVP
  'svp marketing', 'svp brand', 'evp marketing', 'evp brand',
  // Head-of
  'head of marketing', 'head of brand',
  'head of communications', 'head of comms',
  // Director
  'director of marketing', 'marketing director',
  'director of brand', 'brand director',
  'director of communications', 'communications director',
];

/**
 * reclassifyPEAcquisitions()
 * Scans M&A Activity signals and reclassifies any deal where the acquirer
 * matches a known PE firm as 'PE Acquisition'.
 *
 * This runs AFTER M&A signals are enriched by Claude (which adds the
 * acquired_company, deal type, and acquirer to the signal object).
 * It also runs on PredictLeads raw signals before Claude enrichment if
 * acquirer data is available in the raw signal object.
 *
 * @param {object[]} signals
 * @returns {object[]}
 */
function reclassifyPEAcquisitions(signals) {
  let reclassified = 0;

  for (const signal of signals) {
    // Only check M&A Activity signals — leave everything else alone
    if (signal.type !== 'M&A Activity' && signal.signal_type !== 'M&A Activity') continue;

    // Extract acquirer name — check explicit fields first, then check if signal.company
    // itself is the PE firm (PredictLeads raw events often set the acquirer as signal.company.name
    // with the target in signal.deal.seller).
    const acquirer = signal.acquirer_name
      || signal.deal?.buyer
      || signal.deal?.acquirer
      || signal.acquirer
      || signal.acquiring_company
      || signal.acquirer_company           // SEC EDGAR 8-K M&A signals use this field name
      || (isPEFirm(signal.company?.name || signal.company_name) ? (signal.company?.name || signal.company_name) : null)
      || signal.raw_data?.buyer
      || signal.raw_data?.acquirer_name
      || null;

    if (!acquirer) continue; // No acquirer info — cannot determine if PE

    if (isPEFirm(acquirer)) {
      signal.acquirer_name    = acquirer;
      signal.acquirer_pe_firm = acquirer; // Airtable field name

      // If the PE firm was the signal company, ensure acquired_company is set from deal.seller
      if (!signal.acquired_company && signal.deal?.seller) {
        signal.acquired_company = signal.deal.seller;
      }

      // acquired_company_industry comes from the M&A enrichment step (maVerifyOne at step 2.7).
      // It reflects the ACQUIRED company's industry — correct for proof client selection.
      // Do NOT overwrite with the PE firm's industry.
      const acquiredIndustry = signal.acquired_company_industry || null;
      signal.acquired_company_industry = acquiredIndustry;

      // Resolve proof clients from the ACQUIRED company's industry — never the PE firm's.
      signal.proof_clients = acquiredIndustry ? getProofClients(acquiredIndustry) : '';

      signal.type        = 'PE Acquisition';
      signal.signal_type = 'PE Acquisition';
      signal.pe_firm     = acquirer; // Preserves {{PEFirm}} token in email template

      // Bespoke flag: $1B+ revenue acquired companies get manual outreach
      if (signal.acquired_company_revenue && signal.acquired_company_revenue >= 1_000_000_000) {
        signal.bespoke        = true;
        signal.bespoke_reason = `PE acquisition of ${signal.acquired_company || 'company'} (${acquirer}) — $1B+ revenue company`;
      }

      console.log(`[PE Reclassify] ${signal.acquired_company || signal.company?.name || signal.company_name} → PE Acquisition (acquirer: ${signal.acquirer_name}, acquired industry: ${acquiredIndustry})`);

      reclassified++;
    }
  }

  console.log(`[Reclassify] PE Acquisitions identified: ${reclassified}`);
  return signals;
}

function reclassifyNewsPressSignals(signals) {
  let rebrandCount   = 0;
  let fundingCount   = 0;
  let jobChangeCount = 0;

  for (const signal of signals) {
    if (signal.type !== 'News/Press') continue;

    const fullText = [
      signal.article?.title       || '',
      signal.article?.description || '',
      signal.brief                || '',
    ].join(' ').toLowerCase();

    // headlineText: only the article's own words — excludes the Claude-generated brief
    // so the rebrand check fires on explicit source language, not an inferred summary.
    const headlineText = [
      signal.article?.title       || '',
      signal.article?.description || '',
    ].join(' ').toLowerCase();

    // A2: rebrand keywords — must appear in the article headline or description, not inferred
    if (REBRAND_KEYWORDS.some(kw => headlineText.includes(kw))) {
      console.log(`[Reclassify] News/Press → Rebrand: "${signal.company?.name}"`);
      signal.type = 'Rebrand';
      rebrandCount++;
      continue;
    }

    // A3: funding keywords take priority over appointment language
    if (FUNDING_KEYWORDS.some(kw => fullText.includes(kw))) {
      console.log(`[Reclassify] News/Press → Funding: "${signal.company?.name}"`);
      signal.type = 'Funding';
      fundingCount++;
      continue;
    }

    // A4: only reclassify if both appointment language AND a marketing title are present
    if (!APPOINTMENT_KEYWORDS.some(kw => fullText.includes(kw))) continue;
    if (!APPOINTMENT_TITLE_KEYWORDS.some(kw => fullText.includes(kw))) {
      console.log(`[Reclassify] Appointment detected but no marketing title — keeping News/Press: "${signal.company?.name}"`);
      continue;
    }

    console.log(`[Reclassify] News/Press → Job Change: "${signal.company?.name}"`);
    signal.type = 'Job Change';
    jobChangeCount++;
  }

  console.log(`[Reclassify] Complete — Rebrand: ${rebrandCount}, Funding: ${fundingCount}, Job Change: ${jobChangeCount}`);
  return signals;
}

// ── Apollo enrichment for M&A companies (acquirer or seller) ─────────────────
// Queries Apollo by company name or website. Returns { revenue, country, state,
// industry, website } or null on failure. Never throws.
async function enrichMaCompany(companyName, websiteUrl) {
  if (!companyName && !websiteUrl) return null;
  try {
    const baseUrl = process.env.APOLLO_API_URL || 'https://api.apollo.io/v1';
    const body = {};
    if (websiteUrl) {
      body.domain = websiteUrl.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/.*$/, '');
    } else {
      body.name = companyName;
    }
    const res = await axios.post(`${baseUrl}/organizations/enrich`, body, {
      headers: { 'X-Api-Key': process.env.APOLLO_API_KEY, 'Content-Type': 'application/json' },
      timeout: 15000
    });
    const org = res.data?.organization || res.data || {};
    return {
      revenue: org.annual_revenue || org.estimated_annual_revenue || 0,
      country: (org.country || '').toLowerCase().trim(),
      state: (org.state || '').toLowerCase().trim(),
      industry: org.industry || null,
      website: org.website_url || null
    };
  } catch {
    return null;
  }
}

// ── Apollo C-Suite lookup for M&A acquiring company ──────────────────────────
// After an M&A signal passes revenue verification, fetch the C-Suite of the
// acquiring company from Apollo so Starfish knows exactly who to contact.
// Returns array of { name, title, email, linkedin_url } — empty array on failure.
async function fetchMaCSuite(companyName, websiteUrl) {
  if (!companyName) return [];
  try {
    const baseUrl = process.env.APOLLO_API_URL || 'https://api.apollo.io/v1';
    const domain = websiteUrl
      ? sanitizeApiInput(websiteUrl.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/.*$/, ''))
      : null;
    const body = {
      q_organization_name: sanitizeApiInput(companyName),
      person_titles: [
        'CEO', 'Chief Executive Officer',
        'COO', 'Chief Operating Officer',
        'CMO', 'Chief Marketing Officer',
        'CFO', 'Chief Financial Officer',
        'CIO', 'Chief Information Officer',
        'CTO', 'Chief Technology Officer',
        'CHRO', 'Chief Human Resources Officer',
        'Chief People Officer',
        'Chief Brand Officer', 'CBO',
        'Chief Revenue Officer', 'CRO',
        'President',
        'Managing Director',
        'Managing Partner',
        'Partner'
      ],
      person_locations: ['United States'],
      q_organization_domains: domain || undefined,
      page: 1,
      per_page: 10
    };
    const res = await axios.post(`${baseUrl}/mixed_people/api_search`, body, {
      headers: { 'X-Api-Key': process.env.APOLLO_API_KEY, 'Content-Type': 'application/json' },
      timeout: 15000
    });
    const people = res.data?.people || [];
    // Prioritize contacts with emails
    const withEmail = people.filter(p => p.has_email === true);
    const sortedPeople = withEmail.concat(people.filter(p => p.has_email !== true));

    // Filter people by approved C-suite or marketing/brand/comms titles
    const approvedPeople = sortedPeople.filter(p => {
      const title = p.title || '';
      return isTitleCSuite(title) || isTitleApproved(title);
    });

    return approvedPeople.slice(0, 5).map(p => ({
      name: `${p.first_name || ''} ${p.last_name || ''}`.trim(),
      title: p.title || null,
      email: p.email || null,
      email_status: p.email_status || null,  // needed for verifyEmail() in workflow_4
      linkedin_url: p.linkedin_url || null
    })).filter(p => p.name);
  } catch {
    return [];
  }
}

// ── Apollo company enrichment for News/Press job change articles ──────────────
// Queries Apollo by company name/website to get revenue + HQ.
// Returns { revenue, country, state } or null on failure. Never throws.
async function enrichNewsPressCompany(signal) {
  try {
    const baseUrl = process.env.APOLLO_API_URL || 'https://api.apollo.io/v1';
    const body = {};
    if (signal.company?.website) {
      body.domain = signal.company.website
        .replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/.*$/, '');
    } else {
      body.name = signal.company?.name;
    }
    if (!body.domain && !body.name) return null;

    const res = await axios.post(`${baseUrl}/organizations/enrich`, body, {
      headers: { 'X-Api-Key': process.env.APOLLO_API_KEY, 'Content-Type': 'application/json' },
      timeout: 15000
    });
    const org = res.data?.organization || res.data || {};
    return {
      revenue: org.annual_revenue || org.estimated_annual_revenue || 0,
      country: (org.country || '').toLowerCase().trim(),
      state: (org.state || '').toLowerCase().trim(),
      industry: org.industry || null,
      website: org.website_url || null
    };
  } catch {
    return null;
  }
}

// ── US states set (reused from verifyUSHeadquarters) ─────────────────────────
const US_STATES = new Set([
  'alabama', 'alaska', 'arizona', 'arkansas', 'california', 'colorado', 'connecticut',
  'delaware', 'florida', 'georgia', 'hawaii', 'idaho', 'illinois', 'indiana', 'iowa',
  'kansas', 'kentucky', 'louisiana', 'maine', 'maryland', 'massachusetts', 'michigan',
  'minnesota', 'mississippi', 'missouri', 'montana', 'nebraska', 'nevada',
  'new hampshire', 'new jersey', 'new mexico', 'new york', 'north carolina',
  'north dakota', 'ohio', 'oklahoma', 'oregon', 'pennsylvania', 'rhode island',
  'south carolina', 'south dakota', 'tennessee', 'texas', 'utah', 'vermont',
  'virginia', 'washington', 'west virginia', 'wisconsin', 'wyoming',
  'district of columbia', 'washington dc', 'washington d.c.'
]);

// --- Filter Functions ---

// Government/municipal entities — never a Starfish branding client
const GOVERNMENT_PATTERNS = [
  /^city of /i,
  /^county of /i,
  /^state of /i,
  /^town of /i,
  /^village of /i,
  /^department of /i,
  /^office of /i,
  /^bureau of /i,
  /\bgovernment\b/i,
  /\bmunicipal\b/i,
  /\bpublic school\b/i,
  /\bschool district\b/i,
  /\bunified school\b/i,
  /\bauthority\b/i,            // Tourism Authority, Housing Authority, Port Authority
  /\bcouncil\b/i,              // City Council, County Council
  /\bdistrict\b/i,             // Water District, Transit District
];

// Non-profit / charity / religious entities — not Starfish branding clients
const NONPROFIT_PATTERNS = [
  /\bmissionary\b/i,
  /\bchurch\b/i,
  /\bministry\b/i,
  /\bministries\b/i,
  /\bcharity\b/i,
  /\bcharitable\b/i,
  /\bfoundation\b/i,
  /\bphilanthrop/i,
  /\bnonprofit\b/i,
  /\bnon-profit\b/i,
  /\b501c\b/i,
  /\brescue mission\b/i,
  /\bfood bank\b/i,
  /\bhumane society\b/i,
  /\buniversity\b/i,           // Universities (academic, not Starfish clients)
  /\bcollege of\b/i,           // "American College of Lifestyle Medicine"
  /\bresearch alliance\b/i,    // "Melanoma Research Alliance"
  /\bmedical alliance\b/i,
  /\bhealth alliance\b/i,
  /\bacademy of\b/i,           // "Academy of Arts/Sciences..."
  /\bmedical association\b/i,  // Medical professional bodies
  /\bnational league\b/i,      // Sports leagues / advocacy leagues
  /\bsupport group\b/i,
];

function isGovernmentEntity(name) {
  if (!name) return false;
  return GOVERNMENT_PATTERNS.some(p => p.test(name));
}

function isNonprofitEntity(name) {
  if (!name) return false;
  return NONPROFIT_PATTERNS.some(p => p.test(name));
}

function passesCompanySizeFilter(signal) {
  // Block government/municipal entities — not Starfish clients
  if (isGovernmentEntity(signal.company?.name)) {
    console.log(`  [Filter] ❌ Dropped government entity: ${signal.company?.name}`);
    return false;
  }

  // Block non-profits / charities / religious orgs — not Starfish clients
  if (isNonprofitEntity(signal.company?.name)) {
    console.log(`  [Filter] ❌ Dropped non-profit entity: ${signal.company?.name}`);
    return false;
  }

  // Rebrand signals are always valuable — bypass size filter entirely
  if (signal.type === 'Rebrand') return true;

  // SEC EDGAR: public companies filing with the SEC always qualify — skip revenue filter
  if (signal.source === 'SEC EDGAR') return true;

  const revenue = signal.company?.revenue || 0;
  const fundingStage = (signal.company?.funding_stage || '').toLowerCase().trim();

  // Apollo/MediaStack: pre-filtered at API level, no financial data returned → auto-pass
  // NewsAPI: wire service articles contain no company financials → auto-pass
  // PredictLeads: news event feed contains no revenue data → auto-pass
  // PDL: SQL query pre-filters to $50M+ inferred revenue. If Apollo enrichment returned
  // no revenue (null/0), PDL's own filter is trusted — auto-pass instead of dropping.
  // AudienceLab revenue is stored as a human-readable string ("Under 1 Million") — auto-pass.
  // AudienceLab leads are intent-verified; size filtering happens at the AudienceLab segment level.
  const NO_FINANCIAL_DATA_SOURCES = new Set(['Apollo', 'MediaStack', 'NewsAPI', 'PredictLeads', 'PDL', 'AudienceLab']);
  if (revenue === 0 && !fundingStage && NO_FINANCIAL_DATA_SOURCES.has(signal.source)) return true;

  const meetsRevenue = Math.floor(revenue) >= 50_000_000;

  const validFundingStages = [
    'series a', 'series_a', 'seriesa',
    'series b', 'series_b', 'seriesb',
    'series c', 'series_c', 'seriesc',
    'series d', 'series_d', 'seriesd',
    'series e', 'series_e', 'seriese'
  ];
  const meetsFunding = validFundingStages.includes(fundingStage);

  if (!meetsRevenue && !meetsFunding) return false;

  return true;
}

// Non-US country-code TLDs — company websites ending in these are foreign companies.
// Used as a secondary geo gate when the country field is absent. Catches Japanese (.jp),
// Indian (.in), Chinese (.cn) companies that slip through because no country field is set.
// Note: .co is excluded — .co.uk is caught by .uk, and bare .co is Colombia but also used
// by many US companies as a generic TLD. Too many false positives to block.
const FOREIGN_TLDS = new Set([
  '.jp', '.cn', '.in', '.de', '.fr', '.uk', '.co.uk', '.au', '.br', '.mx',
  '.it', '.es', '.ru', '.kr', '.nl', '.se', '.no', '.dk', '.fi', '.pl',
  '.ch', '.at', '.be', '.sg', '.hk', '.tw', '.nz', '.za', '.ae', '.sa'
]);

// Non-US currency indicators in signal text — "¥3 billion", "₹50 crore", "€200M" etc.
// If a signal's source URL or article title contains these, it's a foreign deal.
const FOREIGN_CURRENCY_RE = /\b(\d[\d,.]*\s*(billion|million|crore|lakh|trillion)?\s*(yen|yuan|renminbi|rupee|rupees|ringgit|baht|won|peso|ruble)s?\b|¥|₹|₩|₽|元)/i;

function passesGeographyFilter(signal) {
  const country = (signal.company?.headquarters?.country || '').toLowerCase().trim();

  // Apollo: pre-filtered to US via organization_locations in the request
  // MediaStack: free plan returns no country field
  // NewsAPI: US focus enforced via wire service domain whitelist (no country on signal)
  // PredictLeads: country sometimes present, sometimes absent — auto-pass when missing
  const NO_COUNTRY_DATA_SOURCES = new Set(['Apollo', 'MediaStack', 'NewsAPI', 'PredictLeads']);

  // When country IS present, check it directly.
  if (country) {
    return ['united states', 'usa', 'us', 'u.s.', 'u.s.a.'].includes(country);
  }

  // No country data — apply secondary checks before auto-passing.
  // Check 1: Company website TLD — a .jp/.cn/.in domain means a foreign company.
  const website = (signal.company?.website || '').toLowerCase();
  if (website) {
    for (const tld of FOREIGN_TLDS) {
      // Match TLD at end of domain, before any path
      if (new RegExp(`\\${tld}(/|$)`).test(website.replace(/^https?:\/\/(www\.)?/, ''))) {
        console.log(`  [Filter/Geo] ❌ ${signal.company?.name} — foreign TLD (${tld}) detected in website: ${website}`);
        return false;
      }
    }
  }

  // Check 2: Foreign currency in source URL, article title, or signal source text.
  const textToCheck = [signal.source_url, signal.article?.title, signal.article?.description].filter(Boolean).join(' ');
  if (FOREIGN_CURRENCY_RE.test(textToCheck)) {
    console.log(`  [Filter/Geo] ❌ ${signal.company?.name} — foreign currency detected in signal text`);
    return false;
  }

  // Source auto-passes when no country and no foreign indicators found.
  if (NO_COUNTRY_DATA_SOURCES.has(signal.source)) return true;

  return false;
}

// Secondary US-only gate — catches non-US signals that slip through passesGeographyFilter.
// Focuses on compound TLDs (.co.uk, .com.au, etc.) and currency language in signal text.
// Runs cheap (no API calls) as a final cheap pass right before Claude enrichment.
function isUSCompany(signal) {
  // Check 1: Compound TLDs not covered by the single-segment FOREIGN_TLDS set.
  // e.g. example.com.au — '.au' in FOREIGN_TLDS catches this, but '.co.au' is explicit.
  // Extras here: .co.ca (Canada), .com.sg explicitly alongside .sg, etc.
  const NON_US_COMPOUND_TLDS = [
    '.co.uk', '.co.au', '.com.au', '.co.nz', '.com.nz',
    '.co.in', '.co.jp', '.com.jp', '.com.cn', '.co.kr',
    '.com.br', '.co.za', '.com.mx', '.co.de', '.com.fr',
    '.co.it', '.co.es', '.com.sg', '.co.ca', '.com.hk'
  ];

  const website = (signal.company?.website || '').toLowerCase()
    .replace(/^https?:\/\/(www\.)?/, '');
  if (website) {
    for (const tld of NON_US_COMPOUND_TLDS) {
      if (new RegExp(`\\${tld}(/|$)`).test(website)) {
        console.log(`  [Filter/US] ❌ ${signal.company?.name} — non-US compound TLD (${tld}): ${website}`);
        return false;
      }
    }
  }

  // Check 2: Non-US currency symbols or text in headline, article, or deal text.
  // Checks more fields than passesGeographyFilter (which only checks source_url + article).
  const NON_US_CURRENCY_RE = /£|€|¥|₹|₩|₽|元|\bgbp\b|\beur\b|\bcny\b|\bjpy\b|\binr\b|\bbrl\b|\bcad\b|\baud\b|\b(billion|million)\s+(yuan|yen|euros?|pounds?|rupees?|kronor?|francs?|zloty|ringgit|baht)\b|\byuan\b|\byen\b|\brunee\b|\brunees\b|\bpounds? sterling\b|\bkrona\b|\bkronor\b|\bfranc\b|\bzloty\b|\bringgit\b|\bbaht\b/i;

  const textToCheck = [
    signal.article?.title,
    signal.article?.description,
    signal.rebrand?.summary,
    signal.source_url
  ].filter(Boolean).join(' ');

  if (NON_US_CURRENCY_RE.test(textToCheck)) {
    console.log(`  [Filter/US] ❌ ${signal.company?.name} — non-US currency detected in signal text`);
    return false;
  }

  // Check 3: Explicit country field set to a non-US value.
  // Normalises common formats: "GB", "United Kingdom", "uk" etc.
  const country = (
    signal.company?.headquarters?.country ||
    signal.company?.country ||
    ''
  ).toUpperCase().trim();

  if (country && !['US', 'USA', 'UNITED STATES', 'U.S.', 'U.S.A.'].includes(country)) {
    console.log(`  [Filter/US] ❌ ${signal.company?.name} — non-US country field: "${country}"`);
    return false;
  }

  // Check 4: Geographic qualifiers embedded in company name.
  // Catches "GroupM MENA", "Scandinavian Tobacco Group", "Nordic Capital" etc.
  // Only patterns that are unambiguously non-US — avoids false positives.
  const NON_US_NAME_PATTERNS = [
    /\bscandinavian\b/i,   // Scandinavian Tobacco Group, Scandinavian Airlines
    /\bnordic\b/i,         // Nordic Capital, Nordic Entertainment Group
    /\bmena\b/i,           // GroupM MENA, Publicis MENA — Middle East/North Africa
    /\bemea\b/i,           // "Company EMEA" — only valid as company name, not as title modifier
    /\bapac\b/i,           // "Company APAC"
  ];
  const companyNameForGeo = (signal.company?.name || '').trim();
  if (companyNameForGeo && NON_US_NAME_PATTERNS.some(p => p.test(companyNameForGeo))) {
    console.log(`  [Filter/US] ❌ ${companyNameForGeo} — non-US geographic qualifier in company name`);
    return false;
  }

  return true;
}

// Titles that reveal the company is NOT a Starfish commercial branding client.
// If a BSI signal comes in with one of these on the triggering person, the whole signal is dropped.
const NON_COMMERCIAL_TITLE_KEYWORDS = [
  // Sports / athletics
  'coach', 'coaching', 'athletic director', 'athletic trainer', 'referee', 'umpire',
  'player', 'athlete',
  // Education
  'teacher', 'professor', 'lecturer', 'instructor', 'faculty', 'adjunct',
  'principal', 'superintendent', 'curriculum', 'librarian', 'tutor',
  'student', 'graduate student', 'phd candidate', 'postdoc',
  // Religious
  'pastor', 'reverend', 'minister', 'priest', 'deacon', 'chaplain', 'bishop',
  // Volunteer / civic
  'volunteer', 'board member', 'trustee', 'docent',
];

function passesJobTitleFilter(signal) {
  // Brand Strategy Intent: the person attached is whoever triggered the AudienceLab signal —
  // NOT the outreach target. But their title reveals what kind of organization this is.
  // Drop any BSI signal where the person's title indicates a non-commercial context
  // (school, sports team, church, etc.) — these are never Starfish branding clients.
  // AudienceLab auto-passes the size filter so this is the only gate for these org types.
  if (signal.type === 'Brand Strategy Intent') {
    const firstName = signal.person?.first_name?.trim();
    const lastName = signal.person?.last_name?.trim();
    const title = (signal.person?.title || '').toLowerCase().trim();

    // Drop if no named person
    if (!firstName) {
      console.log(`  [Filter] ❌ BSI dropped — no person identified: ${signal.company?.name}`);
      return false;
    }

    // Drop if title is missing or unknown
    if (!title || title === 'unknown') {
      console.log(`  [Filter] ❌ BSI dropped — unknown title: ${firstName} ${lastName || ''} at ${signal.company?.name}`);
      return false;
    }

    // Drop non-commercial titles (coach, teacher, pastor, etc.)
    const isNonCommercial = NON_COMMERCIAL_TITLE_KEYWORDS.some(k => title.includes(k));
    if (isNonCommercial) {
      console.log(`  [Filter] ❌ BSI dropped — non-commercial title: "${signal.person.title}" at ${signal.company?.name}`);
      return false;
    }

    // Drop BSI signals from industries that never have a CMO or brand budget.
    // Law firms are intentionally excluded from this list — they are valid Starfish targets.
    const BSI_BLOCKED_INDUSTRIES = [
      // Finance / investment — PE/VC, hedge funds, banks, insurance back-office
      'venture capital', 'private equity', 'hedge fund', 'investment management',
      'asset management', 'investment banking', 'capital markets',
      // Accounting & audit
      'accounting', 'bookkeeping', 'tax preparation',
      // Government & public sector
      'government administration', 'public administration', 'government relations',
      'military', 'judiciary', 'legislative',
      // Religious / nonprofit / civic
      'religious institutions', 'religious organizations',
      'civic & social organization', 'individual & family services',
      // Staffing / recruiting
      'staffing and recruiting', 'human resources',
      // Construction / engineering back-office
      'industrial machinery', 'oil & gas',
    ];
    const industry = (signal.company?.industry || '').toLowerCase();
    if (industry && BSI_BLOCKED_INDUSTRIES.some(b => industry.includes(b))) {
      console.log(`  [Filter] ❌ BSI dropped — industry not a Starfish target: "${signal.company.industry}" at ${signal.company?.name}`);
      return false;
    }

    // Marketing/brand C-suite — use word-boundary regex for short acronyms so
    // 'cco' doesn't match inside "account" (a-cco-unt), 'cmo' doesn't match "camo", etc.
    if (/\bcmo\b/.test(title) || /\bcbo\b/.test(title) || /\bcco\b/.test(title) ||
      title.includes('chief marketing') || title.includes('chief brand') || title.includes('chief communications')) return true;

    // Bare senior titles with no role qualifier — seniority is clear, function is unknown.
    // For BSI the actual outreach contact is found via Apollo broadcast in workflow_4,
    // so these are worth keeping regardless of what function the triggering person holds.
    // Titles WITH a non-marketing qualifier (e.g. "President of Sales", "COO of Finance")
    // still fall through to the hasSeniority + hasRelevance check below and drop correctly.
    // Partner is included because law firms and consulting firms are Starfish niches.
    const BARE_SENIOR_TITLES = new Set([
      'vice president', 'vp',
      'president', 'ceo', 'chief executive officer',
      'coo', 'chief operating officer',
      'svp', 'evp',
      'partner'
    ]);
    if (BARE_SENIOR_TITLES.has(title)) return true;

    // All other titles: must have seniority AND explicit marketing/brand relevance.
    // Word-boundary checks for short abbreviations to prevent substring false matches
    // (e.g. 'coo' must not match 'coordinator', 'president' must not match 'vice president ops').
    const hasSeniority = [
      'chief', 'vice president', 'svp', 'evp', 'director', 'head of'
    ].some(k => title.includes(k)) ||
      /\bvp\b/.test(title) ||
      /\bceo\b/.test(title) ||
      /(?:^|[\s,/&-])coo(?:[\s,/&-]|$)/.test(title) ||
      (title.includes('president') && !title.includes('vice president'));

    // 'communication' (singular) catches both "communication" and "communications" titles.
    // 'mktg' catches abbreviated marketing titles (e.g. "Sr Director Mktg").
    // 'creative' catches creative director / SVP Creative roles (brand-adjacent work).
    // 'media' catches media strategy, media relations, digital media roles.
    const hasRelevance = ['marketing', 'mktg', 'brand', 'growth', 'communication', 'creative', 'media'].some(k => title.includes(k));

    if (!hasSeniority || !hasRelevance) {
      console.log(`  [Filter] ❌ BSI dropped — title not senior marketing/brand: "${signal.person.title}" at ${signal.company?.name}`);
      return false;
    }

    return true;
  }

  // Website Visitors: only keep if there is a named person with a senior marketing/brand title.
  // An unknown visitor or a junior/irrelevant role is useless — drop before wasting Claude + Airtable.
  if (signal.type === 'Website Visitor') {
    const firstName = signal.person?.first_name?.trim();
    const lastName = signal.person?.last_name?.trim();
    if (!firstName) {
      // AudienceLab identified the company but not the individual visitor.
      // Don't drop — flag it so workflow_4 uses apolloFindExec to find the right
      // marketing/brand contact at this company from scratch.
      signal._no_identified_person = true;
      console.log(`  [Filter] ⚠️  WV — no person identified for ${signal.company?.name} — will search for contact via Apollo/Hunter`);
      return true;
    }

    const title = (signal.person?.title || '').toLowerCase().trim();

    // No title or unknown — visiting the site is already a signal of intent.
    // Pass through and let workflow_4 find the right contact via Apollo/Hunter.
    if (!title || title === 'unknown') {
      signal._no_identified_person = true;
      console.log(`  [Filter] ⚠️  WV — no/unknown title for ${firstName} ${lastName || ''} at ${signal.company?.name} — will search for contact`);
      return true;
    }

    // Marketing/brand C-suite — use word-boundary regex for short acronyms so
    // 'cco' doesn't match inside "account" (a-cco-unt), 'cmo' doesn't match "camo", etc.
    if (/\bcmo\b/.test(title) || /\bcbo\b/.test(title) || /\bcco\b/.test(title) ||
      title.includes('chief marketing') || title.includes('chief brand') || title.includes('chief communications')) return true;

    // Senior titles without a marketing keyword (CEO, COO, CFO, CTO, etc.) —
    // a Website Visitor is already intent-qualified. Pass through and let workflow_4
    // find the right marketing contact at the company instead of dropping the signal.
    const hasSeniority = (
      title.includes('chief') || title.includes('president') ||
      title.includes('vice president') || title.includes('svp') ||
      title.includes('evp') || title.includes('director') || title.includes('head of') ||
      /\bvp\b/.test(title) || /\bceo\b/.test(title) || /\bcoo\b/.test(title)
    );

    if (hasSeniority) return true;

    const hasRelevance = ['marketing', 'brand', 'growth', 'communications'].some(k => title.includes(k));

    if (!hasRelevance) {
      console.log(`  [Filter] ❌ WV dropped — junior/irrelevant title: "${signal.person.title}" at ${signal.company?.name}`);
      return false;
    }

    return true;
  }

  if (signal.type !== 'Job Change') return true;

  const title = (signal.person?.title || '').toLowerCase().trim();
  if (!title) return false;

  // PDL guarantees seniority level (cxo/vp/director) and job_title_role='marketing'
  // at the API level, but PDL's 'marketing' bucket is broad — it includes PR, comms,
  // content, and growth roles. Apply a keyword check so only explicit marketing/brand
  // titles pass, cutting roles like "Director of Internal Communications".
  if (signal.source === 'PDL') {
    // Use word-boundary regex for short acronyms so substrings inside other words
    // don't cause false positives (e.g. "coo" inside "coordinator", "cco" inside "account").
    const hasAcronym = acr => new RegExp(`\\b${acr}\\b`).test(title);
    return title.includes('marketing') || title.includes('brand') ||
      title.includes('communications') ||
      hasAcronym('cmo') || hasAcronym('cbo') ||
      (hasAcronym('cco') && title.includes('communications')) ||
      title.includes('chief executive') || title.includes('chief operating') ||
      hasAcronym('ceo') || hasAcronym('coo') ||
      (title.includes('president') && !title.includes('vice president'));
  }

  const validTitles = [
    // C-level marketing & brand
    'cmo',
    'chief marketing officer',
    'chief brand officer',
    'cbo',
    'chief communications officer',
    // C-level exec
    'chief executive officer',
    'ceo',
    'chief operating officer',
    'coo',
    'president',
    // VP-level
    'vp marketing',
    'vp of marketing',
    'vice president marketing',
    'vice president of marketing',
    'vp brand',
    'vice president brand',
    'vice president of brand',
    // SVP-level
    'svp brand',
    'svp marketing',
    'svp of marketing',
    'svp brand marketing',
    'senior vice president brand',
    'senior vice president of brand',
    'senior vice president marketing',
    'senior vice president of marketing',
    'senior vice president brand marketing',
    // EVP-level
    'evp marketing',
    'evp brand',
    'evp brand marketing',
    'executive vice president marketing',
    'executive vice president of marketing',
    'executive vice president brand marketing',
    // VP Brand Marketing
    'vp brand marketing',
    'vice president brand marketing',
    // Director/Head level
    'head of marketing',
    'head of brand',
    'director of marketing',
    'director of brand marketing',
    'marketing director',
    // Additional variants
    'chief growth officer',
    'brand marketing'
  ];

  if (validTitles.some(valid => title.includes(valid))) return true;

  // Catch verbose titles like "VP, Integrated Marketing" or "SVP, Customer Marketing"
  const hasSeniority = ['vice president', 'vp', 'svp', 'evp', 'chief', 'head of', 'director'].some(k => title.includes(k));
  return hasSeniority && title.includes('marketing');
}

// --- Claude Prompt Builder ---

function buildPromptVars(signal) {
  let signalDetails;

  if (signal.type === 'Job Change') {
    signalDetails = `${signal.person.first_name} ${signal.person.last_name} joined ${signal.company.name} as ${signal.person.title}.`;
  } else if (signal.type === 'Website Visitor') {
    const name = [signal.person?.first_name, signal.person?.last_name].filter(Boolean).join(' ') || 'Unknown';
    signalDetails = `${name} (${signal.person?.title || 'Unknown Title'}) from ${signal.company.name} visited the Starfish website.`;
    if (signal.source_url && !signal.source_url.includes('api.audiencelab.io')) {
      signalDetails += ` Page visited: ${signal.source_url}.`;
    }
    if (signal.company.industry) signalDetails += ` Industry: ${signal.company.industry}.`;
    if (signal.detected_date) signalDetails += ` Visit detected: ${signal.detected_date}.`;
  } else if (signal.type === 'Brand Strategy Intent') {
    signalDetails = `${signal.company.name} is actively researching brand strategy topics online — flagged by AudienceLab intent data.`;
    if (signal.company.industry) signalDetails += ` Industry: ${signal.company.industry}.`;
    if (signal.company.employee_count) signalDetails += ` Size: ${signal.company.employee_count.toLocaleString()} employees.`;
    if (signal.person?.department) signalDetails += ` Signal detected via department: ${signal.person.department}.`;
    signalDetails += ` This indicates active evaluation of branding services — not just passive interest.`;
  } else if (signal.type === 'News/Press') {
    signalDetails = (signal.article?.title || '') + (signal.article?.description ? '. ' + signal.article.description : '');
  } else if (signal.type === 'M&A Activity') {
    signalDetails = `${(signal.deal?.type || 'deal').toUpperCase()}: ${signal.company.name}` +
      (signal.deal?.seller ? ` acquiring ${signal.deal.seller}` : '') +
      (signal.deal?.amount ? `. Deal value: $${formatNumber(signal.deal.amount)}` : '');
    if (signal.deal?.seller_revenue > 0) {
      signalDetails += `. Target revenue: ${formatRevenue(signal.deal.seller_revenue)}`;
    }
    if (signal.ma_contacts?.length > 0) {
      const contactList = signal.ma_contacts
        .map(c => `${c.name} (${c.title || 'Unknown Title'})`)
        .join(', ');
      signalDetails += `. Key contacts at acquirer: ${contactList}.`;
    }
  } else if (signal.type === 'Rebrand') {
    signalDetails = `${signal.company.name} is rebranding` +
      (signal.rebrand?.new_name ? ` to ${signal.rebrand.new_name}` : '') +
      (signal.rebrand?.summary ? `. ${signal.rebrand.summary}` : '');
  } else if (signal.type === 'Funding') {
    // PredictLeads receives_financing signals arrive as Funding type from workflow_1.
    // MediaStack/NewsAPI Funding signals were News/Press here and are reclassified later at Step 2.10.
    signalDetails = (signal.article?.title || signal.rebrand?.summary || '') +
      (signal.article?.description ? '. ' + signal.article.description : '');
    if (!signalDetails.trim()) {
      signalDetails = `${signal.company.name} received financing / funding round.`;
    }
  } else if (signal.type === 'IPO') {
    signalDetails = `${signal.company.name} has filed for an IPO`;
    if (signal.ipo_expected_date) signalDetails += ` (expected: ${signal.ipo_expected_date})`;
    if (signal.company.industry) signalDetails += `. Industry: ${signal.company.industry}`;
    signalDetails += '.';
  } else if (signal.type === 'Competitive Arena') {
    signalDetails = `${signal.company.name} has filed an SEC report (10-K or 10-Q) with content relevant to competitive positioning in Starfish's market.`;
    if (signal.company.industry) signalDetails += ` Industry: ${signal.company.industry}.`;
  }

  // For Job Change signals the person is already known; for News/Press the contact
  // is found later in workflow_4 so these default to 'Not available'.
  // For Brand Strategy Intent: the AudienceLab person is NOT the outreach target —
  // the real marketing exec is found in workflow_4. Passing the AL person causes Claude
  // to either write about a non-relevant contact or hallucinate a different exec entirely.
  // Pass 'Not available' so Claude writes a company-focused brief with no phantom names.
  const isBSI = signal.type === 'Brand Strategy Intent';
  const contactName = (!isBSI && signal.person)
    ? `${signal.person.first_name || ''} ${signal.person.last_name || ''}`.trim()
    : '';
  const contactEmail = (!isBSI && (signal.person?.email || signal.contact?.email)) || '';
  const contactTitle = (!isBSI && (signal.person?.title || signal.contact?.title)) || '';

  return {
    SIGNAL_TYPE: signal.type,
    COMPANY_NAME: signal.company.name,
    INDUSTRY: signal.company.industry || 'Unknown',
    REVENUE: signal.company.revenue ? formatRevenue(signal.company.revenue) : 'Unknown',
    EMPLOYEE_COUNT: signal.company.employee_count ? signal.company.employee_count.toLocaleString() : 'Unknown',
    SIGNAL_DETAILS: signalDetails,
    CONTACT_NAME: contactName || 'Not available',
    CONTACT_EMAIL: contactEmail || 'Not available',
    CONTACT_TITLE: contactTitle || 'Not available'
  };
}

// ── CA-specific Airtable suppression checks ───────────────────────────────────
// Used only for Competitive Arena signals — other signal types use workflow_3 dedup.
//
// options:
//   company_name    {string}  — required
//   days            {number}  — look-back window
//   signal_type     {string}  — optional; omit to check ALL signal types (cross-type dedup)
//   ca_mode_filter  {string}  — optional; 'Live' to exclude Shadow records from count
//
// Returns true if a matching record exists (caller should skip the signal).
// Returns false if no match or on Airtable error (fail-open — never blocks a signal on error).
async function checkAirtableForRecentSignal({ company_name, days, signal_type, ca_mode_filter, exclude_ca_shadow }) {
  try {
    const since = getDateDaysAgo(days);
    const conditions = [
      `IS_AFTER({Date Detected}, '${since}')`,
      `{Company Name} = "${company_name.replace(/"/g, '\\"')}"`,
    ];
    if (signal_type)      conditions.push(`{Signal Type} = "${signal_type}"`);
    if (ca_mode_filter)   conditions.push(`{CA Mode} = "${ca_mode_filter}"`);
    if (exclude_ca_shadow) conditions.push(`NOT(AND({Signal Type} = "Competitive Arena", LOWER({CA Mode}) = "shadow"))`);

    const formula = conditions.length === 1 ? conditions[0] : `AND(${conditions.join(', ')})`;
    const records = await query({ filterByFormula: formula, fields: ['Company Name'], maxRecords: 1 });
    return records.length > 0;
  } catch (err) {
    console.warn(`[CA Suppression] Airtable check failed for "${company_name}" — failing open: ${err.message}`);
    return false; // fail-open: never block a signal because of an Airtable error
  }
}

// --- Main Workflow ---

async function filterSignals(allSignals) {
  const today = getTodayStamp();

  // Step 2.1: Size filter — cheapest, cuts the most, runs first
  const sizeFiltered = allSignals.filter(passesCompanySizeFilter);
  console.log(`[Filter: Size]      ${allSignals.length} → ${sizeFiltered.length} signals`);

  // Step 2.2: Job title filter — free, cuts bad Job Change titles early
  const titleFiltered = sizeFiltered.filter(passesJobTitleFilter);
  console.log(`[Filter: Title]     ${sizeFiltered.length} → ${titleFiltered.length} signals`);

  // Step 2.3: Start date filter — free, cuts stale Job Changes before any API call
  // Compare YYYY-MM-DD strings (UTC) to avoid local-timezone skew near the 90-day boundary.
  const cutoff90Str = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const dateFiltered = titleFiltered.filter(signal => {
    if (signal.type !== 'Job Change') return true;
    if (!signal.person?.job_started_at) return false;
    // Normalize to date-only (handles "2026-03-15" and "2026-03-15T12:00:00Z" equally)
    const startDateStr = signal.person.job_started_at.split('T')[0];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDateStr)) return false; // malformed — reject
    // Explicit range validation — JS Date() silently wraps overflow (e.g. month 13 → Jan next year)
    const [, mo, dy] = startDateStr.split('-').map(Number);
    if (mo < 1 || mo > 12 || dy < 1 || dy > 31) return false;
    // Round-trip validation — if JS wrapped the date (e.g. Feb 30 → Mar 2), the ISO string won't match
    const d = new Date(`${startDateStr}T00:00:00Z`);
    if (isNaN(d.getTime()) || d.getTime() < 0 || d.toISOString().split('T')[0] !== startDateStr) return false;
    return startDateStr >= cutoff90Str;
  });
  console.log(`[Filter: StartDate] ${titleFiltered.length} → ${dateFiltered.length} signals`);

  // Step 2.4: Geography filter — uses data already on the signal, no API
  const geoFiltered = dateFiltered.filter(passesGeographyFilter);
  console.log(`[Filter: Geography] ${dateFiltered.length} → ${geoFiltered.length} signals`);

  // Concurrency limits — override via env vars (see execution/utils/config.js for all options)
  const FILTER_CONCURRENCY = Number(process.env.FILTER_CONCURRENCY) || 5;
  const CLAUDE_CONCURRENCY = Number(process.env.CLAUDE_CONCURRENCY) || 3;

  // Runs `fn` on all items in parallel, at most `concurrency` at a time, preserving order.
  // Uses Promise.allSettled so a single item failure never stops the remaining batches from running.
  async function runBatched(items, concurrency, fn, interBatchDelayMs = 300) {
    const results = [];
    for (let i = 0; i < items.length; i += concurrency) {
      const batch = items.slice(i, i + concurrency);
      const settled = await Promise.allSettled(batch.map(fn));
      for (let j = 0; j < settled.length; j++) {
        if (settled[j].status === 'fulfilled') {
          results.push(settled[j].value);
        } else {
          const name = batch[j]?.company?.name || '?';
          console.error(`[runBatched] Item ${i + j} (${name}) threw unexpectedly — keeping signal to avoid silent loss:`, settled[j].reason?.message || settled[j].reason);
          // Return a safe pass-through: { signal, keep: true } works for both callers.
          // geo-verify: keep:true means fail-open (signal survives).
          // claudeEnrich: .signal is the item, .failure is absent (signal preserved without enrichment).
          results.push({ signal: batch[j], keep: true });
        }
      }
      // Brief pause between batches — prevents burst traffic that triggers 429s on
      // rate-limited APIs (Apollo, Claude) when processing large signal sets.
      if (i + concurrency < items.length) {
        await new Promise(r => setTimeout(r, interBatchDelayMs));
      }
    }
    return results;
  }

  // Step 2.5: Apollo geo-verification — parallel, at most FILTER_CONCURRENCY at a time.
  // Only applies to News/Press / M&A signals with no country data.
  // PDL Job Changes: already confirmed US at API level — skip.
  // Apollo Job Changes: pre-filtered to US via organization_locations — skip.
  const needsGeoVerify = geoFiltered.filter(s => s.type !== 'Job Change' && !s.company?.headquarters?.country);

  const geoVerifyResults = await runBatched(needsGeoVerify, FILTER_CONCURRENCY, async (signal) => {
    const isUS = await verifyUSHeadquarters(signal);
    return { signal, keep: isUS };
  });

  // Reassemble in original order
  const geoVerifyKeepSet = new Set(
    geoVerifyResults.filter(r => r.keep).map(r => r.signal)
  );
  const geoVerified = geoFiltered.filter(s =>
    s.type === 'Job Change' || !!s.company?.headquarters?.country
      ? true
      : geoVerifyKeepSet.has(s)
  );

  // Alert if Apollo geo-verify appears to be down
  const droppedByGeo = needsGeoVerify.length - geoVerifyResults.filter(r => r.keep).length;
  if (needsGeoVerify.length > 3 && droppedByGeo === 0) {
    console.warn(`[GeoVerify] ⚠️ ${needsGeoVerify.length} signals passed geo-verify with 0 dropped — Apollo may be down or returning no country data`);
  }
  console.log(`[Filter: GeoVerify] ${geoFiltered.length} → ${geoVerified.length} signals`);

  // Step 2.6: Apollo revenue + title check for News/Press articles about job changes.
  // Funding articles → pass through untouched.
  // Job change articles → enrich with Apollo to check company revenue + confirm US HQ.
  async function newsJobCheckOne(signal) {
    // Drop News/Press and Funding signals with no usable article content
    if ((signal.type === 'News/Press' || signal.type === 'Funding') &&
        !signal.article?.title && !signal.article?.description) {
      console.log(`  [NewsJobCheck] ❌ ${signal.company?.name} — no article content (title + description both empty) — dropping`);
      return { signal, keep: false };
    }
    if (signal.type !== 'News/Press') return { signal, keep: true };
    if (!isJobChangeArticle(signal)) return { signal, keep: true };

    console.log(`  [NewsJobCheck] "${signal.article?.title?.substring(0, 60)}..."`);
    const enriched = await enrichNewsPressCompany(signal);

    if (!enriched) {
      console.log(`  [NewsJobCheck] Apollo returned nothing for ${signal.company.name} — keeping`);
      return { signal, keep: true };
    }

    signal.company.revenue = enriched.revenue || signal.company.revenue;
    signal.company.industry = enriched.industry || signal.company.industry;
    signal.company.website = enriched.website || signal.company.website;
    if (!signal.company.headquarters) signal.company.headquarters = { city: null, state: null, country: null };
    if (enriched.country) signal.company.headquarters.country = enriched.country;
    if (enriched.state) signal.company.headquarters.state = enriched.state;

    const meetsRevenue = Math.floor(enriched.revenue) >= 50_000_000;
    if (!meetsRevenue && enriched.revenue > 0) {
      console.log(`  [NewsJobCheck] ❌ ${signal.company.name} — revenue $${(enriched.revenue / 1e6).toFixed(0)}M below $50M threshold — dropping`);
      return { signal, keep: false };
    }

    const countryIsUS = ['united states', 'usa', 'us', 'u.s.', 'u.s.a.'].includes(enriched.country);
    const stateIsUS = US_STATES.has(enriched.state);
    if (enriched.country && !countryIsUS && !stateIsUS) {
      console.log(`  [NewsJobCheck] ❌ ${signal.company.name} — non-US HQ (${enriched.state}, ${enriched.country}) — dropping`);
      return { signal, keep: false };
    }

    console.log(`  [NewsJobCheck] ✅ ${signal.company.name} — revenue $${(enriched.revenue / 1e6).toFixed(0)}M, US confirmed`);
    return { signal, keep: true };
  }

  const newsJobResults = await runBatched(geoVerified, FILTER_CONCURRENCY, newsJobCheckOne);
  const newsJobChangeVerified = newsJobResults.filter(r => r.keep).map(r => r.signal);
  console.log(`[Filter: NewsJobCheck] ${geoVerified.length} → ${newsJobChangeVerified.length} signals`);

  // Step 2.7: M&A revenue verification — parallel, at most FILTER_CONCURRENCY at a time.
  // receives_financing (funding rounds) → free pass — the raise IS the signal, not their revenue
  // acquires / merges_with / sells_assets_to → call Apollo for BOTH companies;
  //   at least one must be ≥ $50M to qualify as a Starfish target
  const FUNDING_DEAL_TYPES = new Set(['receives_financing']);

  // Per-run cache: company name/website → Apollo enrichment result.
  // Prevents duplicate Apollo calls when the same acquirer appears in multiple M&A
  // signals on the same day (e.g. two PredictLeads events for the same company).
  const maCompanyCache = new Map();

  async function enrichMaCached(companyName, websiteUrl) {
    const key = (companyName || websiteUrl || '').toLowerCase().trim();
    // Skip cache for empty keys — different companies with no name must not share a cached result
    if (!key) return enrichMaCompany(companyName, websiteUrl);
    if (maCompanyCache.has(key)) {
      console.log(`  [M&A Revenue] Cache hit for "${companyName || websiteUrl}" — skipping Apollo call`);
      return maCompanyCache.get(key);
    }
    const result = await enrichMaCompany(companyName, websiteUrl);
    maCompanyCache.set(key, result);
    return result;
  }

  async function maVerifyOne(signal) {
    if (signal.type !== 'M&A Activity') return { signal, keep: true };
    if (FUNDING_DEAL_TYPES.has(signal.deal?.type)) return { signal, keep: true };

    // Drop M&A signals where the deal object has no type — these render as "(M&A Activity — deal data missing)"
    // in the digest and carry no actionable information for the team.
    if (!signal.deal?.type) {
      const hasParties = !!(signal.acquired_company || signal.deal?.seller || signal.acquirer_name || signal.acquirer_company);
      if (!hasParties) {
        console.log(`  [M&A Revenue] ❌ ${signal.company.name} — no deal type and no parties identified — dropping`);
        return { signal, keep: false };
      }
      // Has party names but no deal type — build a minimal deal so it displays correctly
      signal.deal = signal.deal || {};
      signal.deal.type = 'acquires';
    }

    console.log(`  [M&A Revenue] Checking ${signal.company.name}...`);
    const acquirerData = await enrichMaCached(signal.company.name, signal.company.website);

    let sellerRevenue = 0;
    if (signal.deal?.seller) {
      const sellerData = await enrichMaCached(signal.deal.seller, null);
      if (sellerData) sellerRevenue = sellerData.revenue || 0;
      signal.deal.seller_revenue = sellerRevenue;
      // Capture acquired company industry from Apollo lookup
      if (sellerData?.industry) signal.acquired_company_industry = sellerData.industry;
    }
    // Normalise acquired_company so both paths (PredictLeads + reclassified) set the same field
    if (signal.deal?.seller && !signal.acquired_company) {
      signal.acquired_company = signal.deal.seller;
    }

    const acquirerRevenue = acquirerData?.revenue || 0;

    if (acquirerData) {
      signal.company.revenue = acquirerRevenue || signal.company.revenue;
      signal.company.industry = acquirerData.industry || signal.company.industry;
      signal.company.website = acquirerData.website || signal.company.website;
      if (!signal.company.headquarters) signal.company.headquarters = { city: null, state: null, country: null };
      if (acquirerData.country) signal.company.headquarters.country = acquirerData.country;
      if (acquirerData.state) signal.company.headquarters.state = acquirerData.state;
    }

    const meetsThreshold = Math.floor(acquirerRevenue) >= 50_000_000 || Math.floor(sellerRevenue) >= 50_000_000;
    const acqLabel = acquirerRevenue > 0 ? `$${(acquirerRevenue / 1e6).toFixed(0)}M` : 'unknown';
    const selLabel = signal.deal?.seller
      ? (sellerRevenue > 0 ? `$${(sellerRevenue / 1e6).toFixed(0)}M` : 'unknown')
      : null;

    if (!meetsThreshold && (acquirerRevenue > 0 || sellerRevenue > 0)) {
      console.log(`  [M&A Revenue] ❌ ${signal.company.name} — acquirer ${acqLabel}${selLabel ? `, seller ${selLabel}` : ''} — below $50M threshold`);
      return { signal, keep: false };
    }

    console.log(`  [M&A Revenue] ✅ ${signal.company.name} — acquirer ${acqLabel}${selLabel ? `, seller ${selLabel}` : ''}`);

    const csuite = await fetchMaCSuite(signal.company.name, signal.company.website);
    if (csuite.length > 0) {
      signal.ma_contacts = csuite;
      console.log(`  [M&A C-Suite] Found ${csuite.length} contacts for ${signal.company.name}: ${csuite.map(c => c.title).join(', ')}`);
    }

    return { signal, keep: true };
  }

  const maResults = await runBatched(newsJobChangeVerified, FILTER_CONCURRENCY, maVerifyOne);
  const maVerified = maResults.filter(r => r.keep).map(r => r.signal);
  console.log(`[Filter: M&A Revenue] ${newsJobChangeVerified.length} → ${maVerified.length} signals`);

  // Rebrand tense pre-classification — let Claude decide priority, but seed it so Claude
  // has a strong prior. Claude's system prompt explains the past/future rule; this just
  // ensures signals with clear past-tense language don't get bumped to HIGH before Claude runs.
  // (The post-Claude override below is now removed — Claude makes the final call.)

  // Step 2.75: Garbage name filter — remove headlines / non-company names BEFORE Claude.
  // Doing this here (not in workflow_3) avoids wasting Claude API credits on signals
  // that would be discarded anyway. workflow_3 still runs the same filter as a safety net.
  const beforeGarbage2 = maVerified.length;
  const afterGarbage = maVerified.filter(s => !isGarbageName(s.company.name));
  const garbageRemoved2 = beforeGarbage2 - afterGarbage.length;
  if (garbageRemoved2 > 0) {
    console.log(`[Filter: Garbage] Removed ${garbageRemoved2} garbage/non-company signals before Claude enrichment`);
  }

  // Step 2.76: Secondary US-only filter — catches non-US signals that slipped through
  // Step 2.4 (passesGeographyFilter). Checks compound TLDs (.co.uk, .com.au, etc.)
  // and broader currency language across all signal text fields. Free — no API calls.
  const preClaudeClean = afterGarbage.filter(isUSCompany);
  const usFiltered = afterGarbage.length - preClaudeClean.length;
  if (usFiltered > 0) {
    console.log(`[Filter: US-Only]   ${afterGarbage.length} → ${preClaudeClean.length} signals (removed ${usFiltered} non-US)`);
  }

  // Step 2.8: Claude enrichment — parallel at CLAUDE_CONCURRENCY (3), most expensive step.
  async function claudeEnrichOne(signal) {
    try {
      // Infer missing industry before enrichment so Claude gets context in the prompt
      if (!signal.company.industry) {
        const inferred = await inferIndustry(signal.company.name, signal.company.website);
        if (inferred) {
          signal.company.industry = inferred;
          console.log(`  [Industry] Inferred "${inferred}" for ${signal.company.name}`);
        }
      }

      const promptVars = buildPromptVars(signal);
      const enrichment = await enrichSignal(promptVars);

      signal.priority = enrichment.priority;
      signal.brief = enrichment.brief;
      signal.contact_approach = enrichment.contact_approach;
      signal.bespoke = enrichment.bespoke;
      signal.bespoke_reason = enrichment.bespoke_reason;
      // Rebrand priority is now fully decided by Claude based on past vs future tense —
      // no override here. Claude's system prompt contains the tense-based scoring rule.

      return { signal, failure: null };
    } catch (error) {
      console.error(`[Claude] Enrichment failed for ${signal.company.name}:`, error.message);

      signal.priority = 'MEDIUM';
      signal.brief = 'Signal requires manual review.';
      signal.contact_approach = 'Review company website and LinkedIn before outreach.';
      signal.bespoke = false;
      signal.bespoke_reason = '';
      signal._claude_failed = true;  // flag so workflow_4 can mark these distinctly in Airtable

      return { signal, failure: { company: signal.company.name, error: error.message } };
    }
  }

  const claudeResults = await runBatched(preClaudeClean, CLAUDE_CONCURRENCY, claudeEnrichOne);
  const enrichedSignals = claudeResults.map(r => r.signal);
  const claudeFailures = claudeResults.filter(r => r.failure).map(r => r.failure);

  // Write all Claude failures as a proper JSON array and alert Starfish
  if (claudeFailures.length > 0) {
    const runTs = new Date().toISOString().replace(/[:.]/g, '-');
    fs.writeFileSync(
      `${TMP_DIR}/claude_failures_${today}_${runTs}.json`,
      JSON.stringify(claudeFailures, null, 2)
    );
    console.warn(`[Claude] WARNING: ${claudeFailures.length} signals failed enrichment — they will appear in the email with generic MEDIUM priority`);
    try {
      await sendErrorAlert(
        `⚠️ Claude enrichment failed for ${claudeFailures.length} signal(s).\n\nThese will appear in today's email with generic MEDIUM priority and placeholder text. Check claude_failures_${today}.json for details.\n\nAffected companies: ${claudeFailures.map(f => f.company).join(', ')}`
      );
    } catch (_) { /* Telegram alert failure must not crash the pipeline */ }
  }

  console.log(`[Claude] Enriched ${enrichedSignals.length} signals`);

  // Step 2.10: Reclassify News/Press → Funding (A3) and News/Press → Job Change (A4)
  // Must run after Claude enrichment so signal.brief is available for keyword scanning.
  // A3 runs before A4 inside reclassifyNewsPressSignals() — see function definition above.
  reclassifyNewsPressSignals(enrichedSignals);

  // Step 2.10b: Claude-based M&A reclassification for remaining News/Press signals
  // from MediaStack, NewsAPI, and PredictLeads — runs after A3/A4 keyword pass so
  // only truly ambiguous articles reach Claude. Only high/medium confidence results
  // are applied to avoid false positives.
  const MA_SOURCES = new Set(['MediaStack', 'NewsAPI', 'PredictLeads']);
  const maCheckCandidates = enrichedSignals.filter(
    s => s.type === 'News/Press' && MA_SOURCES.has(s.source)
  );

  if (maCheckCandidates.length > 0) {
    console.log(`[Reclassify/M&A] Checking ${maCheckCandidates.length} News/Press signal(s) from MediaStack/NewsAPI/PredictLeads...`);
    let maReclassified = 0;

    await runBatched(maCheckCandidates, CLAUDE_CONCURRENCY, async (signal) => {
      const company = signal.company?.name || '';
      const details = signal.article?.title
        ? `${signal.article.title}. ${signal.article?.description || ''}`
        : (signal.signal_details || '');
      const brief   = signal.brief || '';

      const result = await classifyMaSignal(company, details, brief);

      if (result.is_ma && result.confidence !== 'low') {
        console.log(`[Reclassify/M&A] ✓ News/Press → M&A Activity [${result.confidence}]: "${company}"` +
          (result.acquired_company ? ` — acquired: ${result.acquired_company}` : ''));
        signal.type = 'M&A Activity';
        if (result.acquired_company) {
          signal.acquired_company = result.acquired_company;
          // Look up the acquired company's industry via Apollo — same cache used for revenue checks
          if (!signal.acquired_company_industry) {
            const targetData = await enrichMaCached(result.acquired_company, null);
            if (targetData?.industry) signal.acquired_company_industry = targetData.industry;
          }
        }
        // Build a minimal deal object so display code doesn't show "(M&A Activity — deal data missing)".
        // Amount is unknown from news text — the AI brief will reference it if the article mentioned it.
        if (!signal.deal) {
          signal.deal = {
            type:   'acquires',
            seller: result.acquired_company || null,
            amount: null
          };
        }
        maReclassified++;
      }
      return { signal, keep: true };
    });

    console.log(`[Reclassify/M&A] Complete — ${maReclassified} signal(s) reclassified as M&A Activity`);
  }

  // Step 2.10c: PE Acquisition reclassification — runs after all M&A reclassification
  // so it catches both PredictLeads M&A signals and News/Press → M&A reclassified signals.
  reclassifyPEAcquisitions(enrichedSignals);

  // Step 2.10d: Competitive Arena suppression checks
  // Runs before workflow_3 dedup to avoid persisting signals that would be suppressed anyway.
  //
  // D6 — cross-type 30-day overlap: if this company has ANY signal of any type in the last
  // 30 days, skip CA enrollment. Checked without a signal_type filter.
  //
  // 119-day live suppression: only Live CA enrollments suppress future CA.
  // Shadow records (CA_MODE=shadow) must NOT block a company from going live later.
  // NOTE: Requires a {CA Mode} field in the Airtable Signals table — add before enabling live mode.
  const caSignalsToCheck = enrichedSignals.filter(s => s.type === 'Competitive Arena' || s.signal_type === 'Competitive Arena');
  if (caSignalsToCheck.length > 0) {
    const suppressedKeys = new Set();
    for (const signal of caSignalsToCheck) {
      const companyName = signal.company?.name || signal.company_name || '';
      if (!companyName) continue;
      const key = signal.raw_data?.accession_no || signal.accession_no || companyName;

      // D6: cross-type 30-day dedup — exclude CA Shadow records so they don't block future live enrollment
      const hasRecentAny = await checkAirtableForRecentSignal({ company_name: companyName, days: 30, exclude_ca_shadow: true });
      if (hasRecentAny) {
        console.log(`[Workflow 2] CA D6: "${companyName}" has a signal in the 30-day window — skipping CA`);
        suppressedKeys.add(key);
        continue;
      }

      // 119-day live-only suppression
      const hasLiveCA = await checkAirtableForRecentSignal({
        company_name:   companyName,
        signal_type:    'Competitive Arena',
        days:           119,
        ca_mode_filter: 'Live',
      });
      if (hasLiveCA) {
        console.log(`[Workflow 2] CA suppression (119d live): "${companyName}" already live-enrolled — skipping CA`);
        suppressedKeys.add(key);
      }
    }

    if (suppressedKeys.size > 0) {
      const before = enrichedSignals.length;
      enrichedSignals.splice(0, enrichedSignals.length,
        ...enrichedSignals.filter(s => {
          if (s.type !== 'Competitive Arena' && s.signal_type !== 'Competitive Arena') return true;
          const key = s.raw_data?.accession_no || s.accession_no || s.company?.name || s.company_name || '';
          return !suppressedKeys.has(key);
        })
      );
      console.log(`[Workflow 2] CA suppression removed ${before - enrichedSignals.length} signal(s)`);
    }
  }

  // Step 2.11: Save
  fs.writeFileSync(`${TMP_DIR}/filtered_signals_${today}.json`, JSON.stringify(enrichedSignals, null, 2));
  console.log(`[Filter Complete] ${enrichedSignals.length} signals ready for deduplication`);

  return enrichedSignals;
}

export default filterSignals;

// ── Standalone test runner ────────────────────────────────────────────────────
// Run: node execution/workflow_2_filter_signals.js
// Loads combined_raw_test.json, applies all filters, saves filtered_test.json

if (process.argv[1] === toPath(import.meta.url)) {
  (async () => {
    const inputFile = `${TMP_DIR}/combined_raw_test.json`;
    if (!fs.existsSync(inputFile)) {
      console.error(`[Test] ${inputFile} not found — run workflow_1 first`);
      process.exit(1);
    }

    const allSignals = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
    console.log(`[Test] Loaded ${allSignals.length} signals from ${inputFile}\n`);

    // Run filters in new optimised order — cheap first, API calls last
    const sizeFiltered = allSignals.filter(passesCompanySizeFilter);
    console.log(`[Filter 1: Size]      ${allSignals.length} → ${sizeFiltered.length} signals (removed ${allSignals.length - sizeFiltered.length})`);

    const titleFiltered = sizeFiltered.filter(passesJobTitleFilter);
    console.log(`[Filter 2: Title]     ${sizeFiltered.length} → ${titleFiltered.length} signals (removed ${sizeFiltered.length - titleFiltered.length})`);

    const cutoff90Str2 = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const dateFiltered = titleFiltered.filter(s => {
      if (s.type !== 'Job Change') return true;
      if (!s.person?.job_started_at) return false;
      // Same strict validation as the main filterSignals() loop — month/day range check
      // + round-trip verification to catch JS Date overflow (e.g. Feb 30 → Mar 2).
      const startDateStr = s.person.job_started_at.split('T')[0];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDateStr)) return false;
      const [, mo, dy] = startDateStr.split('-').map(Number);
      if (mo < 1 || mo > 12 || dy < 1 || dy > 31) return false;
      const d = new Date(`${startDateStr}T00:00:00Z`);
      if (isNaN(d.getTime()) || d.toISOString().split('T')[0] !== startDateStr) return false;
      return startDateStr >= cutoff90Str2;
    });
    console.log(`[Filter 3: StartDate] ${titleFiltered.length} → ${dateFiltered.length} signals (removed ${titleFiltered.length - dateFiltered.length})`);

    const geoFiltered = dateFiltered.filter(passesGeographyFilter);
    console.log(`[Filter 4: Geography] ${dateFiltered.length} → ${geoFiltered.length} signals (removed ${dateFiltered.length - geoFiltered.length})`);

    // Note: Apollo geo-verify (Filter 5) skipped in test runner — requires live API calls
    console.log(`[Filter 5: GeoVerify] skipped in test mode (Apollo API call)`);

    const pct = allSignals.length > 0
      ? Math.round((geoFiltered.length / allSignals.length) * 100)
      : 0;
    console.log(`\n[Summary] ${allSignals.length} → ${geoFiltered.length} signals (${pct}% remain — target: 20-50%)`);

    // Breakdown by source
    const bySource = {};
    for (const s of geoFiltered) bySource[s.source] = (bySource[s.source] || 0) + 1;
    console.log('[Breakdown]', bySource);

    // Save without Claude enrichment (skip API calls during filter-only test)
    fs.writeFileSync(`${TMP_DIR}/filtered_test.json`, JSON.stringify(geoFiltered, null, 2));
    console.log(`\n[Test] Saved ${geoFiltered.length} filtered signals → ${TMP_DIR}/filtered_test.json`);
    console.log('[Test] Note: Claude enrichment + Apollo geo-verify skipped in test mode.');
  })();
}

