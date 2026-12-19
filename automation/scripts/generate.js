/**
 * Article Generation Script
 *
 * Takes a selected topic and generates a complete, source-grounded technical article
 * using OpenRouter free-tier models (with multi-model fallback, quota cooldowns,
 * response-healing, and optional Google Gemini fallback).
 *
 * Generation pipeline:
 *   Topic -> External Research -> Research Brief -> Outline -> Draft
 *   -> Technical Review -> [Optional 1-pass Polish/Revision] -> Re-Review
 *   -> Structured SEO Metadata + Internal Linking -> Output JSON
 *
 * Usage: node automation/scripts/generate.js --topic "title" --category "Category"
 */

const https = require('https');
const {
  slugify,
  estimateReadingTime,
  formatDate,
  formatDateHuman,
  wordCount,
  loadSettings,
  loadJSON,
  normalizeRelativeUrl,
  log
} = require('../utils/helpers');

// Track temporarily cooled-down or unavailable models in memory per process run
const modelCooldowns = new Map();

function getActiveProvider(settings) {
  const configured = (process.env.AI_PROVIDER || settings?.ai?.provider || 'openrouter').toLowerCase();
  if (configured === 'openrouter' && !process.env.OPENROUTER_API_KEY && process.env.GEMINI_API_KEY) {
    return 'gemini';
  }
  return configured;
}

function getOpenRouterModels(settings, isJson = false) {
  if (isJson && Array.isArray(settings?.ai?.jsonModels) && settings.ai.jsonModels.length > 0) {
    return settings.ai.jsonModels;
  }
  const list = settings?.ai?.models;
  if (Array.isArray(list) && list.length > 0) return list;
  return isJson
    ? ['nvidia/nemotron-3.5-super-vl:free', 'z-ai/glm-5.3:free', 'prime-intellect/intellect-4:free', 'google/gemma-4-31b-it:free', 'openrouter/free']
    : ['nvidia/nemotron-3.5-super-vl:free', 'nvidia/nemotron-3.5-lightning:free', 'z-ai/glm-5.3:free', 'prime-intellect/intellect-4:free', 'google/gemma-4-31b-it:free', 'openrouter/free', 'nvidia/nemotron-3-ultra-550b-a55b:free'];
}

function getGeminiModels(settings) {
  const list = settings?.ai?.fallbackGeminiModels;
  if (Array.isArray(list) && list.length > 0) return list;
  return ['gemini-3.6-flash', 'gemini-3.5-flash-lite'];
}

function parseRetryMs(errMsg, headers = {}) {
  const retryAfterHeader = headers['retry-after'];
  if (retryAfterHeader && !Number.isNaN(Number(retryAfterHeader))) {
    return Math.ceil(Number(retryAfterHeader) * 1000) + 1000;
  }
  const match = String(errMsg || '').match(/retry in\s+([\d.]+)s/i);
  if (match) {
    return Math.ceil(parseFloat(match[1]) * 1000) + 1000;
  }
  return 120000;
}

/**
 * Recursively convert Gemini-style uppercase schema types into strict JSON Schema for OpenRouter.
 */
function normalizeJsonSchema(node) {
  if (!node || typeof node !== 'object') return node;
  const copy = { ...node };
  if (typeof copy.type === 'string') {
    copy.type = copy.type.toLowerCase();
  }
  if (copy.type === 'object' && copy.properties) {
    const nextProps = {};
    for (const [k, v] of Object.entries(copy.properties)) {
      nextProps[k] = normalizeJsonSchema(v);
    }
    copy.properties = nextProps;
    if (!Array.isArray(copy.required)) {
      copy.required = Object.keys(nextProps);
    }
    copy.additionalProperties = false;
  }
  if (copy.type === 'array' && copy.items) {
    copy.items = normalizeJsonSchema(copy.items);
  }
  return copy;
}

/**
 * Extract valid JSON from free-model responses that may wrap JSON in markdown fences or preamble.
 */
function extractJsonFromText(raw) {
  const text = String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();

  try {
    JSON.parse(text);
    return text;
  } catch (_) {}

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]) {
    const inner = fenced[1].trim();
    try {
      JSON.parse(inner);
      return inner;
    } catch (_) {}
  }

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const slice = text.slice(firstBrace, lastBrace + 1);
    JSON.parse(slice);
    return slice;
  }

  throw new Error('Could not extract valid JSON object from model response');
}

function postJsonRequest(url, headers, bodyObj, timeoutMs) {
  const body = JSON.stringify(bodyObj);

  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...headers
      }
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json.error || res.statusCode >= 400) {
            const msg = json?.error?.message || `HTTP ${res.statusCode}`;
            const err = new Error(`API error (${res.statusCode}): ${msg}`);
            err.statusCode = res.statusCode;
            err.headers = res.headers;
            reject(err);
            return;
          }
          resolve(json);
        } catch (e) {
          reject(new Error(`Failed to parse API response (${res.statusCode}): ${e.message}`));
        }
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function requestOpenRouterModel(model, prompt, maxTokens, schema, schemaName, apiKey, timeoutMs) {
  const url = 'https://openrouter.ai/api/v1/chat/completions';
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'HTTP-Referer': 'https://muskankumar.in',
    'X-Title': 'Muskan Kumar Portfolio Blog Engine'
  };

  // Give thinking models generous token headroom so reasoning never truncates actual content
  const effectiveMaxTokens = Math.max(maxTokens, schema ? 2500 : 4096);

  const attemptCall = async (useSchemaMode, reasoningCfg) => {
    const payload = {
      model,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: effectiveMaxTokens
    };

    if (reasoningCfg) {
      payload.reasoning = reasoningCfg;
    }

    if (schema && useSchemaMode === 'json_schema') {
      payload.response_format = {
        type: 'json_schema',
        json_schema: {
          name: schemaName || 'structured_response',
          strict: true,
          schema: normalizeJsonSchema(schema)
        }
      };
      payload.plugins = [{ id: 'response-healing' }];
    } else if (schema && useSchemaMode === 'json_object') {
      payload.response_format = { type: 'json_object' };
      payload.plugins = [{ id: 'response-healing' }];
    }

    return await postJsonRequest(url, headers, payload, timeoutMs);
  };

  let json;
  try {
    // Prefer disabling reasoning when supported (non-reasoning text), fallback cleanly to minimal effort or default
    const reasoningInit = maxTokens >= 8000 ? { enabled: false } : { effort: 'minimal', exclude: true };
    json = await attemptCall(schema ? 'json_schema' : 'none', reasoningInit);
  } catch (err) {
    if (err.statusCode === 400) {
      try {
        json = await attemptCall(schema ? 'json_object' : 'none', { effort: 'minimal', exclude: true });
      } catch (err2) {
        if (err2.statusCode === 400) {
          json = await attemptCall(schema ? 'json_object' : 'none', null).catch(async err3 => {
            if (err3.statusCode === 400 && schema) return await attemptCall('none', null);
            throw err3;
          });
        } else {
          throw err2;
        }
      }
    } else {
      throw err;
    }
  }

  const choice = json?.choices?.[0];
  let text = choice?.message?.content;
  if ((!text || !String(text).trim()) && choice?.finish_reason === 'length') {
    // Retry once with disabled reasoning if thinking exhausted max_tokens
    try {
      const retryJson = await attemptCall(schema ? 'json_object' : 'none', { enabled: false });
      text = retryJson?.choices?.[0]?.message?.content;
      if (retryJson?.model) json = retryJson;
    } catch (_) {}
  }

  if (!text || !String(text).trim()) {
    const finish = choice?.finish_reason || 'unknown';
    const routed = json?.model || model;
    throw new Error(`Empty response content from ${routed} (finish_reason: ${finish})`);
  }

  text = String(text).replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (schema) {
    return extractJsonFromText(text);
  }
  return text;
}

async function requestGeminiModel(model, prompt, maxTokens, schema, apiKey, timeoutMs) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const generationConfig = { maxOutputTokens: maxTokens };
  if (schema) {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseSchema = schema;
  }

  const json = await postJsonRequest(url, {}, {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig
  }, timeoutMs);

  const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    throw new Error('Empty response from Gemini API');
  }
  return text.trim();
}

function filterActiveModels(models) {
  const now = Date.now();
  return models.filter(m => (modelCooldowns.get(m) || 0) <= now);
}

let lastOpenRouterCallAt = 0;

/**
 * Call configured AI provider (OpenRouter free models by default, with fallback & cooldown waits).
 */
async function callAI(prompt, maxTokens = 4096, schema = null, schemaName = 'structured_output') {
  const settings = loadSettings();
  const provider = getActiveProvider(settings);
  const timeoutMs = settings?.ai?.requestTimeoutMs || 75000;
  const openRouterKey = process.env.OPENROUTER_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY;

  if (provider === 'openrouter' && !openRouterKey && !geminiKey) {
    throw new Error('OPENROUTER_API_KEY environment variable not set');
  }
  if (provider === 'gemini' && !geminiKey) {
    throw new Error('GEMINI_API_KEY environment variable not set');
  }

  let lastError = null;

  if (provider === 'openrouter' && openRouterKey) {
    // Gentle pacing between OpenRouter free calls to avoid RPM burst throttling
    const sinceLast = Date.now() - lastOpenRouterCallAt;
    if (lastOpenRouterCallAt > 0 && sinceLast < 1500) {
      await new Promise(r => setTimeout(r, 1500 - sinceLast));
    }

    const models = getOpenRouterModels(settings, Boolean(schema));

    const tryPass = async (candidateModels) => {
      for (const model of candidateModels) {
        log('info', `[generate] Trying OpenRouter model: ${model}`);
        try {
          lastOpenRouterCallAt = Date.now();
          return await requestOpenRouterModel(model, prompt, maxTokens, schema, schemaName, openRouterKey, timeoutMs);
        } catch (err) {
          const msg = err.message || '';
          if (err.statusCode === 401 || err.statusCode === 402 || /invalid api key|unauthorized/i.test(msg)) {
            throw new Error(`OpenRouter authentication error: ${msg}`);
          }
          if (err.statusCode === 404 || /no endpoints found|not found|unavailable/i.test(msg)) {
            modelCooldowns.set(model, Infinity);
            log('warn', `[generate] OpenRouter model ${model} unavailable; disabling for this run.`);
          } else if (err.statusCode === 429 || /rate limit|quota|too many requests/i.test(msg)) {
            const retryMs = Math.min(parseRetryMs(msg, err.headers), 120000);
            modelCooldowns.set(model, Date.now() + retryMs);
            log('warn', `[generate] OpenRouter model ${model} rate limited; cooling down ${Math.ceil(retryMs / 1000)}s and falling back.`);
          } else {
            // Brief 15s cooldown on transient upstream empty/5xx error before rotating
            modelCooldowns.set(model, Date.now() + 15000);
            log('warn', `[generate] OpenRouter model ${model} failed: ${msg}. Falling back to next model...`);
          }
          lastError = err;
        }
      }
      return null;
    };

    let active = filterActiveModels(models);
    if (active.length > 0) {
      const res = await tryPass(active);
      if (res) return res;
    }

    // If first pass failed due to short RPM/transient cooldowns, wait once up to 22s for soonest model
    const soonest = models
      .map(m => ({ model: m, until: modelCooldowns.get(m) || 0 }))
      .filter(x => Number.isFinite(x.until))
      .sort((a, b) => a.until - b.until);

    if (soonest.length > 0) {
      const waitMs = Math.max(0, Math.min(soonest[0].until - Date.now() + 300, 22000));
      if (waitMs > 0) {
        log('info', `[generate] Waiting ${Math.ceil(waitMs / 1000)}s for OpenRouter cooldown (${soonest[0].model})...`);
        await new Promise(r => setTimeout(r, waitMs));
      }
      const secondPass = filterActiveModels(models);
      const res2 = await tryPass(secondPass.length > 0 ? secondPass : [soonest[0].model]);
      if (res2) return res2;
    }
  }

  // Fallback to Gemini if configured as active provider OR as secondary backup when GEMINI_API_KEY is present
  if (geminiKey) {
    const gModels = getGeminiModels(settings);
    const activeGemini = filterActiveModels(gModels);
    for (const model of (activeGemini.length ? activeGemini : gModels)) {
      log('info', `[generate] Trying Gemini model: ${model}`);
      try {
        return await requestGeminiModel(model, prompt, maxTokens, schema, geminiKey, timeoutMs);
      } catch (err) {
        const msg = err.message || '';
        if (/no longer available|not found|deprecated/i.test(msg)) {
          modelCooldowns.set(model, Infinity);
        } else if (err.statusCode === 429 || /quota exceeded|rate limit/i.test(msg)) {
          modelCooldowns.set(model, Date.now() + parseRetryMs(msg, err.headers));
        }
        log('warn', `[generate] Gemini model ${model} failed: ${msg}`);
        lastError = err;
      }
    }
  }

  throw new Error(`All configured AI models failed. Last error: ${lastError?.message || 'Unknown error'}`);
}

/**
 * Cleanly sanitize AI-generated HTML:
 * - Strip markdown code fences around the full HTML output
 * - Convert stray **bold** or inline `code` markdown outside <pre><code> blocks
 * - Convert stray $...$ LaTeX delimiters to readable Unicode text
 * - Strip unsafe scripts/iframes/inline event handlers
 */
function sanitizeArticleHtml(html) {
  let clean = String(html || '').trim();

  // Strip outer markdown ```html ... ``` wrappers
  clean = clean.replace(/^```(?:html)?\s*/i, '').replace(/\s*```$/i, '').trim();

  // Preserve <pre>...</pre> blocks while normalizing outside prose
  const preBlocks = [];
  clean = clean.replace(/<pre\b[\s\S]*?<\/pre>/gi, (match) => {
    const idx = preBlocks.length;
    preBlocks.push(match);
    return `__PRE_BLOCK_${idx}__`;
  });

  // Remove accidental H1 tags inside article body (H1 is injected by template)
  clean = clean.replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, '<h2>$1</h2>');

  // Convert stray markdown bold (**text**) and inline backticks (`code`) if not inside <code>
  clean = clean.replace(/\*\*([^*\n]{2,120})\*\*/g, '<strong>$1</strong>');
  clean = clean.replace(/`([^`\n]{1,80})`/g, '<code>$1</code>');

  // Clean stray inline LaTeX math ($...$) into clean readable text/Unicode
  clean = clean.replace(/\$\$([\s\S]{1,160}?)\$\$/g, (_, expr) => cleanLatexText(expr));
  clean = clean.replace(/\$([^$\n]{1,120}?)\$/g, (_, expr) => cleanLatexText(expr));

  // Strip potentially dangerous elements or event attributes
  clean = clean.replace(/<(script|iframe|object|embed|style)\b[\s\S]*?<\/\1>/gi, '');
  clean = clean.replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  clean = clean.replace(/href\s*=\s*(["'])\s*javascript:[^"']*\1/gi, 'href="#"');

  // Restore <pre> blocks cleanly
  clean = clean.replace(/__PRE_BLOCK_(\d+)__/g, (_, i) => preBlocks[Number(i)] || '');

  return clean.trim();
}

function cleanLatexText(expr) {
  return String(expr || '')
    .replace(/\\times/g, '×')
    .replace(/\\cdot/g, '·')
    .replace(/\\mu\s*W/g, 'μW')
    .replace(/\\mu/g, 'μ')
    .replace(/\\le/g, '≤')
    .replace(/\\ge/g, '≥')
    .replace(/\\approx/g, '≈')
    .replace(/\\rightarrow|\\to/g, '→')
    .replace(/\\text\{([^}]*)\}/g, '$1')
    .replace(/\\_\{?([a-zA-Z0-9]+)\}?/g, '_$1')
    .replace(/[{}]/g, '')
    .replace(/\\/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const { conductResearch } = require('./research');
const { findRelatedContent } = require('./topics');

/**
 * Stage 1: Combined Research Brief & Editorial Outline (single fast call to reduce RPM load).
 */
async function generateResearchAndOutline(topic, researchData) {
  let externalSource = '\n\nNote: Rely strictly on well-established evergreen engineering principles. Do not invent benchmarks, dates, or announcements.';
  if (researchData && researchData.sources.length > 0) {
    externalSource = '\n\nVerified External Sources:\n' + researchData.sources.map((s, i) =>
      `[${i + 1}] ${s.title} (${s.publisher}${s.publishedAt ? ', ' + s.publishedAt : ''}) - ${s.url}\nSummary: ${s.content}`
    ).join('\n\n');
  }

  const prompt = `You are an embedded/AI engineering editor preparing a publication-grade technical brief and article outline for an ECE engineering student's portfolio blog.

Topic: "${topic.title}"
Category: ${topic.category}
Topic Classification: ${researchData ? researchData.classification : 'EVERGREEN'}
${externalSource}

Produce TWO clear parts:

PART 1 — TECHNICAL RESEARCH BRIEF (250-350 words):
- Core engineering bottleneck and why this matters in real systems
- Underlying hardware/software mechanics, memory/power limits, and relevant hardware accelerators or standards
- Common misconceptions or engineering pitfalls to refute

PART 2 — PUBLICATION OUTLINE:
- 6 to 8 sharp, specific H2 section titles (NEVER use generic labels like "Introduction Angle", "What the Technology Is", or "Conclusion Approach")
- Key technical mechanisms to explain under each H2 (including hardware constraints/accelerators, a structured HTML comparison table, a concrete implementation code block, failure modes/limitations, and a concise 2-3 question Engineering FAQ).`;

  log('info', `[generate] Stage 1: Research brief & outline for "${topic.title}"`);
  return await callAI(prompt, 4096);
}

/**
 * Stage 3: Generate the full article draft in clean semantic HTML.
 */
async function generateDraft(topic, researchAndOutline, researchData, linkContext) {
  const sourcesText = (researchData?.sources || [])
    .map(s => `- ${s.title} (${s.publisher}): ${s.url}`)
    .join('\n');

  const internalLinksHint = [
    ...(linkContext?.relatedArticles || []).map(a => `- Related article: "../${a.url}" (${a.title})`),
    ...(linkContext?.portfolioLinks || []).map(p => `- Portfolio page: "../${p.url}" (${p.title})`)
  ].join('\n');

  const prompt = `You are writing a flagship engineering blog post for Muskan Kumar's technical portfolio (an ECE & AI engineering builder).

Topic: "${topic.title}"
Category: ${topic.category}

Verified Sources Available:
${sourcesText || 'None (use strictly verified textbook engineering fundamentals).'}

Available Internal Links (weave in 1-2 naturally ONLY if contextually relevant; never force or modify URLs):
${internalLinksHint || 'None'}

Research Brief & Article Outline:
${researchAndOutline}

OUTPUT FORMAT & QUALITY RULES:
1. Return clean semantic HTML ONLY using tags: <h2>, <h3>, <p>, <ul>, <ol>, <li>, <table>, <thead>, <tbody>, <tr>, <th>, <td>, <code>, <pre><code>, <strong>, <em>, <blockquote>, <a href="...">
2. Do NOT include <html>, <head>, <body>, <article>, or <h1> tags, and do NOT wrap output in markdown \`\`\`html fences.
3. NEVER use raw Markdown syntax (**bold**, *italic*, \`inline\`, ## heading) inside the HTML.
4. NEVER use LaTeX math delimiters ($...$ or $$...$$) because the site renders plain HTML without MathJax/KaTeX. Write math cleanly using Unicode symbols (×, μW, ≤, ≥, ≈, →) and <code> or <pre><code> blocks.
5. NEVER use generic placeholder H2 headings like "Introduction Angle", "Body", or "What the Technology Is". Every H2 must read like a real systems-engineering publication (e.g., IEEE Spectrum / Embedded.com / Anthropic Engineering Blog style).
6. Length & Depth: Target 1600-2000 words (strictly above 1300 words). Explain mechanisms (memory maps, timing, hardware pipelines, bus contention, numerical behavior, instruction-level optimization, hardware accelerators) rather than high-level summaries.
7. Include at least one concise, informative HTML comparison <table> comparing architectural options or trade-offs qualitatively/conceptually.
8. Include one realistic, well-commented code or system implementation snippet inside <pre><code>...</code></pre> (escape < and > inside <code> as &lt; and &gt;).
9. End with a complete <h2>Engineering FAQ</h2> (2-3 Q&As) and a crisp closing <h2>Conclusion</h2>. NEVER cut off mid-sentence.
10. Zero fabricated statistics, zero invented benchmarks, zero generic AI hype ("revolutionize", "game-changer", "In today's fast-paced world", "In summary, we learned"). Avoid em-dashes where hyphens or punctuation read cleaner.`;

  log('info', '[generate] Stage 3: Draft');
  const rawDraft = await callAI(prompt, 24000);
  return sanitizeArticleHtml(rawDraft);
}

/**
 * Stage 4: Technical review pass — objective 5-dimension evaluation against full draft + sources.
 */
async function technicalReview(topic, draft, sources = []) {
  const sourceList = sources.length > 0
    ? sources.map(s => `- ${s.title} (${s.publisher}): ${s.content.slice(0, 220)}`).join('\n')
    : 'No external sources attached (must verify claims stay within general textbook engineering principles with zero fabricated numbers/news).';

  const prompt = `You are a Principal Engineering Editor reviewing a technical blog post for publication readiness. Evaluate strictly, honestly, and accurately. Return JSON only matching the requested schema.

Article Title: "${topic.title}"
Category: ${topic.category}

Reference Sources Consulted:
${sourceList}

Full Article HTML:
---
${draft}
---

Score each dimension strictly from 0 to 20 based on actual quality (do NOT award points that aren't earned):
1. technicalAccuracy (0-20): Engineering precision, valid code/math, zero fabricated specs or unsupported current claims.
2. depth (0-20): Explains hardware/software mechanisms deeply, covers constraints, hardware acceleration/architecture, trade-offs, and failure modes.
3. clarity (0-20): Clean publication-grade headings (deduct if meta-headings like "Introduction Angle" exist), logical flow, HTML cleanliness (deduct heavily if raw LaTeX $...$ or markdown ** appears), tables & formatted code.
4. originality (0-20): Authentic builder/ECE systems insight, practical implementation advice, avoids generic textbook fluff and AI cliches.
5. seoQuality (0-20): Strong scannable H2/H3 structure, comparison table, code clarity, practical FAQ, and closing synthesis inside the article body (note: HTML <title> and <meta name="description"> are generated separately in the next stage — do NOT deduct for missing meta tags).

Calculate total score = sum of all 5 dimensions (0-100).
Set recommendation:
- "pass" if accurate, complete (ends cleanly with a proper conclusion, never mid-sentence), and >= 85
- "revise" if cut off mid-sentence, missing key technical topics/FAQ/conclusion, or has formatting leaks ($...$ or **)
- "reject" if fundamentally inaccurate, shallow, or fabricated

List specific, actionable items in issues, missingTopics, and unsupportedClaims (empty arrays if none).`;

  const schema = {
    type: 'OBJECT',
    properties: {
      score: { type: 'INTEGER', description: 'Sum of the 5 criteria scores (0-100)' },
      recommendation: { type: 'STRING', description: 'Must be one of: pass, revise, reject' },
      technicalAccuracy: { type: 'INTEGER', description: 'Score 0-20' },
      depth: { type: 'INTEGER', description: 'Score 0-20' },
      clarity: { type: 'INTEGER', description: 'Score 0-20' },
      originality: { type: 'INTEGER', description: 'Score 0-20' },
      seoQuality: { type: 'INTEGER', description: 'Score 0-20' },
      issues: { type: 'ARRAY', items: { type: 'STRING' } },
      missingTopics: { type: 'ARRAY', items: { type: 'STRING' } },
      unsupportedClaims: { type: 'ARRAY', items: { type: 'STRING' } }
    },
    required: ['score', 'recommendation', 'technicalAccuracy', 'depth', 'clarity', 'originality', 'seoQuality', 'issues', 'missingTopics', 'unsupportedClaims']
  };

  log('info', '[generate] Stage 4: Technical review');
  const raw = await callAI(prompt, 1400, schema, 'technical_review');

  try {
    const parsed = JSON.parse(raw);
    if (!['pass', 'revise', 'reject'].includes(parsed.recommendation)) {
      parsed.recommendation = 'reject';
    }
    const clamp20 = v => Math.max(0, Math.min(20, Number(v) || 0));
    parsed.technicalAccuracy = clamp20(parsed.technicalAccuracy);
    parsed.depth = clamp20(parsed.depth);
    parsed.clarity = clamp20(parsed.clarity);
    parsed.originality = clamp20(parsed.originality);
    parsed.seoQuality = clamp20(parsed.seoQuality);
    parsed.score = parsed.technicalAccuracy + parsed.depth + parsed.clarity + parsed.originality + parsed.seoQuality;
    parsed.issues = Array.isArray(parsed.issues) ? parsed.issues : [];
    parsed.missingTopics = Array.isArray(parsed.missingTopics) ? parsed.missingTopics : [];
    parsed.unsupportedClaims = Array.isArray(parsed.unsupportedClaims) ? parsed.unsupportedClaims : [];
    return parsed;
  } catch (err) {
    log('warn', `[generate] Could not parse review JSON: ${err.message}`);
    return {
      score: 0,
      recommendation: 'reject',
      technicalAccuracy: 0,
      depth: 0,
      clarity: 0,
      originality: 0,
      seoQuality: 0,
      issues: ['Could not parse automated review JSON'],
      missingTopics: [],
      unsupportedClaims: []
    };
  }
}

/**
 * Stage 4b: Targeted editorial revision / polish pass (strictly bounded to max 1 pass).
 */
async function reviseDraft(topic, draft, review, researchData) {
  const sourcesText = (researchData?.sources || [])
    .map(s => `- ${s.title} (${s.publisher}): ${s.url}`)
    .join('\n');

  const prompt = `You are a Principal Technical Writer polishing an engineering blog post to publication perfection.

Article Topic: "${topic.title}"
Current Draft:
---
${draft}
---

Verified Sources:
${sourcesText || 'General engineering fundamentals only (no invented benchmarks).'}

Current Review Scores:
- Technical Accuracy: ${review.technicalAccuracy}/20
- Depth: ${review.depth}/20
- Clarity: ${review.clarity}/20
- Originality: ${review.originality}/20
- SEO Quality: ${review.seoQuality}/20

Specific Editorial Feedback to Resolve:
- Issues: ${review.issues.length ? review.issues.join('; ') : 'None critical — elevate clarity, scannability, and practical insight.'}
- Missing Topics to Add: ${review.missingTopics.length ? review.missingTopics.join('; ') : 'Verify hardware acceleration / concrete engineering tradeoffs / FAQ coverage.'}
- Unsupported Claims to Fix/Remove: ${review.unsupportedClaims.length ? review.unsupportedClaims.join('; ') : 'None'}

Instructions:
1. Return clean semantic HTML ONLY (no <html>, <head>, <body>, <h1> wrappers, no \`\`\`html fences).
2. Fix EVERY listed issue, integrate every missing topic deeply (explain exact hardware/software mechanics), and remove/qualify any unsupported claim.
3. Ensure zero raw LaTeX ($...$), zero markdown syntax (**), zero placeholder headings ("Introduction Angle"), and include a clean HTML comparison <table> + well-commented code block + concise FAQ section + complete closing <h2>Conclusion</h2>. Never truncate mid-sentence.
4. Maintain 1500-2200 words of crisp, high-signal systems engineering prose.`;

  log('info', '[generate] Stage 4b: Targeted editorial polish/revision pass');
  const revisedRaw = await callAI(prompt, 24000);
  return sanitizeArticleHtml(revisedRaw);
}

/**
 * Stage 5: Generate structured SEO metadata locked to the real canonical domain.
 */
async function generateSEOMetadata(topic, draft, slug, canonicalUrl) {
  const headings = [...draft.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/gi)]
    .map(m => m[1].replace(/<[^>]+>/g, '').trim())
    .slice(0, 8)
    .join(' | ');

  const prompt = `Generate precise technical SEO metadata for this engineering blog article as JSON matching the schema.

Title: "${topic.title}"
Category: ${topic.category}
Canonical URL: ${canonicalUrl}
Section Headings: ${headings}
Article Opening: ${draft.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1200)}

Rules:
- "title": clean SEO title (50-65 chars, no clickbait, no pipes/site suffix)
- "description": compelling summary strictly between 125 and 155 characters
- "canonical": MUST be exact string "${canonicalUrl}"
- "keywords": 5 to 7 accurate technical tags
- "ogTitle": clean social sharing title
- "ogDescription": crisp social preview (120-155 chars)`;

  const schema = {
    type: 'OBJECT',
    properties: {
      title: { type: 'STRING', description: 'SEO meta title 50-65 chars' },
      description: { type: 'STRING', description: 'SEO meta description 125-155 chars' },
      canonical: { type: 'STRING', description: `Exact canonical URL ${canonicalUrl}` },
      keywords: { type: 'ARRAY', items: { type: 'STRING' } },
      ogTitle: { type: 'STRING' },
      ogDescription: { type: 'STRING' }
    },
    required: ['title', 'description', 'canonical', 'keywords', 'ogTitle', 'ogDescription']
  };

  log('info', '[generate] Stage 5: SEO metadata');
  let attempt = 0;
  while (attempt < 2) {
    try {
      const raw = await callAI(prompt, 768, schema, 'seo_metadata');
      const parsed = JSON.parse(raw);
      if (!parsed.title || !parsed.description || !Array.isArray(parsed.keywords) || parsed.keywords.length === 0) {
        throw new Error('Invalid SEO structure');
      }
      parsed.canonical = canonicalUrl;
      parsed.keywords = parsed.keywords.map(k => String(k).trim()).filter(Boolean).slice(0, 8);
      return parsed;
    } catch (err) {
      attempt++;
      log('warn', `[generate] SEO metadata parse failed (attempt ${attempt}): ${err.message}`);
      if (attempt >= 2) {
        throw new Error('SEO metadata generation failed after retries');
      }
    }
  }
}

function isHtmlComplete(html) {
  const trimmed = String(html || '').trim();
  if (!trimmed.endsWith('>')) return false;
  const plain = trimmed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return /[.!?)"'\]]$/.test(plain);
}

/**
 * Main article generation function.
 */
async function generateArticle(topic) {
  const settings = loadSettings();
  const maxRetries = settings?.generation?.maxRetries || 2;
  const maxRevisions = settings?.generation?.maxRevisions ?? 1;
  const polishThreshold = settings?.generation?.polishThreshold ?? 95;
  const domain = (settings?.site?.domain || 'https://muskankumar.in').replace(/\/+$/, '');
  const existingBlogs = loadJSON('blogs.json') || [];

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      log('info', `[generate] Attempt ${attempt}/${maxRetries} for: ${topic.title}`);

      const slug = slugify(topic.title);
      const canonicalUrl = `${domain}/blogs/${slug}.html`;

      const researchData = await conductResearch(topic);
      const sources = researchData.sources || [];
      const linkContext = findRelatedContent({ title: topic.title, slug, category: topic.category, tags: [topic.category] }, existingBlogs, 3);

      const researchBriefAndOutline = await generateResearchAndOutline(topic, researchData);
      let draft = await generateDraft(topic, researchBriefAndOutline, researchData, linkContext);
      let review = await technicalReview(topic, draft, sources);

      const initialComplete = isHtmlComplete(draft);
      const needsPolish = (
        !initialComplete ||
        review.recommendation === 'revise' ||
        (review.recommendation === 'pass' && (
          review.score < polishThreshold ||
          (review.missingTopics && review.missingTopics.length > 0) ||
          (review.issues && review.issues.length > 0)
        ))
      );

      if (maxRevisions > 0 && needsPolish && review.recommendation !== 'reject') {
        log('info', `[generate] Running targeted polish pass (current score: ${review.score}/100, rec: ${review.recommendation}, complete: ${initialComplete})`);
        const revisedDraft = await reviseDraft(topic, draft, review, researchData);
        const revisedReview = await technicalReview(topic, revisedDraft, sources);
        const revisedComplete = isHtmlComplete(revisedDraft);

        const improved = (
          revisedReview.recommendation !== 'reject' &&
          revisedReview.unsupportedClaims.length === 0 &&
          (revisedComplete || !initialComplete) &&
          (revisedReview.score >= review.score || (!initialComplete && revisedComplete))
        );

        if (improved) {
          draft = revisedDraft;
          review = revisedReview;
          log('info', `[generate] Post-polish score: ${review.score}/100 (${review.recommendation})`);
        } else {
          log('warn', `[generate] Retaining initial draft (${review.score}/100, complete:${initialComplete}) over revised (${revisedReview.score}/100, complete:${revisedComplete})`);
        }
      }

      if (review.recommendation === 'reject') {
        log('warn', '[generate] Article rejected by Technical Review.');
      }

      const seo = await generateSEOMetadata(topic, draft, slug, canonicalUrl);
      const finalLinks = findRelatedContent({
        title: topic.title,
        slug,
        description: seo.description,
        category: topic.category,
        tags: seo.keywords
      }, existingBlogs, 3);

      const now = new Date();
      const plainText = draft.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const wc = wordCount(plainText);
      const readingTime = estimateReadingTime(plainText);

      log('info', `[generate] Final Draft: ${wc} words | Score: ${review.score}/100 (Acc:${review.technicalAccuracy} Dep:${review.depth} Cla:${review.clarity} Orig:${review.originality} SEO:${review.seoQuality})`);

      return {
        title: topic.title,
        slug,
        description: seo.description,
        category: topic.category,
        tags: seo.keywords,
        author: settings?.site?.author || 'Muskan Kumar',
        publishedAt: formatDate(now),
        updatedAt: formatDate(now),
        publishedDateHuman: formatDateHuman(now),
        readingTime,
        wordCount: wc,
        status: 'draft',
        featured: false,
        articleUrl: normalizeRelativeUrl(`blogs/${slug}.html`),
        sources,
        relatedArticles: finalLinks.relatedArticles,
        portfolioLinks: finalLinks.portfolioLinks,
        seo: {
          title: seo.title,
          description: seo.description,
          canonical: canonicalUrl,
          keywords: seo.keywords,
          ogTitle: seo.ogTitle,
          ogDescription: seo.ogDescription
        },
        content: draft,
        review,
        research: researchBriefAndOutline.slice(0, 500)
      };
    } catch (err) {
      log('error', `[generate] Attempt ${attempt} failed: ${err.message}`);
      if (attempt === maxRetries) {
        throw new Error(`Article generation failed after ${maxRetries} attempts: ${err.message}`);
      }
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const titleIdx = args.indexOf('--topic');
  const catIdx = args.indexOf('--category');

  if (titleIdx === -1) {
    console.error('Usage: node generate.js --topic "title" --category "Category"');
    process.exit(1);
  }

  const topic = {
    title: args[titleIdx + 1],
    category: catIdx !== -1 ? args[catIdx + 1] : 'Technology'
  };

  generateArticle(topic)
    .then(article => console.log(JSON.stringify(article, null, 2)))
    .catch(err => { console.error(err.message); process.exit(1); });
}

module.exports = {
  generateArticle,
  callAI,
  callGemini: callAI,
  normalizeJsonSchema,
  extractJsonFromText,
  sanitizeArticleHtml,
  cleanLatexText
};
