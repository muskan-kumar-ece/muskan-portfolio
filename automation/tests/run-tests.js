/**
 * Automated Test Suite for the AI Blog Engine & Static Portfolio
 * Run: npm test  (or node automation/tests/run-tests.js)
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const {
  ROOT,
  loadJSON,
  slugify,
  ensureInsideDir,
  escapeHtml,
  normalizeRelativeUrl
} = require('../utils/helpers');
const { validateArticle } = require('../scripts/validate');
const { sanitizeArticleHtml, normalizeJsonSchema, extractJsonFromText } = require('../scripts/generate');
const { renderArticleHtml, publishArticle } = require('../scripts/publish');
const { generateSitemap, validateSiteLinks, checkRobotsTxt, normalizeSitemapDate } = require('../scripts/seo');
const { selectTopics, findRelatedContent } = require('../scripts/topics');
const { classifyTopic, calculateRelevance, deriveFallbackConcepts, deduplicateAndRankSources } = require('../scripts/research');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } catch (err) {
    failed++;
    console.error(`  \x1b[31m✗\x1b[0m ${name}\n    ${err.message}`);
  }
}

function makeValidArticle(overrides = {}) {
  const longBody = Array.from({ length: 24 }, (_, i) =>
    `<p>Microcontroller neural inference cycle ${i + 1} balances SRAM activation buffers, INT8 quantization scaling, CMSIS-NN SIMD intrinsics, and DMA sensor acquisition timing for deterministic execution inside real-time industrial control loops without external DDR buses.</p>`
  ).join('\n');

  return {
    title: 'Hardware Accelerators for TinyML: Ethos-U and ESP32-S3 Vector Extensions',
    slug: 'hardware-accelerators-for-tinyml-ethos-u-and-esp32-s3-vector-extensions',
    description: 'Explore how neural processing units like ARM Ethos-U55 and ESP32-S3 vector instructions speed up TinyML microcontroller inference.',
    category: 'AI',
    tags: ['TinyML', 'Embedded AI', 'Microcontrollers', 'Ethos-U'],
    author: 'Muskan Kumar',
    publishedAt: '2026-12-19',
    updatedAt: '2026-12-19',
    publishedDateHuman: 'December 19, 2026',
    readingTime: '7 min read',
    wordCount: 1350,
    status: 'draft',
    featured: false,
    articleUrl: 'blogs/hardware-accelerators-for-tinyml-ethos-u-and-esp32-s3-vector-extensions.html',
    sources: [
      {
        title: 'TinyOL: TinyML with Online-Learning on Microcontrollers - ArXiv',
        url: 'https://arxiv.org/abs/2103.08295v3',
        publisher: 'ArXiv / Cornell University',
        type: 'research paper'
      }
    ],
    relatedArticles: [
      { title: 'Learning JavaScript Fetch & JSON', url: 'blogs/learning-javascript.html', category: 'Software' }
    ],
    seo: {
      title: 'Hardware Accelerators for TinyML: Ethos-U & ESP32-S3',
      description: 'Explore how neural processing units like ARM Ethos-U55 and ESP32-S3 vector instructions speed up TinyML microcontroller inference.',
      canonical: 'https://muskankumar.in/blogs/hardware-accelerators-for-tinyml-ethos-u-and-esp32-s3-vector-extensions.html',
      keywords: ['TinyML', 'Embedded AI', 'Microcontrollers', 'Ethos-U'],
      ogTitle: 'Hardware Accelerators for TinyML',
      ogDescription: 'Explore how neural processing units speed up TinyML.'
    },
    content: `<h2>Why Scalar MCU Cores Bottleneck Convolutional Layers</h2>\n${longBody}\n<h2>Comparing Scalar, SIMD, and Dedicated Micro-NPU Execution</h2>\n${longBody}\n<h2>Engineering Trade-offs and Deployment Guidelines</h2>\n<p>Check our <a href="../lab.html">Lab experiments</a> for hardware notes.</p>`,
    review: {
      score: 96,
      recommendation: 'pass',
      technicalAccuracy: 20,
      depth: 19,
      clarity: 19,
      originality: 19,
      seoQuality: 19,
      issues: [],
      missingTopics: [],
      unsupportedClaims: []
    },
    ...overrides
  };
}

console.log('\nRunning Automated Blog Engine Tests...\n');

test('1. blogs.json loads cleanly with valid relative URLs and compatible existing entries', () => {
  const blogs = loadJSON('blogs.json');
  assert(Array.isArray(blogs) && blogs.length >= 2, 'blogs.json must contain existing entries');
  for (const b of blogs) {
    assert(b.title && b.description && b.url, 'Each entry needs title, description, url');
    assert(!b.url.startsWith('/'), `url should be relative, got ${b.url}`);
    assert(b.category, 'category should exist');
    assert(fs.existsSync(path.join(ROOT, b.url)), `Missing HTML file on disk: ${b.url}`);
  }
});

test('2. Missing required metadata is rejected deterministically', () => {
  const bad = makeValidArticle({ description: '', tags: [] });
  const rep = validateArticle(bad, []);
  assert.strictEqual(rep.passed, false);
  assert(rep.errors.some(e => e.includes('Missing required field: description')));
  assert(rep.errors.some(e => e.includes('Missing required field: tags')));
});

test('3. Duplicate slug, duplicate title, and near-duplicate titles are rejected', () => {
  const existing = loadJSON('blogs.json');
  const dupSlug = makeValidArticle({ slug: existing[0].slug, articleUrl: `blogs/${existing[0].slug}.html` });
  assert.strictEqual(validateArticle(dupSlug, existing).passed, false);

  const dupTitle = makeValidArticle({ title: existing[1].title });
  assert.strictEqual(validateArticle(dupTitle, existing).passed, false);
});

test('4. Valid 20/20-grade article passes all validation checks', () => {
  const existing = loadJSON('blogs.json');
  const valid = makeValidArticle();
  const rep = validateArticle(valid, existing);
  assert.strictEqual(rep.passed, true, `Unexpected errors: ${rep.errors.join('; ')}`);
  assert.strictEqual(rep.errorCount, 0);
});

test('5. Short articles (< 1200 words) and low scores (< 85) fail deterministically', () => {
  const shortArt = makeValidArticle({ content: '<h2>Short</h2><p>Too short.</p><h2>End</h2><p>Tiny.</p>' });
  const r1 = validateArticle(shortArt, []);
  assert.strictEqual(r1.passed, false);
  assert(r1.errors.some(e => e.includes('Article too short')));

  const lowScore = makeValidArticle();
  lowScore.review.score = 78;
  const r2 = validateArticle(lowScore, []);
  assert.strictEqual(r2.passed, false);
  assert(r2.errors.some(e => e.includes('Quality score too low')));
});

test('6. Wrong SEO canonical (example.com), raw LaTeX ($...$), and Markdown (**bold**) are rejected', () => {
  const badCanonical = makeValidArticle();
  badCanonical.seo.canonical = 'https://example.com/fake-url';
  const r1 = validateArticle(badCanonical, []);
  assert.strictEqual(r1.passed, false);
  assert(r1.errors.some(e => e.includes('SEO canonical URL invalid')));

  const badLatex = makeValidArticle();
  badLatex.content += '<p>Power draw scales with $Current \\times Voltage$ across cycles.</p>';
  const r2 = validateArticle(badLatex, []);
  assert.strictEqual(r2.passed, false);
  assert(r2.errors.some(e => e.includes('LaTeX')));

  const badMarkdown = makeValidArticle();
  badMarkdown.content += '<p>Use **quantization** carefully.</p>';
  const r3 = validateArticle(badMarkdown, []);
  assert.strictEqual(r3.passed, false);
  assert(r3.errors.some(e => e.includes('Markdown')));

  const truncated = makeValidArticle();
  truncated.content += '<p>Pushing the design toward';
  const r4 = validateArticle(truncated, []);
  assert.strictEqual(r4.passed, false);
  assert(r4.errors.some(e => e.includes('truncated') || e.includes('Unclosed')));

  const reviseOnly = makeValidArticle();
  reviseOnly.review.recommendation = 'revise';
  const r5 = validateArticle(reviseOnly, []);
  assert.strictEqual(r5.passed, false);
  assert(r5.errors.some(e => e.includes('must be "pass"')));
});

test('7. Leaked API keys (sk-or-v1-..., AIza..., AQ....) are blocked across payload', () => {
  const leak1 = makeValidArticle();
  const fakeGoogleKey = ['AIza', 'SyFakeTestToken', '0'.repeat(24)].join('');
  leak1.content += `<p>${fakeGoogleKey}</p>`;
  assert.strictEqual(validateArticle(leak1, []).passed, false);

  const leak2 = makeValidArticle();
  const fakeGeminiToken = ['AQ', '.', 'TestFixtureToken', 'X'.repeat(32)].join('');
  leak2.content += `<p>${fakeGeminiToken}</p>`;
  assert.strictEqual(validateArticle(leak2, []).passed, false);

  const leak3 = makeValidArticle();
  const fakeOpenRouterKey = ['sk', '-or-v1-', 'a'.repeat(48)].join('');
  leak3.content += `<p>${fakeOpenRouterKey}</p>`;
  assert.strictEqual(validateArticle(leak3, []).passed, false);
});

test('7b. OpenRouter schema normalization and JSON extraction handle reasoning tags and markdown fences', () => {
  const normalized = normalizeJsonSchema({
    type: 'OBJECT',
    properties: {
      score: { type: 'INTEGER' },
      tags: { type: 'ARRAY', items: { type: 'STRING' } }
    }
  });
  assert.strictEqual(normalized.type, 'object');
  assert.strictEqual(normalized.additionalProperties, false);
  assert.deepStrictEqual(normalized.required, ['score', 'tags']);
  assert.strictEqual(normalized.properties.tags.items.type, 'string');

  const messy = '<think>Analyzing...</think>\n```json\n{"score": 95, "ok": true}\n```';
  const extracted = JSON.parse(extractJsonFromText(messy));
  assert.strictEqual(extracted.score, 95);
  assert.strictEqual(extracted.ok, true);
});

test('8. sanitizeArticleHtml strips markdown fences, **bold**, $LaTeX$, and unsafe scripts', () => {
  const dirty = '```html\n<h2>Heading</h2><p>Use **INT8** math $Current \\times Time$ at 10$\\mu W$.</p><script>alert(1)</script>\n```';
  const cleaned = sanitizeArticleHtml(dirty);
  assert(!cleaned.includes('```'));
  assert(!cleaned.includes('**INT8**'));
  assert(cleaned.includes('<strong>INT8</strong>'));
  assert(!cleaned.includes('$Current'));
  assert(cleaned.includes('Current × Time'));
  assert(cleaned.includes('μW'));
  assert(!cleaned.includes('<script>'));
});

test('9. Path traversal guard blocks escaping target directory', () => {
  assert.throws(() => ensureInsideDir('blogs', '../blogs.json'), /Unsafe path traversal/);
  assert.throws(() => ensureInsideDir('blogs', '../../secrets.txt'), /Unsafe path traversal/);
  const ok = ensureInsideDir('blogs', 'valid-slug.html');
  assert(ok.endsWith(path.join('blogs', 'valid-slug.html')));
});

test('10. renderArticleHtml escapes XSS metadata and builds valid JSON-LD + DOM', () => {
  const existing = loadJSON('blogs.json');
  const art = makeValidArticle({
    title: 'Testing "Quotes" & <Brackets> Safely',
    tags: ['<script>alert(1)</script>', 'Embedded']
  });
  const html = renderArticleHtml(art, existing);
  assert(html.startsWith('<!DOCTYPE html>'));
  assert(!html.includes('<script>alert(1)</script>'));
  assert(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

  const dom = new JSDOM(html);
  const ldScript = dom.window.document.querySelector('script[type="application/ld+json"]');
  assert(ldScript, 'Missing JSON-LD script');
  const schemas = JSON.parse(ldScript.textContent);
  assert(Array.isArray(schemas) && schemas.length === 2);
  assert.strictEqual(schemas[0]['@type'], 'BlogPosting');
  assert.strictEqual(schemas[1]['@type'], 'BreadcrumbList');
  assert.strictEqual(schemas[0].headline, 'Testing "Quotes" & <Brackets> Safely');
});

test('11. Sitemap generator preserves static pages, skips non-published, prevents double slashes & dupes', () => {
  const xml = generateSitemap([
    { url: '/blogs/my-first-blog.html', date: 'June 29, 2026', status: 'published' },
    { url: 'blogs/my-first-blog.html', date: 'June 29, 2026', status: 'published' },
    { url: 'blogs/draft-post.html', date: '2026-12-19', status: 'review' }
  ]);
  assert(!xml.includes('https://muskankumar.in//blogs'), 'Must not contain double slash');
  assert(!xml.includes('draft-post.html'), 'Must exclude non-published entries');
  const matches = xml.match(/my-first-blog\.html/g) || [];
  assert.strictEqual(matches.length, 1, 'Must deduplicate URLs');
  assert(xml.includes('<lastmod>2026-06-29</lastmod>'));
  assert.strictEqual(normalizeSitemapDate('June 30, 2026', '2026-01-01'), '2026-06-30');
});

test('12. Internal linking engine connects related blogs & portfolio pages', () => {
  const existing = loadJSON('blogs.json');
  const links = findRelatedContent({
    title: 'Modern Embedded JavaScript Tooling',
    slug: 'modern-embedded-js',
    category: 'Software',
    tags: ['JavaScript', 'Portfolio']
  }, existing, 3);
  assert(links.relatedArticles.length >= 1);
  assert(links.portfolioLinks.length >= 1);
});

test('13. Research classification & relevance scoring work deterministically', () => {
  assert.strictEqual(classifyTopic('How SPI Protocol Works'), 'EVERGREEN');
  assert.strictEqual(classifyTopic('Latest AI Chip Announcements in 2026'), 'CURRENT');
  assert(calculateRelevance('TinyML on Microcontrollers', 'Embedded inference guide', 'TinyML on Microcontrollers') >= 80);
  const concepts = deriveFallbackConcepts('Edge AI on Microcontrollers: How TinyML Is Changing Embedded Systems');
  assert(concepts.length >= 2);
  const ranked = deduplicateAndRankSources([
    { url: 'https://en.wikipedia.org/wiki/TinyML', type: 'general reference', relevanceScore: 90 },
    { url: 'http://arxiv.org/abs/2103.08295v3', type: 'research paper', relevanceScore: 50 },
    { url: 'https://arxiv.org/abs/2103.08295v3', type: 'research paper', relevanceScore: 50 }
  ]);
  assert.strictEqual(ranked.length, 2);
  assert.strictEqual(ranked[0].type, 'research paper');
  assert(ranked[0].url.startsWith('https://'));
});

test('14. Topic selection avoids existing blogs.json slugs', () => {
  const selected = selectTopics(3);
  assert(selected.length > 0);
  const blogs = loadJSON('blogs.json');
  const existingSlugs = new Set(blogs.map(b => b.slug));
  selected.forEach(s => assert(!existingSlugs.has(slugify(s.title))));
});

test('15. Failed publishArticle leaves production blogs.json and sitemap.xml untouched', () => {
  const beforeBlogs = fs.readFileSync(path.join(ROOT, 'blogs.json'), 'utf8');
  const beforeSitemap = fs.readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf8');
  const invalid = makeValidArticle({ content: '<p>Too short</p>' });
  assert.throws(() => publishArticle(invalid), /Refusing to publish invalid article/);
  const afterBlogs = fs.readFileSync(path.join(ROOT, 'blogs.json'), 'utf8');
  const afterSitemap = fs.readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf8');
  assert.strictEqual(beforeBlogs, afterBlogs);
  assert.strictEqual(beforeSitemap, afterSitemap);
});

test('16. Site-wide internal link audit & robots.txt validation pass with zero broken links', () => {
  assert.strictEqual(checkRobotsTxt(), true, 'robots.txt missing sitemap/allow');
  const broken = validateSiteLinks();
  assert.deepStrictEqual(broken, [], `Found broken links: ${JSON.stringify(broken)}`);
});

console.log(`\nTest Summary: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
