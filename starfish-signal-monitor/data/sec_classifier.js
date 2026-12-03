/**
 * data/sec_classifier.js
 *
 * Sends each SEC filing excerpt to Claude Haiku and returns the classified
 * signal_type plus extracted metadata fields.
 *
 * This is the only place in the codebase that calls claude-haiku-4-5-20251001.
 * All other Claude calls use claude-sonnet-4-6.
 *
 * Prompt caching: the system prompt (constant across all filings in a run) is
 * marked cache_control: ephemeral. The filing excerpt is in the user message
 * and is never cached.
 */

import 'dotenv/config';
import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({ apiKey: process.env.CLAUDE_API_KEY || process.env.ANTHROPIC_API_KEY });

let classifierParseFailures = 0;

// The filing type is provided in the user message. Use it to apply the correct definition below.
const CLASSIFIER_SYSTEM_PROMPT = `You are a signal classifier for a B2B marketing agency. You read SEC filing excerpts and classify them into exactly one signal type.

The filing type is provided. Use it to apply the correct definition below.

Signal types:
- Job Change: A C-suite or VP-level executive (CEO, CMO, CRO, CBO, CCO, CPO, VP Marketing, VP Sales) has departed or been newly appointed.
- M&A: The company is acquiring another company, or is being acquired. There is a merger or acquisition announcement.
- Funding: The company is raising capital — Series A, B, or C round, SPAC transaction, private placement, or secondary public offering. An IPO is NOT Funding.
- News/Press: For 8-K filings: The company has rebranded, launched a major new product, won a significant industry award, or announced expansion into a new market. For 10-K/10-Q filings: The company has rebranded, launched a major new product, or won a significant industry award. (Market expansion in annual/quarterly reports is handled by the Competitive Arena detector separately.)
- IPO: The filing is an S-1 AND the text confirms this is a first-time public offering — language like "no public trading market currently exists," "no established trading market," "initial public offering," or similar. The company must NOT already be trading anywhere (not on OTC Markets, pink sheets, or any exchange). If the company is uplisting from OTC to Nasdaq/NYSE, or if the filing does not contain clear "no public market" language, classify as Skip.
- Skip: The filing does not contain a material signal matching any of the above.

Respond in JSON only. No explanation. Format:
{
  "signal_type": "Job Change" | "M&A" | "Funding" | "News/Press" | "IPO" | "Skip",
  "confidence": "high" | "medium" | "low",
  "acquired_company": null,
  "acquirer_company": null,
  "job_title_departed": null,
  "job_title_joined": null,
  "funding_amount": null,
  "ipo_expected_date": null,
  "reason": "one sentence explaining why"
}`;

async function classifyFiling(filing) {
  const userMessage = `Filing type: ${filing.filing_type}
Company: ${filing.company_name}
Date: ${filing.filing_date}

Excerpt:
${filing.filing_excerpt}`;

  try {
    const response = await client.messages.create(
      {
        model:      process.env.CLAUDE_MODEL || 'claude-haiku-4-5-20251001',
        max_tokens: 300,
        system: [
          {
            type:          'text',
            text:          CLASSIFIER_SYSTEM_PROMPT,
            cache_control: { type: 'ephemeral' },
          },
        ],
        messages: [{ role: 'user', content: userMessage }],
      },
      { timeout: 20_000 },
    );

    const raw = response.content[0]?.text || '{}';
    let parsed;
    const cleaned = raw
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```\s*$/, '')
      .trim();
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      const firstBrace = cleaned.indexOf('{');
      const lastBrace  = cleaned.lastIndexOf('}');
      try {
        if (firstBrace !== -1 && lastBrace !== -1) {
          parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
        } else {
          throw new Error('no json object found');
        }
      } catch {
        console.error('[SEC Classifier] JSON parse failed twice for', filing.company_name, '— raw:', raw.slice(0, 300));
        classifierParseFailures++;
        return { signal_type: 'Skip', confidence: 'low', reason: 'JSON parse error' };
      }
    }

    return parsed;
  } catch (err) {
    console.error('[SEC Classifier] Claude error:', err.message);
    return { signal_type: 'Skip', confidence: 'low', reason: 'Claude API error' };
  }
}

async function classifyAllFilings(filings) {
  const classified = [];

  for (const filing of filings) {
    const result = await classifyFiling(filing);

    if (result.signal_type === 'Skip' || result.confidence === 'low') {
      // Drop low-confidence and Skip filings — don't pass to pipeline
      continue;
    }

    classified.push({
      ...filing,
      signal_type:          result.signal_type,
      classifier_confidence: result.confidence,
      classifier_reason:    result.reason,
      // M&A extracted fields
      acquired_company:     result.acquired_company  || null,
      acquirer_company:     result.acquirer_company  || null,
      // Job Change extracted fields
      job_title_departed:   result.job_title_departed || null,
      job_title_joined:     result.job_title_joined   || null,
      // Funding extracted fields
      funding_amount:       result.funding_amount     || null,
      // IPO extracted fields
      ipo_expected_date:    result.ipo_expected_date  || null,
    });
  }

  console.log(`[SEC Classifier] ${classified.length}/${filings.length} filings classified (non-Skip, non-low-confidence)`);
  return classified;
}

export { classifyFiling, classifyAllFilings, classifierParseFailures };
