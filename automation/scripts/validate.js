/**
 * Article Validation Script
 *
 * Runs deterministic quality, security, HTML, SEO, and duplicate gates on a generated article:
 * - Required metadata & path safety
 * - Slug & title uniqueness / similarity
 * - Plain-text word count floor
 * - Formatting cleanliness (no raw LaTeX $...$, markdown **, ``` fences, or meta headings)
 * - Secret/API-key leak guard across entire article payload
 * - Valid canonical URL locked to configured domain
 * - Valid external source URLs & valid internal relative links
 * - AI review score threshold & unsupported claim checks
 *
 * Usage: node automation/scripts/validate.js <article-json-file>
 */

const fs = require('fs');
const path = require('path');
const {
  loadJSON,
  loadSettings,
  loadTopicsConfig,
  textSimilarity,
  slugify,
  wordCount,
  normalizeRelativeUrl,
  ROOT
} = require('../utils/helpers');

const SECRET_PATTERNS = [
  { name: 'OpenRouter API key', regex: /sk-or-v1-[0-9a-fA-F]{20,}/ },
  { name: 'Google API key', regex: /AIza[0-9A-Za-z_-]{35}/ },
  { name: 'Gemini token', regex: /AQ\.[0-9A-Za-z_-]{20,}/ },
  { name: 'OpenAI/sk key', regex: /sk-[a-zA-Z0-9_-]{20,}/ },
  { name: 'GitHub token', regex: /gh[pousr]_[A-Za-z0-9_]{30,}/ }
];

const ROBOTIC_HEADINGS = [
  'introduction angle',
  'conclusion approach',
  'what the technology is',
  'body section'
];

/**
 * Strip <pre>...</pre> and <code>...</code> blocks before prose checks.
 */
function stripCodeBlocks(html) {
  return String(html || '')
    .replace(/<pre\b[\s\S]*?<\/pre>/gi, ' ')
    .replace(/<code\b[\s\S]*?<\/code>/gi, ' ');
}

/**
 * Run all deterministic validation checks. Returns { passed, errors, warnings, scores, wordCount, slug, title }.
 */
function validateArticle(article, existingBlogs = []) {
  const errors = [];
  const warnings = [];
  const settings = loadSettings();
  const topicsConfig = loadTopicsConfig();
  const qualityThreshold = settings?.generation?.qualityThreshold || 85;
  const domain = (settings?.site?.domain || 'https://muskankumar.in').replace(/\/+$/, '');

  // ── 1. Required metadata ──────────────────────────────────────────────────
  const required = ['title', 'slug', 'description', 'category', 'tags',
                    'publishedAt', 'readingTime', 'content', 'articleUrl'];
  required.forEach(field => {
    if (!article[field] || (Array.isArray(article[field]) && article[field].length === 0)) {
      errors.push(`Missing required field: ${field}`);
    }
  });

  // ── 2. Slug format & path-traversal safety ────────────────────────────────
  if (article.slug && !/^[a-z0-9-]+$/.test(article.slug)) {
    errors.push(`Invalid slug format: "${article.slug}" — must be lowercase letters, digits, hyphens only`);
  }

  // ── 3. Slug uniqueness ────────────────────────────────────────────────────
  const existingSlugs = new Set(
    existingBlogs.map(b => b.slug || slugify(b.title || '')).filter(Boolean)
  );
  if (article.slug && existingSlugs.has(article.slug)) {
    errors.push(`Duplicate slug: "${article.slug}" already exists`);
  }

  // ── 4. Title uniqueness ───────────────────────────────────────────────────
  const existingTitles = existingBlogs.map(b => b.title || '').filter(Boolean);
  const titleDuplicate = existingTitles.find(
    t => article.title && t.toLowerCase() === article.title.toLowerCase()
  );
  if (titleDuplicate) {
    errors.push(`Duplicate title: "${article.title}"`);
  }

  // ── 5. Title similarity (near-duplicate) ─────────────────────────────────
  if (article.title) {
    const tooSimilar = existingTitles.find(t => textSimilarity(article.title, t) > 0.65);
    if (tooSimilar) {
      errors.push(`Title too similar to existing: "${tooSimilar}"`);
    }
  }

  // ── 6. Description length ────────────────────────────────────────────────
  const descLen = (article.description || '').length;
  if (descLen < 80) errors.push(`Description too short: ${descLen} chars (min 80)`);
  if (descLen > 165) warnings.push(`Description too long for SEO: ${descLen} chars (max 165)`);

  // ── 7. Plain-text word count ─────────────────────────────────────────────
  const content = String(article.content || '');
  const plainText = content.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const wc = wordCount(plainText);
  const minWords = settings?.generation?.targetWordCountMin || 1200;
  const maxWords = settings?.generation?.targetWordCountMax || 2400;
  if (wc < minWords) {
    errors.push(`Article too short: ${wc} words (minimum required: ${minWords})`);
  }
  if (wc > maxWords + 600) {
    warnings.push(`Article may be too long: ${wc} words`);
  }

  // ── 8. Content not empty ──────────────────────────────────────────────────
  if (plainText.length < 500) {
    errors.push('Article content is empty or too short');
  }

  // ── 9. No localhost, dev URLs, or local file paths ────────────────────────
  const serialized = JSON.stringify(article);
  if (/localhost|127\.0\.0\.1/i.test(serialized)) {
    errors.push('Article payload contains localhost URL');
  }
  if (/file:\/\/|[A-Za-z]:\\\\/.test(content)) {
    errors.push('Article contains local file system path');
  }

  // ── 10. Category & Tags ──────────────────────────────────────────────────
  const validCategories = Object.keys(topicsConfig?.categories || {});
  if (validCategories.length > 0 && article.category && !validCategories.includes(article.category)) {
    warnings.push(`Category "${article.category}" is not in configured categories`);
  }
  if (!Array.isArray(article.tags) || article.tags.length < 2) {
    warnings.push('Article has fewer than 2 tags');
  }

  // ── 11. Article URL format & path containment ─────────────────────────────
  const normUrl = normalizeRelativeUrl(article.articleUrl || '');
  if (article.articleUrl && article.slug) {
    const expectedRel = `blogs/${article.slug}.html`;
    if (normUrl !== expectedRel) {
      errors.push(`articleUrl must match "${expectedRel}", got "${article.articleUrl}"`);
    }
  } else if (article.articleUrl && (!normUrl.startsWith('blogs/') || !normUrl.endsWith('.html'))) {
    errors.push(`articleUrl must be "blogs/<slug>.html": ${article.articleUrl}`);
  }

  // ── 12. Quality score & review gates ─────────────────────────────────────
  const overallScore = article.review?.score || 0;
  if (overallScore < qualityThreshold) {
    errors.push(`Quality score too low: ${overallScore}/100 (threshold: ${qualityThreshold})`);
  }
  if (article.review?.unsupportedClaims?.length > 0) {
    errors.push(`Unsupported claims detected: ${article.review.unsupportedClaims.join('; ')}`);
  }
  if (article.review?.recommendation !== 'pass') {
    errors.push(`AI Review recommendation is "${article.review?.recommendation || 'missing'}" (must be "pass")`);
  }

  // ── 13. Prohibited patterns ──────────────────────────────────────────────
  const prohibited = topicsConfig?.prohibitedPatterns || [];
  const titleLower = (article.title || '').toLowerCase();
  const violated = prohibited.filter(p => titleLower.includes(p.toLowerCase()));
  if (violated.length > 0) {
    errors.push(`Prohibited pattern in title: ${violated.join(', ')}`);
  }

  // ── 14. Content duplicate check ──────────────────────────────────────────
  const introSnippet = plainText.slice(0, 400);
  const contentDuplicate = existingBlogs.find(b => {
    const existing = `${b.title || ''} ${b.description || ''}`;
    return textSimilarity(introSnippet, existing) > 0.70;
  });
  if (contentDuplicate) {
    errors.push(`Content too similar to existing article: "${contentDuplicate.title}"`);
  }

  // ── 15. Secret / API key & placeholder checks ────────────────────────────
  for (const pat of SECRET_PATTERNS) {
    if (pat.regex.test(serialized)) {
      errors.push(`Potential secret leaked (${pat.name})`);
    }
  }
  const placeholders = ['[insert]', 'todo:', 'tbd', 'placeholder', 'dummy text'];
  const plainLower = plainText.toLowerCase();
  placeholders.forEach(p => {
    if (plainLower.includes(p)) errors.push(`Found placeholder text: "${p}"`);
  });
  if (plainLower.includes('as an ai') || plainLower.includes('as a language model')) {
    errors.push('Found AI meta-language in content');
  }
  if (content.includes('\uFFFD')) {
    errors.push('Content contains corrupted Unicode replacement character');
  }

  // ── 16. HTML structure & formatting cleanliness ──────────────────────────
  if (/<h1[\s>]/i.test(content)) {
    errors.push('Content should not contain H1 tags (title is injected by template)');
  }
  if (/<(script|iframe|object|embed)\b/i.test(content) || /\son[a-z]+\s*=/i.test(content) || /href\s*=\s*["']\s*javascript:/i.test(content)) {
    errors.push('Content contains unsafe HTML script/handler');
  }
  if (/<h[2-6][^>]*>\s*<\/h[2-6]>/i.test(content)) {
    errors.push('Content contains empty headings');
  }
  const h2Matches = [...content.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/gi)];
  if (h2Matches.length < 2) {
    errors.push('Content has fewer than 2 H2 headings');
  }
  for (const m of h2Matches) {
    const hText = m[1].replace(/<[^>]+>/g, '').trim().toLowerCase();
    if (ROBOTIC_HEADINGS.some(r => hText === r || hText.startsWith(r + ':'))) {
      errors.push(`Robotic placeholder heading found: "${hText}"`);
    }
  }

  const proseOnly = stripCodeBlocks(content);
  if (/\*\*[^*\n]{2,120}\*\*/.test(proseOnly) || /```/.test(proseOnly)) {
    errors.push('Content contains unrendered Markdown syntax (**bold** or ```)');
  }
  if (/\$[A-Za-z\\][^$\n]{1,100}\$/.test(proseOnly) || /\$\$[\s\S]{1,120}?\$\$/.test(proseOnly)) {
    errors.push('Content contains unrendered LaTeX math ($...$) — use plain HTML/Unicode instead');
  }

  // Detect mid-sentence truncation or unclosed structural HTML tags
  const trimmedHtml = content.trim();
  if (trimmedHtml && !/>$/.test(trimmedHtml)) {
    errors.push('Content appears truncated (does not end with a closing HTML tag)');
  } else {
    const lastText = plainText.trim();
    if (lastText && !/[.!?)"'\]]$/.test(lastText)) {
      errors.push('Content appears truncated mid-sentence at the end');
    }
  }
  for (const tag of ['p', 'pre', 'table', 'ul', 'ol']) {
    const opens = (content.match(new RegExp(`<${tag}(?:\\s|>)`, 'gi')) || []).length;
    const closes = (content.match(new RegExp(`</${tag}>`, 'gi')) || []).length;
    if (opens > closes) {
      errors.push(`Unclosed <${tag}> HTML tag detected (${opens} open, ${closes} closed)`);
    }
  }

  // ── 17. Internal links & Source URLs ─────────────────────────────────────
  const hrefMatches = [...content.matchAll(/href\s*=\s*["']([^"'#]+)["']/gi)].map(m => m[1]);
  for (const href of hrefMatches) {
    if (/^(https?:|mailto:)/i.test(href)) {
      if (/example\.com/i.test(href)) {
        errors.push(`Content links to placeholder domain: ${href}`);
      }
      continue;
    }
    const cleanTarget = href.replace(/^\.\.\//, '').replace(/^\.\//, '');
    const targetAbs = path.resolve(ROOT, cleanTarget);
    const selfPath = `blogs/${article.slug}.html`;
    if (cleanTarget !== selfPath && !fs.existsSync(targetAbs)) {
      errors.push(`Broken internal link in article body: ${href}`);
    }
  }

  if (Array.isArray(article.sources)) {
    for (const src of article.sources) {
      if (src.url && (!/^https?:\/\//i.test(src.url) || /example\.com|localhost/i.test(src.url))) {
        errors.push(`Invalid external source URL: ${src.url}`);
      }
    }
  }

  // ── 18. SEO schema ───────────────────────────────────────────────────────
  if (article.seo) {
    if (typeof article.seo.title !== 'string' || !article.seo.title.trim()) {
      errors.push('SEO title is empty or not a string');
    }
    if (typeof article.seo.description !== 'string' || article.seo.description.trim().length < 80) {
      errors.push('SEO description is missing or too short');
    }
    const expectedCanonical = article.slug ? `${domain}/blogs/${article.slug}.html` : `${domain}/blogs/`;
    if (!article.seo.canonical || !article.seo.canonical.startsWith(`${domain}/blogs/`)) {
      errors.push(`SEO canonical URL invalid (got "${article.seo.canonical}", expected "${expectedCanonical}")`);
    } else if (article.slug && article.seo.canonical !== expectedCanonical) {
      errors.push(`SEO canonical URL mismatch: expected "${expectedCanonical}", got "${article.seo.canonical}"`);
    }
    if (!Array.isArray(article.seo.keywords) || article.seo.keywords.length < 2) {
      errors.push('SEO keywords must be an array with at least 2 items');
    }
  } else {
    errors.push('SEO metadata is entirely missing');
  }

  const passed = errors.length === 0;
  return {
    passed,
    errorCount: errors.length,
    warningCount: warnings.length,
    errors,
    warnings,
    scores: {
      technicalAccuracy: article.review?.technicalAccuracy ?? 'N/A',
      depth: article.review?.depth ?? 'N/A',
      clarity: article.review?.clarity ?? 'N/A',
      originality: article.review?.originality ?? 'N/A',
      seoQuality: article.review?.seoQuality ?? 'N/A',
      overall: overallScore
    },
    wordCount: wc,
    slug: article.slug,
    title: article.title
  };
}

/**
 * Print a formatted validation report.
 */
function printReport(report) {
  const line = '─'.repeat(56);
  console.log(`\n${line}`);
  console.log(`VALIDATION REPORT: ${report.title || 'Unknown'}`);
  console.log(line);
  console.log(`Result:      ${report.passed ? '✓ PASS' : '✗ FAIL'}`);
  console.log(`Errors:      ${report.errorCount}`);
  console.log(`Warnings:    ${report.warningCount}`);
  console.log(`Word Count:  ${report.wordCount}`);
  console.log(`Score:       ${report.scores.overall}/100 (Acc:${report.scores.technicalAccuracy} Dep:${report.scores.depth} Cla:${report.scores.clarity} Orig:${report.scores.originality} SEO:${report.scores.seoQuality})`);
  if (report.errors.length > 0) {
    console.log('\nErrors:');
    report.errors.forEach(e => console.log(`  ✗ ${e}`));
  }
  if (report.warnings.length > 0) {
    console.log('\nWarnings:');
    report.warnings.forEach(w => console.log(`  ⚠ ${w}`));
  }
  console.log(line + '\n');
}

if (require.main === module) {
  const filePath = process.argv[2];
  if (!filePath) {
    console.error('Usage: node validate.js <article-json-file>');
    process.exit(1);
  }

  const article = loadJSON(filePath);
  if (!article) {
    console.error('Could not load article file');
    process.exit(1);
  }

  const blogs = loadJSON('blogs.json') || [];
  const report = validateArticle(article, blogs);
  printReport(report);
  process.exit(report.passed ? 0 : 1);
}

module.exports = { validateArticle, printReport, stripCodeBlocks };
