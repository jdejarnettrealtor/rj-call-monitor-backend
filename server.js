/**
 * Ryan & Jacobs — Call Monitor
 * Backend API Server (Node.js / Express)
 *
 * This server is the ONLY place your Anthropic API key lives.
 * The frontend never sees it. Deploy this to any Node host
 * (Railway, Render, Heroku, DigitalOcean, VPS, etc.)
 */

import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import Anthropic from '@anthropic-ai/sdk';

dotenv.config();

// ─── Validate required environment variables ───────────────────────────────
if (!process.env.ANTHROPIC_API_KEY) {
  console.error('❌  ANTHROPIC_API_KEY is not set. Add it to your .env file or hosting environment.');
  process.exit(1);
}

const app  = express();
const PORT = process.env.PORT || 3001;

// ─── Anthropic client (key never leaves server) ────────────────────────────
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ─── CORS ──────────────────────────────────────────────────────────────────
// In production, restrict this to your actual frontend domain, e.g.:
//   origin: 'https://calls.ryanandjacobs.com'
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim())
  : ['http://localhost:5500', 'http://127.0.0.1:5500', 'http://localhost:3000'];

app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (e.g. same-machine file:// during dev)
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    callback(new Error(`CORS: origin ${origin} not allowed`));
  },
  methods: ['POST'],
}));

app.use(express.json({ limit: '2mb' })); // transcripts can be large

// ─── Health check ──────────────────────────────────────────────────────────
app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'rj-call-monitor' }));

// ─── Main analysis endpoint ────────────────────────────────────────────────
app.post('/api/analyze', async (req, res) => {
  const { department, agent, contact, date, transcript } = req.body;

  // Basic input validation
  if (!department || !['sales', 'collections'].includes(department)) {
    return res.status(400).json({ error: 'department must be "sales" or "collections"' });
  }
  if (!transcript || typeof transcript !== 'string' || transcript.trim().length < 10) {
    return res.status(400).json({ error: 'transcript is required and must be at least 10 characters' });
  }

  // ── Build prompts ──────────────────────────────────────────────────────
  const deptContext = department === 'sales'
    ? `This is a B2B SALES call where a Ryan & Jacobs sales associate is pitching commercial collections services to a business owner or financial decision-maker. Ryan & Jacobs is a commercial collection agency that helps businesses recover unpaid B2B debts.`
    : `This is a COLLECTIONS call where a Ryan & Jacobs collections associate is contacting a debtor (a business or individual) to collect an outstanding commercial debt. The agent must comply with FDCPA regulations while professionally negotiating payment.`;

  const scoreCats = department === 'sales'
    ? 'Opening & Rapport, Needs Discovery, Value Proposition, Objection Handling, Closing Attempt, Professionalism'
    : 'Identification & Compliance, Tone & Empathy, Negotiation Skill, Payment Resolution, FDCPA Adherence, Call Control';

  const complianceNote = department === 'collections'
    ? 'Collections must include FDCPA items: proper identification, mini-Miranda rights, no harassment, debt validation rights, no misrepresentation.'
    : 'Sales should include professional standards: accurate service claims, no high-pressure tactics, accurate pricing/terms.';

  const systemPrompt =
    `You are a senior call quality analyst for Ryan & Jacobs, a commercial collection agency. ` +
    `You respond ONLY with a single valid JSON object. No preamble, no explanation, no markdown fences. ` +
    `Pure JSON only. Keep all string values concise (under 80 words each).`;

  const userPrompt =
    `Evaluate this ${department.toUpperCase()} department call.\n\n` +
    `DEPARTMENT CONTEXT: ${deptContext}\n\n` +
    `AGENT: ${agent || 'Unknown'}\n` +
    `CONTACT: ${contact || 'Unknown'}\n` +
    `DATE: ${date || 'Not specified'}\n\n` +
    `TRANSCRIPT:\n${transcript}\n\n` +
    `Return a JSON object with EXACTLY this structure:\n` +
    `{\n` +
    `  "overallScore": <number 0-100>,\n` +
    `  "grade": "<A|B|C|D|F>",\n` +
    `  "summary": "<3-4 sentence executive summary>",\n` +
    `  "scoreBreakdown": [ { "label": "<category>", "score": <0-100>, "color": "<hex>" } ],\n` +
    `  "strengths":     [ { "title": "<title>", "detail": "<explanation>", "type": "positive" } ],\n` +
    `  "improvements":  [ { "title": "<title>", "detail": "<actionable guidance>", "type": "<negative|critical>" } ],\n` +
    `  "compliance":    [ { "item": "<item>", "status": "<pass|warn|fail>", "note": "<brief note>" } ],\n` +
    `  "coaching": "<1-2 paragraph coaching recommendation with specific next steps>"\n` +
    `}\n\n` +
    `scoreBreakdown: use 5-6 categories — ${scoreCats}.\n` +
    `compliance: include 5-6 items. ${complianceNote}\n` +
    `Colors: #27ae60 = strong, #3498db = good, #d4830a = average, #c0392b = poor.\n` +
    `Be specific, candid, and actionable.`;

  // ── Call Anthropic ─────────────────────────────────────────────────────
  try {
    const message = await anthropic.messages.create({
      model:      'claude-sonnet-4-20250514',
      max_tokens: 4000,
      system:     systemPrompt,
      messages:   [{ role: 'user', content: userPrompt }],
    });

    const raw   = message.content.map(b => b.text || '').join('');
    const clean = raw.replace(/```json|```/g, '').trim();

    // Parse — with fallback repair for edge cases
    let result;
    try {
      result = JSON.parse(clean);
    } catch {
      const start = clean.indexOf('{');
      let jsonStr = start >= 0 ? clean.slice(start) : clean;
      // Remove trailing incomplete token then re-close brackets
      jsonStr = jsonStr.replace(/,?\s*"[^"]*"\s*:\s*[^,}\]]*$/, '');
      jsonStr = jsonStr.replace(/,?\s*"[^"]*"\s*$/, '');
      const opens = (jsonStr.match(/\[/g) || []).length - (jsonStr.match(/\]/g) || []).length;
      const objs  = (jsonStr.match(/\{/g) || []).length - (jsonStr.match(/\}/g) || []).length;
      jsonStr += ']'.repeat(Math.max(0, opens)) + '}'.repeat(Math.max(0, objs));
      result = JSON.parse(jsonStr); // will throw a clean error if still broken
    }

    return res.json({ success: true, result });

  } catch (err) {
    console.error('Anthropic API error:', err.message);
    // Don't leak stack traces or internal details to the client
    return res.status(502).json({ error: 'Analysis failed. Please try again.' });
  }
});

// ─── 404 fallback ──────────────────────────────────────────────────────────
app.use((_req, res) => res.status(404).json({ error: 'Not found' }));

// ─── Start ─────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`✅  RJ Call Monitor API running on port ${PORT}`);
  console.log(`   Allowed origins: ${allowedOrigins.join(', ')}`);
});
