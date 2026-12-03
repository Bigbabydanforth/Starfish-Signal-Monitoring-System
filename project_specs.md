# Project Specifications

> **STATUS: FULLY BUILT AND DEPLOYED (2026-11-05; HubSpot Enrollment Gate + IPO/SEC EDGAR + Competitive Arena)**
> Signal Monitor: Railway (online, pipeline cron active Mon/Wed/Thu 6:40 AM EST `40 6 * * 1,3,4`, 90-min timeout guard)
> HubSpot Batch Push: Railway (active Tue/Wed/Thu 8:00 AM EST `0 8 * * 2,3,4`, 20 records/batch)
> Express API: Railway — https://starfish-signal-monitoring-system-production.up.railway.app
> React Dashboard: Vercel — https://starfish-signal-monitoring-system.vercel.app
> All phases (1–15) complete. System is live in production with 8 signal types (IPO added), multi-touch sequence engine, and HubSpot Enrollment Gate.
> Enrollment Gate: HS_GATE_MODE=log. 257 contacts pre-stamped ready (Oct 22–Nov 5). Pre-Oct-22 contacts stamped legacy (4,700+).

This document defines what we are building, as required by Step 1 of `instructions.md`.

**Project:** Starfish Intent Signal Monitoring System (Full Production Build)  
**Client:** Starfish Co. (David Kessler, Zack Kessler)  
**Budget:** $6,500 USD  
**Timeline:** Full Production System  
**Developer:** Gideon Awotuyi  
**Start Date:** May 13, 2026  
**Delivery Date:** Production Live (2026-07-28)

---
## 1. Inputs

**What the user can send as input:** Automated pipeline execution runs with zero user intervention. Manual inputs, contact creation, and HubSpot push overrides are performed via the React Dashboard.

### Automatic Data Sources (6 APIs)

The system fetches data from six external APIs in parallel on a Mon/Wed/Thu cron schedule at 6:40 AM EST (`40 6 * * 1,3,4`).

| Source | Role | Reliability |
|--------|------|-------------|
| PDL | Primary job change source | High — accurate start dates via SQL filter; persistent scroll token cursor (`pdl_cursor.json`) |
| Apollo | Secondary job change + company enrichment | Medium — PDL date verification mandatory; organization enrichment cache |
| MediaStack | News/press monitor | Medium — 90-day lookback window for rebrands; company name extraction |
| PredictLeads | M&A + Rebrand event tracker | High — single paginated feed up to 5 pages (150 events max), ML fix confirmed |
| NewsAPI | Reliable M&A + funding round + PR wire source | High — 6 targeted legal language queries against PR wire whitelist |
| AudienceLab | Website Visitor + Brand Strategy Intent | High — pre-filtered segments, cursor pagination (300 Pixel, 200 Leads/run). Cursors committed post-Airtable save |

---

### Input Source 1: PDL API (Primary Job Change Source)

**Purpose:** Find senior marketing leaders who changed jobs in the last 90 days. PDL is the primary source — it provides accurate, verified job start dates via SQL-level filtering.

**Endpoint:** `GET https://api.peopledatalabs.com/v5/person/search`

**Authentication:** `X-Api-Key: PDL_API_KEY` header

**SQL Query:**
```sql
SELECT * FROM person
WHERE (
  (job_title_role = 'marketing' AND job_title_levels IN ('cxo', 'vp', 'director'))
  OR (job_title_levels = 'cxo' AND (
    job_title = 'chief executive officer'
    OR job_title = 'ceo'
    OR job_title = 'chief operating officer'
    OR job_title = 'coo'
    OR job_title = 'president'
    OR job_title = 'chief brand officer'
    OR job_title = 'cbo'
  ))
)
AND job_last_changed >= 'YYYY-MM-DD'  -- 90 days ago
AND job_company_size IN ('501-1000', '1001-5000', '5001-10000', '10001+')
AND job_company_inferred_revenue IN (
  '$50M to $100M', '$100M to $250M', '$250M to $500M', '$500M to $1B', '$1B to $10B', '$10B+'
)
AND location_country = 'united states'
```

Request params: `size: 50`

**Pagination & Cursor Persistence:**
- PDL uses scroll token pagination across runs to retrieve fresh candidate batches without re-querying previously seen profiles.
- The scroll token is persisted to `pdl_cursor.json` on `RAILWAY_VOLUME_MOUNT_PATH` (or `.tmp/` fallback).
- If the cursor expires or returns empty, the query re-anchors to a new search scroll session automatically.

PDL level definitions: `cxo` = CMO, Chief Brand Officer, CEO, COO, President; `vp` = VP/SVP; `director` = Director/Head of Marketing.

**Pre-dedup against Airtable:** Before enriching any person, load all `Source URL` values from Airtable Job Change records into a Set. Skip anyone whose LinkedIn URL is already present — no Apollo enrichment credits needed.

**For each person not already in Airtable:**
- Call Apollo Organization Enrichment to get revenue, HQ, industry, employee count, funding data
- `job_last_changed` is used directly as `job_started_at` — no additional date verification needed

**Expected Daily Volume:** 10-50 job change signals

**Sample Signal Object:**
```javascript
{
  type: "Job Change",
  source: "PDL",
  source_url: person.linkedin_url,
  company: { name, revenue, funding_stage, headquarters, industry, website, employee_count, ... },
  person: { first_name, last_name, title, linkedin_url, job_started_at: job_last_changed },
  detected_date: "YYYY-MM-DD",
  raw_data: { /* full PDL response */ }
}
```

---

### Input Source 2: Apollo API (Secondary Job Change + Company Enrichment)

**Purpose:** Secondary job change source. Also used to enrich company data (revenue, HQ, industry, funding) for PDL signals via the Organizations Enrich endpoint. Apollo's `changed_job_recently` flag is unreliable — PDL date verification is mandatory on all Apollo job change results.

**API Documentation:** https://apolloio.github.io/apollo-api-docs/

**Endpoint:** `POST https://api.apollo.io/v1/people/search`

**Authentication Method:** Bearer token in Authorization header
```
Authorization: Bearer YOUR_APOLLO_API_KEY
```

**Request Headers:**
```
Content-Type: application/json
Authorization: Bearer YOUR_APOLLO_API_KEY
```

**Request Body (exact JSON):**
```json
{
  "person_titles": [
    "CMO", "Chief Marketing Officer", "Chief Brand Officer",
    "CEO", "Chief Executive Officer",
    "COO", "Chief Operating Officer",
    "President",
    "VP Marketing", "Vice President Marketing", "Vice President of Marketing",
    "VP Brand", "Vice President Brand",
    "SVP Brand", "SVP Marketing",
    "Senior Vice President Brand", "Senior Vice President of Brand",
    "Senior Vice President Marketing",
    "Head of Marketing", "Head of Brand",
    "Director of Marketing", "Marketing Director"
  ],
  "organization_locations": ["United States"],
  "organization_num_employees_ranges": ["501-1000", "1000-5000", "5000-10000", "10000+"],
  "changed_job_recently": true,
  "page": 1,
  "per_page": 100
}
```

**Query Logic:** Search for people with any of the 22 job titles listed above, working at companies in the United States with 500+ employees who recently changed jobs according to Apollo's internal flag.

**Pre-dedup against Airtable:** Before enriching any person, load all `Source URL` values from Airtable Job Change records into a Set. Skip anyone whose LinkedIn URL is already present — no enrichment call, no PDL credit spent.

**Apollo date pre-filter:** After fetching the full person profile, if Apollo has a start date and it is older than 1 year, skip — no PDL call needed. This prevents spending PDL credits on clearly stale records before PDL verification.

**Response Structure:**
```json
{
  "people": [
    {
      "id": "string",
      "first_name": "string",
      "last_name": "string",
      "name": "string",
      "linkedin_url": "string or null",
      "title": "string",
      "email_status": "string",
      "photo_url": "string or null",
      "twitter_url": "string or null",
      "github_url": "string or null",
      "facebook_url": "string or null",
      "organization": {
        "id": "string",
        "name": "string",
        "website_url": "string or null",
        "blog_url": "string or null",
        "angellist_url": "string or null",
        "linkedin_url": "string or null",
        "twitter_url": "string or null",
        "facebook_url": "string or null",
        "primary_phone": {
          "number": "string or null",
          "source": "string or null"
        },
        "languages": ["string"],
        "alexa_ranking": "number or null",
        "phone": "string or null",
        "linkedin_uid": "string or null",
        "founded_year": "number or null",
        "publicly_traded_symbol": "string or null",
        "publicly_traded_exchange": "string or null",
        "logo_url": "string or null",
        "crunchbase_url": "string or null",
        "primary_domain": "string or null",
        "industry": "string or null",
        "keywords": ["string"],
        "estimated_num_employees": "number or null",
        "industries": ["string"],
        "secondary_industries": ["string"],
        "snippets_loaded": "boolean",
        "industry_tag_id": "string or null",
        "industry_tag_hash": {},
        "retail_location_count": "number or null",
        "raw_address": "string or null",
        "street_address": "string or null",
        "city": "string or null",
        "state": "string or null",
        "postal_code": "string or null",
        "country": "string",
        "owned_by_organization_id": "string or null",
        "suborganizations": [],
        "num_suborganizations": "number",
        "seo_description": "string or null",
        "short_description": "string or null",
        "annual_revenue_printed": "string or null",
        "annual_revenue": "number or null",
        "estimated_annual_revenue": "number or null",
        "total_funding": "number or null",
        "total_funding_printed": "string or null",
        "latest_funding_round_date": "string or null",
        "latest_funding_stage": "string or null",
        "funding_events": []
      }
    }
  ],
  "pagination": {
    "page": "number",
    "per_page": "number",
    "total_entries": "number",
    "total_pages": "number"
  }
}
```

**Fields to Extract (17 fields):**
1. `person.first_name` (string) - Person's first name
2. `person.last_name` (string) - Person's last name
3. `person.title` (string) - Job title
4. `person.linkedin_url` (string or null) - LinkedIn profile URL
5. `organization.name` (string) - Company name
6. `organization.website_url` (string or null) - Company website
7. `organization.industry` (string or null) - Primary industry
8. `organization.estimated_num_employees` (number or null) - Employee count
9. `organization.estimated_annual_revenue` (number or null) - Annual revenue in USD
10. `organization.annual_revenue` (number or null) - Confirmed annual revenue in USD
11. `organization.total_funding` (number or null) - Total funding raised in USD
12. `organization.latest_funding_stage` (string or null) - Most recent funding stage
13. `organization.city` (string or null) - Company city
14. `organization.state` (string or null) - Company state
15. `organization.country` (string) - Company country (required field)
16. `organization.founded_year` (number or null) - Year company was founded
17. `organization.publicly_traded_symbol` (string or null) - Stock ticker if public

**Revenue Field Priority Logic:**
```javascript
// Use this exact logic to determine company revenue
const revenue = organization.annual_revenue || 
                organization.estimated_annual_revenue || 
                0;
```

**Expected Daily Volume:** 10-30 job change signals

**Rate Limits:** 5 requests per second, 10,000 requests per day

**Error Codes:**
- 401: Invalid API key
- 429: Rate limit exceeded
- 500: Server error

**Sample Signal Object Created from Apollo:**
```javascript
{
  type: "Job Change",
  source: "Apollo",
  source_url: person.linkedin_url,
  company: {
    name: organization.name,
    revenue: revenue, // calculated using priority logic above
    funding_total: organization.total_funding,
    funding_stage: organization.latest_funding_stage,
    headquarters: {
      city: organization.city,
      state: organization.state,
      country: organization.country
    },
    industry: organization.industry,
    website: organization.website_url,
    employee_count: organization.estimated_num_employees,
    founded_year: organization.founded_year,
    stock_ticker: organization.publicly_traded_symbol
  },
  person: {
    first_name: person.first_name,
    last_name: person.last_name,
    title: person.title,
    linkedin_url: person.linkedin_url
  },
  detected_date: TODAY, // YYYY-MM-DD format
  raw_data: { /* full Apollo response object for debugging */ }
}
```

---

### Input Source 3: MediaStack API (News & Press Monitoring)

**Purpose:** Track news articles about company rebranding, expansion, funding, M&A

**API Documentation:** https://mediastack.com/documentation

**Endpoint:** `GET https://api.mediastack.com/v1/news`

**Authentication Method:** API key in query parameter

**Full URL with Parameters:**
```
https://api.mediastack.com/v1/news?access_key=YOUR_MEDIASTACK_API_KEY&countries=us&keywords=rebrand,brand refresh,expansion,funding,Series A,Series B,Series C,merger,acquisition,new markets&date=YYYY-MM-DD&limit=50&sort=published_desc
```

**Query Parameters (11 parameters):**
1. `access_key` (required, string) - Your MediaStack API key (HTTPS paid plan)
2. `countries` (optional, string) - ISO 3166-1 alpha-2 country code, value: "us"
3. `keywords` (optional, string) - Comma-separated keywords: "rebrand,brand refresh,expansion,funding,Series A,Series B,Series C,merger,acquisition,new markets" (~30 keyword variations evaluated)
4. `date` (optional, string) - Date range in YYYY-MM-DD format. For rebrand signals, a **90-day lookback window** (`${ninetyDaysAgo},${today}`) is applied to capture ongoing corporate rebrands and positioning shifts. For standard news, yesterday's date is used.
5. `limit` (optional, number) - Number of results per page, value: 50 (max allowed)
6. `sort` (optional, string) - Sort order, value: "published_desc" (newest first)
7. `languages` (optional, string) - Value: "en"
8. `categories` (optional, string) - Not used (defaults to all)
9. `sources` (optional, string) - Not used (defaults to all)
10. `offset` (optional, number) - Pagination offset, value: 0 (first page only)
11. `exclude_keywords` (optional, string) - Not used

**Date Calculation:**
```javascript
// Calculate 90-day lookback for rebrands vs yesterday for daily wire
const dateParam = isRebrandQuery 
  ? `${getDateDaysAgo(90)},${todayStr}` 
  : getYesterdayString();
```

**Response Structure:**
```json
{
  "pagination": {
    "limit": 50,
    "offset": 0,
    "count": 50,
    "total": 1000
  },
  "data": [
    {
      "author": "string or null",
      "title": "string",
      "description": "string or null",
      "url": "string",
      "source": "string",
      "image": "string or null",
      "category": "string",
      "language": "string",
      "country": "string",
      "published_at": "ISO 8601 datetime string"
    }
  ]
}
```

**Fields to Extract (6 fields):**
1. `title` (string) - Article headline
2. `description` (string or null) - Article summary/excerpt
3. `url` (string) - Full article URL
4. `source` (string) - Publication name (e.g., "TechCrunch", "Wall Street Journal")
5. `published_at` (string) - Publication datetime in ISO 8601 format
6. `category` (string) - Article category (e.g., "business", "technology")

**Company Name Extraction Logic:**

MediaStack does NOT provide structured company data. Company names must be extracted from article text using pattern matching or NLP.

**Simple Extraction Method (for pilot):**
```javascript
function extractCompanyName(article) {
  // Look for common patterns in title and description
  const text = article.title + ' ' + (article.description || '');
  
  // Pattern 1: "Company Name announces..." or "Company Name has..."
  const pattern1 = /^([A-Z][A-Za-z0-9\s&.]+?)\s+(announces|has|unveils|launches|raises|acquires)/;
  const match1 = text.match(pattern1);
  if (match1) return match1[1].trim();
  
  // Pattern 2: "... at Company Name ..."
  const pattern2 = /\sat\s([A-Z][A-Za-z0-9\s&.]+?)\s/;
  const match2 = text.match(pattern2);
  if (match2) return match2[1].trim();
  
  // Pattern 3: Company name in quotes
  const pattern3 = /"([A-Z][A-Za-z0-9\s&.]+?)"/;
  const match3 = text.match(pattern3);
  if (match3) return match3[1].trim();
  
  // If no pattern matches, return first capitalized phrase (risky but better than nothing)
  const pattern4 = /([A-Z][A-Za-z0-9\s&.]{3,30})/;
  const match4 = text.match(pattern4);
  if (match4) return match4[1].trim();
  
  return null; // No company name extracted
}
```

**Note:** Signals with no extractable company name should be discarded during Workflow 1.

**Expected Daily Volume:** 20-50 articles (before company name extraction)

**Expected Post-Extraction Volume:** 10-30 articles with valid company names

**Rate Limits:** 100 requests per month for free tier, 500/month for paid tier

**Error Codes:**
- 101: Invalid API key
- 103: API function does not exist
- 104: Usage limit reached
- 105: HTTPS access restricted
- 106: Too many requests

**Sample Signal Object Created from MediaStack:**
```javascript
{
  type: "News/Press",
  source: "MediaStack",
  source_url: article.url,
  company: {
    name: extractedCompanyName, // from pattern matching
    revenue: null, // not available from MediaStack
    funding_total: null,
    funding_stage: null,
    headquarters: {
      city: null,
      state: null,
      country: "United States" // assumed from 'us' country filter
    },
    industry: null, // not available
    website: null,
    employee_count: null,
    founded_year: null,
    stock_ticker: null
  },
  article: {
    title: article.title,
    description: article.description,
    source: article.source,
    category: article.category,
    published_at: article.published_at
  },
  detected_date: TODAY, // YYYY-MM-DD format
  raw_data: { /* full MediaStack response object */ }
}
```

---

### Input Source 4: PredictLeads API (M&A + Rebrand Event Tracker)

**Purpose:** Track M&A, financing, and rebrand events on corporate news pages. Uses a paginated feed of up to 5 pages (150 events max per cycle).

**Endpoint:** `GET https://predictleads.com/api/v3/companies/discover/news_events`

**Authentication:** Two headers required:
```
X-Api-Key: PREDICTLEADS_API_KEY
X-Api-Token: PREDICTLEADS_API_TOKEN
```

**ML Architecture Fix (confirmed June 2026):** PredictLeads confirmed their ML architecture update now returns fully fresh events each day. Zero repeated event IDs verified across production runs. Cross-category dedup by event ID still applied as a safety net.

**Pagination & Feed Parameters:**
- Endpoint queried with `events_category=events` and `category=events`
- Each page returns `PL_PAGE_SIZE = 30` events
- Paginated loop queries up to `PL_MAX_PAGES = 5` pages (up to 150 events max)
- 1-second delay between page requests to respect rate limits
- Breaks loop early if an empty page or fewer than 30 events are returned

**Event Classification:**
- **Rebrand signals:** Identified by `event_type === 'brand_updates'`, or regex matching on title/summary for `rebrand`, `brand refresh`, `renamed to`, `new identity`.
- **M&A signals:** Identified by event types or keywords for `acquires`, `merges_with`, `sells_assets_to`, `receives_financing`, `acquisition`, `merger`.

**Response structure (JSON:API format):**
- Events in `data[]` array
- Company linked via `relationships.company1` (NOT `relationships.company`)
- Target/seller company via `relationships.company2`
- Company name: `company_name` attribute (NOT `name`)
- Source URL: from `included[]` array, type `news_article`, via `relationships.most_relevant_source`
- Amount: `attributes.amount || attributes.amount_normalized || null`
- HQ: `attributes.headquarters || attributes.hq_location`, parsed via `parseHeadquarters()`

**Signal types produced:**
- **M&A Activity** — acquires, merges_with, sells_assets_to, receives_financing. Includes `deal` object with `type`, `seller`, `amount`.
- **Rebrand** — rebrands_to. Includes `rebrand` object with `new_name`, `summary`, `found_at`, `confidence`. Always marked HIGH priority.

**Date filtering:** Applied client-side on `found_at` field (90-day cutoff)

**Expected Daily Volume:** 5-30 M&A signals + 0-5 Rebrand signals

**Sample M&A Signal Object:**
```javascript
{
  type: "M&A Activity",
  source: "PredictLeads",
  source_url: sourceUrlFromIncluded,
  company: {
    name: company1.attributes.company_name,
    revenue: company1.attributes.annual_revenue || null,
    funding_stage: company1.attributes.funding_stage || null,
    headquarters: parseHeadquarters(company1.attributes.headquarters),
    industry: company1.attributes.industry || null,
    website: `https://${company1.attributes.domain}` || null,
    ...
  },
  deal: {
    type: "acquires",           // acquires | merges_with | sells_assets_to | receives_financing
    seller: company2.attributes.company_name || null,
    amount: event.attributes.amount || null
  },
  detected_date: "YYYY-MM-DD",
  raw_data: { /* full event object */ }
}
```

**Sample Rebrand Signal Object:**
```javascript
{
  type: "Rebrand",
  source: "PredictLeads",
  source_url: sourceUrlFromIncluded,
  company: { /* same structure as M&A */ },
  rebrand: {
    new_name: company2.attributes.company_name || null,
    summary: event.attributes.summary || null,
    found_at: event.attributes.found_at || null,
    confidence: event.attributes.confidence || null
  },
  detected_date: "YYYY-MM-DD",
  raw_data: { /* full event object */ }
}
```

---

### Input Source 5: NewsAPI (M&A, Funding, and Job Change Press Release Source)

**Purpose:** The reliable source for M&A deals, funding rounds, and senior marketing/executive appointment press releases. Searches full article text across thousands of sources. Uses legal boilerplate language queries against a wire service domain whitelist to eliminate noise.

**Endpoint:** `GET https://newsapi.org/v2/everything`

**Authentication:** `apiKey` query parameter

**Six queries run per daily cycle:**

**Query 1 — M&A Deals (uses `sortBy: relevancy` + domain whitelist):**
```
q: '("definitive agreement to acquire" OR "to be acquired by" OR "completes acquisition of" OR "agreed to acquire" OR "merger agreement with") -"net income" -"per diluted share" -"financial results" -"first quarter" -"form 10-Q" -"market size" -"market dynamics" -"market research" -"shareholder news"'
domains: 'prnewswire.com,businesswire.com,globenewswire.com,reuters.com,bloomberg.com'
```
Legal boilerplate phrases only appear in actual M&A press releases — never in earnings reports.

**Query 2 — Series B/C/D Funding:**
```
q: '"Series B" raises million OR "Series C" raises million OR "Series D" raises million'
```

**Query 3 — Series A Funding:**
```
q: '"Series A" raises million'
```

**Query 4 — Job Change: C-Suite Press Releases (domain: wire services only):**
```
q: '("appointed" OR "named" OR "joins as" OR "hired as") AND ("Chief Marketing Officer" OR "CMO" OR "Chief Brand Officer" OR "CBO" OR "Chief Executive Officer" OR "CEO" OR "Chief Operating Officer" OR "COO" OR "President")'
domains: 'prnewswire.com,businesswire.com,globenewswire.com'
```

**Query 5 — Job Change: VP/SVP Press Releases (domain: wire services only):**
```
q: '("appointed" OR "named" OR "joins as" OR "hired as") AND ("VP Marketing" OR "VP of Marketing" OR "VP Brand" OR "Vice President Marketing" OR "Vice President of Marketing" OR "Vice President Brand" OR "SVP Marketing" OR "SVP Brand" OR "Senior Vice President Marketing" OR "Senior Vice President Brand" OR "Senior Vice President of Marketing" OR "Senior Vice President of Brand")'
domains: 'prnewswire.com,businesswire.com,globenewswire.com'
```

**Query 6 — Job Change: Director/Head Press Releases (domain: wire services only):**
```
q: '("appointed" OR "named" OR "joins as" OR "hired as") AND ("Head of Marketing" OR "Head of Brand" OR "Director of Marketing" OR "Marketing Director")'
domains: 'prnewswire.com,businesswire.com,globenewswire.com'
```

Queries 4–6 are restricted to press release wires — company-issued announcements with structured name + title data. Signal quality is high.

**Per-query params:** `language: 'en'`, `from: thirtyDaysAgo`, `pageSize: 10`

**Free plan:** 30 days max history, 100 requests/day.
**Paid plan:** Full 90-day history + commercial use.

**Post-processing per article:**
1. Block domains in `NEWSAPI_BLOCKED_DOMAINS` set (crypto, sports, entertainment, non-US news, syndication clones)
2. Deduplicate syndicated stories using normalized title chars 20–55 (fingerprints company name region, skips varying prefixes)
3. Domain extraction handles ccTLDs (.co.uk, .com.au)

**Expected Daily Volume:** 5-20 clean signals (M&A, funding, and job change press releases)

**Sample Signal Object:**
```javascript
{
  type: "News/Press",
  source: "NewsAPI",
  source_url: article.url,
  company: {
    name: null, // extracted by Claude during enrichment from article title/description
    revenue: null,
    funding_stage: null,
    headquarters: { city: null, state: null, country: "United States" },
    ...
  },
  article: {
    title: article.title,
    description: article.description,
    source: article.source?.name,
    category: query.label,  // "M&A" | "Series B/C/D" | "Series A" | "Job Change - C-Suite" | "Job Change - VP/SVP" | "Job Change - Director/Head"
    published_at: article.publishedAt
  },
  detected_date: "YYYY-MM-DD",
  raw_data: { /* full article object */ }
}
```

---

### Input Source 6: AudienceLab API (Website Visitor & Brand Strategy Intent)

**Purpose:** Ingest first-party high-intent digital signals: unmasked corporate website visitors (SuperPixel) and surging third-party research intent for brand strategy and repositioning topics (Brand Strategy Intent / BSI).

**Endpoints:**
- **SuperPixel (Website Visitor):** `GET /audiencelab/segments/pixel` (or via `AUDIENCELAB_PIXEL_URL`)
- **Intent (Brand Strategy Intent):** `GET /audiencelab/segments/leads` (or via `AUDIENCELAB_INTENT_URL`)

**Authentication:** `X-Api-Key: AUDIENCELAB_API_KEY` header

**Volume Caps & Throttling:**
- SuperPixel: Capped at **300 leads** per pipeline execution
- Intent / BSI: Capped at **200 leads** per pipeline execution
- Caps prevent downstream enrichment credit exhaustion and keep attention on highest-confidence accounts.

**Cursor-Based Pagination & Crash-Resilient Commit:**
- Pagination uses an ISO timestamp cursor persisted in `/data/audiencelab_cursor.json` (on `RAILWAY_VOLUME_MOUNT_PATH`) or `.tmp/audiencelab_cursor.json`.
- **Critical Transaction Guarantee:** The cursor is saved and committed to persistent storage **ONLY AFTER** Workflow 4 confirms successful batch insertion into Airtable.
- If the pipeline encounters network errors, process timeouts, or enrichment exceptions prior to Airtable write, the cursor remains uncommitted. This ensures zero lost signals upon the next scheduled run.

**Signal Types Produced:**
1. **Website Visitor:** Triggered when an executive from a qualified account visits Starfish web assets.
2. **Brand Strategy Intent (BSI):** Triggered when a qualified company exhibits intent surge across 40+ tracked brand strategy, naming, and repositioning keywords.

**Sample Signal Object:**
```javascript
{
  type: "Brand Strategy Intent", // or "Website Visitor"
  source: "AudienceLab",
  source_url: company.website,
  company: {
    name: lead.company_name,
    revenue: lead.company_revenue || null,
    funding_stage: lead.funding_stage || null,
    headquarters: { city: lead.city, state: lead.state, country: "United States" },
    industry: lead.industry,
    website: lead.domain,
    employee_count: lead.employee_count
  },
  person: {
    first_name: lead.first_name,
    last_name: lead.last_name,
    title: lead.title,
    email: lead.email,
    linkedin_url: lead.linkedin_url
  },
  intent: {
    topics: lead.intent_topics || [],
    score: lead.intent_score || null
  },
  detected_date: "YYYY-MM-DD",
  raw_data: { /* full AudienceLab payload */ }
}
```

---

## 2. Workflows

**What workflows exist:** 8 core workflows + HubSpot CRM integration engine. The pipeline runs automatically on Mon/Wed/Thu at 6:40 AM EST (`40 6 * * 1,3,4`), followed by the automated HubSpot push cron on Tue/Wed/Thu at 8:00 AM EST (`0 8 * * 2,3,4`). Total execution time: 10-25 minutes automated + up to 60 minutes for PDL Telegram verification (with auto-approve timeout).

---

### Workflow 1: `fetch_signals`

**Location:** `instructions/workflow_1_fetch_signals.md` + `execution/workflow_1_fetch_signals.js`

**Trigger:** Automatic cron job at 6:40 AM EST Mon/Wed/Thu (cron expression: `40 6 * * 1,3,4`, timezone: America/New_York) with 90-minute pipeline execution timeout guard (`PIPELINE_TIMEOUT_MS = 5400000`).

**Input:** None (system-initiated)

**Process:**

**Step 1.1: Initialize Daily Run**
```javascript
const today = new Date().toISOString().split('T')[0].replace(/-/g, ''); // Format: YYYYMMDD
const startTime = Date.now();
console.log(`[${new Date().toISOString()}] Starting daily signal fetch for ${today}`);
```

**Step 1.2: Fetch Apollo Data**
```javascript
// Apollo request body — 22 titles, 100 results, changed_job_recently flag
// Pre-dedup against Airtable before enrichment to skip already-saved people.
// Apollo date pre-filter: if start date > 1 year old, skip without calling PDL.

try {
  const apolloResponse = await apolloClient.searchPeople({
    person_titles: [
      "CMO", "Chief Marketing Officer", "Chief Brand Officer",
      "CEO", "Chief Executive Officer",
      "COO", "Chief Operating Officer",
      "President",
      "VP Marketing", "Vice President Marketing", "Vice President of Marketing",
      "VP Brand", "Vice President Brand",
      "SVP Brand", "SVP Marketing", "Senior Vice President Brand",
      "Senior Vice President of Brand", "Senior Vice President Marketing",
      "Head of Marketing", "Head of Brand",
      "Director of Marketing", "Marketing Director"
    ],
    organization_locations: ["United States"],
    organization_num_employees_ranges: ["501-1000", "1000-5000", "5000-10000", "10000+"],
    changed_job_recently: true,
    page: 1,
    per_page: 100
  });
  
  // Save raw response
  fs.writeFileSync(
    `.tmp/apollo_raw_${today}.json`,
    JSON.stringify(apolloResponse, null, 2)
  );
  
  // Parse into signal objects
  const apolloSignals = apolloResponse.people.map(person => ({
    type: "Job Change",
    source: "Apollo",
    source_url: person.linkedin_url,
    company: {
      name: person.organization.name,
      revenue: person.organization.annual_revenue || person.organization.estimated_annual_revenue || 0,
      funding_total: person.organization.total_funding,
      funding_stage: person.organization.latest_funding_stage,
      headquarters: {
        city: person.organization.city,
        state: person.organization.state,
        country: person.organization.country
      },
      industry: person.organization.industry,
      website: person.organization.website_url,
      employee_count: person.organization.estimated_num_employees,
      founded_year: person.organization.founded_year,
      stock_ticker: person.organization.publicly_traded_symbol
    },
    person: {
      first_name: person.first_name,
      last_name: person.last_name,
      title: person.title,
      linkedin_url: person.linkedin_url
    },
    detected_date: new Date().toISOString().split('T')[0],
    raw_data: person
  }));
  
  console.log(`[Apollo] Fetched ${apolloSignals.length} job changes`);
  
} catch (error) {
  console.error('[Apollo] API call failed:', error.message);
  // Log error but continue with other sources
  fs.appendFileSync(
    `.tmp/error_log_${today}.txt`,
    `[${new Date().toISOString()}] Apollo API failed: ${error.message}\n`
  );
  apolloSignals = []; // Empty array, continue with other sources
}
```

**Step 1.3: Fetch MediaStack Data**
```javascript
const mediaStackClient = require('./utils/api_clients').mediaStack;
const { extractCompanyName } = require('./utils/text_parsing');

try {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const dateParam = yesterday.toISOString().split('T')[0];
  
  const mediaStackResponse = await mediaStackClient.getNews({
    countries: 'us',
    keywords: 'rebrand,brand refresh,expansion,funding,Series A,Series B,Series C,merger,acquisition,new markets',
    date: dateParam,
    limit: 50,
    sort: 'published_desc'
  });
  
  // Save raw response
  fs.writeFileSync(
    `.tmp/mediastack_raw_${today}.json`,
    JSON.stringify(mediaStackResponse, null, 2)
  );
  
  // Parse into signal objects (with company name extraction)
  const mediaStackSignals = mediaStackResponse.data
    .map(article => {
      const companyName = extractCompanyName(article);
      
      if (!companyName) {
        return null; // Skip articles where we can't extract company name
      }
      
      return {
        type: "News/Press",
        source: "MediaStack",
        source_url: article.url,
        company: {
          name: companyName,
          revenue: null,
          funding_total: null,
          funding_stage: null,
          headquarters: {
            city: null,
            state: null,
            country: "United States"
          },
          industry: null,
          website: null,
          employee_count: null,
          founded_year: null,
          stock_ticker: null
        },
        article: {
          title: article.title,
          description: article.description,
          source: article.source,
          category: article.category,
          published_at: article.published_at
        },
        detected_date: new Date().toISOString().split('T')[0],
        raw_data: article
      };
    })
    .filter(signal => signal !== null); // Remove null entries
  
  console.log(`[MediaStack] Fetched ${mediaStackResponse.data.length} articles, extracted ${mediaStackSignals.length} with company names`);
  
} catch (error) {
  console.error('[MediaStack] API call failed:', error.message);
  fs.appendFileSync(
    `.tmp/error_log_${today}.txt`,
    `[${new Date().toISOString()}] MediaStack API failed: ${error.message}\n`
  );
  mediaStackSignals = [];
}
```

**Step 1.4: Fetch PDL Signals**
```javascript
// PDL is the primary job change source. SQL query pre-filters for marketing seniority
// (plus CEO/COO/President/CBO), $50M+ revenue, US-based, job changed in last 90 days.
// Size: 50 results per run.
// Pre-dedup against Airtable before Apollo enrichment — skip already-saved people.
// PDL's job_last_changed date is used directly — no additional date verification needed.
pdlSignals = await fetchPDLSignals();
```

**Step 1.5: Fetch PredictLeads Signals**
Query 5 categories (`acquires`, `merges_with`, `sells_assets_to`, `receives_financing`, `rebrands_to`) with pagination (up to 3 pages per category, 30 events per page = 450 max). Deduplicate by event ID across all queries. M&A events are typed as `"M&A Activity"`, rebrand events as `"Rebrand"`. Apply 90-day cutoff on `found_at`. Save raw to `.tmp/predictleads_raw_YYYYMMDD.json`.

**Step 1.6: Fetch NewsAPI Signals**
Run 6 queries: M&A deals (wire-service domain whitelisted), Series B/C/D funding, Series A funding, plus three job change press release queries split by seniority tier (C-suite, VP/SVP, Director/Head — all restricted to PRNewswire/BusinessWire/GlobeNewswire). Apply domain blocklist, deduplicate syndicated stories via title fingerprint. Save raw to `.tmp/newsapi_raw_YYYYMMDD.json`.

**Step 1.7: Combine All Signals**
```javascript
const allSignals = [
  ...apolloSignals,
  ...pdlSignals,
  ...mediaStackSignals,
  ...predictLeadsSignals,
  ...newsApiSignals
];

// Save combined raw signals
fs.writeFileSync(`.tmp/combined_raw_${today}.json`, JSON.stringify(allSignals, null, 2));

console.log(`[Combined] Total: ${allSignals.length} (Apollo: ${apolloSignals.length}, PDL: ${pdlSignals.length}, MediaStack: ${mediaStackSignals.length}, PredictLeads: ${predictLeadsSignals.length}, NewsAPI: ${newsApiSignals.length}, AudienceLab: ${audienceLabSignals.length})`);
```

**Execution Pipeline & Timeout Protection:**
- Orchestrator (`main.js`) sets a 90-minute timeout guard (`PIPELINE_TIMEOUT_MS = 5400000`). If a third-party source hangs, the process aborts gracefully and fires a critical Telegram alert.
- All 6 sources execute in parallel via `Promise.allSettled`.
- Full execution output (stdout/stderr) is streamed directly to `.tmp/run_log_YYYYMMDD_HHMMSS.txt`.
- Startup routine automatically cleans up `.tmp/` files older than 7 days.

**Output:** Array of 40-150 raw signal objects across 6 sources
**Output Location:** `.tmp/combined_raw_YYYYMMDD.json`
**Return Value:** `allSignals` array passed to Workflow 2
**Expected Execution Time:** 3-6 minutes

**Error Handling:**
- Each source wrapped in its own try/catch — one failure does NOT block others
- If all 6 sources fail: Send Telegram alert to Gideon, end run gracefully
- PredictLeads returning 0 M&A events is normal — not an error

---

### Workflow 2: `filter_signals`

**Location:** `instructions/workflow_2_filter_signals.md` + `execution/workflow_2_filter_signals.js`

**Trigger:** Immediately after Workflow 1 completes

**Input:** Array of raw signals from Workflow 1 (40-110 signals)

**Process:**

**Step 2.1: Apply Company Size Filter (includes Government + Nonprofit filters)**

The size filter function runs three checks in order:

1. **Government Entity Filter** — drops government/municipal entities (City of X, County of X, Department of X, etc.)
2. **Non-Profit/Charity Filter** — drops non-profits, charities, religious organizations (missionary, church, foundation, etc.)
3. **Revenue/Funding Rule** — company must have EITHER $50M+ annual revenue OR Series A/B/C/D/E funding stage.

**Rebrand bypass:** Signals with `type === 'Rebrand'` always pass the size filter.

**Source-level exceptions:** Apollo, MediaStack, NewsAPI, PredictLeads auto-pass when no financial data is present. PDL signals also auto-pass when Apollo enrichment returns no revenue data (PDL's SQL query already confirmed $50M+ inferred revenue).

**Expected Result:** 30-50 signals remaining

**Step 2.2: Apply Job Title Filter**

**Filter Rule:** For "Job Change" signals only. All other types pass automatically.

**PDL signals:** Get a keyword check (must contain `marketing`, `brand`, or matching C-suite acronym with word-boundary regex).

**Apollo signals:** person's title must match one of 28+ titles (case-insensitive substring matching), with a fallback combo rule for verbose titles containing both a seniority keyword and "marketing".

**Step 2.3: Apply Start Date Filter**

**Filter Rule:** Job Change signals must have `person.job_started_at` within the last 90 days. Signals with no date are dropped. Non-Job-Change signals pass automatically.

**Step 2.4: Apply Geography Filter**

**Filter Rule:** Company headquarters must be in United States (case-insensitive matching). Sources without country data auto-pass. Secondary checks drop foreign TLDs (.jp, .cn, .co.uk, etc.) and foreign currency indicators in signal text.

**Step 2.5: Apollo Geo-Verification**

**Filter Rule:** Non-Job-Change signals with no country data are verified via Apollo Organization Enrichment. Job Change signals skip (pre-confirmed US at API level).

**Step 2.6: News Job Change Check**

**Filter Rule:** News/Press articles about job changes are enriched via Apollo for revenue ($50M+ threshold) and location (US only) verification.

**Step 2.7: M&A Revenue Verification**

**Filter Rule:** For M&A Activity signals — `receives_financing` gets a free pass; `acquires/merges_with/sells_assets_to` require at least one party at $50M+ revenue.

**Step 2.7b: M&A Executive Lookup**

**Filter Rule:** If an M&A signal passes revenue checks, the system queries Apollo for the acquiring company to fetch up to 5 top C-Suite or marketing executives (`fetchMaCSuite`). This prevents Starfish from receiving generic M&A signals with no actionable contact.

**Step 2.8: Rebrand Priority Boost & Claude Enrichment**

All Rebrand signals are automatically set to `priority: 'HIGH'` prior to Claude enrichment.

Each signal is enriched by Claude with its type, company name, industry, revenue, employee count, and details. Claude returns a JSON object containing:
- `priority`: `HIGH`, `MEDIUM`, `LOW`
- `brief`: Concise strategic assessment explaining why the event presents a branding opportunity
- `contact_approach`: Tailored recommendation for reaching out to the executive
- `bespoke`: Boolean flag indicating whether the lead demands handcrafted executive outreach
- `bespoke_reason`: Detailed explanation if flagged bespoke

**Bespoke Evaluation Rule (Feature A5):** Claude evaluates whether a signal requires custom, handcrafted outreach by a senior Starfish partner rather than an automated sequence. Signals are flagged `bespoke = true` if:
1. The company is a widely recognized Fortune 100 or global household brand (Apple, Nike, Goldman Sachs, etc.).
2. The deal or funding round is $1 billion USD or more.
3. The contact is a C-Suite executive at a company with 50,000+ employees.
4. The situation is so specific that automated sequences would sound generic or tone-deaf.

**Step 2.10: Multi-Stage Signal Reclassification:**
Immediately following enrichment, `reclassifyNewsPressSignals()` scans `News/Press` signals:
- **A2 (Rebrand Reclassification):** Articles indicating brand repositioning, corporate name changes, or brand refresh are reclassified to `"Rebrand"`.
- **A3 (Funding Reclassification):** Articles announcing venture capital or private equity funding rounds are separated into the dedicated `"Funding"` signal type.
- **A4 (Job Change Reclassification):** Articles announcing new executive appointments with marketing titles are reclassified to `"Job Change"`.

**Step 2.10b: Claude M&A Classification (`classifyMaSignal`):**
For M&A signals, an additional Claude analysis pass parses raw announcement text to extract:
- `acquiring_company`: Name of the buyer/parent
- `acquired_company`: Name of the target entity
- `deal_size`: Transaction value if disclosed
- `deal_type`: Merger, acquisition, asset purchase, or financing

**Supported Signal Types (7 total):**
`Job Change`, `M&A Activity`, `Brand Strategy Intent`, `Website Visitor`, `News/Press`, `Rebrand`, `Funding`.

Rate limit protection: 500ms delay between API calls.

**Expected Result:** 10-35 signals with enrichment data

**Step 2.11: Save Filtered Signals**

Save enriched signals to `.tmp/filtered_signals_YYYYMMDD.json`.

**Output:** Array of 10-40 filtered and enriched signals
**Output Location:** `.tmp/filtered_signals_YYYYMMDD.json`
**Return Value:** `enrichedSignals` array passed to Workflow 3
**Expected Execution Time:** 2-4 minutes

**Error Handling:**
- If Claude API fails for one signal: Assign default values, continue with next signal
- If Claude API fails completely: Assign defaults to ALL signals, continue to Workflow 3
- If Claude returns malformed JSON: Parse with error handling, assign defaults if parsing fails
- If Claude rate limit hit: Wait 60 seconds, retry once, then assign defaults

---

### Workflow 3: `deduplicate`

**Location:** `instructions/workflow_3_deduplicate.md` + `execution/workflow_3_deduplicate.js`

**Trigger:** Immediately after Workflow 2 completes

**Input:** Array of filtered signals from Workflow 2 (10-40 signals)

**Process:**

**Step 3.0: Filter Garbage Names**

Before any deduplication, filter out signals where `company.name` matches known garbage patterns -- headlines or non-company strings extracted from news feeds (e.g. "HODL", "Debunking", "CEO Just", "Wheel of Fortune"). Uses `GARBAGE_PATTERNS` regex list via `isGarbageName()`. Any match is discarded and logged.

**Step 3.1: Merge Duplicates Within the Incoming Batch**

Before checking Airtable, merge signals that refer to the same company and signal type within the current batch. Groups by `${normalizeCompanyName(signal.company.name)}::${signal.type}`:
- Keep one base record (`group[0]`)
- Combine signal details: `"⚡ SIGNAL SEEN Nx — Multiple sources confirm..."`
- Combine all `source_url` values via `[...new Set(urls)]` joined with ` | `
- If seen 2+ times, boost priority: LOW → MEDIUM, MEDIUM → HIGH
- Supports all 7 signal types (Job Change, M&A Activity, Brand Strategy Intent, Website Visitor, News/Press, Rebrand, Funding)

**Step 3.2: Query Airtable for Recent Signals (with retry)**

Query the Airtable `Signals` table for records from the **last 90 days** using `IS_AFTER({Date Detected}, '<91 days ago>')`. Only `Company Name` field is requested. No `maxRecords` cap — the SDK paginates automatically through all results. Companies seen in the last 90 days are dropped; companies last seen more than 90 days ago are eligible to re-appear.

> **Important:** Airtable's `IS_AFTER` is **exclusive** (strictly greater than). Passing exactly 90 days ago would exclude records from that boundary date. The code uses `getDateDaysAgo(91)` so the 90-day boundary is included.

Dedup cap alerts: Telegram warning at 4,500 records, critical alert at 5,000 records.

Includes retry logic: 2 attempts with 2-second delay. If both fail, dedup is skipped for this run (all signals pass through) and a warning is logged.

**Step 3.3: Normalize Company Names into a Set**

Apply `normalizeCompanyName()` to all recent names and store in a `Set` for O(1) lookups. Normalization: lowercase, trim, remove all non-alphanumeric characters.

**Step 3.4: Check Each Merged Signal Against Airtable History & Domain Registry**

For each signal:
1. Normalize its `company.name`
2. Check if normalized name exists in the Set of recent Airtable companies → if found, move to `duplicatesFound`
3. Check within-batch domain deduplication via `acceptedDomains` Set (based on root domain extracted from `company.website` or email domain). If another signal from the same root domain was already accepted in this batch, drop or consolidate to prevent multi-subsidiary noise.
4. If not found in Airtable and domain is fresh → move to `deduplicatedSignals`

**Step 3.4b: Cross-Type Bespoke Suppression (`bespoke_cross_type_suppressed`)**

If any company has a signal marked `bespoke === true` in the current run, any standard automated signals for that same company are tagged `bespoke_cross_type_suppressed = true`. This prevents automated email sequences or standard outreach from conflicting with the bespoke executive outreach plan crafted for that account.

**Step 3.5: Save Results**

Write `deduplicatedSignals` to `.tmp/final_signals_YYYYMMDD.json`.
Write `duplicatesFound` to `.tmp/duplicates_removed_YYYYMMDD.json` (audit trail).

**Output:** Array of 3-15 deduplicated signals

**Output Location:** `.tmp/final_signals_YYYYMMDD.json`

**Return Value:** `deduplicatedSignals` array passed to Workflows 4, 5, and 6

**Expected Execution Time:** 1-2 minutes

**Error Handling:**
- If Airtable query fails: Assume no recent signals, skip deduplication (risky but allows system to continue)
- If normalization fails for a company name: Skip that comparison, continue with others
- If ALL signals are duplicates: Proceed to Workflow 3b with empty array (email will say "No new signals today")

---

### Workflow 3b: `verify_pdl`

**Location:** `instructions/workflow_3b_verify_pdl.md` + `execution/workflow_3b_verify_pdl.js`

**Trigger:** Immediately after Workflow 3 completes

**Input:** `deduplicatedSignals` array from Workflow 3

**Output:** Verified signals array — approved PDL signals + all non-PDL signals

**Purpose:** PDL Job Change signals need manual LinkedIn verification before going to Airtable. Non-PDL signals (News/Press, M&A) pass through automatically.

**Process:**

**Step 3b.0: Split Signals**
- `pdlSignals` — signals where `source === 'PDL'` AND `type === 'Job Change'`
- `otherSignals` — everything else

If `pdlSignals` is empty, return `deduplicatedSignals` unchanged.
If `TELEGRAM_BOT_TOKEN` or `TELEGRAM_CHAT_ID` is not set, auto-approve all PDL signals.

**Step 3b.1: Generate Batch ID**
`const batchId = Date.now().toString(36)` — embedded in every button's `callback_data` to prevent old buttons from hijacking a new poll session.

**Step 3b.2: Send Intro Message**
Send a summary to Telegram: number of PDL signals pending review, number of News/Press signals proceeding automatically, instructions to verify within 90 days, 1-hour auto-approve notice.

**Step 3b.3: Send Each PDL Signal**
For each PDL signal, send a Telegram message with person name, company, title, start date, revenue, employee count, and a clickable LinkedIn profile link. Inline keyboard has two buttons:
- `✅ Approve` → `callback_data: approve:{batchId}:{index}`
- `❌ Drop` → `callback_data: drop:{batchId}:{index}`

Wait 500ms between messages to avoid Telegram rate limits.

**Step 3b.4: Poll for Responses**
Long-poll `getUpdates` (10s timeout, 100 updates per poll, tracked offset). For each `callback_query`:
1. Parse `callback_data` as `{action}:{batchId}:{index}`
2. Reject any click where embedded batchId does not match current run — prevents old button clicks from registering
3. Record `approved` or `dropped` for the matching index
4. Call `answerCallbackQuery` to clear the spinner
5. Call `editMessageReplyMarkup` to remove buttons from the message
6. Send confirmation message

Continue until all signals are responded to or 1-hour deadline is reached.

**Step 3b.5: Auto-Approve on Timeout**
Any signal not responded to within 1 hour is automatically approved. A Telegram message is sent showing how many were auto-approved.

**Step 3b.6: Send Summary & Return**
Send a final summary to Telegram (approved, dropped, auto-pass, total proceeding).
Return `[...approvedPDL, ...otherSignals]`.

**Error Handling:**
- Telegram not configured: all PDL signals auto-approved, pipeline continues
- No PDL signals in batch: return input unchanged, skip all Telegram calls
- Poll network error: log warning, retry next 2s cycle
- 1-hour timeout: auto-approve all unreviewed signals
- Button from previous run: batchId mismatch — silently ignored

---

### Workflow 4: `save_to_airtable`

**Location:** `instructions/workflow_4_save_to_airtable.md` + `execution/workflow_4_save_to_airtable.js`

**Trigger:** Immediately after Workflow 3b completes

**Input:** Array of deduplicated signals from Workflow 3 (3-15 signals)

**Process:**

**Step 4.0: Apollo Company Enrichment + KNOWN_DOMAINS**

Before email enrichment, fill missing revenue, industry, and website data via Apollo Organization Enrichment. Uses a per-run `apolloCache` (`new Map()`) to avoid duplicate API calls for the same company.

**KNOWN_DOMAINS lookup** (imported from `utils/known_domains.js`): Before calling Apollo, check if the company has a known domain from a ~70-entry lookup table (case-insensitive). If found, set `signal.company.website` instantly with no API call. Examples: `"Nike" → "nike.com"`, `"Apple" → "apple.com"`.

**Apollo cache key:** extracted domain (from website) or company name. On cache hit, reuse stored enrichment data. On cache miss, call `POST /organizations/enrich` and store result. 400ms delay between calls.

**Workflow 4 Quality Upgrades & Universal Broadcast Search:**
- **Universal Broadcast Search (`findBroadcastContacts`):** Expanded from BSI to execute across **ALL signal types** (Job Change, M&A Activity, Rebrand, News/Press, Website Visitor, Brand Strategy Intent). Fetches up to 4 senior marketing and executive leaders per company. For M&A signals, broadcast search executes on **both** the acquiring and acquired organizations.
- **Staggered Send Day Assignment (`getSendDay`):** Contacts are assigned an outreach schedule according to their seniority and role:
  - **Day 1:** CMO / VP Marketing / VP Brand
  - **Day 2:** CEO / President
  - **Day 3:** COO
  - **Day 4:** Director of Marketing / Brand Director / Head of Marketing
  - **Day 5:** Head of Communications / PR Director
  - Stored in Airtable `Send Day`, pushed to HubSpot `send_day`, and badged in email digests.
- **Domain Validation Enforcement (A8):** `_isEmailDomainValid()` handles country-code TLD edge cases (rejects `@sunlife.com.ph` against `sunlife.com`) and is enforced at every contact save point.
- **Extended Title Rejection & MLM Check (A9):** `REJECTED_TITLE_WORDS` expanded with 40+ non-target roles (Branch Manager, Product Manager, Copy Director). Added `isEmploymentStatusRejected()` (rejects "Seeking New Opportunity", "Open to Work") and `isMLMDistributor()` (rejects inflated direct-sales ranks).
- **Name Completeness Check (A11):** `isNameComplete()` rejects contacts with single-character initials (e.g. "Adeline H") or placeholders ("Unknown", "N/A").
- **Corporate Employee Check:** `isCorporateEmployee()` rejects non-corporate profiles and independent contractors.
- **Multi-Stage Email Verification:** `verifyEmail()` cascade (Hunter verify, SMTP/DNS syntax, MX checks).
- **Claude Multi-Touch Pre-generation:** Attaches or generates 10 Claude email touches (`email_1_subject` ... `email_10_body`) directly during Airtable insertion or backlog enrichment.

**Cascade order for contact discovery (stops at first valid result):**
1. **Universal Broadcast Search** (`findBroadcastContacts`) — queries Apollo for up to 4 senior leaders per company.
2. **Apollo people/match** (Job Change only) — uses person's LinkedIn URL. Rejects if email domain doesn't match company's known domain.
3. **Puppeteer domain discovery** — if no website exists, Google search with title/h1 verification.
4. **Hunter email-finder** (Job Change only) — first name + last name + domain lookup (score >= 70).
5. **Apollo exec search + Hunter person-finder** — targeted lookup for marketing/brand executive.
6. **Hunter domain-search** — finds best marketing/exec email at domain.
7. **Hunter pattern + verify** — applies domain email pattern to contact name and verifies via Hunter.
8. **Puppeteer web scraping** — Google search + company website scrape with strict domain validation.

**Step 4.2: Format Signals for Airtable**

**Airtable Schema Support (7 Signal Types):**
`"Job Change"`, `"News/Press"`, `"M&A Activity"`, `"Rebrand"`, `"Website Visitor"`, `"Brand Strategy Intent"`, `"Funding"`.

`formatSignalDetails()` handles all signal types including Rebrand and M&A deals. If the signal was merged in Workflow 3 (starts with `"⚡ SIGNAL SEEN"`), the pre-built details are preserved. Truncated to 2000 chars.

`formatContactInfo()` includes structured contact details (Name, Title, Email, LinkedIn) and is parsed server-side by `parseContactInfo()`.

**Step 4.3: Batch Insert to Airtable**

**Batch Configuration:**
- **Maximum records per batch:** 10
- **Wait time between batches:** 1000ms (1 second)
- **Batch failure fallback:** If a batch insert fails, falls back to **individual record insertion** for that batch (so one bad record cannot kill 9 valid ones). 300ms delay between individual inserts.
- **Write timeout:** 30 seconds per operation.

Failed records saved to `.tmp/airtable_failures_YYYYMMDD.json` and Telegram alert sent.

**Step 4.4: Verify Insertion & Commit AudienceLab Cursor**

- Verification query: `IS_SAME({Date Detected}, '${todayStr}', 'day')` — counts records with today's date.
- **AudienceLab Cursor Commit:** Upon successful verification of Airtable save, commits the AudienceLab pagination cursor timestamp to persistent storage (`/data/audiencelab_cursor.json` or `RAILWAY_VOLUME_MOUNT_PATH`).

**Step 4.5: Log Results**

Logs total to insert, batch count, inserted count, failed count, verification count, and SUCCESS/PARTIAL FAILURE status to `.tmp/airtable_log_YYYYMMDD.txt`.

**Output:** Count of records successfully inserted (number)
**Return Value:** `totalInserted` count passed to Workflow 5 and 6 for reporting
**Expected Execution Time:** 1-3 minutes (depends on batch count)

**Error Handling:**
- If batch insert fails: Fall back to individual record insertion for that batch (one bad record cannot kill 9 valid ones)
- If individual record fails: Save to failures file, send Telegram alert
- If ALL batches fail: Send Telegram alert to Gideon, continue to Workflow 4b/5 (email still sends)
- If verification fails: Log warning but continue (don't block email)
- If Airtable API is completely down: Save all records to `.tmp/airtable_failures_YYYYMMDD.json`, send Telegram alert, continue to Workflow 4b/5
- Apollo enrichment failure: Skip silently, not critical
- Email enrichment failure at any step: Try next step in cascade, or leave contact info empty

---

### Workflow 4b: `sync_sheets`

**Location:** `instructions/workflow_4b_sync_sheets.md` + `execution/workflow_4b_sync_sheets.js`

**Trigger:** Immediately after Workflow 4 completes

**Input:** Verified signals array from Workflow 4

**Purpose:** Sync today's Airtable records to Google Sheets. The Sheet is the client-facing view layer -- Airtable remains the source of truth. Failure here is non-critical and never blocks the email workflow.

**Process:**

**Step 4b.1: Check Prerequisites**
- If no signals to sync, skip
- If `SKIP_SHEETS_SYNC=true`, skip
- If Google Sheets env vars not configured (`GOOGLE_SHEET_ID`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`), skip with warning

**Step 4b.2: Fetch Records (two paths)**
- **Standard path** (single base): Query Airtable with `IS_SAME({Date Detected}, '${todayStr}', 'day')`, sorted by `Created At` ascending. Uses Eastern time to match cron timezone.
- **AudienceLab separate base path** (when `AUDIENCELAB_AIRTABLE_BASE_ID` env var is set): Skip the Airtable query. Instead, map in-memory `verifiedSignals` directly to rows via `signalToRow()`. This is the only way to include AudienceLab records that live in a separate Airtable base.

**Step 4b.3: Append to Google Sheet**
Uses `sheets.spreadsheets.values.append()` with range `Signals!A5` (OAuth2 auth with refresh token). The append API automatically finds the true last row of data — immune to gaps in column A. Data starts at row 5 (below client's dashboard header). Sheet name: `Signals`. 15 columns matching Airtable schema.

> **Bug fix (2026-06-15):** Replaced manual column-A row counting + `values.update()` with `values.append()`. The old approach silently overwrote existing data when any row had a blank company name.

**Output:** Count of rows appended (number)

**Expected Execution Time:** 5-15 seconds

**Error Handling:**
- Google Sheets API failure: log error, continue to Workflow 5 (non-blocking)
- Missing env vars: skip silently
- Zero Airtable records for today: skip

---

### Workflow 5: `send_email`

**Location:** `instructions/workflow_5_send_email.md` + `execution/workflow_5_send_email.js`

**Trigger:** Immediately after Workflow 4 completes

**Input:** Array of deduplicated signals from Workflow 3 (3-15 signals)

**Process:**

**Step 5.1: Group Signals by Priority**

```javascript
const highPriority = deduplicatedSignals.filter(s => s.priority === 'HIGH');
const mediumPriority = deduplicatedSignals.filter(s => s.priority === 'MEDIUM');
const lowPriority = deduplicatedSignals.filter(s => s.priority === 'LOW');

console.log(`[Email] Signal breakdown - HIGH: ${highPriority.length}, MEDIUM: ${mediumPriority.length}, LOW: ${lowPriority.length}`);
```

**Step 5.2: Load and Populate Email Template**

**Template Location:** `templates/email_template.html`

**Template Variables (16 total):**
1. `{{DATE}}` - Current date formatted as "Monday, May 12, 2026"
2. `{{TOTAL_COUNT}}` - Total number of signals
3. `{{HIGH_COUNT}}` - Number of HIGH priority signals
4. `{{MEDIUM_COUNT}}` - Number of MEDIUM priority signals
5. `{{LOW_COUNT}}` - Number of LOW priority signals
6. `{{AIRTABLE_LINK}}` - Direct link to Airtable base
7. `{{#if HIGH_SIGNALS}}...{{/if}}` - Conditional block for HIGH priority section
8. `{{#each HIGH_SIGNALS}}...{{/each}}` - Loop for HIGH priority signals
9. `{{#if MEDIUM_SIGNALS}}...{{/if}}` - Conditional block for MEDIUM priority section
10. `{{#each MEDIUM_SIGNALS}}...{{/each}}` - Loop for MEDIUM priority signals
11. `{{#if LOW_SIGNALS}}...{{/if}}` - Conditional block for LOW priority section
12. `{{#each LOW_SIGNALS}}...{{/each}}` - Loop for LOW priority signals

**Signal-specific variables within loops:**
- `{{company_name}}` - signal.company.name
- `{{signal_type}}` - signal.type
- `{{signal_details}}` - signal.Signal Details (already formatted in Workflow 4)
- `{{brief}}` - signal.brief
- `{{contact_info}}` - signal.Contact Info (already formatted in Workflow 4)
- `{{industry}}` - signal.company.industry || "Unknown"
- `{{source_url}}` - signal.source_url || "#"

**Email Template (Complete HTML):**

(This is saved in `templates/email_template.html`)

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Starfish Signals - {{DATE}}</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { 
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif;
      line-height: 1.6;
      color: #333333;
      background-color: #f5f5f5;
    }
    .email-wrapper { 
      max-width: 600px; 
      margin: 0 auto; 
      background-color: #ffffff; 
    }
    .header { 
      background-color: #2C3E50; 
      color: #ffffff; 
      padding: 30px 20px; 
      text-align: center; 
    }
    .header h1 { 
      font-size: 28px; 
      font-weight: 600; 
      margin-bottom: 8px; 
    }
    .header p { 
      font-size: 14px; 
      opacity: 0.9; 
    }
    .summary { 
      background-color: #ECF0F1; 
      padding: 20px; 
      margin: 0; 
    }
    .summary h2 { 
      font-size: 18px; 
      font-weight: 600; 
      margin-bottom: 15px; 
      color: #2C3E50; 
    }
    .stats-grid { 
      display: flex; 
      justify-content: space-between; 
      gap: 10px; 
    }
    .stat-box { 
      flex: 1; 
      background-color: #ffffff; 
      border-radius: 8px; 
      padding: 15px 10px; 
      text-align: center; 
    }
    .stat-number { 
      font-size: 32px; 
      font-weight: 700; 
      line-height: 1; 
      margin-bottom: 5px; 
    }
    .stat-number.total { color: #3498DB; }
    .stat-number.high { color: #E74C3C; }
    .stat-number.medium { color: #F39C12; }
    .stat-number.low { color: #95A5A6; }
    .stat-label { 
      font-size: 11px; 
      color: #7F8C8D; 
      text-transform: uppercase; 
      font-weight: 600; 
      letter-spacing: 0.5px; 
    }
    .content { 
      padding: 20px; 
    }
    .priority-section { 
      margin-bottom: 30px; 
    }
    .priority-section h3 { 
      font-size: 16px; 
      font-weight: 600; 
      margin-bottom: 15px; 
      padding-bottom: 8px; 
      border-bottom: 2px solid; 
    }
    .priority-section.high h3 { color: #E74C3C; border-bottom-color: #E74C3C; }
    .priority-section.medium h3 { color: #F39C12; border-bottom-color: #F39C12; }
    .priority-section.low h3 { color: #95A5A6; border-bottom-color: #95A5A6; }
    .signal-card { 
      background-color: #ffffff; 
      border-left: 4px solid; 
      padding: 18px; 
      margin-bottom: 15px; 
      box-shadow: 0 1px 3px rgba(0,0,0,0.1); 
    }
    .signal-card.high { border-left-color: #E74C3C; }
    .signal-card.medium { border-left-color: #F39C12; }
    .signal-card.low { border-left-color: #95A5A6; }
    .signal-header { 
      display: flex; 
      justify-content: space-between; 
      align-items: flex-start; 
      margin-bottom: 12px; 
    }
    .company-name { 
      font-size: 18px; 
      font-weight: 700; 
      color: #2C3E50; 
      line-height: 1.3; 
      flex: 1; 
    }
    .priority-badge { 
      display: inline-block; 
      padding: 4px 10px; 
      border-radius: 12px; 
      font-size: 11px; 
      font-weight: 700; 
      text-transform: uppercase; 
      letter-spacing: 0.5px; 
      margin-left: 10px; 
    }
    .priority-badge.high { background-color: #E74C3C; color: #ffffff; }
    .priority-badge.medium { background-color: #F39C12; color: #ffffff; }
    .priority-badge.low { background-color: #95A5A6; color: #ffffff; }
    .signal-type { 
      font-size: 12px; 
      color: #7F8C8D; 
      text-transform: uppercase; 
      font-weight: 600; 
      letter-spacing: 0.5px; 
      margin-bottom: 10px; 
    }
    .signal-details { 
      font-size: 14px; 
      color: #555555; 
      margin-bottom: 12px; 
      line-height: 1.5; 
    }
    .signal-brief { 
      font-size: 14px; 
      color: #34495E; 
      font-style: italic; 
      margin-bottom: 12px; 
      padding-left: 12px; 
      border-left: 3px solid #BDC3C7; 
    }
    .signal-brief:before { 
      content: '💡 '; 
    }
    .signal-meta { 
      font-size: 13px; 
      color: #7F8C8D; 
      line-height: 1.6; 
    }
    .signal-meta strong { 
      color: #555555; 
      font-weight: 600; 
    }
    .signal-meta a { 
      color: #3498DB; 
      text-decoration: none; 
    }
    .signal-meta a:hover { 
      text-decoration: underline; 
    }
    .footer { 
      background-color: #F8F9FA; 
      padding: 30px 20px; 
      text-align: center; 
      border-top: 1px solid #E9ECEF; 
    }
    .cta-button { 
      display: inline-block; 
      background-color: #3498DB; 
      color: #ffffff; 
      text-decoration: none; 
      padding: 14px 28px; 
      border-radius: 6px; 
      font-weight: 600; 
      font-size: 15px; 
      margin-bottom: 20px; 
      transition: background-color 0.2s; 
    }
    .cta-button:hover { 
      background-color: #2980B9; 
    }
    .footer-text { 
      font-size: 12px; 
      color: #7F8C8D; 
      line-height: 1.8; 
    }
  </style>
</head>
<body>
  <div class="email-wrapper">
    <!-- Header -->
    <div class="header">
      <h1>🎯 Starfish Signals</h1>
      <p>{{DATE}}</p>
    </div>
    
    <!-- Summary Stats -->
    <div class="summary">
      <h2>Daily Summary</h2>
      <div class="stats-grid">
        <div class="stat-box">
          <div class="stat-number total">{{TOTAL_COUNT}}</div>
          <div class="stat-label">Total Signals</div>
        </div>
        <div class="stat-box">
          <div class="stat-number high">{{HIGH_COUNT}}</div>
          <div class="stat-label">High Priority</div>
        </div>
        <div class="stat-box">
          <div class="stat-number medium">{{MEDIUM_COUNT}}</div>
          <div class="stat-label">Medium Priority</div>
        </div>
        <div class="stat-box">
          <div class="stat-number low">{{LOW_COUNT}}</div>
          <div class="stat-label">Low Priority</div>
        </div>
      </div>
    </div>
    
    <!-- Content -->
    <div class="content">
      <!-- HIGH Priority Signals -->
      {{#if HIGH_SIGNALS}}
      <div class="priority-section high">
        <h3>🔴 High Priority Signals</h3>
        {{#each HIGH_SIGNALS}}
        <div class="signal-card high">
          <div class="signal-header">
            <div class="company-name">{{company_name}}</div>
            <span class="priority-badge high">HIGH</span>
          </div>
          <div class="signal-type">{{signal_type}}</div>
          <div class="signal-details">{{signal_details}}</div>
          <div class="signal-brief">{{brief}}</div>
          <div class="signal-meta">
            <strong>Contact:</strong> {{contact_info}}<br>
            <strong>Industry:</strong> {{industry}}<br>
            <strong>Source:</strong> <a href="{{source_url}}">View Details</a>
          </div>
        </div>
        {{/each}}
      </div>
      {{/if}}
      
      <!-- MEDIUM Priority Signals -->
      {{#if MEDIUM_SIGNALS}}
      <div class="priority-section medium">
        <h3>🟡 Medium Priority Signals</h3>
        {{#each MEDIUM_SIGNALS}}
        <div class="signal-card medium">
          <div class="signal-header">
            <div class="company-name">{{company_name}}</div>
            <span class="priority-badge medium">MEDIUM</span>
          </div>
          <div class="signal-type">{{signal_type}}</div>
          <div class="signal-details">{{signal_details}}</div>
          <div class="signal-brief">{{brief}}</div>
          <div class="signal-meta">
            <strong>Contact:</strong> {{contact_info}}<br>
            <strong>Industry:</strong> {{industry}}<br>
            <strong>Source:</strong> <a href="{{source_url}}">View Details</a>
          </div>
        </div>
        {{/each}}
      </div>
      {{/if}}
      
      <!-- LOW Priority Signals -->
      {{#if LOW_SIGNALS}}
      <div class="priority-section low">
        <h3>⚪ Low Priority Signals</h3>
        {{#each LOW_SIGNALS}}
        <div class="signal-card low">
          <div class="signal-header">
            <div class="company-name">{{company_name}}</div>
            <span class="priority-badge low">LOW</span>
          </div>
          <div class="signal-type">{{signal_type}}</div>
          <div class="signal-details">{{signal_details}}</div>
          <div class="signal-brief">{{brief}}</div>
          <div class="signal-meta">
            <strong>Contact:</strong> {{contact_info}}<br>
            <strong>Industry:</strong> {{industry}}<br>
            <strong>Source:</strong> <a href="{{source_url}}">View Details</a>
          </div>
        </div>
        {{/each}}
      </div>
      {{/if}}
    </div>
    
    <!-- Footer -->
    <div class="footer">
      <a href="{{AIRTABLE_LINK}}" class="cta-button">View All Signals in Airtable</a>
      <div class="footer-text">
        This is an automated daily digest from Starfish Signal Monitor<br>
        Questions? Contact Gideon at awotuyitobiloba@gmail.com
      </div>
    </div>
  </div>
</body>
</html>
```

**Template Population Implementation:**

```javascript
const fs = require('fs');
const Handlebars = require('handlebars');

// Register Handlebars helpers
Handlebars.registerHelper('if', function(conditional, options) {
  if (conditional && conditional.length > 0) {
    return options.fn(this);
  }
  return options.inverse(this);
});

// Load template
const templateSource = fs.readFileSync('templates/email_template.html', 'utf8');
const template = Handlebars.compile(templateSource);

// Format date
const dateFormatted = new Date().toLocaleDateString('en-US', { 
  weekday: 'long', 
  year: 'numeric', 
  month: 'long', 
  day: 'numeric' 
});

// Build Airtable link
const airtableLink = `https://airtable.com/${process.env.AIRTABLE_BASE_ID}/${process.env.AIRTABLE_TABLE_NAME}`;

// Prepare template data
const templateData = {
  DATE: dateFormatted,
  TOTAL_COUNT: deduplicatedSignals.length,
  HIGH_COUNT: highPriority.length,
  MEDIUM_COUNT: mediumPriority.length,
  LOW_COUNT: lowPriority.length,
  AIRTABLE_LINK: airtableLink,
  HIGH_SIGNALS: highPriority.map(s => ({
    company_name: s.company.name,
    signal_type: s.type,
    signal_details: formatSignalDetails(s),
    brief: s.brief,
    contact_info: formatContactInfo(s),
    industry: s.company.industry || 'Unknown',
    source_url: s.source_url || '#'
  })),
  MEDIUM_SIGNALS: mediumPriority.map(s => ({
    company_name: s.company.name,
    signal_type: s.type,
    signal_details: formatSignalDetails(s),
    brief: s.brief,
    contact_info: formatContactInfo(s),
    industry: s.company.industry || 'Unknown',
    source_url: s.source_url || '#'
  })),
  LOW_SIGNALS: lowPriority.map(s => ({
    company_name: s.company.name,
    signal_type: s.type,
    signal_details: formatSignalDetails(s),
    brief: s.brief,
    contact_info: formatContactInfo(s),
    industry: s.company.industry || 'Unknown',
    source_url: s.source_url || '#'
  }))
};

// Generate HTML
const emailHTML = template(templateData);

console.log('[Email] Template populated successfully');
```

**Step 5.3: Determine Recipients**

```javascript
const nodeEnv = process.env.NODE_ENV || 'testing';

let recipients;
if (nodeEnv === 'production') {
  recipients = process.env.EMAIL_TO_PRODUCTION.split(',').map(email => email.trim());
} else {
  recipients = [process.env.EMAIL_TO_TESTING];
}

console.log(`[Email] Recipients (${nodeEnv} mode): ${recipients.join(', ')}`);
```

**Step 5.4: Send via SMTP**

**SMTP Configuration:**
- **Host:** smtp.gmail.com
- **Port:** 587
- **Security:** TLS (secure: false for port 587)
- **Auth:** Username + app-specific password

**Implementation:**
```javascript
const nodemailer = require('nodemailer');

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: parseInt(process.env.SMTP_PORT),
  secure: process.env.SMTP_SECURE === 'true',
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS
  }
});

const mailOptions = {
  from: process.env.EMAIL_FROM,
  to: recipients,
  subject: `Starfish Signals - ${dateFormatted} - ${deduplicatedSignals.length} New Opportunities`,
  html: emailHTML
};

try {
  const info = await transporter.sendMail(mailOptions);
  
  console.log(`[Email] ✓ Sent successfully`);
  console.log(`[Email] Message ID: ${info.messageId}`);
  
  // Log success
  const logEntry = `
[${new Date().toISOString()}] Email Send Log
==========================================
Recipients: ${recipients.join(', ')}
Subject: ${mailOptions.subject}
Signals: ${deduplicatedSignals.length} (HIGH: ${highPriority.length}, MEDIUM: ${mediumPriority.length}, LOW: ${lowPriority.length})
Status: SUCCESS
Message ID: ${info.messageId}
==========================================
`;
  
  fs.appendFileSync(`.tmp/email_log_${today}.txt`, logEntry);
  
} catch (error) {
  console.error('[Email] ✗ Send failed:', error.message);
  
  // Save unsent email HTML for manual review
  fs.writeFileSync(
    `.tmp/unsent_email_${today}.html`,
    emailHTML
  );
  
  // Log failure
  const logEntry = `
[${new Date().toISOString()}] Email Send Log
==========================================
Recipients: ${recipients.join(', ')}
Subject: ${mailOptions.subject}
Status: FAILED
Error: ${error.message}
Unsent HTML saved to: .tmp/unsent_email_${today}.html
==========================================
`;
  
  fs.appendFileSync(`.tmp/email_log_${today}.txt`, logEntry);
  
  // Send Telegram alert to Gideon
  await sendTelegramError(`Email delivery failed: ${error.message}`);
}
```

**Output:** Email delivery status (boolean: true if successful, false if failed)

**Expected Execution Time:** 30-60 seconds

**Error Handling:**
- If SMTP connection fails: Save HTML to `.tmp/unsent_email_${today}.html`, send Telegram alert, continue to Workflow 6
- If email is too large (>10MB): Truncate signal details, try again, if still fails save HTML and alert
- If authentication fails: Log error, alert Gideon, skip email for this run

---

### Workflow 6: `telegram_monitoring`

**Location:** `instructions/workflow_6_telegram_monitoring.md` + `execution/workflow_6_telegram_monitoring.js`

**Trigger:** Immediately after Workflow 5 completes

**Input:** 
- Array of deduplicated signals from Workflow 3
- Status from Workflow 4 (Airtable insertion count)
- Status from Workflow 5 (email delivery success/failure)

**Process:**

**Step 6.1: Format Telegram Message**

**Message Template:**
```
🎯 Starfish Daily Run - {DATE}

📊 Signals Detected: {TOTAL_COUNT}
🔴 High Priority: {HIGH_COUNT}
🟡 Medium Priority: {MEDIUM_COUNT}
⚪ Low Priority: {LOW_COUNT}

Top 3 Signals:
1. {COMPANY_1} - {BRIEF_1}
2. {COMPANY_2} - {BRIEF_2}
3. {COMPANY_3} - {BRIEF_3}

✅ Email sent to: {RECIPIENTS}
💾 Saved {AIRTABLE_COUNT} records to Airtable

⏱️ Total execution time: {DURATION}s
```

**Implementation:**
```javascript
function formatTelegramMessage(signals, airtableCount, emailSuccess, duration) {
  const date = new Date().toLocaleDateString('en-US', { 
    weekday: 'long', 
    year: 'numeric', 
    month: 'long', 
    day: 'numeric' 
  });
  
  const high = signals.filter(s => s.priority === 'HIGH');
  const medium = signals.filter(s => s.priority === 'MEDIUM');
  const low = signals.filter(s => s.priority === 'LOW');
  
  let message = `🎯 Starfish Daily Run - ${date}\n\n`;
  message += `📊 Signals Detected: ${signals.length}\n`;
  message += `🔴 High Priority: ${high.length}\n`;
  message += `🟡 Medium Priority: ${medium.length}\n`;
  message += `⚪ Low Priority: ${low.length}\n\n`;
  
  // Top 3 signals
  if (signals.length > 0) {
    message += `Top ${Math.min(3, signals.length)} Signals:\n`;
    
    const top3 = signals.slice(0, 3);
    top3.forEach((signal, index) => {
      const brief = signal.brief.length > 80 
        ? signal.brief.substring(0, 77) + '...' 
        : signal.brief;
      message += `${index + 1}. ${signal.company.name} - ${brief}\n`;
    });
    message += '\n';
  } else {
    message += `No new signals detected today.\n\n`;
  }
  
  // Email status
  if (emailSuccess) {
    const nodeEnv = process.env.NODE_ENV || 'testing';
    const recipients = nodeEnv === 'production' 
      ? 'david@starfishco.com, zack.k@starfishco.com' 
      : 'awotuyitobiloba@gmail.com';
    message += `✅ Email sent to: ${recipients}\n`;
  } else {
    message += `⚠️ Email delivery failed (see logs)\n`;
  }
  
  // Airtable status
  if (airtableCount > 0) {
    message += `💾 Saved ${airtableCount} records to Airtable\n`;
  } else if (signals.length > 0) {
    message += `⚠️ Airtable save failed (see logs)\n`;
  }
  
  // Execution time
  message += `\n⏱️ Total execution time: ${duration.toFixed(1)}s`;
  
  return message;
}

const startTime = Date.now(); // This was set at the beginning of Workflow 1
const duration = (Date.now() - startTime) / 1000;

const telegramMessage = formatTelegramMessage(
  deduplicatedSignals,
  totalInserted,
  emailSuccess,
  duration
);

console.log('[Telegram] Message formatted');
```

**Step 6.2: Send to Telegram**

**Telegram Bot API:**
- **Endpoint:** `POST https://api.telegram.org/bot{BOT_TOKEN}/sendMessage`
- **Method:** POST
- **Headers:** Content-Type: application/json

**Payload:**
```json
{
  "chat_id": "YOUR_TELEGRAM_CHAT_ID",
  "text": "message from Step 6.1",
  "parse_mode": "HTML"
}
```

**Implementation:**
```javascript
const axios = require('axios');

const telegramUrl = `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`;

const payload = {
  chat_id: process.env.TELEGRAM_CHAT_ID,
  text: telegramMessage,
  parse_mode: 'HTML'
};

try {
  const response = await axios.post(telegramUrl, payload);
  
  if (response.data.ok) {
    console.log('[Telegram] ✓ Message sent successfully');
  } else {
    console.error('[Telegram] ✗ Message send failed:', response.data.description);
  }
  
} catch (error) {
  console.error('[Telegram] ✗ API call failed:', error.message);
  // Do NOT block the pipeline for Telegram failures
  // This is monitoring only, not critical
}
```

**Step 6.3: Silent Logging**

**IMPORTANT:** Do NOT log Telegram activity to project files. This monitoring is invisible to the client.

If Telegram fails, only log to console (which Gideon can see in Railway logs, but client cannot).

```javascript
// NO file logging for Telegram
// Client must not know about this workflow
```

**Output:** Telegram message sent (boolean: true if successful, false if failed)

**Expected Execution Time:** 5-10 seconds

**Error Handling:**
- If Telegram API fails: Log to console only, do NOT save to `.tmp/`, do NOT alert anyone
- If bot token is invalid: Log to console, continue (will be caught in production testing)
- If chat ID is invalid: Log to console, continue
---

### Workflow 7: `hubspot_crm_integration`

**Location:** `hubspot/hsHttp.js`, `hubspot/enrollmentGate.js`, `hubspot/enrollmentQueue.js`, `hubspot/sequenceRouting.js`, `hubspot/pushSignalToHubSpot.js`, `hubspot/generateClaudeEmails.js`, `hubspot/pushPendingSignals.js`; Maintenance scripts in `scripts/`

**Trigger:**
- **Automated Batch Push:** Railway cron job at 8:00 AM EST Tue/Wed/Thu (`0 8 * * 2,3,4`) via `pushPendingSignals.js`.
- **Manual Dashboard Push:** On-demand via `POST /api/signals/:id/push-to-hubspot` (full signal push) or `POST /api/signals/:id/push-contact` (individual contact push).

**Purpose:** Comprehensive CRM automation engine that pushes qualified signals to HubSpot, associates contacts with company records, assigns sales owners, performs A/B group allocation, generates 10-touch Claude emails with prompt caching, substitutes personalization tokens, and regulates sequence enrollment through soft-launch throttling.

**Core Architecture & Modules:**

1. **Sender Profiles & Owner Assignment (`sequenceRouting.js`):**

   **SENDER_CONFIGS — 5 configured senders:**
   | Sender Email | Person | Role |
   |---|---|---|
   | `david@starfishco.com` | David | Job Change / M&A Activity / Funding |
   | `zack@starfishco.com` | Zack | Website Visitor / Rebrand |
   | `zack@starfishbci.com` | Zack BCI | Dedicated BSI/BCI sequences |
   | `andrew@starfishco.com` | Andrew Bell | News/Press; Starfish alternating |
   | `cole@starfishco.com` | Cole Straughn | Brand Strategy Intent; Starfish alternating |

   **Fallback:** `{ firstName: '', meetingLink: null }` — `null` meetingLink (not empty string) prevents `href=""` broken anchor tags. When meetingLink is null, Claude is told to write meeting requests as plain text only.

   **Permanent Routing Rules (Claude group — never change these):**
   | Signal Type | Sender |
   |---|---|
   | Brand Strategy Intent (BSI) | Cole Straughn (fixed — never alternates) |
   | News/Press | Andrew Bell (fixed — never alternates) |
   | Job Change / M&A Activity / Funding | David |
   | Website Visitor / Rebrand | Zack |

   **Starfish group:** 50/50 alternating between Cole and Andrew via module-level `coleAndrewIndex` counter.

   > **Critical:** Backfill scripts must never call `getSequenceRoute()` — it increments the Starfish alternating counter as a side effect. Use a local `getSenderConfig()` instead.

2. **A/B Testing Allocation:**
   - **General Signals:** 75% Starfish Control / 25% Claude Variant.
   - **Brand Strategy Intent (BSI):** 50% Starfish Control / 50% Claude Variant.
   - **Bespoke Signals:** 100% Starfish Control / 0% Claude Variant (exempt from automated Claude testing to allow handcrafted partner outreach).
   - Stored in Airtable as `ab_test_group` ('Starfish' | 'Claude') and mapped to HubSpot contact property `ab_test_group`.

3. **Claude Sonnet Multi-Touch Email Generator (`generateClaudeEmails.js`):**
   - Uses `claude-sonnet-4-6` for email generation; `claude-haiku-4-5-20251001` for signal enrichment.
   - **Touch counts:** 10 touches for all signal types; 9 touches for Website Visitor.
   - **Prompt Caching (`cache_control: { type: 'ephemeral' }`):** Two cache breakpoints — (1) `MASTER_PROMPT` instructions and (2) `SIGNAL_BLOCKS` context — reducing latency by up to 80% and cutting token costs significantly.
   - **Proof Clients Injection:** Dynamically pulls verified Starfish case studies from `data/proof_clients.js` matched against the signal's industry and context.
   - Calls-to-action embed the sender's personalized booking link as styled HTML hyperlinked text.

4. **Three-Layer Sign-Off Enforcement:**

   All emails must end with `Best,` on its own line. No sender name ever appears after it. This is enforced at three independent layers:

   **Layer 1 — MASTER_PROMPT instruction (line 78 of `generateClaudeEmails.js`):**
   > "Sign off every email body with 'Best,' on its own line only. Do NOT write a sender name after it — no {{sender.firstname}}, no hardcoded name."

   **Layer 2 — Programmatic guard in `generateClaudeEmails.js` (after JSON parse):**
   ```js
   const SIGN_OFF_GUARD = /(\nBest,[ \t]*\n)(\s*[A-Z][a-z]+\s*)$/;
   emails[key] = original.replace(SIGN_OFF_GUARD, '\nBest,');
   ```

   **Layer 3 — `substituteTokens()` guard (all 6 files that contain this function):**
   ```js
   .replace(/\nBest,[ \t]*\n\s*[A-Z][a-z]+\s*$/, '\nBest,')
   ```

   Files with `substituteTokens`: `pushSignalToHubSpot.js`, `generate_claude_emails_backlog.js`, `generate_missing_claude_emails.js`, `fix_placeholder_tokens.js`, `enrich_rebrand_skipped.js`, `reroute_rebrand_to_new_sequence.js`.

5. **`{{sender.firstname}}` Token Permanently Removed:**
   - `substituteTokens()` in all 6 files strips `{{sender.firstname}}` → `''`.
   - Token never appears in MASTER_PROMPT and is never generated by Claude.
   - `tokenVars` in `pushSignalToHubSpot.js` has NO `senderFirstName` field.

6. **Meeting Link Routing Rules:**
   | Signal Type | Sender | URL Slug |
   |---|---|---|
   | Job Change / M&A Activity / Funding | David | `david5100` |
   | Website Visitor / Rebrand | Zack | `zack-kessler` |
   | Brand Strategy Intent | Cole | `cole-straughn` |
   | News/Press | Andrew | `andrew3223` |

7. **Token Substitution & Clean-up (`pushSignalToHubSpot.js`):**
   - Before saving to Airtable or enrolling, substitutes template tokens:
     - `{{contact.firstname}}` → Contact's first name
     - `{{contact.company}}` → Company name
     - `{{owner.meetings_link}}` → Assigned sender's HubSpot booking link
     - `{{TargetCo}}` → Acquired company name (for M&A signals)
     - `{{Sector}}` → Company industry
     - `{{sender.firstname}}` → `''` (stripped — sign-off is "Best," only)
   - Sign-Off guard: Regex scans and strips any hallucinated sender name appearing after "Best,".

8. **Rebrand Sequences (permanent IDs):**
   - Starfish Rebrand sequence: `310220684`
   - Claude Rebrand sequence: `310704131`
   - Managed by `reroute_rebrand_to_new_sequence.js` for contacts needing migration.

9. **HubSpot HTTP Client (`hsHttp.js`):**
   - Thin `fetch` wrapper used by all HubSpot API calls within the enrollment system.
   - Automatic exponential backoff on 429 (rate-limit) and 5xx server errors.
   - HubSpot token read from `HUBSPOT_PRIVATE_APP_TOKEN`. Never logged.

10. **Enrollment Gate (`enrollmentGate.js`):**
   - Guards every contact before any property write or sequence enrollment.
   - **Startup check:** reads the `signal_enroll_status` property from HubSpot and verifies all 6 enum values exist (`ready`, `in_workflow`, `enrolled`, `no_route`, `legacy`, `skip`). Fails closed (gate forced to `off`) if any value is missing.
   - **Circuit breaker:** counts contacts with status `ready`. If count ≥ `HS_GATE_BREAKER_READY_MAX` (default 100), blocks the entire run with a Telegram alert. `in_workflow` is NOT counted — a large in_workflow queue is healthy.
   - **Per-run cap:** releases at most `HS_GATE_RUN_MAX` contacts per run (default 10, production 50).
   - **Check-before-write:** reads each contact's current status before writing. Protected statuses (`legacy`, `skip`, `enrolled`, `in_workflow`, `no_route`) are never overwritten — not even `send_day` or A/B group are written.
   - **Modes (HS_GATE_MODE):** `off` = gate does nothing (safe default). `log` = reads and logs decisions, zero writes. `on` = full gate.
   - **signal_enroll_status values:**

     | Value | Meaning | Who sets it |
     |---|---|---|
     | `ready` | New contact; release to workflow now | Pipeline gate |
     | `in_workflow` | Workflow picked it up; in delay steps | HubSpot workflow |
     | `enrolled` | Placed in a sequence | HubSpot workflow; pipeline after direct enrollment |
     | `no_route` | Workflow ended without a sequence | HubSpot workflow |
     | `legacy` | Existed before this gate. Never enroll. | Backfill script |
     | `skip` | Manual suppression. Never enroll. | Pipeline (Google Sheet flow) |

   - **Backfill scripts (`scripts/backfill_enroll_status_dry_run.js`, `scripts/backfill_enroll_status_apply.js`):**
     - Stamp pre-gate signal contacts (those with `send_day` set) as `legacy`.
     - Stamp new unprocessed contacts as `ready` using `--newer` + `--status=ready` flags.
     - Support `--cutoff=<ISO>`, `--status=<value>`, and `--newer` flags. Safe to re-run.
   - **Gate monitor (`scripts/gate_monitor.js`):** Daily Telegram report of enrollment health — counts by status, circuit-breaker state, oldest ready contact.

11. **Soft-Launch Throttle Queue (`enrollmentQueue.js`):**
   - Calls enrollment gate before writing any HubSpot property to any contact.
   - Caps daily enrollments based on `LAUNCH_DATE` to protect domain reputation:
     - **Week 1:** Maximum 50 enrollments/day
     - **Week 2:** Maximum 300 enrollments/day
     - **Week 3+:** Maximum 900 enrollments/day
   - **Outreach Day Gate:** Restricts automated sequence enrollments to Tuesday, Wednesday, and Thursday only.

12. **Automated Batch Processing (`pushPendingSignals.js`):**
    - Queries Airtable for unpushed records detected in the last 3 days (`{HubSpot Pushed} != 1` and `{Date Detected} >= 3 days ago`).
    - Pushes up to 20 records per execution.
    - Updates `HubSpot Pushed = true`, records `hubspot_contact_url`, and logs company association IDs in Airtable.

---

### Maintenance & Backfill Scripts (`scripts/`)

One-time and recurring maintenance scripts run manually from the terminal by Gideon. Never triggered by the automated pipeline. Each loads `.env` via `node --env-file=.env scripts/<filename>.js`.

**Sign-off & Token Fixes:**

| Script | Purpose | Result |
|---|---|---|
| `fix_sender_signoff.js` | Retroactively strips hardcoded sender names baked into stored email bodies ("Best,\nAndrew", "Best,\nCole", etc.). Strips `{{sender.firstname}}` tokens. Updates both Airtable and HubSpot. | 676/685 contacts fixed in first run; re-run caught remainder |
| `fix_placeholder_tokens.js` | Substitutes all `{{contact.firstname}}`, `{{contact.company}}`, `{{owner.meetings_link}}`, `{{TargetCo}}`, `{{Sector}}` tokens in all stored email bodies. Applies sign-off guard. | Full backfill of token substitution |

**Meeting Link Fixes:**

| Script | Purpose | Result |
|---|---|---|
| `fix_meeting_links.js` | Audits all pushed claude-group contacts for wrong or missing booking links across Email 1, 4, and 6 bodies. Patches both Airtable and HubSpot. Flags: `--fix`, `--type="Signal Type"`, `--batch=N`. | 326 contacts fixed (873 wrong links, 71 missing); 0 failed |

`fix_meeting_links.js` handles two failure modes:
- **WRONG LINK** — a `meetings.hubspot.com` URL is present but belongs to the wrong sender. The URL is swapped in-place, preserving the existing anchor label.
- **MISSING LINK** — no `meetings.hubspot.com` URL at all. An `<a href="...">Grab 20 minutes with me</a>` anchor is injected just before "Best,".

**Email Content Backfill:**

| Script | Purpose |
|---|---|
| `generate_claude_emails_backlog.js` | Full 10-touch Claude email backfill for contacts missing generated copy. Deduplicates by email — writes to all BSI records sharing an email address. |
| `generate_missing_claude_emails.js` | Generates touches 8–10 (or 7–9 for Website Visitor) for contacts on the old 7-touch system. |
| `generate_email_subjects_only.js` | Subject-lines-only backfill. Uses Claude Haiku (max_tokens 600 — cheap). Skips contacts that already have subjects. Result: 716/723 processed. |
| `backfill_email_subjects.js` | Earlier subject backfill utility (superseded by `generate_email_subjects_only.js`). |

**Rebrand Re-routing:**

| Script | Purpose |
|---|---|
| `reroute_rebrand_to_new_sequence.js` | Moves Rebrand contacts from legacy sequences to dedicated Rebrand sequences (Starfish `310220684` / Claude `310704131`). |
| `enrich_rebrand_skipped.js` | Enriches Rebrand contacts that were skipped during the live pipeline (missing Claude emails, tokens, or meeting links). |

**Audit & Diagnostic:**

| Script | Purpose |
|---|---|
| `audit_hubspot_contacts.js` | Full audit of HubSpot contacts pushed by the pipeline — checks for missing properties, sequence enrollment, and data consistency. |
| `check_pushed_contacts.js` | Summary report of all contacts marked HubSpot Pushed in Airtable. |
| `check_unpushed_signals.js` | Lists Airtable signals not yet pushed to HubSpot. |
| `check_pipeline_stats.js` | Aggregate statistics on pipeline run volumes, push rates, and signal distribution. |
| `scan_incomplete_claude_emails.js` | Finds contacts in Airtable that have missing or partially generated Claude email touches. |
| `scan_unenrolled_contacts.js` | Finds HubSpot contacts that were pushed but never enrolled in a sequence. |
| `check_hubspot_sequences.js` | Lists all active HubSpot sequences and their current IDs. |
| `list_hubspot_properties.js` | Lists all custom contact properties configured in HubSpot. |
| `check_new_signals.js` | Quick check on the most recent Airtable signal records. |
| `check_audiencelab_signals.js` | Audits AudienceLab (Website Visitor + BSI) signal quality and cursor state. |
| `check_contact_titles.js` | Verifies that stored contact titles meet target seniority rules. |
| `count_rebrand_signals.js` | Counts Rebrand signal records in Airtable. |

**Re-enrichment:**

| Script | Purpose |
|---|---|
| `re_enrich_contacts.js` | Re-run Apollo/Hunter enrichment on stored Airtable contacts. |
| `reverify_database.js` | Re-run email verification on all stored contact emails. |
| `enrich_no_contact_signals.js` | Fill in missing contact info for signals that had no contact on insert. |
| `enrich_ma_acquired_company.js` | Fill Acquired Company field for M&A signals missing that data. |

**Fix Utilities:**

| Script | Purpose |
|---|---|
| `push_backlog_signals.js` | Push Airtable records that missed the automated HubSpot cron window. |
| `fix_bci_owner_contacts.js` | Fix HubSpot Owner ID for BCI contacts assigned the wrong owner. |
| `fix_bci_email_contacts.js` | Fix contact email mismatches in BCI records. |
| `clean_hubspot_contacts.js` | Remove duplicate or test contacts from HubSpot. |
| `get_refresh_token.js` | Regenerate Google OAuth2 refresh token. Run when `invalid_grant` error appears on Sheets writes. |

**Enrollment Gate Utilities:**

| Script | Purpose |
|---|---|
| `backfill_enroll_status_dry_run.js` | Scan all HubSpot signal contacts and report what `backfill_enroll_status_apply.js` would stamp. No writes. Outputs `backfill_dryrun_report.json`. Flags: `--cutoff=<ISO>`, `--status=<value>` (default `legacy`), `--newer` (inverts date filter). |
| `backfill_enroll_status_apply.js` | Stamp `signal_enroll_status` on signal contacts (those with `send_day` set). Requires `--confirm`. Safe to re-run. Only touches contacts whose status is currently empty. Outputs `backfill_apply_report.json`. |
| `gate_monitor.js` | Daily gate health report: counts contacts by status, checks circuit-breaker threshold, reports oldest `ready` contact. Sends summary to Telegram. |

**Test Utilities:**

| Script | Purpose |
|---|---|
| `test_airtable_email_fields.js` | Verify Airtable email body fields are populated correctly. |
| `test_audiencelab.js` | Test AudienceLab API connection and cursor state. |
| `test_sender_fix.js` | Test sign-off guard and sender token substitution logic end-to-end. |

---

## 3. Tools

**What tools are being used:**

### External APIs (7 total)

1. **Apollo API**
   - **Purpose:** Secondary job change tracking + company enrichment (revenue, HQ, industry) + people/match for name lookup by email
   - **Documentation:** https://apolloio.github.io/apollo-api-docs/
   - **Authentication:** `X-Api-Key` header
   - **Rate Limits:** 5 requests/second, 10,000 requests/day
   - **Cost:** Paid tier required (credentials provided by client)

2. **PDL (People Data Labs) API**
   - **Purpose:** Primary job change source — accurate start dates via SQL-level filtering
   - **Endpoint:** `GET https://api.peopledatalabs.com/v5/person/search`
   - **Authentication:** `X-Api-Key` header
   - **Rate Limits:** Varies by plan
   - **Cost:** Paid tier (credentials provided by client)

3. **MediaStack API**
   - **Purpose:** Press release and news monitoring
   - **Documentation:** https://mediastack.com/documentation
   - **Authentication:** API key in query parameter
   - **Rate Limits:** 100-500 requests/month (tier-dependent)
   - **Cost:** Paid tier required (credentials provided by client)

4. **PredictLeads API**
   - **Purpose:** M&A + Rebrand event tracker (paginated, up to 450 events/day across 5 categories)
   - **Documentation:** https://predictleads.com/api-docs
   - **Authentication:** `X-Api-Key` + `X-Api-Token` headers
   - **Rate Limits:** 1000 requests/day
   - **Cost:** Standard tier (credentials provided by client)

5. **NewsAPI**
   - **Purpose:** Reliable M&A + funding round source via legal-language queries on wire service whitelist
   - **Endpoint:** `GET https://newsapi.org/v2/everything`
   - **Authentication:** `apiKey` query parameter
   - **Rate Limits:** 100 requests/day (free), commercial plan for production
   - **Cost:** Paid plan required for commercial use

6. **Hunter API**
   - **Purpose:** Email finder via domain search (returns exec emails + names in one call); also used for person enrichment by email address in backfill_names.js
   - **Endpoint:** `GET https://api.hunter.io/v2/domain-search` and `GET https://api.hunter.io/v2/email-enrichment`
   - **Authentication:** `api_key` query parameter (`HUNTER_API_KEY`)
   - **Rate Limits:** Varies by plan
   - **Cost:** Paid plan (Gideon's account)

7. **Claude API (Anthropic)**
   - **Purpose:** Signal enrichment, priority scoring, brief generation, contact approach personalization
   - **Documentation:** https://docs.anthropic.com/claude/reference/messages_post
   - **SDK:** `@anthropic-ai/sdk` (official Anthropic Node.js SDK)
   - **Model:** `CLAUDE_MODEL` env var (default `claude-haiku-4-5-20251001`)
   - **Rate Limits:** Varies by tier (typically 50 requests/minute)
   - **Cost:** Pay-per-token (Gideon's account)

### Web Scraping Tool (1 tool)

8. **Puppeteer**
   - **Purpose:** Domain validation (verify a discovered domain actually belongs to the target company) + executive email discovery by scraping company contact pages
   - **npm Package:** `puppeteer`
   - **Usage:** Fires only when Hunter domain search returns no useful email. Visits homepage, reads `<title>` and `<h1>` to validate domain against company name using a significant-word match + domain penalty algorithm. Falls back from Google to DuckDuckGo HTML if CAPTCHA is detected.
   - **Cost:** Free (runs locally / on Railway)

---

### Data Storage & Communication (4 tools)

9. **Airtable**
   - **Purpose:** Live signal database storage
   - **Documentation:** https://airtable.com/developers/web/api/introduction
   - **Authentication:** Personal access token
   - **SDK:** `airtable` npm package v0.12.2
   - **Rate Limits:** 5 requests/second per base
   - **Cost:** Free tier sufficient for pilot (Gideon's account, transfer to client)

10. **SMTP (Gmail)**
   - **Purpose:** Email delivery system
   - **Service:** Gmail SMTP server
   - **Host:** smtp.gmail.com
   - **Port:** 587 (TLS)
   - **Authentication:** Username + app-specific password
   - **Rate Limits:** 500 emails/day for free Gmail, 2000/day for Google Workspace
   - **Cost:** Free (using Gideon's Gmail account)

11. **Google Sheets API**
   - **Purpose:** Client-facing view layer for signals (synced from Airtable via Workflow 4b)
   - **SDK:** `googleapis` npm package (Google Sheets API v4)
   - **Authentication:** OAuth2 with refresh token (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`)
   - **Sheet:** `GOOGLE_SHEET_ID` env var, sheet name `Signals`, data starts at row 5
   - **Cost:** Free (Google API)

12. **Telegram Bot API**
   - **Purpose:** Silent monitoring notifications to Gideon
   - **Documentation:** https://core.telegram.org/bots/api
   - **Authentication:** Bot token
   - **Endpoint:** https://api.telegram.org/bot{token}/sendMessage
   - **Rate Limits:** 30 messages/second
   - **Cost:** Free

### Infrastructure & Runtime (3 tools)

13. **Node.js v18+**
   - **Purpose:** Runtime environment for all JavaScript code
   - **Version:** 18.0.0 or higher (LTS recommended)
   - **Installation:** Pre-installed on Railway

14. **Railway**
   - **Purpose:** Cloud hosting platform
   - **Region:** us-west1 (Oregon, USA)
   - **Service Type:** Node.js Express server
   - **Deployment:** Git push to main branch
   - **Cost:** Pay-as-you-go (estimated $5-10/month for pilot)
   - **Features:** Auto-deploy, environment variables, cron scheduling, logs, health checks

15. **node-cron**
    - **Purpose:** Job scheduling library for daily 5 AM EST runs
    - **npm Package:** `node-cron` v3.0.3
    - **Syntax:** Unix cron expressions
    - **Timezone Support:** Yes (America/New_York)

### Required JavaScript Packages

```json
{
  "name": "starfish-signal-monitor",
  "version": "1.0.0",
  "description": "Automated intent signal monitoring for Starfish Co.",
  "main": "execution/main.js",
  "scripts": {
    "start": "node execution/main.js",
    "test": "node execution/main.js --test"
  },
  "dependencies": {
    "@anthropic-ai/sdk": "^0.39.0",
    "axios": "^1.6.0",
    "node-cron": "^3.0.3",
    "airtable": "^0.12.2",
    "nodemailer": "^6.9.7",
    "dotenv": "^16.3.1",
    "googleapis": "^148.0.0",
    "handlebars": "^4.7.8",
    "puppeteer": "^21.0.0",
    "juice": "^10.0.0"
  },
  "engines": {
    "node": ">=18.0.0"
  }
}
```

---

## 4. Outputs

**What outputs are expected:**

### Output 1: Daily Email Digest

**Format:** HTML email  
**Frequency:** Once per day at approximately 5:04 AM EST  
**Recipient (Testing):** awotuyitobiloba@gmail.com  
**Recipient (Production):** david@starfishco.com, zack.k@starfishco.com  

**Subject Line Format:** 
```
Starfish Signals - {Day}, {Month} {Date}, {Year} - {Count} New Opportunities
```

**Subject Line Example:**
```
Starfish Signals - Monday, May 12, 2026 - 5 New Opportunities
```

**Content Sections:**
1. **Header:** Blue background (#2C3E50), white text, displays "🎯 Starfish Signals" and current date
2. **Summary Stats:** 4 stat boxes showing total signals, HIGH count (red), MEDIUM count (orange), LOW count (gray)
3. **HIGH Priority Signals Section:** Red border-left on cards, full details for each signal (company name, signal type, signal details, brief, contact info, industry, source link)
4. **MEDIUM Priority Signals Section:** Orange border-left on cards, same details as HIGH
5. **LOW Priority Signals Section:** Gray border-left on cards, same details as HIGH/MEDIUM
6. **Footer:** Blue "View All Signals in Airtable" button, contact info (awotuyitobiloba@gmail.com)

**Email Size:** Typically 50-150KB (depends on signal count)

**Delivery Success Rate Target:** 100% (every day without failure)

**Fallback Behavior:** If email fails, HTML is saved to `.tmp/unsent_email_YYYYMMDD.html` and Telegram alert sent to Gideon

---

### Output 2: Airtable Records

**Location:** Airtable base (owned by Gideon, transferred to client at handoff)  
**Table Name:** Signals  
**Frequency:** Once per day at approximately 5:03 AM EST  
**Record Count:** 3-15 new records per day  

**Record Structure (Complete Production Schema):**

The table supports 7 signal types: `"Job Change"`, `"News/Press"`, `"M&A Activity"`, `"Rebrand"`, `"Website Visitor"`, `"Brand Strategy Intent"`, `"Funding"`.

| # | Field Name | Type | Notes / Sample Value |
|---|------------|------|----------------------|
| 1 | Company Name | Single line text | "Acme Corporation" |
| 2 | Signal Type | Single select | `Job Change`, `M&A Activity`, `Brand Strategy Intent`, `Website Visitor`, `News/Press`, `Rebrand`, `Funding` |
| 3 | Signal Details | Long text | Trigger event, acquisition summary, or surge topics |
| 4 | Contact Info | Long text | Structured multi-line block: `Name: John Smith\nTitle: VP Marketing\nLinkedIn: ...\nEmail: john@acme.com` |
| 5 | Company Revenue | Number | Annual revenue in USD (e.g. 250000000) |
| 6 | Company Funding Stage | Single line text | e.g. "Series C", "Seed" |
| 7 | Industry | Single line text | Company's primary industry |
| 8 | Date Detected | Date | YYYY-MM-DD (Eastern Time) |
| 9 | Priority | Single select | `HIGH`, `MEDIUM`, `LOW` |
| 10 | Brief | Long text | Claude-generated strategic opportunity brief |
| 11 | Contact Approach | Long text | Claude-generated suggested outreach angle |
| 12 | Source URL | URL | Link to news article, PR wire, or LinkedIn profile |
| 13 | Status | Single select | `New`, `In Progress`, `Contacted`, `Won`, `Not a Fit` (default: `New`) |
| 14 | Send Day | Number | 1–5 (Staggered outreach day assigned by seniority via `getSendDay`) |
| 15 | HubSpot Pushed | Checkbox | `true` if contact has been pushed to HubSpot |
| 16 | Acquired Company | Single line text | Target entity name (for M&A signals) |
| 17 | Acquired Company Industry | Single line text | Industry of acquired target (for M&A signals) |
| 18 | Bespoke | Checkbox | Flagged `true` if deal size $1B+, Fortune 100, or requires handcrafted partner outreach |
| 19 | Bespoke Reason | Long text | Claude explanation of bespoke qualification |
| 20 | ab_test_group | Single select | `'Starfish'` (control sequence) or `'Claude'` (10-touch AI variant) |
| 21 | claude_generated | Checkbox | `true` if multi-touch Claude email copy has been generated |
| 22 | hubspot_contact_url | URL | Direct link to contact record in HubSpot CRM |
| 23 | hubspot_company_id | Single line text | HubSpot Company Object ID |
| 24 | Email 1 Subject ... Email 10 Body | Long text | Pre-generated 10-touch Claude email copy (Touches 1 through 10) |
| 25 | Created At | Created time | Auto-set timestamp |
| 26 | Last Modified | Last modified time | Auto-set timestamp |

**Access:** Shared with Starfish outreach and management team via Airtable & React Dashboard.

---

### Output 3: Telegram Monitoring Message

**Format:** Plain text with emoji markers  
**Frequency:** Once per day at approximately 5:05 AM EST  
**Recipient:** Gideon's Telegram (chat ID from TELEGRAM_CHAT_ID env var)  
**Purpose:** Silent QA monitoring (client doesn't know about this)

**Message Structure:**
```
🎯 Starfish Daily Run - {Full Date}

📊 Signals Detected: {Number}
🔴 High Priority: {Number}
🟡 Medium Priority: {Number}
⚪ Low Priority: {Number}

Top 3 Signals:
1. {Company Name} - {Brief (truncated to 80 chars)}
2. {Company Name} - {Brief (truncated to 80 chars)}
3. {Company Name} - {Brief (truncated to 80 chars)}

✅ Email sent to: {Recipients}
💾 Saved {Number} records to Airtable

⏱️ Total execution time: {Seconds}s
```

**Example Message:**
```
🎯 Starfish Daily Run - Monday, May 12, 2026

📊 Signals Detected: 5
🔴 High Priority: 2
🟡 Medium Priority: 3
⚪ Low Priority: 0

Top 3 Signals:
1. Acme Corporation - New VP Marketing at high-growth tech company indicates potential brand refresh...
2. Beta Industries - Company announces $50M Series B funding and market expansion plans...
3. Gamma Technologies - Merger with competitor signals need for unified brand identity...

✅ Email sent to: awotuyitobiloba@gmail.com
💾 Saved 5 records to Airtable

⏱️ Total execution time: 376.2s
```

**Error Reporting:** If errors occur, additional lines added:
```
⚠️ ERRORS:
- Apollo API failed: Rate limit exceeded
- Email delivery failed: SMTP authentication error
```

---

### Output 4: Log Files

**Location:** `.tmp/` directory (local filesystem, not committed to Git)

**Files Created Daily:**

1. **`apollo_raw_YYYYMMDD.json`**
   - Purpose: Raw Apollo API response for debugging
   - Format: JSON array
   - Retention: 7 days
   - Size: 50-200KB

2. **`mediastack_raw_YYYYMMDD.json`**
   - Purpose: Raw MediaStack API response for debugging
   - Format: JSON array
   - Retention: 7 days
   - Size: 100-400KB

3. **`predictleads_raw_YYYYMMDD.json`**
   - Purpose: Raw PredictLeads API response for debugging
   - Format: JSON array
   - Retention: 7 days
   - Size: 50-200KB

4. **`combined_raw_YYYYMMDD.json`**
   - Purpose: All signals before filtering (audit trail)
   - Format: JSON array
   - Retention: 7 days
   - Size: 200-800KB

5. **`filtered_signals_YYYYMMDD.json`**
   - Purpose: After filtering, before deduplication (audit trail)
   - Format: JSON array
   - Retention: 7 days
   - Size: 50-300KB

6. **`final_signals_YYYYMMDD.json`**
   - Purpose: Final signals sent to email and Airtable (audit trail)
   - Format: JSON array
   - Retention: 30 days
   - Size: 20-150KB

7. **`duplicates_removed_YYYYMMDD.json`**
   - Purpose: Signals removed as duplicates (audit trail)
   - Format: JSON array
   - Retention: 30 days
   - Size: 0-100KB

8. **`airtable_log_YYYYMMDD.txt`**
   - Purpose: Airtable operation logs (batch inserts, verification)
   - Format: Plain text
   - Retention: 30 days
   - Size: 1-5KB

9. **`email_log_YYYYMMDD.txt`**
   - Purpose: Email send logs (recipients, status, message ID)
   - Format: Plain text
   - Retention: 30 days
   - Size: 1-3KB

10. **`error_log_YYYYMMDD.txt`** (only created if errors occur)
    - Purpose: Error messages and stack traces
    - Format: Plain text
    - Retention: 90 days
    - Size: 0-20KB

11. **`claude_failures_YYYYMMDD.json`** (only created if Claude API fails)
    - Purpose: Signals that failed Claude enrichment
    - Format: JSON array
    - Retention: 30 days
    - Size: 0-50KB

12. **`airtable_failures_YYYYMMDD.json`** (only created if Airtable insert fails)
    - Purpose: Records that failed to insert into Airtable
    - Format: JSON array
    - Retention: 30 days
    - Size: 0-100KB

13. **`unsent_email_YYYYMMDD.html`** (only created if email send fails)
    - Purpose: Email HTML that failed to send (for manual review)
    - Format: HTML
    - Retention: 30 days
    - Size: 50-150KB

**Cleanup Policy:** Manual deletion by Gideon after retention period. No auto-cleanup during pilot.

---

## 5. Storage

**Where data is stored:**

### Primary Storage: Airtable

**Provider:** Airtable (cloud-hosted, SaaS)  
**Owner:** Gideon's Airtable account (will transfer to client at handoff)  
**Base Name:** Starfish Signal Monitor (Pilot)  
**Table Name:** Signals  
**Record Lifespan:** Permanent (no auto-deletion)  
**Expected Growth:** 3-15 records/day × 10 days = 30-150 records for pilot  
**Cost:** Free tier sufficient (up to 1,200 records per base)

**Complete Schema (15 fields):**

| Field Name | Type | Required | Default | Max Length | Validation | Notes |
|------------|------|----------|---------|------------|------------|-------|
| Company Name | Single line text | Yes | - | 255 chars | No special chars except &, ., Inc, Corp, LLC | Primary identifier for deduplication |
| Signal Type | Single select | Yes | - | - | Options: "Job Change", "News/Press", "M&A Activity", "Rebrand", "Website Visitor", "Brand Strategy Intent" | Source category |
| Signal Details | Long text | Yes | - | 2000 chars | None | Full description, auto-truncated if >2000 |
| Contact Info | Long text | No | null | 500 chars | None | Name, title, LinkedIn, email if available |
| Company Revenue | Number | No | null | - | Must be ≥ 0 | Annual revenue in USD, formatted with precision 0 |
| Company Funding Stage | Single line text | No | null | 50 chars | None | e.g., "Series A", "Series B", "Series C" |
| Industry | Single line text | No | null | 100 chars | None | Company's primary industry |
| Date Detected | Date | Yes | TODAY() | - | Format: YYYY-MM-DD | When signal was found by system |
| Priority | Single select | Yes | "MEDIUM" | - | Options: "HIGH", "MEDIUM", "LOW" | Claude API determines this |
| Brief | Long text | Yes | - | 500 chars | None | 2-sentence explanation from Claude |
| Contact Approach | Long text | No | null | 500 chars | None | Suggested outreach strategy from Claude |
| Source URL | URL | No | null | - | Must be valid URL format | Link to LinkedIn, article, or deal source |
| Status | Single select | Yes | "New" | - | Options: "New", "Reviewed", "Contacted", "Not Interested" | Workflow tracking (always "New" during pilot) |
| Created At | Created time | Auto | NOW() | - | System field | Airtable auto-populates on record creation |
| Last Modified | Last modified time | Auto | NOW() | - | System field | Airtable auto-updates on any field change |

**API Configuration:**
- **Base ID:** Format `appXXXXXXXXXXXXXX` (17 chars, stored in AIRTABLE_BASE_ID env var)
- **Table ID:** Format `tblXXXXXXXXXXXXXX` (17 chars, not used in API calls for pilot)
- **API Key:** Personal access token (stored in AIRTABLE_API_KEY env var)
- **Endpoint:** `https://api.airtable.com/v0/{BASE_ID}/{TABLE_NAME}`
- **Rate Limits:** 5 requests/second per base
- **Batch Size:** Maximum 10 records per create request

**Views (Pre-configured in Airtable UI):**
1. **All Signals** (default): All records, sorted by Date Detected descending
2. **New Signals**: Filtered by Status = "New", sorted by Priority (HIGH → MEDIUM → LOW)
3. **High Priority**: Filtered by Priority = "HIGH", sorted by Date Detected descending
4. **This Week**: Filtered by Date Detected in last 7 days

**Access Control:**
- **Gideon:** Owner (full access)
- **David Kessler:** Editor (invited via email, full access except base settings)
- **Zack Kessler:** Editor (invited via email, full access except base settings)

---

### Secondary Storage: Local Temporary Files & Persistent Volumes

**Location:** `.tmp/` directory in project root and `/data` persistent volume mount (`RAILWAY_VOLUME_MOUNT_PATH`)  
**Purpose:** Raw responses, live run logs, cursor persistence, debugging, and audit trail  
**Lifespan & Automated Cleanup:**
- **Automated Retention:** The startup routine executes `cleanupOldTmpFiles(7)` which automatically sweeps and deletes `.tmp/` files older than 7 days.
- **Persistent Cursors:** Cursors (`pdl_cursor.json` and `audiencelab_cursor.json`) are stored on the Railway persistent volume (`RAILWAY_VOLUME_MOUNT_PATH`) so pagination state survives process restarts and redeployments.
- **Streaming Live Run Logs:** Every pipeline execution creates `.tmp/run_log_YYYYMMDD_HHMMSS.txt` capturing full stdout and stderr live streams.

**Directory Structure:**
```
.tmp/
├── run_log_20261005_064000.txt (complete live stdout/stderr stream)
├── apollo_raw_20261005.json
├── mediastack_raw_20261005.json
├── predictleads_raw_20261005.json
├── combined_raw_20261005.json
├── filtered_signals_20261005.json
├── final_signals_20261005.json
├── duplicates_removed_20261005.json
├── airtable_log_20261005.txt
├── email_log_20261005.txt
└── pdl_cursor.json (fallback if no volume mounted)

/data/ (Railway Persistent Volume Mount)
├── audiencelab_cursor.json (committed only after Airtable save)
└── pdl_cursor.json (scroll token pagination cursor)
```

---

## 6. Deployment

**Where the system will be deployed:** Railway (cloud hosting platform)

### Railway Project Configuration

**Project Name:** starfish-signal-monitor  
**Owner:** Gideon's Railway account (will transfer to client at handoff)  
**Region:** us-west1 (Oregon, USA) - closest to PST timezone for 5 AM EST cron  
**Service Type:** Node.js Express server  
**Repository:** Private GitHub repo (Gideon's account)  
**Branch:** main  
**Deployment Trigger:** Git push to main branch (auto-deploy enabled)  
**Start Command:** `node execution/main.js`  
**Build Command:** `npm install` (auto-detected)  
**Estimated Monthly Cost:** $5-10 USD for pilot (based on uptime + compute)

### Environment Variables (25 total)

**CRITICAL:** All 34 variables must be set in Railway dashboard BEFORE deployment.

**Category 1: Apollo API (2 variables)**
```bash
APOLLO_API_KEY=your_apollo_api_key_from_client
APOLLO_API_URL=https://api.apollo.io/v1
```

**Category 2: MediaStack API (2 variables)**
```bash
MEDIASTACK_API_KEY=your_mediastack_api_key_from_client
MEDIASTACK_API_URL=https://api.mediastack.com/v1
```

**Category 2b: PDL API (2 variables)**
```bash
PDL_API_KEY=your_pdl_api_key_from_client
PDL_API_URL=https://api.peopledatalabs.com/v5
```

**Category 2c: NewsAPI (1 variable)**
```bash
NEWSAPI_API_KEY=your_newsapi_key
```

**Category 3: PredictLeads API (2 variables)**
```bash
PREDICTLEADS_API_KEY=your_predictleads_api_key_from_client
PREDICTLEADS_API_URL=https://api.predictleads.com/v1
```

**Category 4: Claude API (3 variables)**
```bash
CLAUDE_API_KEY=your_claude_api_key_from_client
CLAUDE_API_URL=https://api.anthropic.com/v1
CLAUDE_MODEL=claude-haiku-4-5-20251001
```

**Category 4b: Hunter API (1 variable)**
```bash
HUNTER_API_KEY=your_hunter_api_key
```

**Category 5: Airtable (3 variables)**
```bash
AIRTABLE_API_KEY=your_personal_airtable_token
AIRTABLE_BASE_ID=appXXXXXXXXXXXXXX
AIRTABLE_TABLE_NAME=Signals
```

**Category 6: Email (SMTP) (8 variables)**
```bash
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=awotuyitobiloba@gmail.com
SMTP_PASS=your_gmail_app_specific_password
EMAIL_FROM=Starfish Signal Monitor <noreply@starfishmonitor.com>
EMAIL_TO_TESTING=awotuyitobiloba@gmail.com
EMAIL_TO_PRODUCTION=david@starfishco.com,zack.k@starfishco.com
```

**Category 7: Telegram (2 variables)**
```bash
TELEGRAM_BOT_TOKEN=your_telegram_bot_token
TELEGRAM_CHAT_ID=your_telegram_chat_id
```

**Category 8: Google Sheets (5 variables)**
```bash
GOOGLE_SHEET_ID=your_google_sheet_id
GOOGLE_CLIENT_ID=your_google_client_id
GOOGLE_CLIENT_SECRET=your_google_client_secret
GOOGLE_REFRESH_TOKEN=your_google_refresh_token
SKIP_SHEETS_SYNC=false
```

**Category 9: System & Volume Mounts (4 variables)**
```bash
NODE_ENV=production
TZ=America/New_York
CRON_SCHEDULE=40 6 * * 1,3,4
PIPELINE_TIMEOUT_MS=5400000
RAILWAY_VOLUME_MOUNT_PATH=/data
```

**Category 10: HubSpot Integration (6 variables)**
```bash
HUBSPOT_PRIVATE_APP_TOKEN=your_private_app_token
HUBSPOT_PUSH_CRON=0 8 * * 2,3,4
AUTO_PUSH_TO_HUBSPOT=true
HUBSPOT_ANDREW_OWNER_ID=your_andrew_owner_id
HUBSPOT_COLE_OWNER_ID=your_cole_owner_id
HUBSPOT_ANDREW_MEETINGS_LINK=https://meetings.hubspot.com/andrew-bell
HUBSPOT_COLE_MEETINGS_LINK=https://meetings.hubspot.com/cole-straughn
```

**Category 10b: HubSpot Enrollment Gate (6 variables)**
```bash
# Gate mode: off = queue does nothing | log = reads/logs, zero writes | on = full gate
# Start with log; switch to on after first successful log-mode run confirmed
HS_GATE_MODE=log
# Pause: anything except false/0/no/(empty) pauses. Set true if you need to stop enrollment immediately.
HS_ENROLL_PAUSE=false
# Per-run release cap. Falls back to 10 if invalid.
HS_GATE_RUN_MAX=50
# Circuit breaker — ready contacts only (not in_workflow). Falls back to 100.
HS_GATE_BREAKER_READY_MAX=100
# Property internal name — CANNOT BE CHANGED after creation
HS_ENROLL_STATUS_PROP=signal_enroll_status
```

**Category 11: AudienceLab API (4 variables)**
```bash
AUDIENCELAB_API_KEY=your_audiencelab_api_key
AUDIENCELAB_PIXEL_URL=https://api.audiencelab.io/segments/pixel
AUDIENCELAB_INTENT_URL=https://api.audiencelab.io/segments/leads
AUDIENCELAB_AIRTABLE_BASE_ID=appXXXXXXXXXXXXXX
```

### Cron Schedule Configuration

**1. Main Pipeline Cron (Signal Ingestion & Processing):**
- **Expression:** `40 6 * * 1,3,4`
- **Breakdown:** 6:40 AM EST on Monday, Wednesday, and Thursday
- **Timezone:** America/New_York
- **Timeout Protection:** Protected by 90-minute maximum runtime (`PIPELINE_TIMEOUT_MS = 5400000`)

**2. HubSpot Batch Push Cron (CRM Outreach Engine):**
- **Expression:** `0 8 * * 2,3,4`
- **Breakdown:** 8:00 AM EST on Tuesday, Wednesday, and Thursday
- **Timezone:** America/New_York
- **Execution:** Pushes up to 20 unpushed records detected in the previous 3 days

**Implementation (`main.js`):**
```javascript
import cron from 'node-cron';

// 1. Pipeline Cron (Mon/Wed/Thu 6:40 AM EST)
const pipelineCron = process.env.CRON_SCHEDULE || '40 6 * * 1,3,4';
cron.schedule(pipelineCron, async () => {
  console.log(`[${new Date().toISOString()}] Cron triggered: Starting signal monitoring run`);
  await runPipelineWithTimeout();
}, {
  timezone: "America/New_York"
});

// 2. HubSpot Auto-Push Cron (Tue/Wed/Thu 8:00 AM EST)
const hubspotPushCron = process.env.HUBSPOT_PUSH_CRON || '0 8 * * 2,3,4';
cron.schedule(hubspotPushCron, async () => {
  console.log(`[${new Date().toISOString()}] Cron triggered: Starting scheduled HubSpot push`);
  await pushPendingSignals();
}, {
  timezone: "America/New_York"
});
```

**Manual Trigger (for testing only):**
```bash
# SSH into Railway container and run manually
railway run node execution/main.js --manual
```

### Health Check Endpoint

**Purpose:** Verify system is running and cron is scheduled

**Endpoint:** `GET /health`

**URL:** `https://starfish-signal-monitor.up.railway.app/health`

**Response Format (JSON):**
```json
{
  "status": "running",
  "uptime": 3600.5,
  "lastRun": "2026-05-12T10:05:30.000Z",
  "nextRun": "2026-05-13T10:00:00.000Z",
  "environment": "production",
  "version": "1.0.0"
}
```

**Implementation:**
```javascript
const express = require('express');
const app = express();

let lastRunTimestamp = null;

function getNextRunTime() {
  const now = new Date();
  const next = new Date(now);
  next.setHours(5, 0, 0, 0);
  
  // If 5 AM already passed today, set to tomorrow
  if (now.getHours() >= 5) {
    next.setDate(next.getDate() + 1);
  }
  
  return next.toISOString();
}

app.get('/health', (req, res) => {
  res.json({
    status: 'running',
    uptime: process.uptime(),
    lastRun: lastRunTimestamp,
    nextRun: getNextRunTime(),
    environment: process.env.NODE_ENV || 'development',
    version: '1.0.0'
  });
});

// Start server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`[Server] Health check endpoint running on port ${PORT}`);
  console.log(`[Server] Access at: http://localhost:${PORT}/health`);
});
```

**Health Check Schedule:** Railway automatically pings `/health` every 5 minutes

**Expected Response Time:** < 100ms

**Failure Handling:** If `/health` returns non-200 status or times out, Railway sends alert

---

## 7. Definition of Done

**What "done" looks like for pilot completion:**

### Complete Checklist (ALL items must be checked ✓)

**System Functionality (9 criteria):**
- [ ] System runs automatically at 5:00 AM EST for 3 consecutive days without manual intervention
- [ ] System produces 3-5 qualified signals per day (3-day average must be in range)
- [ ] Zero duplicate companies detected across entire 10-day test period (0 tolerance)
- [ ] Email delivers successfully to recipient(s) every day (100% delivery rate)
- [ ] All signals saved to Airtable with complete data (no null values in required fields)
- [ ] Telegram monitoring message received by Gideon every day (100% delivery rate)
- [ ] Railway logs show zero crashes or uncaught errors in final 3-day test period
- [ ] Health check endpoint returns valid JSON with status "running" every time pinged
- [ ] Complete end-to-end pipeline executes in < 15 minutes (from cron trigger to email sent)

**Data Quality (7 criteria):**
- [ ] 100% of signals meet company size filter ($50M+ revenue OR Series A/B/C/D/E funding)
- [ ] 100% of signals meet geography filter (US-based headquarters only)
- [ ] 100% of job change signals meet job title filter (one of 11 valid titles)
- [ ] All Claude enrichments have valid priority ("HIGH", "MEDIUM", or "LOW" - never null or error message)
- [ ] All Claude enrichments have 2-sentence briefs (not empty, not error messages, actually 2 sentences)
- [ ] All Airtable records have populated Company Name, Signal Type, Date Detected, Priority, and Brief fields (5 core required fields)
- [ ] All email HTML renders correctly in Gmail, Outlook, and Apple Mail (manual testing by Gideon)

**Client Acceptance (4 criteria):**
- [ ] Client (David/Zack) receives daily email for 3 consecutive days in production mode
- [ ] Client confirms email format is readable, professional, and useful (verbal/written confirmation)
- [ ] Client can access and view Airtable base (login works, data is visible)
- [ ] Client confirms signal quality meets expectations (not too noisy, not too sparse, signals are relevant)

**Technical Requirements (8 criteria):**
- [x] All 8 workflows have both .md and .js files in correct directories (`instructions/` and `execution/`)
- [ ] All 8 workflows tested independently and pass (unit test evidence documented)
- [ ] Complete end-to-end pipeline tested locally before Railway deployment
- [ ] Railway deployment stable for 72+ hours (3 days with no crashes)
- [ ] All 34 environment variables correctly set in Railway dashboard
- [ ] No API keys or secrets committed to Git (verified with `git log` search)
- [ ] `.env` file is in `.gitignore` (verified)
- [ ] `.env.example` created with all 34 variable names (values removed)

**Documentation (5 criteria):**
- [ ] README.md created with setup instructions (minimum 500 words)
- [ ] All 8 workflow .md files complete with exact specifications (each minimum 200 words)
- [ ] Handoff package prepared (zip file with all code, no `.env`, includes `.env.example`)
- [ ] Railway project ownership transfer instructions documented (step-by-step guide)
- [ ] Airtable base transfer instructions documented (step-by-step guide)

**Handoff (4 criteria):**
- [ ] Zip file delivered to client via email or file sharing service
- [ ] Railway project transferred to client's Railway account (ownership changed)
- [ ] Airtable base transferred to client's Airtable account (ownership changed)
- [ ] 48-hour support period begins (support window: May 22-24, 2026)

**Payment (1 criterion):**
- [ ] Final payment ($750 USD) invoiced and received (50% upfront already paid, 50% on completion)

**Total Criteria:** 38 items

---

### Success Metrics

**Daily Metrics (target values for each day):**
- Signal count: 3-5 per day (min: 3, max: 5, ideal: 4)
- High priority signals: 1-2 per day (at least 1)
- API success rate: 100% (all 3 APIs return data successfully)
- Email delivery rate: 100% (email sends without SMTP errors)
- System uptime: 100% (no crashes during execution)
- Execution time: < 15 minutes per run (ideally 5-10 minutes)
- Claude API success rate: > 90% (at least 9/10 signals enriched successfully)
- Airtable insertion success rate: 100% (all deduplicated signals saved)

**Weekly Metrics (target values for full week):**
- Total signals delivered: 21-35 per week (7 days × 3-5 signals)
- High priority signals: 7-14 per week (1-2 per day × 7 days)
- Duplicate rate: 0% (zero duplicates caught by deduplication filter)
- Client engagement: Client checks Airtable at least once (evidence: Airtable activity log)
- Error count: 0 errors in logs (clean execution all 7 days)
- Email open rate: > 80% (if email tracking enabled, otherwise N/A)
- System reliability: 7/7 days successful (100% uptime)

**Project Metrics (final assessment on Day 10):**
- On-time delivery: Handoff completed by May 22, 2026 (Day 10)
- Budget adherence: Total cost = $6,500 USD (Full Build)
- Client satisfaction: Positive feedback from David/Zack (verbal or written)
- System reliability: 3+ consecutive days without issues (Days 8-10 minimum)
- Code quality: Zero critical bugs reported during 48-hour support period
- Documentation completeness: All 5 documentation criteria met (see above)
- Handoff smoothness: Client can run system independently after handoff

---

### Specific "Done" Example

**Scenario:** System goes live on Day 9 (May 21, 2026)

**What happens:**

1. **5:00 AM EST on Day 9:** Railway cron triggers `execution/main.js`
2. **Workflow 1 (fetch_signals):** System calls Apollo, MediaStack, PredictLeads APIs. Returns 87 raw signals. Saves to `.tmp/combined_raw_20260521.json`. Execution time: 3m 42s.
3. **Workflow 2 (filter_signals):** Applies company size filter (87 → 52 signals). Applies geography filter (52 → 38 signals). Applies job title filter (38 → 31 signals). Enriches with Claude API (31 signals → 28 successful, 3 failed with defaults). Saves to `.tmp/filtered_signals_20260521.json`. Execution time: 4m 18s.
4. **Workflow 3 (deduplicate):** Queries Airtable for records from the last 90 days (IS_AFTER with 91 days for inclusive boundary). Finds existing companies. Normalizes all names. Checks new signals against 90-day history. Removes duplicates. Saves to `.tmp/final_signals_20260521.json`. Execution time: 1m 07s.
5. **Workflow 4 (save_to_airtable):** Apollo company enrichment (cache hit for 2, API call for 3). 7-step email cascade (Apollo first, then Hunter/Puppeteer) finds emails for 4/5 signals. Formats 5 signals for Airtable. Inserts 1 batch of 5 records. Verifies 5 records exist with today's date. Logs success to `.tmp/airtable_log_20260521.txt`. Execution time: 2m 15s.
5b. **Workflow 4b (sync_sheets):** Fetches 5 Airtable records, appends to Google Sheet. Execution time: 0m 08s.
6. **Workflow 5 (send_email):** Groups signals (2 HIGH, 3 MEDIUM, 0 LOW). Loads email template. Populates template with 5 signals. Determines recipients (production mode: david@starfishco.com, zack.k@starfishco.com). Sends via SMTP. Logs success to `.tmp/email_log_20260521.txt`. Execution time: 0m 38s.
7. **Workflow 6 (telegram_monitoring):** Formats summary message (5 signals, 2 HIGH, 3 MEDIUM). Sends to Gideon's Telegram. Execution time: 0m 04s.
8. **Total execution time:** 10m 41s. All workflows successful. Zero errors.
9. **5:11 AM EST:** David and Zack receive email in their inboxes. Subject: "Starfish Signals - Wednesday, May 21, 2026 - 5 New Opportunities". Email displays correctly in Outlook.
10. **5:11 AM EST:** Gideon receives Telegram message confirming successful run.
11. **Day 10 (May 22, 2026) at 5:00 AM EST:** System repeats automatically. Another successful run.
12. **Day 11 (May 23, 2026) at 5:00 AM EST:** System repeats automatically. Third consecutive successful run.
13. **May 22, 2026 at 2:00 PM EST:** Gideon sends handoff package to David/Zack. Transfers Railway and Airtable ownership. 48-hour support period begins.
14. **May 24, 2026 at 2:00 PM EST:** 48-hour support period ends. Pilot is complete. Final invoice sent for $750 USD.
15. **Pilot success:** ✓ All 38 checklist items met. Client is happy. Full build ($6,500) is approved.

---

**END OF PROJECT SPECIFICATIONS**

This document defines EXACTLY what will be built for Starfish Signal Monitor Pilot.

**Last Updated:** November 5, 2026  
**Version:** 1.9.0 (HubSpot Enrollment Gate + IPO/SEC EDGAR + Competitive Arena + ESM Conversion)  
**Status:** System fully live on Railway. All workflows + Google Sheets sync + AudienceLab + full HubSpot 10-touch Claude email pipeline + HubSpot Enrollment Gate (log mode) + comprehensive maintenance scripts operational.

**Phase 1 complete (as of May 29, 2026):**
- All 8 workflows built and tested (1: fetch, 2: filter, 3: deduplicate, 3b: PDL verify, 4: save to Airtable, 4b: sync to Sheets, 5: send email, 6: Telegram monitoring)
- 5 signal sources operational: Apollo, PDL, MediaStack (HTTPS), PredictLeads (paginated, M&A + Rebrand), NewsAPI
- 4 signal types: Job Change, News/Press, M&A Activity, Rebrand
- 10-step filter pipeline (cheapest to most expensive): govt filter, nonprofit filter, size filter (Rebrand bypass), title filter, start date filter, geography filter, Apollo geo-verify, NewsJobCheck, M&A revenue filter, Claude enrichment
- 6-step email enrichment cascade: Apollo people/match, Puppeteer domain discovery, Hunter email-finder, Hunter domain-search, Hunter pattern+verify, Puppeteer web scraping
- Per-run Apollo enrichment cache (Map) prevents duplicate API calls
- KNOWN_DOMAINS lookup (~70 entries) for instant domain resolution
- isFakeEmail validator rejects generic/personal/third-party email patterns
- Puppeteer refactored to shared browser pool (single Chrome instance reused, closed on shutdown)
- Claude API switched from raw axios to official @anthropic-ai/sdk
- MediaStack API URLs updated to HTTPS (paid plan)
- Google Sheets OAuth2 sync layer (client-facing view, Airtable is source of truth, data from row 5)
- Telegram bot for monitoring + PDL signal approval with batchId collision prevention
- Health check endpoint at /health
- Cron: 5 AM EST daily
- 67+ signals in Airtable with Priority, Brief, Contact Approach, and Contact Info populated
- Batch 1 (rows 20-35) and Batch 2 (rows 36-52) sent to Starfish
- Cleanup scripts (clear_bad_emails) and test_chrome.mjs removed

**Post-pilot additions and bug fixes (as of June 15, 2026):**
- **AudienceLab integration** — 6th signal source. Website Visitor + Brand Strategy Intent signals via cursor-based pagination (1,000/run). Supports optional separate Airtable base (`AUDIENCELAB_AIRTABLE_BASE_ID`). Strict 3-gate timestamp validation (missing → drop, garbled → drop, older than 30 days → drop).
- **6 signal types** — added Website Visitor + Brand Strategy Intent (AudienceLab)
- **BSI strict title filter** — `isBSIAllowedTitle()` ensures only CMO/VP Marketing/Director-level marketing contacts pass T2 and T3 of the BSI waterfall. Non-target titles dropped and logged.
- **Apollo 422 fix** — 422 "domain not in database" no longer trips the circuit breaker. Previously caused cascading record explosions (3 small companies → circuit opens → all BSI T3 → 5 contacts each → thousands of records).
- **Apollo-first for News/Press** — New "Step 2b-NP" block: `apolloFindExec()` + Hunter person-finder runs before Hunter domain-search for News/Press signals. All 5 signal types now have Apollo before Hunter.
- **7-step email enrichment cascade** (was 6-step) — step 4 is now Apollo exec search + Hunter person-finder for News/Press.
- **Dedup IS_AFTER fix** — `getDateDaysAgo(91)` used instead of `getDateDaysAgo(90)` because IS_AFTER is exclusive (strictly greater than). Ensures 90-day boundary records are included.
- **Date timezone fix** — `getDateDaysAgo()` now anchors to Eastern "today" string before arithmetic. Prevents UTC/Eastern off-by-one between midnight UTC and ~5 AM UTC.
- **VP word-boundary fix** — Filter fallback now uses `/\bvp\b/` regex instead of `'vp '` (trailing space). Catches "VP" at end of string and other edge cases.
- **Start date validation fix** — Added month (01–12) and day (01–31) range check before `Date()` constructor to prevent calendar rollover from bypassing the NaN check.
- **Puppeteer dead-slot fix** — `_releaseSlot` now re-queues failed waiters to front of queue instead of silently discarding them, preventing dead browser slots.
- **Sheets append fix** — Replaced manual column-A row counting + `values.update()` with `values.append()`. Immune to blank company name rows that previously caused silent overwrites.
- **Sheets AudienceLab path** — When `AUDIENCELAB_AIRTABLE_BASE_ID` is set, Workflow 4b syncs from in-memory signals (not Airtable query) to include AudienceLab records from the separate base.
- **`send_missing_to_starfish.js`** — One-time utility to find Airtable records not yet in Google Sheets, append all rows to Sheets (test/dev run only — production skips to avoid double-writing), and send one email card per company to Starfish. BSI companies with multiple contacts show a contact count instead of repeating cards. Run test first, then `NODE_ENV=production` to send to Starfish.
- **`backfill_to_sheets.js`** — One-time utility to rewrite all Google Sheet rows from Airtable from scratch (clears rows 5+, never touches dashboard header rows 1–4). Supports `--dry-run` and `--date YYYY-MM-DD` flags. Use when Sheets is out of sync after a bulk Airtable import.
- **`get_refresh_token.js`** — One-time utility to regenerate a Google OAuth2 refresh token. Run when `invalid_grant` error appears on Sheets writes. Spins up a local server on port 3000, prints an auth URL, captures the redirect, and prints the new token to copy into `.env`.

**Full build additions (as of July–August 2026):**
- **React Dashboard** — Full operational signal dashboard (see Part 2). Deployed on Vercel. All 6 pages live: `/`, `/login`, `/reset-password`, `/signals`, `/signals/:id`, `/add-contact`.
- **HubSpot CRM Integration** — Full 10-touch Claude email generation pipeline, A/B testing, sequence enrollment, throttle queue. Both Starfish and Claude groups operational.
- **BSI Broadcast Model** — One Airtable record per executive, staggered by `send_day` 1–5 (CMO→CEO→COO→Director→Head of Comms). Universal broadcast search runs across ALL signal types.
- **Prompt Caching** — Two-breakpoint caching on MASTER_PROMPT + SIGNAL_BLOCKS reduces API cost ~80% per email generation batch.
- **7 signal types** — Added Funding to the core signal pipeline.
- **Email sequence lengths** — Website Visitor: 9 touches. All other types: 10 touches.
- **`scripts/` maintenance directory** — 30+ utility scripts for auditing, backfilling, fixing, and re-enriching records.

**Email pipeline enforcement additions (as of October 2026):**
- **Three-layer sign-off enforcement** — MASTER_PROMPT instruction + `generateClaudeEmails.js` programmatic guard + `substituteTokens()` guard in all 6 files. Strips hallucinated sender names after "Best,".
- **`{{sender.firstname}}` removed** — Permanently stripped from all `substituteTokens()` calls. Never generated by Claude.
- **`getSenderConfig` fallback** — Changed from `meetingLink: ''` to `meetingLink: null` in 3 backfill scripts to prevent `href=""` broken anchors when no sender is resolved.
- **Permanent Claude-group routing** — BSI→Cole (never alternates), News/Press→Andrew (never alternates). Backfill scripts use local `getSenderConfig()` — never call `getSequenceRoute()`.
- **`zack@starfishbci.com`** — Added to SENDER_CONFIGS for dedicated BCI sequences.
- **Rebrand sequence IDs locked** — Starfish: `310220684`, Claude: `310704131`.
- **`fix_sender_signoff.js`** — Retroactively cleaned 685 contacts of baked-in sender names.
- **`fix_meeting_links.js`** — Fixed 326 contacts (873 wrong links, 71 missing links) for BSI/News/Press groups.
- **`generate_email_subjects_only.js`** — Generated subject lines for 716 contacts.

**HubSpot Enrollment Gate + new signal types (as of November 2026):**
- **HubSpot Enrollment Gate** — `hubspot/hsHttp.js` + `hubspot/enrollmentGate.js` added. Gate guards every contact before any property write. Startup check, circuit breaker, per-run cap, check-before-write. `HS_GATE_MODE=log` (safe; switch to `on` after first confirmed run). `enrollmentQueue.js` updated to call gate.
- **`signal_enroll_status` HubSpot property** — 6-value dropdown: `ready`, `in_workflow`, `enrolled`, `no_route`, `legacy`, `skip`. Created in portal 51558018.
- **Backfill completed** — Pre-Oct-22 signal contacts stamped `legacy` (4,700+). Oct 22–Nov 5 contacts (257) stamped `ready` and sitting in HubSpot waiting for workflow to be turned on.
- **IPO / SEC EDGAR signal type** — 8th signal source. `data/sec_edgar.js` fetches from SEC EDGAR EFTS; `data/sec_classifier.js` classifies IPO filings via Claude Haiku with prompt caching. Added to `workflow_1_fetch_signals.js` as sequential 8th source after the 7-source parallel fetch. Routing: Andrew is sender for both Starfish and Claude groups. Env: `IPO_STARFISH_SEQ_ID`, `IPO_CLAUDE_SEQ_ID` (values pending — Cole/Zack to create sequences).
- **Competitive Arena signal type (infrastructure)** — Detection code at `data/competitive_arena_detector.js`. Routing added to `sequenceRouting.js` (Cole only). Env: `COMPETITIVE_ARENA_STARFISH_SEQ_ID`, `COMPETITIVE_ARENA_CLAUDE_SEQ_ID` (real IDs pending). Detection logic blocked pending Zack/Cole definition of what "Competitive Arena" means in an SEC filing.
- **PE Acquisitions** — `data/pe_firms.js` reference data added. Full signal type build pending (next prompt after Competitive Arena manual steps are complete).
- **ESM conversion** — All `.cjs` files converted to `.js` ESM modules. Project is fully `"type": "module"`. `.cjs` stubs replaced with error-throwing files. `TELEGRAM_DISABLED=true` guard added to `enrollmentGate.js` to prevent test suites from firing real Telegram alerts.
- **SEC Run Log Airtable table** — PENDING: separate table must be created in the same base before SEC EDGAR goes live. Columns: Last Run Date, Filings Fetched, Errors. Table ID must be set in `AIRTABLE_SEC_RUN_LOG_TABLE_ID`.

**Not in Phase 1 scope (future full build):**
- DesignRush email parser (still not built)

---

---

# Part 2: Starfish Signal Dashboard (Production / Live)

This section defines the React dashboard built on top of the signal monitor. The signal monitor (Part 1) writes signals to Airtable on Railway — this dashboard provides the operational command center for review, qualification, enrichment, manual contact ingestion, and CRM synchronization.

**Project:** Starfish Signal Dashboard
**Client:** Starfish Co. (David Kessler, Zack Kessler, Andrew Bell, Cole Straughn)
**Developer:** Gideon Awotuyi
**Branch:** `react-dashboard` / `main`
**Purpose:** A React web dashboard so David, Zack, Andrew, and Cole can review AI-detected intent signals across all 7 signal types, manage their outreach status, inspect Claude email drafts, perform inline field editing, manage manual contact ingestion, and push individual contacts or companies to HubSpot — all in one centralized interface.

---

## 1. What the App Does and Who Uses It

The Starfish Signal Monitor detects companies that may need Starfish's branding services — based on job changes, M&A activity, funding events, rebrands, press releases, website visits, and brand strategy intent across 6 external data sources. It saves those signals to an **Airtable database** on the production pipeline schedule (Mondays, Wednesdays, and Thursdays at 6:40 AM EST; cron `40 6 * * 1,3,4`).

This dashboard is the front door to that data. It is used by four team members:

- **Andrew Bell** — Outreach Director. Reviews signals daily, updates outreach status, edits contact data, and triggers HubSpot sequence pushes.
- **Cole Straughn** — Outreach Director. Reviews signals daily, updates outreach status, edits contact data, and triggers HubSpot sequence pushes.
- **David Kessler** — Co-founder. Reviews signal quality, monitors inbound volume, and evaluates Claude messaging.
- **Zack Kessler** — Co-founder. Reviews signal quality, monitors inbound volume, and evaluates Claude messaging.

All four log in with email + password via Supabase Auth.

**The dashboard does NOT generate signals.** It reads, displays, enriches, and manages signals that the Railway signal monitor pipeline has saved to Airtable. It also supports manual contact creation and direct CRM sync.

---

## 2. Dashboard Workflows

### Workflow 1: Login & Session Management
- User visits `/login`
- Enters email + password
- Supabase Auth validates credentials (`signInWithPassword()`)
- On success → redirect to `/signals`
- On failure → shows inline user-friendly error message (mapped from Supabase errors, never raw technical strings)
- Session persisted in localStorage by `@supabase/supabase-js` — user stays logged in across page refreshes
- Users receiving password recovery emails from Supabase Auth are intercepted by `RecoveryRedirect` in `App.jsx` and seamlessly routed to `/reset-password`
- Already-logged-in users visiting `/login` are automatically redirected to `/signals`

### Workflow 2: View Signals Table (Main View)
- User lands on `/signals` (protected — unauthenticated users redirected to `/login`)
- React calls `GET /api/signals` on mount → Express queries Airtable `Signals` table (with in-memory 5-minute caching and background cache warming on server boot)
- Table columns:
  - **Company Name** (with data pills for revenue, funding stage, and industry)
  - **Signal Type badge** (color-coded per signal type across all 7 types)
  - **Priority badge** (🔴 HIGH, 🟡 MEDIUM, ⚪ LOW)
  - **Contact Name + Title** (parsed from `contact_info` block)
  - **Date Detected** (formatted Eastern Time date)
  - **Status chip** (`New`, `In Progress`, `Contacted`, `Won`, `Not a Fit`)
  - **HubSpot Push button** (Push to HubSpot / Pushing... / Pushed ✓)
- **Stats Bar** at top: shows today's total signals, HIGH count, MEDIUM count, and LOW count (based on `date_detected` matching today Eastern Time; updates with full dataset counts)
- **Filters**: Signal Type multi-select and Priority multi-select — filtered client-side instantly without extra network calls
- **Sort**: Date Detected (default: newest first) or Priority (HIGH → MEDIUM → LOW) — client-side
- Click any row → navigates to `/signals/:id`
- Loading state: animated skeleton rows
- Empty state: clean, branded illustration when filters yield no matches

### Workflow 3: View Signal Detail & Inline Editing
- User clicks a table row → navigates to `/signals/:id`
- React calls `GET /api/signals/:id` → Express returns full signal record from Airtable
- **Validation Status Banner**:
  - React calls `GET /api/signals/:id/validate` on mount
  - Inspects whether signal is missing critical fields needed for HubSpot push (verified email, company name, valid industry, acquired company for M&A, sector for Funding)
  - If invalid, displays a prominent amber warning banner detailing missing requirements and offering one-click inline fix tools
- **Inline Field Editing**:
  - Reps can edit missing or placeholder data directly without leaving the page:
    - `Industry` (calls `PATCH /api/signals/:id/field`)
    - `Acquired Company` (calls `PATCH /api/signals/:id/acquired-company`)
    - `Acquired Company Industry` (calls `PATCH /api/signals/:id/field`)
  - Server validates against strict allowlist (`['industry', 'acquired_company', 'acquired_company_industry']`) to prevent unauthorized field mutation
  - Instant optimistic UI update with server persistence confirmation
- **Manual Contact Editor / Inline Add Contact Form**:
  - If a signal has no contact info, renders an inline `AddContactForm`
  - Reps can add Name, Title, Email, LinkedIn URL, and Acquired Company
  - Calls `PATCH /api/signals/:id/contact` and updates Airtable `Contact Info` block in pipeline format
- **Universal Broadcast Contacts Table**:
  - Displays sibling broadcast contacts scheduled across Send Days 1–5
  - Columns: Send Day (`Day 1` ... `Day 5`), Contact Name, Job Title, Verified Email (clickable `mailto:`), LinkedIn URL
  - **Individual Push Action**: Each contact row features an independent "Push Contact" button calling `POST /api/signals/:id/push-contact`, allowing reps to selectively push specific executives without pushing all contacts at once
- **Layout & Intelligence Content**:
  - Left column: Company header (name, badges, revenue, funding, detected date), signal trigger details box, Claude brief ("AI Analysis" with teal accent), contact approach, source URL ("View Source →"), Airtable metadata grid
  - Right column: Primary contact card, Status dropdown, HubSpot push button, broadcast contacts table
- Back button: `navigate(-1)` to preserve active table filters and scroll position

### Workflow 4: Update Signal Status
- User changes status dropdown on Signals Table row or Signal Detail view
- Allowed statuses: `New` → `In Progress` → `Contacted` → `Won` → `Not a Fit`
- Immediate optimistic UI update + background call to `PATCH /api/signals/:id/status`
- On success: "Saved ✓" confirmation appears for 2 seconds
- On failure: reverts dropdown to previous value and displays inline error

### Workflow 5: Push Signal to HubSpot
- User clicks "Push to HubSpot" on Table or Detail view
- Pre-flight validation executes
- Button transitions to "Pushing..." state and disables to prevent duplicate submissions
- Calls `POST /api/signals/:id/push-to-hubspot`
- Express executes centralized `pushSignalToHubSpot()` engine:
  - Dedupes contact via HubSpot Search API
  - Ingests or updates Contact record with 13 custom Starfish properties (`signal_data`, `signal_priority`, `hubspot_pushed_date`, `website`, `signal_brief`, `company_industry`, `acquired_company`, etc.)
  - Associates Contact with Company object
  - Sets `HubSpot Pushed = true` in Airtable
- On success (200/201 or 409 already exists): button permanently changes to "Pushed to HubSpot ✓" (green) and is permanently disabled
- On failure: displays actionable error banner and re-enables button for retry

### Workflow 6: Manual Contact Creation (`/add-contact`)
- Standalone manual contact ingestion interface accessible via sidebar nav link
- Allows reps to manually enter high-priority executive contacts discovered via LinkedIn, networking, or inbound channels
- Form fields:
  - First Name, Last Name, Job Title
  - Corporate Email Address (validated against regex and corporate domain rules)
  - LinkedIn URL
  - Company Name, Company Website
  - Industry, Signal Type (all 7 types supported), Priority (`HIGH`, `MEDIUM`, `LOW`)
  - Notes / Signal Details (up to 2,000 characters)
  - Acquired Company (mandatory if signal type is `M&A Activity`)
- Validation:
  - Client-side checks: complete names (`isNameComplete`), corporate email validation (`isEmailDomainValid` rejects `@gmail.com`, `@yahoo.com`, etc.)
  - Server-side validation: complete field verification in `POST /api/contacts/add`
- Persistence & CRM Sync:
  - Step 1: Creates record directly in Airtable `Signals` table with Title Case keys
  - Step 2: Automatically pushes contact to HubSpot CRM via Search + Create/Update API, sets custom signal properties, marks Airtable record `HubSpot Pushed = true`, and returns clickable `hubspotContactUrl` (`https://app.hubspot.com/contacts/51558018/contact/...`)

### Workflow 7: Password Recovery (`/reset-password`)
- Dedicated standalone view for user password recovery
- Intercepts Supabase Auth recovery token from URL fragment (`#access_token=...&type=recovery`) via `RecoveryRedirect` in `App.jsx`
- Validates password strength (minimum 6 characters) and match confirmation
- Calls `supabase.auth.updateUser({ password })`
- On success: displays green confirmation and redirects user to `/login`
- On failure: displays actionable error message

---

## 3. Dashboard Tools and Services

| Tool | Role |
|------|------|
| React 18 (Vite) | Frontend Single Page Application — high-performance component architecture |
| React Router v6 | Client-side routing between public, authenticated, and recovery pages |
| Axios | HTTP client for Express backend communication (`withCredentials: true`, CSRF header) |
| Node.js + Express | Backend API server — queries Airtable, executes HubSpot CRM pushes, handles contact creation |
| Airtable | **Primary data store** — base `appqr1HuoCv37loST`, table `tblYDV2IQ6dsPnmfI`. Express reads/writes via official `airtable` SDK. React NEVER talks to Airtable directly. |
| Supabase Auth | **Authentication only** — email + password login, session persistence in localStorage, password recovery tokens. No signal data stored in Supabase. |
| HubSpot Private App | Receives pushed contacts via REST API (`HUBSPOT_TOKEN` / `HUBSPOT_PRIVATE_APP_TOKEN`) with 13 custom properties |
| Compression (Gzip) | Express middleware compressing JSON responses by 85–90% (shrinks 6MB payload to ~500KB) |
| Express Rate Limit | API rate limiter enforcing 120 requests per minute per IP |
| Error Boundary | React error boundary wrapping router tree to catch unhandled rendering exceptions gracefully |
| Vercel | Production hosting for React frontend SPA |
| Railway | Production hosting for Express backend API (monorepo root alongside signal monitor pipeline) |

> **Critical architecture note:** Signal data lives in **Airtable**, NOT Supabase. Supabase is used exclusively for authentication. This was confirmed during Phase 11 build when all 1,000+ signals were already in Airtable from the signal monitor pipeline. The Express server communicates directly with Airtable using `AIRTABLE_API_KEY`.

---

## 4. Pages and Routes

| Route | Page | File | Auth Required | Purpose |
|-------|------|------|---------------|---------|
| `/` | Landing page | `src/pages/Home.jsx` | No | Public marketing landing page with brand hero, signal types showcase, and how it works |
| `/login` | Login page | `src/pages/Login.jsx` | No | Premium two-column login form with password show/hide and auto-redirect if session active |
| `/reset-password` | Password recovery | `src/pages/ResetPassword.jsx` | No | Standalone password update page intercepting Supabase Auth recovery tokens |
| `/signals` | Signals table | `src/pages/SignalsTable.jsx` | Yes | Main operational dashboard with real-time stats, multi-select filters, and sorting |
| `/signals/:id` | Signal detail view | `src/pages/SignalDetail.jsx` | Yes | Comprehensive signal view with validation banner, inline field editing, manual contact form, and broadcast contacts |
| `/add-contact` | Manual contact creation | `src/pages/AddContact.jsx` | Yes | Manual contact ingestion form with corporate domain checks and instant HubSpot sync |

**Routing Guards & Error Handling:**
- Any unauthenticated attempt to access `/signals`, `/signals/:id`, or `/add-contact` immediately redirects to `/login`.
- Wildcard route (`*`) redirects unknown paths to `/`.
- `RecoveryRedirect` in `App.jsx` listens for hash fragments containing `type=recovery` or `access_token` and automatically redirects to `/reset-password`.
- Root application wrapped in `<ErrorBoundary>` to catch runtime errors and offer one-click app reload without white-screen crashes.

---

## 5. Data Model

### Airtable Table: `Signals` (base `appqr1HuoCv37loST`, table `tblYDV2IQ6dsPnmfI`)

The Airtable `Signals` table serves as the single source of truth for all pipeline signals and dashboard modifications. Fields use Title Case in Airtable and are mapped to snake_case by `server/lib/airtable.js` `mapRecord()`.

| Airtable Field (Title Case) | JS Key (snake_case) | Type | Description |
|-----------------------------|---------------------|------|-------------|
| `Company Name` | `company_name` | Single line text | Company display name |
| `Signal Type` | `signal_type` | Single select | `Job Change`, `M&A Activity`, `Brand Strategy Intent`, `Website Visitor`, `News/Press`, `Rebrand`, `Funding` |
| `Signal Details` | `signal_details` | Long text | Narrative details of triggering event |
| `Contact Info` | `contact_info` | Long text | Formatted multi-line text block (Name, Title, Email, LinkedIn). Parsed by `parseContactInfo()` |
| `Company Revenue` | `company_revenue` | Number | Annual revenue in USD (formatted as `$250M`, `$1.2B` in UI) |
| `Company Funding Stage` | `company_funding_stage` | Single line text | e.g. `Series A`, `Series B`, `Seed`, `Debt Financing` |
| `Industry` | `industry` | Single line text | Company's primary industry (inline editable via dashboard) |
| `Date Detected` | `date_detected` | Date | YYYY-MM-DD, Eastern Time |
| `Priority` | `priority` | Single select | `HIGH`, `MEDIUM`, `LOW` |
| `Brief` | `brief` | Long text | Claude-generated analysis of why signal matters to Starfish |
| `Contact Approach` | `contact_approach` | Long text | Suggested outreach angle and timing strategy |
| `Source URL` | `source_url` | URL | Link to original news article, press release, or LinkedIn post |
| `Status` | `status` | Single select | `New`, `In Progress`, `Contacted`, `Won`, `Not a Fit` (dashboard writes this) |
| `HubSpot Pushed` | `hubspot_pushed` | Checkbox | `true` when pushed to HubSpot CRM |
| `Send Day` | `send_day` | Number | Broadcast sequence scheduling (Days 1–5) |
| `Created At` | `created_at` | Created time | System creation timestamp |
| `Acquired Company` | `acquired_company` | Single line text | Acquired company name for M&A signals (inline editable) |
| `Acquired Company Industry` | `acquired_company_industry` | Single line text | Acquired entity industry sector (inline editable) |
| `Bespoke` | `bespoke` | Checkbox | Marked `true` for bespoke high-value signals |
| `Bespoke Reason` | `bespoke_reason` | Single line text | Explanation of bespoke qualification |
| `Claude Generated` | `claude_generated` | Checkbox | `true` when 7-touch Claude email sequence has been drafted |
| `Claude Generated At` | `claude_generated_at` | Single line text | ISO timestamp of Claude generation |
| `AB Test Group` | `ab_test_group` | Single line text | Sequence split: `claude` vs `starfish` |
| `Proof Clients` | `proof_clients` | Single line text | JSON array or comma-separated list of relevant case studies |
| `Email 1 Subject` ... `Email 7 Body` | `email_1_subject` ... `email_7_body` | Long text | Multi-touch cold outreach email copy generated by Claude 3.5 Sonnet |

### Universal Broadcast Contacts Architecture
Broadcast contacts are scheduled across Send Days 1 through 5. When `GET /api/signals/:id` is called, the server calls `getBSIBroadcastContacts(companyName)`, which retrieves all sibling records for that company across all signal types. Contacts are parsed into structured objects (`{ id, send_day, name, title, email, linkedin }`). The dashboard renders these in an interactive table where each contact can be individually inspected or pushed.

### Supabase Auth Data Model
Supabase is used exclusively for identity and authentication.
- Auth Users: `david@starfishco.com`, `zack@starfishco.com`, `andrew@starfishco.com`, `cole@starfishco.com`
- Client: Initialized with `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` in frontend only
- Server: Express server has no Supabase dependencies; all data operations target Airtable and HubSpot

---

## 6. API Routes (Express Backend)

The Express backend runs on port 4000 (or `PORT` on Railway) and exposes REST endpoints secured with CORS, rate limiting, and CSRF protection headers.

### Security & Optimization Middleware
- **Compression**: `app.use(compression())` compresses all responses (JSON payload reduced by ~85–90%).
- **CORS**: Enforces origin matching against `http://localhost:5173` and `FRONTEND_URL` with credentials support.
- **Rate Limiting**: Restricts requests to 120 calls per minute per IP via `express-rate-limit`.
- **CSRF Protection**: All `POST` and `PATCH` requests must include the header `X-Requested-With: XMLHttpRequest`.
- **In-Memory Caching**: `getAllSignals()` and `getBSIBroadcastContacts()` cache records in memory for 5 minutes with a background pruner running every 10 minutes.

### Endpoint Catalog

#### System Health
- **`GET /health`**
  - Returns: `{ status: "ok" }`

#### Signals Management (`/api/signals`)
- **`GET /api/signals`**
  - Query parameters: `types` (comma-separated), `priorities` (comma-separated), `limit` (max 10,000)
  - Returns: `{ signals: [...], total: number }`
  - Utilizes 5-minute cache with instant memory resolution.

- **`GET /api/signals/:id`**
  - Returns: `{ signal: { ...record, bsi_contacts: [...] } }`
  - Fetches sibling broadcast contacts automatically. Returns 404 if record ID is invalid or missing.

- **`PATCH /api/signals/:id/status`**
  - Body: `{ status: "In Progress" }`
  - Validates status against `['New', 'In Progress', 'Contacted', 'Won', 'Not a Fit']`.
  - Updates Airtable and returns `{ success: true }`.

- **`PATCH /api/signals/:id/field`**
  - Body: `{ field: "industry", value: "Software" }`
  - Validates `id` against `^rec[A-Za-z0-9]{10,17}$`.
  - Enforces strict field allowlist: `['industry', 'acquired_company', 'acquired_company_industry']`.
  - Max length: 200 characters.
  - Returns: `{ success: true }`.

- **`PATCH /api/signals/:id/acquired-company`**
  - Body: `{ acquired_company: "Acme Corp" }`
  - Updates acquired company field on M&A signals. Returns `{ success: true, acquired_company: string }`.

- **`PATCH /api/signals/:id/contact`**
  - Body: `{ name, title, email, linkedin }`
  - Validates that at least name or email is provided, and checks email regex syntax.
  - Builds formatted multi-line `Contact Info` text block and writes to Airtable.
  - Returns: `{ success: true, contact_info: string }`.

#### HubSpot Integration (`/api`)
- **`GET /api/signals/:id/validate`**
  - Pre-flight readiness check for HubSpot push.
  - Validates contact email presence, company name, real industry (rejects missing or "Unknown"), acquired company for M&A signals, and industry sector for Funding signals.
  - Returns: `{ ready: boolean, missing_fields: string[] }`.

- **`POST /api/signals/:id/push-contact`**
  - Body: `{ contactEmail, contactName, contactTitle, sendDay, linkedinUrl }`
  - Pushes a specific broadcast contact from the contacts array to HubSpot.
  - Resolves rep assignment, custom properties, and sequence routing.
  - Returns: `{ success: true }`.

- **`POST /api/signals/:id/push-to-hubspot`**
  - Full signal push endpoint.
  - Validates signal ID, guards against duplicate push (`hubspot_pushed === true`), extracts contact details, and executes `pushSignalToHubSpot()`.
  - Sets `HubSpot Pushed = true` in Airtable on success.
  - Returns: `{ success: true, hubspot_id: string }`.

#### Contact Ingestion (`/api/contacts`)
- **`POST /api/contacts/add`** (aliased to **`POST /api/contacts/manual`**)
  - Body: `{ firstName, lastName, email, title, companyName, companyWebsite, industry, signalType, priority, notes, acquiredCompany }`
  - Server-side validation of all mandatory fields, corporate email domain check, and URL syntax.
  - Step 1: Saves record to Airtable `Signals` table with Title Case keys.
  - Step 2: Ingests contact into HubSpot CRM via Search + Create/Update API, sets 13 custom signal properties, marks Airtable record `HubSpot Pushed = true`, and returns direct CRM link (`hubspotContactUrl`).
  - Returns: `{ success: true, signalId: string, hubspot_id: string, hubspotContactUrl: string, action: "created" | "updated" }`.

---

## 7. Dashboard Environment Variables

### Frontend (`starfish-dashboard/.env`)
```bash
VITE_SUPABASE_URL=https://ajqhtmksrmbaxdklawrm.supabase.co
VITE_SUPABASE_ANON_KEY=sb_publishable_...
VITE_API_URL=http://localhost:4000
```

### Backend (`starfish-dashboard/server/.env`)
```bash
AIRTABLE_API_KEY=pat...
AIRTABLE_BASE_ID=appqr1HuoCv37loST
AIRTABLE_TABLE_NAME=tblYDV2IQ6dsPnmfI
HUBSPOT_TOKEN=pat-na1-...
HUBSPOT_PRIVATE_APP_TOKEN=pat-na1-...
PORT=4000
FRONTEND_URL=http://localhost:5173
```

**Security Rules:**
- `VITE_` variables are bundled into client-side JavaScript. Only public, anon keys and URLs belong here.
- `AIRTABLE_API_KEY` and `HUBSPOT_TOKEN` must NEVER be placed in the frontend bundle or committed to Git.
- Server validates that required environment variables are set on boot; fails fast with descriptive errors if keys are missing.

---

## 8. Dashboard Definition of Done (Full Implementation Verification)

**Authentication & Recovery**
- [x] Email + password login works via Supabase Auth (`signInWithPassword`)
- [x] Invalid credentials display friendly, non-technical error messages
- [x] Session persists across browser tabs and page refreshes via localStorage
- [x] Unauthenticated access to protected routes (`/signals`, `/signals/:id`, `/add-contact`) redirects to `/login`
- [x] Standalone password recovery view (`/reset-password`) handles token verification and password updates
- [x] `RecoveryRedirect` intercepts password recovery tokens and routes directly to `/reset-password`

**Signals Table**
- [x] All signals load from Airtable via Express API with 5-minute in-memory caching
- [x] Displays Company Name, Signal Type badge (7 types), Priority badge, Contact Name + Title, Date Detected, Status chip, and HubSpot Push button
- [x] Multi-select client-side filtering by Signal Type and Priority
- [x] Client-side sorting by Date Detected (default: newest first) and Priority (HIGH → MEDIUM → LOW)
- [x] Row click navigates to `/signals/:id` while preserving filter state
- [x] Animated skeleton loading state and branded empty state illustration

**Stats Bar**
- [x] Displays total today, HIGH, MEDIUM, and LOW counts based on Eastern Time
- [x] Counts reflect full dataset regardless of active UI filters

**Signal Detail View**
- [x] Comprehensive display: company header, data pills, signal trigger box, Claude brief, contact approach, source URL, metadata grid
- [x] Clickable `mailto:` email link and external LinkedIn link
- [x] **Validation Status Banner**: calls `GET /api/signals/:id/validate` on mount and warns of missing fields
- [x] **Inline Field Editing**: allows direct editing of `industry`, `acquired_company`, and `acquired_company_industry` with allowlist enforcement
- [x] **Manual Contact Form**: inline form to add or replace contact details calling `PATCH /api/signals/:id/contact`
- [x] **Universal Broadcast Contacts Table**: lists sibling broadcast contacts across Send Days 1–5
- [x] **Individual Contact Push**: independent push button per broadcast contact calling `POST /api/signals/:id/push-contact`

**Manual Contact Creation (`/add-contact`)**
- [x] Standalone page with full validation for executive contact entry
- [x] Corporate domain validation and name completeness checks
- [x] Saves record directly to Airtable `Signals` table
- [x] Automatically pushes contact to HubSpot CRM with custom properties and returns clickable CRM link

**HubSpot Integration**
- [x] 1-click push to HubSpot CRM with pre-flight field validation
- [x] Button states: `Push to HubSpot` → `Pushing...` → `Pushed ✓` | `Retry`
- [x] Prevents double-pushing; permanently disables button once pushed
- [x] Handles HubSpot 409 (contact exists) gracefully as a successful update
- [x] Ingests 13 custom properties and associates Contact with Company

**Application Resilience & Design**
- [x] `ErrorBoundary` wraps router tree, catching runtime errors gracefully
- [x] Starfish brand design system: `#004b5c` deep teal, `#6da3ab` light teal, `#f5f7f8` light background, `#ffffff` card surface
- [x] Inter font for UI typography and JetBrains Mono for structured data values
- [x] Fully responsive layout down to mobile screens (< 1024px collapsible sidebar drawer)

---

## 9. Dashboard File Structure (as built)

```
starfish-dashboard/
├── index.html                          ← Google Fonts: Inter wght@300;400;500;600;700 + JetBrains Mono
├── vite.config.js                      ← Vite configuration with React plugin
├── package.json                        ← Dependencies (@supabase/supabase-js, react-router-dom, axios, etc.)
├── src/
│   ├── pages/
│   │   ├── Home.jsx                    ← Public landing page (/) — brand hero, signal types showcase
│   │   ├── Login.jsx                   ← Premium two-column login (/login) with password show/hide
│   │   ├── ResetPassword.jsx           ← Standalone password recovery (/reset-password)
│   │   ├── SignalsTable.jsx            ← Main signals list (/signals) inside Layout shell
│   │   ├── SignalDetail.jsx            ← Signal detail view (/signals/:id) with validation banner & inline editing
│   │   └── AddContact.jsx              ← Manual contact ingestion (/add-contact) with instant HubSpot sync
│   ├── components/
│   │   ├── Layout.jsx                  ← Responsive sidebar shell wrapping authenticated pages
│   │   ├── StatsBar.jsx                ← Today's signal metrics (Total, HIGH, MEDIUM, LOW)
│   │   ├── SignalTypeBadge.jsx         ← Color-coded chip for all 7 signal types
│   │   ├── PriorityBadge.jsx           ← 🔴 HIGH, 🟡 MEDIUM, ⚪ LOW priority chips
│   │   ├── StatusDropdown.jsx          ← New / In Progress / Contacted / Won / Not a Fit dropdown
│   │   ├── HubSpotButton.jsx           ← Push / Pushing... / Pushed ✓ / Retry button
│   │   ├── FilterBar.jsx               ← Signal type & priority multi-select filter chips
│   │   ├── ProtectedRoute.jsx          ← Auth guard redirecting unauthenticated users to /login
│   │   └── ErrorBoundary.jsx           ← React error boundary catching render exceptions gracefully
│   ├── lib/
│   │   ├── supabase.js                 ← Supabase client (anon key, Auth only)
│   │   ├── api.js                      ← Axios instance (baseURL Express backend, CSRF headers)
│   │   └── parseContact.js             ← Contact text block parser extracting structured fields
│   ├── App.jsx                         ← Router tree, RecoveryRedirect, and ErrorBoundary wrapper
│   └── main.jsx                        ← Application entry point
├── server/
│   ├── app.js                          ← Express application setup: CORS, gzip compression, rate limiter, CSRF
│   ├── server.js                       ← Express entry point: port listening & cache warming
│   ├── routes/
│   │   ├── signals.js                  ← GET /api/signals, GET /api/signals/:id, PATCH status/field/contact
│   │   ├── hubspot.js                  ← GET validate, POST push-contact, POST push-to-hubspot
│   │   └── contacts.js                 ← POST /api/contacts/add and /manual (Airtable + HubSpot sync)
│   ├── lib/
│   │   ├── airtable.js                 ← Airtable SDK client: mapRecord, caching, queries, updates
│   │   └── parseContact.js             ← Server-side contact parsing utility
│   ├── package.json                    ← Server dependencies (express, airtable, compression, etc.)
│   └── .env                            ← Server environment variables (Airtable PAT, HubSpot Token, Port)
├── .env                                ← Frontend environment variables (Vite Supabase keys, API URL)
└── .env.example
```

---

## 10. Dashboard Pages & Component Specifications

### Home.jsx — Landing Page (`/`)
- Public marketing landing page introducing Starfish Signal Intelligence.
- Fixed 64px top nav (`#004b5c`) with wordmark and "Sign In →" CTA button.
- Hero section: decorative eyebrow label, 56px headline, subheadline, CTA to `/login`, and 3-stat metric row (6 Data Sources, Mon/Wed/Thu Pipeline, 7 Signal Types).
- Animated scroll bounce chevron fading out after 100px scroll.
- Signal Types Grid: 6 cards showcasing signal classifications with `<SignalTypeBadge>` and clear descriptions.
- How It Works: 4 sequential step cards explaining multi-source detection, Claude enrichment, human review, and HubSpot sequence routing.
- Branded footer (`#2d2d2d`).

### Login.jsx — Premium Two-Column Login (`/login`)
- Rebuilt two-column layout (40% deep teal left column, 60% off-white right column).
- Left column: Starfish wordmark, decorative philosophy quote in Inter Light, and agency proof metrics (500+ Brands, 20+ Years, 6 Data Sources).
- Right column: Clean white authentication card with "Welcome back." greeting.
- Features:
  - Enter on email advances focus to password input.
  - Password input includes inline eye SVG toggle for show/hide with 44px padding-right.
  - Enter on password submits credentials via `supabase.auth.signInWithPassword()`.
  - CSS rotating spinner inside button during authentication.
  - Error messages mapped to human-friendly strings; cleared automatically on next keystroke.
  - Auto-redirect: logged-in users with active sessions immediately navigate to `/signals`.

### ResetPassword.jsx — Password Recovery View (`/reset-password`)
- Dedicated standalone view for user password recovery.
- Intercepts Supabase Auth recovery tokens from URL fragment (`#access_token=...&type=recovery`).
- Validates password length (≥ 6 characters) and match confirmation.
- Submits update via `supabase.auth.updateUser({ password })`.
- On success: shows confirmation checkmark and auto-redirects to `/login`.

### AddContact.jsx — Manual Contact Ingestion (`/add-contact`)
- Accessible to authenticated team members via the sidebar navigation.
- Ingestion form: First Name, Last Name, Title, Email, LinkedIn URL, Company Name, Website, Industry, Signal Type, Priority, Notes, Acquired Company (mandatory for M&A).
- Validates corporate email domains (rejects free providers like `@gmail.com`) and complete names.
- Submits to `POST /api/contacts/add`.
- Saves to Airtable `Signals` table and automatically creates/updates contact in HubSpot CRM with 13 custom properties.
- Displays immediate success banner with clickable direct link to HubSpot Contact record (`https://app.hubspot.com/contacts/51558018/contact/...`).

### SignalsTable.jsx — Operational Table View (`/signals`)
- Authenticated primary table view rendering all detected intent signals.
- StatsBar at top displaying today's total signals, HIGH, MEDIUM, and LOW counts.
- FilterBar providing multi-select toggle chips for Signal Types and Priorities.
- Table columns: Company, Signal Type, Priority, Contact, Date Detected, Status, HubSpot Push.
- Client-side sorting and instant multi-filter execution.
- Skeleton rows during data fetching; clean empty state when no records match.

### SignalDetail.jsx — Comprehensive Signal View (`/signals/:id`)
- Deep-dive view for individual signal review and outreach staging.
- **Validation Status Banner**: queries `GET /api/signals/:id/validate` on mount. If signal has missing fields, renders an amber alert banner listing all incomplete requirements.
- **Inline Field Editors**: reps can click "Edit" or "Add" on `Industry`, `Acquired Company`, or `Acquired Company Industry` to update Airtable instantly via `PATCH /api/signals/:id/field` or `PATCH /api/signals/:id/acquired-company`.
- **Manual Contact Editor**: inline form to add or replace contact information via `PATCH /api/signals/:id/contact`.
- **Broadcast Contacts Table**: interactive listing of sibling broadcast contacts across Send Days 1–5 with individual "Push Contact" buttons calling `POST /api/signals/:id/push-contact`.
- Left column: Company profile, signal trigger box, Claude brief ("AI Analysis"), contact approach, source URL, and Airtable metadata grid.
- Right column: Contact card, Status dropdown, and primary HubSpot push button.

### ErrorBoundary.jsx — Application Protection
- Class component wrapping the entire React component tree in `App.jsx`.
- Catches unhandled JavaScript rendering exceptions.
- Renders a branded fallback screen with "Reload Application" button, preventing full whiteout crashes.

---

## 11. Supabase Users & Authentication

Four user accounts are configured in Supabase Auth:

| Name | Email | Role |
|------|-------|------|
| David Kessler | david@starfishco.com | Co-founder — reviews signals & Claude messaging |
| Zack Kessler | zack@starfishco.com | Co-founder — reviews signals & Claude messaging |
| Andrew Bell | andrew@starfishco.com | Outreach Director — reviews signals & triggers HubSpot push |
| Cole Straughn | cole@starfishco.com | Outreach Director — reviews signals & triggers HubSpot push |

**Password Reset Workflow:**
1. Administrator triggers recovery email via Supabase Dashboard → Authentication → Users → "Send password recovery email".
2. User clicks email link containing `#access_token=...&type=recovery`.
3. `RecoveryRedirect` in `App.jsx` intercepts the hash and routes to `/reset-password`.
4. User enters new password and confirms; `supabase.auth.updateUser()` updates credentials.
5. User is redirected to `/login` to sign in.

---

## 12. Dashboard Scope (Current State & Future Roadmap)

### Live in Production (v1 Scope Completed)
- [x] Complete Signals Table with instant client-side filtering (7 signal types, 3 priorities) and sorting
- [x] Signal Detail view with pre-flight Validation Status Banner
- [x] Inline field editing for `industry`, `acquired_company`, and `acquired_company_industry`
- [x] Manual contact editor and inline add contact form on detail view
- [x] Universal Broadcast Contacts table with individual contact push actions
- [x] Manual contact creation page (`/add-contact`) with corporate email checks and instant HubSpot sync
- [x] Dedicated password recovery view (`/reset-password`) and hash redirect handler
- [x] Global React ErrorBoundary catching runtime exceptions
- [x] Express backend with Gzip compression (85–90% payload reduction), rate limiting (120 req/min), and CSRF protection
- [x] Production deployment: React frontend on Vercel, Express backend on Railway

### Future Roadmap (Post-v1 Considerations)
- **Server-Side Pagination**: Cursor-based Airtable pagination if database exceeds 10,000 active records.
- **In-Dashboard Email Composer**: Direct editing and regeneration of Claude email drafts within the dashboard UI.
- **Outreach Performance Analytics**: Webhook integration with HubSpot to display open, click, and reply rates alongside signals.
- **Self-Serve Team Management**: Administrative user management interface within the dashboard.

