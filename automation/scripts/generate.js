/**
 * Article Generation Script
 *
 * Takes a selected topic and generates a complete, source-grounded technical article
 * using the Google Gemini API with automatic model fallback and quota cooldowns.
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

// Track temporarily cooled-down or retired models in memory per process run
const modelCooldowns = new Map();

function getConfiguredModels(settings) {
  const list = settings?.ai?.models;
  if (Array.isArray(list) && list.length > 0) return list;
  return [settings?.ai?.model || 'gemini-3.6-flash', 'gemini-3.5-flash-lite'];
}

function parseRetryMs(errMsg) {
  const match = String(errMsg || '').match(/retry in\s+([\d.]+)s/i);
  if (match) {
    return Math.ceil(parseFloat(match[1]) * 1000) + 1000;
  }
  return 60000;
}

function requestGeminiHttp(model, body, apiKey, timeoutMs) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json.error) {
            const err = new Error(`Gemini API error (${res.statusCode}): ${json.error.message}`);
            err.statusCode = res.statusCode;
            err.apiMessage = json.error.message;
            reject(err);
            return;
          }
          const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (!text) {
            reject(new Error('Empty response from Gemini API'));
            return;
          }
          resolve(text.trim());
        } catch (e) {
          reject(new Error(`Failed to parse Gemini response: ${e.message}`));
        }
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Gemini request timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/**
 * Call Gemini API with model fallback, quota cooldowns, and structured JSON schema support.
 */
async function callGemini(prompt, maxTokens = 4096, schema = null) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY environment variable not set');
  }

  const settings = loadSettings();
  const modelsToTry = getConfiguredModels(settings);
  const timeoutMs = settings?.ai?.requestTimeoutMs || 45000;

  const generationConfig = { maxOutputTokens: maxTokens };
  if (schema) {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseSchema = schema;
  }

  const body = JSON.stringify({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig
  });

  const now = Date.now();
  let activeModels = modelsToTry.filter(m => (modelCooldowns.get(m) || 0) <= now);

  // If every model is in temporary cooldown, wait briefly for the shortest finite cooldown
  if (activeModels.length === 0) {
    const finiteCooldowns = modelsToTry
      .map(m => ({ model: m, until: modelCooldowns.get(m) || 0 }))
      .filter(x => Number.isFinite(x.until) && x.until > now)
      .sort((a, b) => a.until - b.until);

    if (finiteCooldowns.length > 0 && finiteCooldowns[0].until - now <= 15000) {
      const waitMs = finiteCooldowns[0].until - now + 250;
      log('info', `[generate] Waiting ${Math.ceil(waitMs / 1000)}s for model cooldown (${finiteCooldowns[0].model})`);
      await new Promise(r => setTimeout(r, waitMs));
      activeModels = [finiteCooldowns[0].model];
    } else {
      activeModels = modelsToTry.filter(m => Number.isFinite(modelCooldowns.get(m) || 0));
    }
  }

  let lastError = null;

  for (const model of activeModels) {
    log('info', `[generate] Trying Gemini model: ${model}`);
    try {
      return await requestGeminiHttp(model, body, apiKey, timeoutMs);
    } catch (err) {
      const msg = err.message || '';
      if (/no longer available|not found|deprecated/i.test(msg)) {
        modelCooldowns.set(model, Infinity);
        log('warn', `[generate] Model ${model} unavailable; disabling for this run.`);
      } else if (err.statusCode === 429 || /quota exceeded|rate limit/i.test(msg)) {
        const retryMs = parseRetryMs(msg);
        modelCooldowns.set(model, Date.now() + retryMs);
        log('warn', `[generate] Model ${model} quota/rate limited; cooling down for ${Math.ceil(retryMs / 1000)}s and falling back.`);
      } else {
        log('warn', `[generate] Model ${model} failed: ${msg}. Falling back to next model...`);
      }
      lastError = err;
    }
  }

  throw new Error(`All configured Gemini models failed. Last error: ${lastError?.message || 'Unknown error'}`);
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
 * Stage 1: Generate a research brief for the topic.
 */
async function generateResearchBrief(topic, researchData) {
  let externalSource = '\n\nNote: Rely strictly on well-established evergreen engineering principles. Do not invent benchmarks, dates, or announcements.';
  if (researchData && researchData.sources.length > 0) {
    externalSource = '\n\nVerified External Sources:\n' + researchData.sources.map((s, i) =>
      `[${i + 1}] ${s.title} (${s.publisher}${s.publishedAt ? ', ' + s.publishedAt : ''}) - ${s.url}\nSummary: ${s.content}`
    ).join('\n\n');
  }

  const prompt = `You are a technical research assistant helping an ECE engineering student write a publication-grade engineering blog article.

Topic: "${topic.title}"
Category: ${topic.category}
Topic Classification: ${researchData ? researchData.classification : 'EVERGREEN'}
${externalSource}

Write a structured, technically grounded research brief (350-550 words) covering:
1. Core engineering problem and why it matters practically
2. Underlying hardware/software mechanisms and silicon/system architecture
3. Hardware accelerators, instruction sets, or protocol standards relevant to this domain
4. Real-world engineering trade-offs, bottlenecks, and failure modes
5. Nuances or misconceptions students commonly get wrong

RULES:
- Ground factual claims in the supplied sources where applicable.
- Never fabricate benchmarks, specs, percentages, or announcements.`;

  log('info', `[generate] Stage 1: Research brief for "${topic.title}"`);
  return await callGemini(prompt, 1200);
}

/**
 * Stage 2: Generate a crisp article outline.
 */
async function generateOutline(topic, research) {
  const prompt = `Design an editorial-grade article outline for an engineering portfolio blog.

Topic: "${topic.title}"
Category: ${topic.category}
Research brief:
${research}

Requirements:
- 6 to 8 specific, compelling H2 headings describing real engineering concepts (NEVER use meta-headings like "Introduction Angle", "What the Technology Is", "Practical Example", or "Conclusion Approach").
- Opening hook framing a concrete system constraint (why existing approaches fail before introducing the mechanism).
- Include dedicated sections for:
  * Core architecture and step-by-step operating mechanism
  * Hardware-level constraints & specialized accelerators/instructions where relevant
  * A structured HTML comparison table contrasting design choices or trade-offs
  * A realistic, production-minded implementation walkthrough with commented code or configuration
  * Concrete limitations, failure modes, and when NOT to use this approach
  * A concise "Engineering FAQ" section (2-3 sharp practical questions)
  * A grounded closing synthesis

Audience: ECE / CS engineering students and embedded/AI builders. Target 1600-2100 words.`;

  log('info', `[generate] Stage 2: Outline`);
  return await callGemini(prompt, 1200);
}

/**
 * Stage 3: Generate the full article draft in clean semantic HTML.
 */
async function generateDraft(topic, research, outline, researchData, linkContext) {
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

Research Brief:
${research}

Outline:
${outline}

OUTPUT FORMAT & QUALITY RULES:
1. Return clean semantic HTML ONLY using tags: <h2>, <h3>, <p>, <ul>, <ol>, <li>, <table>, <thead>, <tbody>, <tr>, <th>, <td>, <code>, <pre><code>, <strong>, <em>, <blockquote>, <a href="...">
2. Do NOT include <html>, <head>, <body>, <article>, or <h1> tags, and do NOT wrap output in markdown \`\`\`html fences.
3. NEVER use raw Markdown syntax (**bold**, *italic*, \`inline\`, ## heading) inside the HTML.
4. NEVER use LaTeX math delimiters ($...$ or $$...$$) because the site renders plain HTML without MathJax/KaTeX. Write math cleanly using Unicode symbols (×, μW, ≤, ≥, ≈, →) and <code> or <pre><code> blocks.
5. NEVER use generic placeholder H2 headings like "Introduction Angle", "Body", or "What the Technology Is". Every H2 must read like a real systems-engineering publication (e.g., IEEE Spectrum / Embedded.com / Anthropic Engineering Blog style).
6. Length & Depth: Target 1600-2000 words (strictly above 1300 words). Explain mechanisms (memory maps, timing, hardware pipelines, bus contention, numerical behavior, instruction-level optimization, hardware accelerators) rather than high-level summaries.
7. Include at least one concise, informative HTML comparison <table> comparing architectural options or trade-offs qualitatively/conceptually.
8. Include one realistic, well-commented code or system implementation snippet inside <pre><code>...</code></pre> (escape < and > inside <code> as &lt; and &gt;).
9. Zero fabricated statistics, zero invented benchmarks, zero generic AI hype ("revolutionize", "game-changer", "In today's fast-paced world", "In summary, we learned"). Avoid em-dashes where hyphens or punctuation read cleaner.`;

  log('info', `[generate] Stage 3: Draft`);
  const rawDraft = await callGemini(prompt, 6144);
  return sanitizeArticleHtml(rawDraft);
}

/**
 * Stage 4: Technical review pass — objective 5-dimension evaluation against full draft + sources.
 */
async function technicalReview(topic, draft, sources = []) {
  const sourceList = sources.length > 0
    ? sources.map(s => `- ${s.title} (${s.publisher}): ${s.content.slice(0, 220)}`).join('\n')
    : 'No external sources attached (must verify claims stay within general textbook engineering principles with zero fabricated numbers/news).';

  const prompt = `You are a Principal Engineering Editor reviewing a technical blog post for publication readiness. Evaluate strictly, honestly, and accurately.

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
5. seoQuality (0-20): Strong scannable H2/H3 hierarchy, descriptive sections matching search intent, helpful FAQ/takeaways, zero keyword stuffing.

Calculate total score = sum of all 5 dimensions (0-100).
Set recommendation:
- "pass" if solid overall (score >= 85 and no critical unsupported claims or cut-off endings)
- "revise" if fixable technical gaps, formatting leaks ($...$ or **), robotic headings, or missing topics exist
- "reject" if fundamentally inaccurate, shallow, or fabricated

List specific, actionable items in issues, missingTopics, and unsupportedClaims (empty arrays if none).`;

  const schema = {
    type: 'OBJECT',
    properties: {
      score: { type: 'INTEGER' },
      recommendation: { type: 'STRING' },
      technicalAccuracy: { type: 'INTEGER' },
      depth: { type: 'INTEGER' },
      clarity: { type: 'INTEGER' },
      originality: { type: 'INTEGER' },
      seoQuality: { type: 'INTEGER' },
      issues: { type: 'ARRAY', items: { type: 'STRING' } },
      missingTopics: { type: 'ARRAY', items: { type: 'STRING' } },
      unsupportedClaims: { type: 'ARRAY', items: { type: 'STRING' } }
    },
    required: ['score', 'recommendation', 'technicalAccuracy', 'depth', 'clarity', 'originality', 'seoQuality', 'issues', 'missingTopics', 'unsupportedClaims']
  };

  log('info', `[generate] Stage 4: Technical review`);
  const raw = await callGemini(prompt, 1024, schema);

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

  const prompt = `You are a Principal Technical Writer polishing an engineering blog post to publication-perfection (targeting 20/20 across accuracy, depth, clarity, originality, and SEO structure).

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
3. Ensure zero raw LaTeX ($...$), zero markdown syntax (**), zero placeholder headings ("Introduction Angle"), and include a clean HTML comparison <table> + well-commented code block + concise FAQ section if not already strong.
4. Maintain 1500-2200 words of crisp, high-signal systems engineering prose.`;

  log('info', `[generate] Stage 4b: Targeted editorial polish/revision pass`);
  const revisedRaw = await callGemini(prompt, 6144);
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

  const prompt = `Generate precise technical SEO metadata for this engineering blog article.

Title: "${topic.title}"
Category: ${topic.category}
Canonical URL: ${canonicalUrl}
Section Headings: ${headings}
Article Opening: ${draft.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1200)}

Rules:
- "title": clean SEO title (50-65 chars, no clickbait, no pipes/site suffix)
- "description": compelling summary strictly between 125 and 155 characters
- "canonical": MUST be exact string "${canonicalUrl}"
- "keywords": 5 to 7 accurate lowercase/titlecase technical tags
- "ogTitle": clean social sharing title
- "ogDescription": crisp social preview (120-155 chars)`;

  const schema = {
    type: 'OBJECT',
    properties: {
      title: { type: 'STRING' },
      description: { type: 'STRING' },
      canonical: { type: 'STRING' },
      keywords: { type: 'ARRAY', items: { type: 'STRING' } },
      ogTitle: { type: 'STRING' },
      ogDescription: { type: 'STRING' }
    },
    required: ['title', 'description', 'canonical', 'keywords', 'ogTitle', 'ogDescription']
  };

  log('info', `[generate] Stage 5: SEO metadata`);
  let attempt = 0;
  while (attempt < 2) {
    try {
      const raw = await callGemini(prompt, 512, schema);
      const parsed = JSON.parse(raw);
      if (!parsed.title || !parsed.description || !Array.isArray(parsed.keywords) || parsed.keywords.length === 0) {
        throw new Error('Invalid SEO structure');
      }
      // Deterministically lock canonical to the true deployed site domain & slug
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

      // Stage 0: External Research
      const researchData = await conductResearch(topic);
      const sources = researchData.sources || [];

      // Internal linking suggestions based on existing blogs & portfolio pages
      const linkContext = findRelatedContent({ title: topic.title, slug, category: topic.category, tags: [topic.category] }, existingBlogs, 3);

      // Stages 1-4
      const research = await generateResearchBrief(topic, researchData);
      const outline = await generateOutline(topic, research);
      let draft = await generateDraft(topic, research, outline, researchData, linkContext);
      let review = await technicalReview(topic, draft, sources);

      const needsPolish = (
        review.recommendation === 'revise' ||
        (review.recommendation === 'pass' && (
          review.score < polishThreshold ||
          (review.missingTopics && review.missingTopics.length > 0) ||
          (review.issues && review.issues.length > 0)
        ))
      );

      if (maxRevisions > 0 && needsPolish && review.recommendation !== 'reject') {
        log('info', `[generate] Running targeted polish pass (current score: ${review.score}/100, missing: ${review.missingTopics.length}, issues: ${review.issues.length})`);
        const revisedDraft = await reviseDraft(topic, draft, review, researchData);
        const revisedReview = await technicalReview(topic, revisedDraft, sources);

        // Keep revised version if it did not regress into rejection or unsupported claims
        if (
          revisedReview.recommendation !== 'reject' &&
          revisedReview.unsupportedClaims.length === 0 &&
          (revisedReview.score >= review.score || review.recommendation === 'revise')
        ) {
          draft = revisedDraft;
          review = revisedReview;
          log('info', `[generate] Post-polish score: ${review.score}/100 (${review.recommendation})`);
        } else {
          log('warn', `[generate] Retaining initial draft (revised score: ${revisedReview.score}/100, rec: ${revisedReview.recommendation})`);
        }
      }

      if (review.recommendation === 'reject') {
        log('warn', `[generate] Article rejected by Technical Review.`);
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
        research: research.slice(0, 500)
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
  callGemini,
  sanitizeArticleHtml,
  cleanLatexText
};
