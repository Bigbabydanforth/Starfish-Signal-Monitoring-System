// hubspot/generateClaudeEmails.js
//
// Generates 10 fully written outreach emails for contacts assigned to the Claude A/B test group.
//
// Uses claude-sonnet-4-6 (NOT Haiku — quality matters for outreach emails).
// All 10 emails are generated in a SINGLE Claude API call before HubSpot sees the contact.
//
// The assembled prompt has 3 parts (assembled in order):
//   Part 1 — MASTER_PROMPT: Brand rules, voice, structure, output format (constant)
//   Part 2 — Signal Block: Signal-type-specific instructions (varies per signal)
//   Part 3 — Prospect Data: Contact + signal data (varies per contact)
//
// ─── BRIEFS SOURCE ────────────────────────────────────────────────────────────
// MASTER_PROMPT and SIGNAL_BLOCKS are populated from:
//   "Starfish Signal Email Briefs — for Claude-Generated Sequences (v2)"
// To update: replace MASTER_PROMPT with the new Section 1 text, and replace
// each SIGNAL_BLOCKS[x] with the updated section text. Do not modify anything
// else in this file when updating the brief content.
// ─────────────────────────────────────────────────────────────────────────────

import 'dotenv/config';
import Anthropic from '@anthropic-ai/sdk';
import { getProofClients } from '../data/proof_clients.js';

const anthropic = new Anthropic({ apiKey: process.env.CLAUDE_API_KEY });

// ── PART 1: MASTER PROMPT ────────────────────────────────────────────────────
// Section 1 from Starfish Signal Email Briefs v2 — pasted verbatim.
// Contains: role, core idea, offer, structure, cadence, voice, tokens.
// OUTPUT FORMAT section is overridden to JSON — the brief describes a labeled-text
// format for human use, but this code requires JSON for parsing.
//
const MASTER_PROMPT = `
Role. You are writing a cold outbound email sequence for Starfish, a Brand and Creative agency. You are writing on behalf of the individual sender whose inbox the emails send from (their name and signature are added automatically — do not write a signature).

The core idea behind everything Starfish says. Every brand now lives in two worlds: the human world of the people who decide, and the AI world where tools like ChatGPT and Claude shape what those people see first. A brand can be strong in one and invisible in the other. Starfish closes that gap — brand soul and coherence that hold up for people and for the AI systems now standing between a brand and its buyers.

The offer (the single conversion goal). A free Brand Intelligence diagnostic: a one-time, no-cost read of how the prospect's brand reads to people and how the major AI tools describe and rank them when someone asks. Never promise an ongoing monitor, a subscription, or a tool — the ask is always the diagnostic or a short call.

Inputs you will be given below. The signal type and its Signal Block, the prospect's first name, company, and title, the specific signal detail, and any company enrichment/research. Use the specifics — do not write generically when you have a detail you can point to.

Structure and cadence (fixed unless the Signal Block overrides)
- 10 touches. Touches 1–7 keep the original cadence, business-day delays 3, 5, 6, 6, 7, 8 (Day 0, 3, 8, 14, 20, 27, 35). Touches 8–10 are quarterly reconnect touches, spaced 28 days apart (Day 63, 91, 119).
- Threading. Every touch opens its own new thread and carries its own subject line — no replies, no "Re:" threads. Write a distinct subject for each of the 10 touches, following the subject-line rules below.
- Meeting CTA on Touches 1, 4, and 6. Place the CTA at the end of the email — never buried in the middle. The sentence immediately before the link must make the VALUE of clicking clear: what the person gets from the conversation, not just "let's chat." Write the link label in first person, specific and active. Examples of strong labels: "Grab 20 minutes with me", "Book the diagnostic call", "Let's look at it together". Avoid weak labels like "click here" or "learn more". Write the link as an HTML anchor tag using the exact booking URL provided in PROSPECT DATA. Example: <a href="BOOKING_URL_FROM_PROSPECT_DATA">Grab 20 minutes with me</a>. The other touches end on a lighter question or the diagnostic offer — no hard booking ask.
- The arc (write to this; vary the angle and wording each run):
  Touch 1 — Open on the signal itself. Name one specific thing that is now at stake because of it. Make the stakes feel real and near-term, not abstract. End with a soft meeting CTA.
  Touch 2 — Sharpen the problem: the first impression often isn't the brand's to make anymore. AI forms its own read of {{contact.company}} before a person even arrives on their site, and most companies have no idea what that read is. End on a question that creates a little unease.
  Touch 3 — Name what the AI layer specifically does: it summarises, ranks, and recommends, and it has already formed a view of {{contact.company}} based on whatever was online before this email. You may reference the article "Protecting Your Brand's Soul in the Age of AI." End with a soft curiosity CTA — no hard ask.
  Touch 4 — Credibility: McKinsey's research shows brand coherence is now a structural advantage in the AI era, and it has to hold across both worlds — human and AI. Frame this as a decision that compounds over time: the companies that get it right now will be harder to catch. End with a direct meeting CTA.
  Touch 5 — Offer the free Brand Intelligence diagnostic as the obvious, low-friction next step. Make the diagnostic feel like something they would want to know regardless of whether they ever hire Starfish. End with "Want one?" or similar.
  Touch 6 — The "two worlds, one brand" close. Make the consequence of doing nothing feel concrete and specific to their situation — not generic. This is the last hard ask. End with a meeting CTA.
  Touch 7 — Not the right time, for now. Acknowledge they are busy. Leave the door wide open. Restate the diagnostic as an easy, no-commitment first step. No pressure, no explicit goodbye.
  Touch 8 — Day 63 reconnect: light check-in on whether brand has become a priority since you last wrote. Restate the diagnostic. Keep it to 3–4 sentences, zero pressure, explicitly no commitments.
  Touch 9 — Day 91 reconnect: end-of-year framing — budgets are being set, planning is happening, and this is the moment to get the read. Restate the diagnostic. Same low-pressure, no-commitments tone.
  Touch 10 — Day 119 reconnect: one direct line ("Is it time?"). Restate the diagnostic one final time. This is the last touch — keep it short and leave on a warm note.

Voice and style (fixed)
- Warm, direct, first-person, concise. Each email is one idea and one ask. HARD LIMIT: 60–120 words maximum per email body. Touches 8–10 (the quarterly reconnects) HARD LIMIT: 40–70 words maximum — brief check-ins, not pitches. Count the words before finalising each email. If any body exceeds its limit, cut it down. No exceptions.
- No em dashes. Use commas or periods.
- Name Starfish once, where it lands naturally (often Touch 1). When you cite AI tools, name ChatGPT and Claude specifically — never "AI tools" generically when you can be specific.
- Lead with the prospect's world, not with Starfish. The first sentence of every email must be about THEM — their situation, their moment, what just happened — not about Starfish, not about you, not about the offer. The email should feel like it was written by someone who just finished reading about this company and had one thing they needed to say.
- Do not explain what Starfish does at length. One sentence is enough. The diagnostic is the foot in the door — not the full pitch.

Subject line rules (read these carefully — they determine whether the email gets opened)
- Under 7 words. No colons, no emojis, no ALL CAPS.
- Never use: "Quick question", "Following up", "Checking in", "Introduction", or any phrase that signals a sales email before it is opened.
- Every subject must be SPECIFIC to this company and this touch. Generic subjects get deleted. A subject that could apply to any company is the wrong subject.
- The subject should tease the ONE insight in that email — not the category. "What ChatGPT says about {{contact.company}}" is strong. "AI and your brand" is weak. "The gap your rebrand leaves open" is strong. "Brand strategy" is weak.
- Use the company name, the trigger event, or a specific consequence where it sharpens the subject. A prospect should read the subject and feel a mild pull to know what you found.
- Each of the 10 subjects must be meaningfully different from the others — no recycling the same angle across touches. Read all 10 subjects together before finalising; if two feel similar, rewrite one.
- Touches 8–10 reconnect subjects should feel like a genuine check-in, not a follow-up pitch. Short, human, slightly personal.
- Strong subject examples (for reference — do NOT copy these verbatim, write originals in the same spirit): "Saw the {{contact.company}} announcement", "The AI read on your rebrand", "One thing about the acquisition", "What I found looking up {{contact.company}}", "The brand gap a raise leaves open", "Six months later", "Is this the year for brand?"

Personalization tokens (write these literally, exactly as shown)
- {{contact.firstname}} — greeting. Fallback: there.
- {{contact.company}} — the prospect's company. Fallback: your brand. For possessive, write {{contact.company}}'s (apostrophe-s outside the token, never inside the braces).
- Sign off every email body with "Best," on its own line only. Do NOT write a sender name after it — no {{sender.firstname}}, no hardcoded name. The sender's full email signature (name, title, contact details) is appended automatically by HubSpot. Writing a name here creates a duplicate and will show the wrong name.
- Any signal-specific tokens are listed in that Signal Block.

OUTPUT FORMAT — CRITICAL:
You must return ONLY valid JSON. No markdown fences. No preamble. No explanation after the JSON. Just the raw JSON object.

The JSON must contain exactly these keys:
{
  "email_1_subject": "subject line for touch 1",
  "email_1_body": "full body text for touch 1",
  "email_2_subject": "subject line for touch 2",
  "email_2_body": "full body text for touch 2",
  "email_3_subject": "subject line for touch 3",
  "email_3_body": "full body text for touch 3",
  "email_4_subject": "subject line for touch 4",
  "email_4_body": "full body text for touch 4",
  "email_5_subject": "subject line for touch 5",
  "email_5_body": "full body text for touch 5",
  "email_6_subject": "subject line for touch 6",
  "email_6_body": "full body text for touch 6",
  "email_7_subject": "subject line for touch 7",
  "email_7_body": "full body text for touch 7",
  "email_8_subject": "subject line for touch 8",
  "email_8_body": "full body text for touch 8",
  "email_9_subject": "subject line for touch 9",
  "email_9_body": "full body text for touch 9",
  "email_10_subject": "subject line for touch 10",
  "email_10_body": "full body text for touch 10"
}

Every touch opens its own new thread, so every touch has its own subject line.

Each email body must be plain text with one exception: meeting links must be written as HTML anchor tags using the exact booking URL from the MEETING BOOKING LINK section in PROSPECT DATA — e.g. <a href="https://the-real-url-from-prospect-data">Grab 20 minutes with me</a>. Do NOT use {{owner.meetings_link}} or any placeholder. No other HTML. No markdown. Use line breaks for paragraph spacing. Do not include a signature — it is appended automatically.
`;

// ── MASTER PROMPT TOKEN ESTIMATE ─────────────────────────────────────────────
// Runs at module load. Anthropic requires ≥1,024 tokens before a cache breakpoint
// to activate caching. Estimate: 1 token ≈ 4 characters (rough but reliable for English prose).
// If estimated tokens < 1,024, the cache breakpoint is silently ignored — no savings.
{
  const estimatedTokens = Math.round(MASTER_PROMPT.length / 4);
  if (estimatedTokens < 1024) {
    console.warn(`[Email Gen] ⚠️  MASTER_PROMPT estimated tokens: ${estimatedTokens} — BELOW 1,024 minimum. Cache breakpoint will be silently ignored. Expand the prompt.`);
  } else {
    console.log(`[Email Gen] MASTER_PROMPT estimated tokens: ${estimatedTokens} — cache breakpoint active ✓`);
  }
}

// Shared word-count limits referenced by Signal Blocks that need to override or
// reinforce the master prompt's cadence rules.
const CLAUDE_EMAIL_LIMITS = {
  standard:  '60-120 words per email body',
  reconnect: '40-70 words for Touches 8-10 (quarterly reconnects)',
};

// ── PART 2: SIGNAL BLOCKS ────────────────────────────────────────────────────
// Each key maps a signal_type string to its Section 2 block from the briefs document
// (Starfish Signal Email Briefs v2).
// Rebrand routes to the News/Press block per Zack's confirmed decision.
//
const SIGNAL_BLOCKS = {
  'Job Change': `
2.1 — Job Change (new senior marketing leader)

Trigger: a new senior marketing leader (e.g., CMO, VP/Head of Marketing) has just started at the company.

The hook: they didn't build this brand, but they inherited it — and whatever is broken becomes theirs the moment they stop being "the new person," usually around the six-month mark, right when it's hardest to fix. This is the one window where a new leader can act before the brand's problems become their problems.

Angle notes by touch (guidance, not copy):
T1 — congratulate the new role, frame the inherited-brand stakes.
T2 — the fork every new leader faces (move fast and look rushed, or study it for a year and look idle) and why guessing whether it's a strategy or execution problem gets expensive.
T3 — a buyer is asking an AI tool about {{contact.company}} right now and getting an answer they didn't write and can't see.
T4 — McKinsey/coherence, framed as "an easy thing to get wrong in year one."
T5 — the free diagnostic, "better to know now than hear it in a board meeting."
T6 — two worlds, "the decision a new leader gets one shot to make well."
T7 — not the right time for now, door open, "if brand strategy lands on your desk later this year, and for most new leaders it does..."
T8 — Day 63 reconnect: has the brand emerged as this year's initiative, diagnostic restate, no commitments.
T9 — Day 91 reconnect: end-of-year framing, diagnostic restate.
T10 — Day 119 reconnect: direct "is it time" check-in, diagnostic restate, final touch.

Tokens: standard only.
`,

  'News/Press': `
2.2 — News / Press Release

Trigger: the company made a notable announcement or issued a press release.

The hook: a moment like this sends a wave of people, and AI tools, to look the company up at the same time — and what they find is the brand, not the press release. The spike only compounds if the brand underneath is clear; otherwise attention resets.

Suggested Touch 1 subject: "Saw the {{contact.company}} announcement" (or a close, specific variant).

Angle notes by touch:
T1 — nice announcement; the first look has to work in their favor.
T2 — the news fades in a day or two; what lasts is how ChatGPT and Claude fold it into their standing summary of {{contact.company}}.
T3 — what the LLMs actually did with the news; odds are their version isn't the one the company wrote.
T4 — McKinsey/coherence: attention rewards coherence, and a news moment stress-tests it.
T5 — the free diagnostic on how the moment is landing with people and AI.
T6 — two worlds.
T7 — not the right time for now, "if you want the next announcement to compound instead of reset."
T8 — Day 63 reconnect: check whether the brand conversation the news sparked is still active, diagnostic restate.
T9 — Day 91 reconnect: end-of-year framing, diagnostic restate.
T10 — Day 119 reconnect: direct check-in, diagnostic restate, final touch.

Tokens: standard only.
`,

  'Rebrand': `
2.7 — Rebrand

Trigger: the company recently completed a rebrand — new name, new visual identity, new positioning, or a full brand overhaul.

The hook: a rebrand only works if the world sees the same new brand everywhere at once. The day a new brand goes live, AI tools are still describing the old one — pulling cached summaries, old press, whatever they indexed before the change. The gap between how the company sees itself and how it is being described elsewhere closes slowly, and only if the new brand is clear and consistent enough to displace the old one.

Suggested Touch 1 subject: "Saw the {{contact.company}} rebrand" (or a specific, close variant referencing what changed — new name, new look, new positioning).

Angle notes by touch:
T1 — nice rebrand; the launch is the visible part, what happens after is whether the new brand actually takes hold.
T2 — AI tools have already formed a view of {{contact.company}} based on everything indexed before the change, and they do not automatically update when a logo or name does.
T3 — what ChatGPT and Claude are actually saying about {{contact.company}} right now; odds are it is the old brand, not the new one. Link the article "Protecting Your Brand's Soul in the Age of AI."
T4 — McKinsey/coherence: a rebrand that does not carry through to how AI represents the company is half a rebrand — the human world sees the new brand, the AI world still describes the old one, and that gap is a structural risk.
T5 — the free Brand Intelligence diagnostic: see exactly how the new brand is reading to people and to the major AI tools today.
T6 — two worlds, one brand; the rebrand is only finished when both worlds are telling the same story. Meeting CTA.
T7 — not the right time for now, "if the rebrand conversation picks back up as you move through rollout."
T8 — Day 63 reconnect: check whether the new brand has had time to settle, diagnostic restate, no commitments.
T9 — Day 91 reconnect: end-of-year framing, "a good time to see how the rebrand has landed," diagnostic restate.
T10 — Day 119 reconnect: direct check-in, diagnostic restate, final touch.

Tokens: standard only.
`,

  'M&A Activity': `
2.3 — M&A (recent acquisition)

Trigger: the company recently completed an acquisition (as acquirer or target).

The hook: integration plans usually miss brand coherence. The longer two brand stories run in parallel, the more sales teams pick sides, customers notice the discrepancies, and AI tools settle on their own version of how the two companies relate — before anyone internally has agreed on the narrative.

Signal-specific token: {{TargetCo}} = the acquired company. It appears in the Touch 1 subject and recurs in the body. Fallback: the acquired company.

Suggested Touch 1 subject: "Congrats on the {{TargetCo}} acquisition".

Angle notes by touch:
T1 — now that the deal is done, contain the brand-coherence gap before it hits a board deck.
T2 — the longer architecture stays unresolved, the more others define it (reps improvise, customers assume, and ChatGPT/Claude already summarize {{contact.company}} and {{TargetCo}} for prospects).
T3 — search and AI have already formed a view of how the two relate and aren't waiting for the integration timeline.
T4 — McKinsey: brand incoherence is a structural risk, on two fronts (how people experience the combined brand, how AI represents it).
T5 — free diagnostic comparing how {{contact.company}} and {{TargetCo}} show up today.
T6 — two worlds.
T7 — not the right time for now, "if brand architecture becomes a live decision as integration moves forward."
T8 — Day 63 reconnect: check whether brand architecture between {{contact.company}} and {{TargetCo}} has settled, diagnostic restate.
T9 — Day 91 reconnect: end-of-year framing, diagnostic restate.
T10 — Day 119 reconnect: direct check-in, diagnostic restate, final touch.
`,

  'Funding': `
2.4 — Funding / Capital Raise

Trigger: the company recently closed a funding round, with budget likely earmarked for brand/marketing.

The hook: new capital, same old brand. Most companies spend a raise on hiring and product, and a year later the brand looks identical — while budget earmarked for brand has a short shelf life before it gets pulled to whatever's urgent that quarter.

Signal-specific token: {{Sector}} = the prospect's industry/category (maps to the Industry field). Used in the body of Touches 2–3. Fallback: your category.

Angle notes by touch:
T1 — congrats on the raise; keep the brand in step with the capital.
T2 — investors track burn, hiring, pipeline, rarely brand, and meanwhile ChatGPT and Claude summarizing {{Sector}} are forming a view of who's actually moving.
T3 — earmarked brand budget quietly becomes next quarter's hiring plan; the earlier they shape the AI read, the less it costs to change later.
T4 — McKinsey: funded companies that get coherence right compound the advantage; the ones that don't spend the next round catching up.
T5 — free diagnostic before the budget goes elsewhere.
T6 — two worlds, "make sure the budget builds for both."
T7 — not the right time for now, "if the brand budget is still looking for a home."
T8 — Day 63 reconnect: check whether the brand budget found a home, diagnostic restate.
T9 — Day 91 reconnect: end-of-year / next-round planning framing, diagnostic restate.
T10 — Day 119 reconnect: direct check-in, diagnostic restate, final touch.
`,

  'Website Visitor': `
2.5 — Website Visitor (need-led)

Trigger: an identified visit to starfishco.com with no form fill.

Important: do not mention the website visit. Write to the need the visit implies — the quiet sense that the brand isn't landing the way it used to. Referencing the visit is off-limits.

Cadence override: this is a compressed, 9-touch sequence. Business-day delays 2, 3, 3, 4, 4 (Day 0, 2, 5, 8, 12, 16) for Touches 1–6, then three quarterly reconnect touches 28 days apart (Day 44, 72, 100) for Touches 7–9. Meeting CTA on Touches 1, 3, and 5. Collapse the 10-touch arc into nine: T1 open on the feeling, T2 the AI half of it, T3 McKinsey/coherence + CTA, T4 the free diagnostic, T5 two worlds + CTA, T6 not the right time for now (door open, no pressure), T7 Day 44 reconnect (light check-in, diagnostic restate, no commitments), T8 Day 72 reconnect (end-of-year/planning framing, diagnostic restate), T9 Day 100 reconnect (direct check-in, diagnostic restate, final touch).

The hook: most rebrands start with a quiet feeling that {{contact.company}} isn't landing the way it used to, even when nothing is obviously broken — and that feeling is usually right, and usually early. The teams that act while it's still a feeling don't have to scramble later.

Tokens: standard only.

OUTPUT FOR THIS SIGNAL TYPE: Provide keys email_1 through email_9 only — omit email_10_subject and email_10_body.

CRITICAL: Do NOT mention website visits, monitoring, tracking, research signals, intent data, or digital footprints in any email. Write as if you are proactively reaching out based on your knowledge of the industry — nothing more.
`,

  'IPO': `
== IPO SIGNAL BLOCK ==

This company is going public. They have filed an S-1 or announced their initial public offering.

Why this matters for Starfish:
Companies preparing for an IPO need to sharpen their brand story. Investors, analysts, and the press will scrutinize everything — positioning, messaging, visual identity. This is a high-stakes, time-sensitive window. Starfish helps companies look and sound like a public company before the bell rings.

Proof point approach:
Lead with Starfish's experience with growth-stage companies, rebrands ahead of major milestones, and investor-facing communications. If a relevant proof client exists in the data, use it.

Email tone:
Urgent but not pushy. Acknowledge the milestone (IPO) directly and frame Starfish's work as reducing one major uncertainty during a chaotic time. Short, confident, no fluff.

Sender:
Always Andrew. Use Andrew's Calendly link for the meeting CTA.

Signal fields available:
- company_name
- ticker (if listed)
- ipo_expected_date (if available — use it to create urgency)
- company_website
- proof_clients (use the most relevant one)

Do not mention stock price or financial performance targets. Do not give investment advice. Keep the IPO acknowledgment factual and brief.
`,

  'Competitive Arena': `
== COMPETITIVE ARENA SIGNAL BLOCK ==

This company has disclosed a move into a new market segment or signalled increased marketing investment — detected via an annual or quarterly filing. Do NOT reference SEC filings, EDGAR, 10-K, 10-Q, or any regulatory language in the emails. Write as though you followed the company's public business announcements.

Signal trigger (one of three):
- Market Entry: the company is entering a new market or category this year. Use market_entered for the specific segment and market_evidence for supporting detail if provided.
- Budget Signal: the company has signalled a specific marketing budget increase or named initiative. Use budget_evidence for detail if provided.
- Market Entry + Budget Signal: both signals fired. Combine the angles — entering a new market with visible marketing investment is a rare, specific moment.

Why this matters for Starfish:
When a company enters a new market or ramps up marketing spend, brand differentiation becomes urgent. They need to stand out to customers, talent, partners, and media in a space where they may have little brand equity. Starfish helps companies build that positioning fast.

Proof point approach:
Use the most relevant proof client from proof_clients. Where possible, match it to the market the company is entering, not their existing category.

Email arc:
Touch 1 — Open on the specific market move or budget signal. Name what is now at stake: entering a new segment without a clear brand position means the market assigns one for them. Keep the stakes specific to this company's move.
Touch 2-7 — Follow the master prompt arc. Apply it to competitive positioning, brand clarity at market entry, and the risk of being undifferentiated at the moment of entry.
Touches 8-10 — Standard quarterly reconnect structure from the master prompt.

Word count: ${CLAUDE_EMAIL_LIMITS.standard}. Touches 8-10: ${CLAUDE_EMAIL_LIMITS.reconnect}.

Sender:
Always Cole. Use Cole's meeting link from PROSPECT DATA — it is already provided.

Do not use em dashes. Use commas or periods instead.
`,

  'PE Acquisition': `
== PE ACQUISITION SIGNAL BLOCK ==

A private equity firm has acquired this company. The acquired company is entering a new ownership phase — often with a mandate to grow, professionalize, and expand. PE-backed companies under new ownership frequently invest in brand, repositioning, and marketing infrastructure in the first 90 days.

Why this matters for Starfish:
New PE ownership creates a brief window where brand and marketing decisions get reset. The acquired company needs to quickly signal credibility, growth momentum, and category leadership to customers, employees, and future acquisition targets. Starfish helps PE-backed companies make that transition fast.

Proof point approach:
CRITICAL: Use the acquired company's industry — NOT the PE firm's industry — to select the most relevant proof client. The acquired company is the brand that needs work. The proof client should come from the same industry as the acquired company.

Fields to use for proof client selection:
- acquired_company_industry: use this field to call getProofClients()
- Do NOT use the PE firm's name or industry for proof client matching

Additional signal fields available:
- acquired_company: name of the company that was acquired
- acquirer_pe_firm: name of the PE firm (mention briefly in email, not the focus)
- acquisition_date: date of acquisition (if available — use to create urgency)
- company_name: this is the acquired company's name (same as acquired_company)
- company_website: the acquired company's website
- proof_clients: already resolved from acquired_company_industry — use the top result

Email angle:
Open by acknowledging the acquisition (brief, one line). Then pivot immediately to what this means for the acquired company's brand. Close with a specific, time-bound ask.

Sender:
Always David. Use David's Calendly link for the meeting CTA.

Email tone:
Warm, knowledgeable, peer-level. Show Starfish understands the PE dynamic without sounding like you've researched them. Confident, not salesy.
`,

  'Brand Strategy Intent': `
2.6 — Brand Strategy Intent

Trigger: signals of active brand-strategy intent (searching, researching, or otherwise in-market for brand/positioning help).

The hook: brand strategy has changed in the last six months and most companies haven't caught up. A brand now has to work in two worlds — the human world of the people who decide and the AI world where ChatGPT and Claude shape what those people see first — and you can be strong in one and invisible in the other. This is the most direct expression of the core Starfish idea, so lead with it.

Suggested Touch 1 subject: "Brand strategy for humans and AI".

Angle notes by touch:
T1 — the two-worlds premise, Starfish closes that gap.
T2 — where most brands quietly lose: the first impression is AI's to make now.
T3 — what a strong brand looks like today (people and AI describe it the same way, accurately, even with no one from the company in the room); link the article.
T4 — the diagnostic framed as "rather than keep making the case, I'd rather show you."
T5 — before the next brand/positioning decision, see the human and AI picture side by side.
T6 — two worlds, one brand.
T7 — not the right time for now, door open, diagnostic as the easy first step.
T8 — Day 63 reconnect: check whether the brand/positioning decision is now live, diagnostic restate.
T9 — Day 91 reconnect: end-of-year / next-year planning framing, diagnostic restate.
T10 — Day 119 reconnect: direct check-in, diagnostic restate, final touch.
`
};

// ── PART 2 ROUTER: Pick the correct signal block ──────────────────────────────

/**
 * getSignalBlock()
 * Returns the signal-specific instructions block for the assembled prompt.
 * Rebrand routes to News/Press per Zack's confirmed decision.
 * Returns null if signal_type is unrecognised — caller handles this.
 * @param {string} signalType
 * @returns {string|null}
 */
function getSignalBlock(signalType) {
  // Normalise — handles both 'Job Change' and 'job_change' formats
  const normalised = (signalType || '').trim();

  const lookup = {
    'Job Change':              SIGNAL_BLOCKS['Job Change'],
    'job_change':              SIGNAL_BLOCKS['Job Change'],
    'News/Press':              SIGNAL_BLOCKS['News/Press'],
    'news_press_release':      SIGNAL_BLOCKS['News/Press'],
    'Rebrand':                 SIGNAL_BLOCKS['Rebrand'],       // routes to News/Press block
    'rebrand':                 SIGNAL_BLOCKS['Rebrand'],
    'M&A Activity':            SIGNAL_BLOCKS['M&A Activity'],
    'm_and_a':                 SIGNAL_BLOCKS['M&A Activity'],
    'Funding':                 SIGNAL_BLOCKS['Funding'],
    'funding':                 SIGNAL_BLOCKS['Funding'],
    'Website Visitor':         SIGNAL_BLOCKS['Website Visitor'],
    'website_visitor':         SIGNAL_BLOCKS['Website Visitor'],
    'Brand Strategy Intent':   SIGNAL_BLOCKS['Brand Strategy Intent'],
    'brand_strategy_intent':   SIGNAL_BLOCKS['Brand Strategy Intent'],
    'Competitive Arena':       SIGNAL_BLOCKS['Competitive Arena'],
    'competitive_arena':       SIGNAL_BLOCKS['Competitive Arena'],
    'IPO':                     SIGNAL_BLOCKS['IPO'],
    'ipo':                     SIGNAL_BLOCKS['IPO'],
    'PE Acquisition':          SIGNAL_BLOCKS['PE Acquisition'],
    'pe_acquisition':          SIGNAL_BLOCKS['PE Acquisition'],
  };

  return lookup[normalised] || null;
}

// ── PART 3: PROSPECT DATA ASSEMBLY ───────────────────────────────────────────

/**
 * assembleProspectData()
 * Builds Part 3 of the assembled prompt from signal + contact data.
 * Website Visitor signals: NEVER includes any visit reference.
 * M&A signals: includes TargetCo.
 * Funding signals: includes Sector.
 *
 * All values are sanitised — if a value is missing or null,
 * a safe placeholder is substituted so the prompt never contains
 * "undefined", "null", or blank template slots.
 *
 * @param {object} signal — the full signal object from the pipeline
 * @param {object} contact — { name, firstName, lastName, title, email }
 * @param {object|null} sender — { name, email, meetingLink } resolved by caller before generation.
 *   When provided, the real meeting URL is baked into the prompt so Claude writes it directly.
 *   When null, Claude falls back to plain-text CTAs with no booking link.
 * @returns {string}
 */
function assembleProspectData(signal, contact, sender = null) {
  const signalType = signal.type || signal.signal_type || '';
  const isWebsiteVisitor = ['Website Visitor', 'website_visitor'].includes(signalType);
  const isMandA          = ['M&A Activity',    'm_and_a'].includes(signalType);
  const isFunding        = ['Funding',         'funding'].includes(signalType);

  // Safe value extraction — never allow undefined or null in the prompt
  const firstName    = (contact.firstName || contact.first_name || contact.name?.split(' ')[0] || 'there').trim();
  const companyName  = (signal.company_name || signal.company?.name || 'the company').trim();
  const contactTitle = (contact.title || 'executive').trim();
  const industry     = (signal.industry || signal.company?.industry || 'their industry').trim();
  const employeeCount = signal.employee_count || signal.company?.employee_count || null;
  const companyWebsite = signal.company_website || signal.company?.website || null;
  const proofClients = getProofClients(industry);

  // Signal brief — what the pipeline already generated about this signal.
  // For Website Visitor: use a generic industry-focused framing, NEVER the brief
  // (the brief may contain visit language — safer to omit entirely).
  const signalDetail = isWebsiteVisitor
    ? `The company operates in the ${industry} space.`
    : (signal.brief || signal.signal_details || `${signalType} signal detected for ${companyName}.`).slice(0, 500);

  let prospectData = `
PROSPECT DATA:
Contact first name: ${firstName}
Company: ${companyName}
Contact title: ${contactTitle}
Industry: ${industry}
${employeeCount ? `Company size: approximately ${Number(employeeCount).toLocaleString()} employees` : ''}
${companyWebsite ? `Company website: ${companyWebsite}` : ''}

Signal context: ${signalDetail}

Starfish proof clients in ${industry}: ${proofClients}
`;

  // M&A: define TargetCo token value
  if (isMandA) {
    const targetCo = signal.deal?.seller || signal.acquired_company || null;
    prospectData += `
M&A deal detail: ${companyName} ${signal.deal?.type || 'acquired'} ${targetCo || 'another company'}.
{{TargetCo}} = ${targetCo || 'the acquired company'} — use the {{TargetCo}} token wherever the acquired company name appears.
`;
  }

  // Funding: define Sector token value
  if (isFunding) {
    prospectData += `
{{Sector}} = ${industry} — use the {{Sector}} token wherever the sector/industry appears.
`;
  }

  // Website Visitor: explicit instruction to never mention the visit
  if (isWebsiteVisitor) {
    prospectData += `
CRITICAL: Do NOT mention website visits, monitoring, tracking, research signals,
intent data, or digital footprints in any email. Write as if you are proactively
reaching out based on your knowledge of the industry — nothing more.
`;
  }

  // ── MEETING LINK ──────────────────────────────────────────────────────────
  // Bake the real booking URL directly into the prompt so Claude writes it
  // verbatim. Without this, Claude has no way to know whose link to use and
  // may produce the wrong URL or hallucinate one entirely.
  const meetingLink = sender?.meetingLink || null;
  if (meetingLink) {
    prospectData += `
MEETING BOOKING LINK — use this exact URL for the <a href> on Touches 1, 4, and 6:
${meetingLink}
Example: <a href="${meetingLink}">Grab 10 minutes with me</a>
Do NOT use {{owner.meetings_link}} or any other URL — use only the URL above.
`;
  } else {
    prospectData += `
MEETING BOOKING LINK: not provided.
Do NOT invent or guess a booking URL. Write meeting requests as plain text only
(e.g. "Would you have 15 minutes this week?") — no clickable link.
`;
  }

  return prospectData;
}

// ── PART 4: CALL CLAUDE AND PARSE OUTPUT ─────────────────────────────────────

/**
 * generateClaudeEmails()
 * Main exported function. Assembles the 3-part prompt, calls Claude Sonnet,
 * parses the JSON response, and returns the email objects.
 *
 * Returns an object with email keys, or null on unrecoverable failure.
 * NEVER throws — all errors are caught and returned as { success: false }.
 *
 * @param {object} signal — full signal object from pipeline
 * @param {object} contact — { name, firstName, lastName, title, email }
 * @returns {Promise<{
 *   success: boolean,
 *   emails?: {
 *     email_1_subject: string,  email_1_body: string,
 *     email_2_subject: string,  email_2_body: string,
 *     email_3_subject: string,  email_3_body: string,
 *     email_4_subject: string,  email_4_body: string,
 *     email_5_subject: string,  email_5_body: string,
 *     email_6_subject: string,  email_6_body: string,
 *     email_7_subject: string,  email_7_body: string,
 *     email_8_subject: string,  email_8_body: string,
 *     email_9_subject: string,  email_9_body: string,
 *     email_10_subject: string, email_10_body: string,
 *   },
 *   touchCount?: number,
 *   error?: string
 * }>}
 */
async function generateClaudeEmails(signal, contact, sender = null) {
  const signalType       = signal.type || signal.signal_type || '';
  const companyName      = signal.company_name || signal.company?.name || 'Unknown Company';
  const isWebsiteVisitor = ['Website Visitor', 'website_visitor'].includes(signalType);
  const touchCount       = isWebsiteVisitor ? 9 : 10;

  if (!sender?.meetingLink) {
    console.warn(`[Email Gen] ⚠️  No meeting link passed for ${companyName} — CTAs will be plain text. Caller should resolve sender before calling generateClaudeEmails().`);
  }

  console.log(`[Email Gen] Starting generation for: ${companyName} — ${signalType} (${touchCount} touches)`);

  // Validate required fields before calling Claude
  const firstName = contact.firstName || contact.first_name || contact.name?.split(' ')[0];
  if (!firstName) {
    console.log('[Email Gen] ✗ Missing contact first name — aborting generation');
    return { success: false, error: 'Missing contact first name' };
  }
  if (!signal.company_name && !signal.company?.name) {
    console.log('[Email Gen] ✗ Missing company name — aborting generation');
    return { success: false, error: 'Missing company name' };
  }

  // Get signal block — return failure if signal type is unknown
  const signalBlock = getSignalBlock(signalType);
  if (!signalBlock) {
    console.log(`[Email Gen] ✗ Unknown signal type: "${signalType}" — no signal block found`);
    return { success: false, error: `Unknown signal type: ${signalType}` };
  }

  // Assemble Part 3 (prospect data — unique per contact, never cached)
  const prospectData = assembleProspectData(signal, contact, sender);

  // Call Claude Sonnet with prompt caching.
  //
  // Parts 1 and 2 go into `system` with cache_control breakpoints:
  //   Breakpoint 1 (after MASTER_PROMPT): hits on every call regardless of signal type.
  //   Breakpoint 2 (after signalBlock):   hits when multiple contacts share the same signal type.
  //
  // Part 3 (prospectData) goes into `messages` — it changes every call so must never
  // be before a cache breakpoint or it would invalidate the cache on every call.
  //
  // Cache TTL: ephemeral = 5 minutes. Resets on every cache hit, so the cache stays
  // warm for the entire pipeline batch (contacts are processed faster than 5 min apart).
  let rawText;
  let cacheStats = { cacheWrite: 0, cacheRead: 0, freshInput: 0 };
  try {
    const response = await anthropic.messages.create({
      model:      'claude-sonnet-4-6',
      max_tokens: 8000,
      system: [
        {
          type:          'text',
          text:          MASTER_PROMPT.trim(),
          cache_control: { type: 'ephemeral' },  // Breakpoint 1 — Part 1 alone, hits every call
        },
        {
          type:          'text',
          text:          signalBlock.trim(),
          cache_control: { type: 'ephemeral' },  // Breakpoint 2 — Part 1+2, hits same signal type
        },
      ],
      messages: [
        {
          role:    'user',
          content: prospectData.trim(),          // Part 3 — dynamic per contact, never cached
        },
      ],
    });

    // Log cache usage so Railway logs show savings per call
    const usage       = response.usage || {};
    const cacheWrite  = usage.cache_creation_input_tokens || 0;
    const cacheRead   = usage.cache_read_input_tokens     || 0;
    const freshInput  = usage.input_tokens                || 0;
    const outputTokens = usage.output_tokens              || 0;
    cacheStats = { cacheWrite, cacheRead, freshInput };

    if (cacheRead > 0) {
      console.log(`[Email Gen] Cache HIT — ${cacheRead} cached tokens + ${freshInput} fresh + ${outputTokens} output (${companyName})`);
    } else if (cacheWrite > 0) {
      console.log(`[Email Gen] Cache WRITE — ${cacheWrite} tokens written + ${freshInput} fresh + ${outputTokens} output (${companyName})`);
    }
    // Warn if output is approaching the token limit — may indicate truncation
    if (outputTokens > 6500) {
      console.warn(`[Email Gen] ⚠️  Output ${outputTokens} tokens — approaching max_tokens limit; response may be truncated`);
    }

    rawText = response.content[0]?.text;
    if (!rawText) {
      console.log('[Email Gen] ✗ Claude returned empty response');
      return { success: false, error: 'Claude returned empty response' };
    }
  } catch (err) {
    console.log(`[Email Gen] ✗ Claude API call failed: ${err.message}`);
    return { success: false, error: `Claude API error: ${err.message}` };
  }

  // Parse the JSON response.
  // Claude sometimes wraps output in ```json ... ``` fences — strip these.
  // On parse failure, attempt light repair (smart quotes, stray control chars) before giving up.
  let emails;
  try {
    // Strip markdown fences, then strip any preamble text before the first {
    // (Claude occasionally adds "I notice..." commentary before the JSON object)
    const stripped = rawText
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    // Find the email JSON object specifically — anchors to {"email_1 to avoid
    // slicing at a stray { in preamble text (e.g. "Note: here's the JSON {")
    const anchoredStart = stripped.indexOf('{"email_1');
    const jsonStart     = anchoredStart >= 0 ? anchoredStart : stripped.indexOf('{');
    const clean         = jsonStart > 0 ? stripped.slice(jsonStart) : stripped;

    let parsed = null;

    // First attempt: standard parse
    try {
      parsed = JSON.parse(clean);
    } catch (_) {
      // Second attempt: repair common Claude JSON issues
      // 1. Replace curly/smart quotes with straight quotes
      // 2. Remove ASCII control characters (except \n \r \t)
      // 3. Re-try parse
      const repaired = clean
        .replace(/[\u2018\u2019]/g, "'")          // curly single quotes → straight
        .replace(/[\u201C\u201D]/g, '"')           // curly double quotes → straight
        .replace(/[\u2013\u2014]/g, '-')           // en/em dash → hyphen (safe in JSON)
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ''); // strip illegal control chars

      parsed = JSON.parse(repaired); // let this throw if still broken
    }

    // Guard: Claude must return a plain object, not an array or primitive
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.log(`[Email Gen] ✗ Claude returned unexpected JSON type: ${Array.isArray(parsed) ? 'array' : typeof parsed}`);
      return { success: false, error: 'Claude returned unexpected JSON type — expected object', rawText };
    }

    emails = parsed;
  } catch (parseErr) {
    console.log(`[Email Gen] ✗ Failed to parse Claude JSON response: ${parseErr.message}`);
    console.log(`[Email Gen]   Raw response (first 500 chars): ${rawText.slice(0, 500)}`);
    return { success: false, error: 'Failed to parse Claude JSON response', rawText };
  }

  // Validate required keys exist in the parsed response.
  // Website Visitor uses a 9-touch sequence — email_10 is intentionally absent.
  const required10 = [
    'email_1_subject',  'email_1_body',
    'email_2_subject',  'email_2_body',
    'email_3_subject',  'email_3_body',
    'email_4_subject',  'email_4_body',
    'email_5_subject',  'email_5_body',
    'email_6_subject',  'email_6_body',
    'email_7_subject',  'email_7_body',
    'email_8_subject',  'email_8_body',
    'email_9_subject',  'email_9_body',
    'email_10_subject', 'email_10_body',
  ];
  const required9 = [
    'email_1_subject',  'email_1_body',
    'email_2_subject',  'email_2_body',
    'email_3_subject',  'email_3_body',
    'email_4_subject',  'email_4_body',
    'email_5_subject',  'email_5_body',
    'email_6_subject',  'email_6_body',
    'email_7_subject',  'email_7_body',
    'email_8_subject',  'email_8_body',
    'email_9_subject',  'email_9_body',
  ];
  const requiredKeys = isWebsiteVisitor ? required9 : required10;

  const missingKeys = requiredKeys.filter(k => !emails[k] || typeof emails[k] !== 'string' || emails[k].trim() === '');
  if (missingKeys.length > 0) {
    console.log(`[Email Gen] ✗ Claude response missing required keys: ${missingKeys.join(', ')}`);
    return { success: false, error: `Missing email keys: ${missingKeys.join(', ')}`, rawText };
  }

  // Validate no email content is suspiciously short (placeholder or error).
  // Subject lines can be legitimately short — 5 char minimum.
  // Body content should be at least 30 chars.
  for (const key of requiredKeys) {
    const minLen = key.endsWith('_subject') ? 5 : 30;
    if (emails[key].trim().length < minLen) {
      console.log(`[Email Gen] ✗ ${key} is suspiciously short (${emails[key].trim().length} chars) — possible generation error`);
      return { success: false, error: `${key} content too short — likely a generation error` };
    }
  }

  // Programmatic sign-off guard: strip any sender name Claude hallucinated after "Best,".
  // Catches patterns like "Best,\nDavid" or "Best,\n\nZack" regardless of whitespace.
  // This runs even though the prompt forbids it — belt-and-suspenders for production safety.
  const SIGN_OFF_GUARD = /(\nBest,[ \t]*\n)(\s*[A-Z][a-z]+\s*)$/;
  let signOffStripped = 0;
  for (const key of requiredKeys) {
    if (!key.endsWith('_body')) continue;
    const original = emails[key];
    const cleaned  = original.replace(SIGN_OFF_GUARD, '\nBest,');
    if (cleaned !== original) {
      const stripped = original.match(SIGN_OFF_GUARD)?.[2]?.trim() || '?';
      console.warn(`[Email Gen] ⚠️  Sign-off guard: removed hallucinated name "${stripped}" from ${key} (${companyName})`);
      emails[key] = cleaned;
      signOffStripped++;
    }
  }
  if (signOffStripped > 0) {
    console.warn(`[Email Gen] ⚠️  ${signOffStripped} email body(ies) had a sender name stripped after "Best," — check MASTER_PROMPT if this recurs`);
  }

  console.log(`[Email Gen] ✓ Generated ${touchCount} emails for ${signal.company_name || signal.company?.name}`);
  requiredKeys.forEach(k => console.log(`  ${k}: ${emails[k].slice(0, 60).replace(/\n/g, ' ')}...`));

  return { success: true, emails, touchCount, cacheStats };
}

// Generates ONLY the specified missing email touches (e.g. [8, 9, 10]).
// Used by the OOO flow when a Claude contact is missing some emails.
// contact: { firstName, company }
// missingNums: e.g. [8, 9, 10]
// signalType: HubSpot signal_data value OR display name (falls back to Job Change)
async function generateMissingEmails(contact, missingNums, signalType) {
  if (!missingNums || missingNums.length === 0) return { success: true, emails: {} };

  const companyName = String(contact.company || 'the company').trim();
  const firstName   = String(contact.firstName || 'there').trim();
  const signalBlock = getSignalBlock(signalType || '') || SIGNAL_BLOCKS['Job Change'];

  const keyPairs = missingNums.flatMap((n) => [
    `  "email_${n}_subject": "subject line for touch ${n}"`,
    `  "email_${n}_body": "full body text for touch ${n}"`,
  ]);

  const prospectData = `PROSPECT DATA:
Contact first name: ${firstName}
Company: ${companyName}

OUTPUT FORMAT OVERRIDE — CRITICAL:
Generate ONLY touches: ${missingNums.join(', ')}.
Return ONLY valid JSON with exactly these keys — no other touches, no preamble, no explanation:
{
${keyPairs.join(',\n')}
}`;

  let rawText;
  try {
    const response = await anthropic.messages.create({
      model:      'claude-sonnet-4-6',
      max_tokens: 2000,
      system: [
        { type: 'text', text: MASTER_PROMPT.trim(), cache_control: { type: 'ephemeral' } },
        { type: 'text', text: signalBlock.trim(),   cache_control: { type: 'ephemeral' } },
      ],
      messages: [{ role: 'user', content: prospectData.trim() }],
    });
    rawText = response.content[0]?.text;
    if (!rawText) return { success: false, error: 'Claude returned empty response' };
  } catch (err) {
    return { success: false, error: `Claude API error: ${err.message}` };
  }

  let emails;
  try {
    const stripped = rawText.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/i, '').trim();
    const jsonStart = stripped.indexOf('{');
    const clean = jsonStart > 0 ? stripped.slice(jsonStart) : stripped;
    emails = JSON.parse(clean);
  } catch (_) {
    return { success: false, error: 'Failed to parse Claude JSON response' };
  }

  const requiredKeys = missingNums.flatMap((n) => [`email_${n}_subject`, `email_${n}_body`]);
  const missingKeys  = requiredKeys.filter((k) => !emails[k] || typeof emails[k] !== 'string' || emails[k].trim().length < 5);
  if (missingKeys.length) return { success: false, error: `Missing keys in response: ${missingKeys.join(', ')}` };

  // Keep only the requested keys; apply sign-off guard
  const result = {};
  const SIGN_OFF_GUARD = /(\nBest,[ \t]*\n)(\s*[A-Z][a-z]+\s*)$/;
  for (const k of requiredKeys) {
    result[k] = k.endsWith('_body') ? emails[k].replace(SIGN_OFF_GUARD, '\nBest,') : emails[k];
  }

  console.log(`[Email Gen] Generated missing touches ${missingNums.join(',')} for ${companyName}`);
  return { success: true, emails: result };
}

export { generateClaudeEmails, getSignalBlock, assembleProspectData, generateMissingEmails };
