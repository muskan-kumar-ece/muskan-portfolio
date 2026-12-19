/**
 * Article Publishing Script
 *
 * Compiles a validated article JSON object into a complete static HTML page
 * using automation/templates/article.html, atomically updates blogs.json,
 * refreshes sitemap.xml, and records lightweight history.
 *
 * CLI Usage:
 *   node automation/scripts/publish.js <path-to-article-json>
 */

const fs = require('fs');
const path = require('path');
const {
  ROOT,
  loadJSON,
  loadSettings,
  writeJSONAtomic,
  writeFileAtomic,
  ensureInsideDir,
  escapeHtml,
  normalizeRelativeUrl,
  slugify,
  log
} = require('../utils/helpers');
const { updateSitemap, validateSiteLinks } = require('./seo');
const { validateArticle, printReport } = require('./validate');
const { findRelatedContent } = require('./topics');

function isSafeHttpUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

/**
 * Render complete BlogPosting + BreadcrumbList JSON-LD structured data safely.
 */
function buildStructuredData(article, domain) {
  const canonicalUrl = `${domain}/blogs/${article.slug}.html`;
  const keywords = (article.tags || []).join(', ');

  const blogPosting = {
    '@context': 'https://schema.org',
    '@type': 'BlogPosting',
    headline: article.title || '',
    description: article.description || '',
    author: {
      '@type': 'Person',
      name: article.author || 'Muskan Kumar',
      url: domain
    },
    publisher: {
      '@type': 'Person',
      name: article.author || 'Muskan Kumar'
    },
    datePublished: article.publishedAt || '',
    dateModified: article.updatedAt || article.publishedAt || '',
    articleSection: article.category || 'Technology',
    url: canonicalUrl,
    mainEntityOfPage: {
      '@type': 'WebPage',
      '@id': canonicalUrl
    },
    keywords
  };

  const breadcrumbList = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: `${domain}/` },
      { '@type': 'ListItem', position: 2, name: 'Blog', item: `${domain}/blog.html` },
      { '@type': 'ListItem', position: 3, name: article.title || 'Article', item: canonicalUrl }
    ]
  };

  const safeJsonLd = JSON.stringify([blogPosting, breadcrumbList], null, 2)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');

  return `<script type="application/ld+json">\n${safeJsonLd}\n</script>`;
}

/**
 * Render the article HTML from automation/templates/article.html.
 */
function renderArticleHtml(article, existingBlogs = []) {
  const settings = loadSettings();
  const domain = (settings?.site?.domain || 'https://muskankumar.in').replace(/\/+$/, '');
  const templatePath = path.join(ROOT, 'automation/templates/article.html');
  let template = fs.readFileSync(templatePath, 'utf8').replace(/^\uFEFF/, '');

  const tags = Array.isArray(article.tags) ? article.tags : [];
  const tagsString = tags.join(', ');
  const tagsChips = tags
    .map(tag => `<span class="chip article-tag-chip">${escapeHtml(tag)}</span>`)
    .join('\n                ');

  // Compute related articles / portfolio links if not already attached
  let relatedArticles = Array.isArray(article.relatedArticles) ? article.relatedArticles : [];
  let portfolioLinks = Array.isArray(article.portfolioLinks) ? article.portfolioLinks : [];
  if (relatedArticles.length === 0 && existingBlogs.length > 0) {
    const computed = findRelatedContent(article, existingBlogs, 3);
    relatedArticles = computed.relatedArticles;
    if (portfolioLinks.length === 0) portfolioLinks = computed.portfolioLinks;
  }

  let sourcesSection = '';
  const validSources = (article.sources || []).filter(s => s && s.title);
  if (validSources.length > 0) {
    const itemsHtml = validSources.map(s => {
      const safeTitle = escapeHtml(s.title);
      const safePublisher = s.publisher ? ` <span class="source-publisher">(${escapeHtml(s.publisher)})</span>` : '';
      if (isSafeHttpUrl(s.url)) {
        const safeUrl = escapeHtml(s.url.trim());
        return `<li><a href="${safeUrl}" target="_blank" rel="noopener noreferrer nofollow">${safeTitle}</a>${safePublisher}</li>`;
      }
      return `<li>${safeTitle}${safePublisher}</li>`;
    }).join('\n                    ');

    sourcesSection = `
            <section class="article-sources" aria-label="Sources and References">
                <h3>Sources &amp; References</h3>
                <ol class="sources-list">
                    ${itemsHtml}
                </ol>
            </section>`;
  }

  let relatedSection = '';
  const combinedRelated = [
    ...relatedArticles.map(r => ({
      title: r.title,
      url: normalizeRelativeUrl(r.url),
      kind: r.category || 'Article'
    })),
    ...portfolioLinks.map(p => ({
      title: p.title,
      url: normalizeRelativeUrl(p.url),
      kind: 'Portfolio'
    }))
  ].filter(item => item.title && item.url);

  if (combinedRelated.length > 0) {
    const cardsHtml = combinedRelated.map(item => `
                    <a href="../${escapeHtml(item.url)}" class="related-card">
                        <span class="related-card-kicker">${escapeHtml(item.kind)}</span>
                        <span class="related-card-title">${escapeHtml(item.title)}</span>
                        <span class="related-card-arrow" aria-hidden="true">&rarr;</span>
                    </a>`).join('\n');

    relatedSection = `
            <section class="article-related" aria-label="Related Reading">
                <h3>Related Reading</h3>
                <div class="related-grid">
                    ${cardsHtml}
                </div>
            </section>`;
  }

  const seoTitle = escapeHtml(article.seo?.title || article.title || '');
  const seoDesc = escapeHtml(article.seo?.description || article.description || '');
  const ogTitle = escapeHtml(article.seo?.ogTitle || article.title || '');
  const ogDesc = escapeHtml(article.seo?.ogDescription || article.description || '');

  const replacements = {
    '{{STRUCTURED_DATA}}': buildStructuredData(article, domain),
    '{{SEO_TITLE}}': seoTitle,
    '{{OG_TITLE}}': ogTitle,
    '{{OG_DESCRIPTION}}': ogDesc,
    '{{TITLE}}': escapeHtml(article.title || ''),
    '{{DESCRIPTION}}': escapeHtml(article.description || ''),
    '{{SLUG}}': escapeHtml(article.slug || ''),
    '{{DOMAIN}}': escapeHtml(domain),
    '{{AUTHOR}}': escapeHtml(article.author || 'Muskan Kumar'),
    '{{PUBLISHED_AT}}': escapeHtml(article.publishedAt || ''),
    '{{UPDATED_AT}}': escapeHtml(article.updatedAt || article.publishedAt || ''),
    '{{TAGS_STRING}}': escapeHtml(tagsString),
    '{{CATEGORY}}': escapeHtml(article.category || 'Engineering'),
    '{{PUBLISHED_DATE}}': escapeHtml(article.publishedDateHuman || article.publishedAt || ''),
    '{{READING_TIME}}': escapeHtml(article.readingTime || ''),
    '{{WORD_COUNT}}': escapeHtml(article.wordCount ? `${article.wordCount} words` : ''),
    '{{CONTENT}}': article.content || '',
    '{{SOURCES_SECTION}}': sourcesSection,
    '{{RELATED_SECTION}}': relatedSection,
    '{{TAGS_CHIPS}}': tagsChips
  };

  for (const [key, value] of Object.entries(replacements)) {
    template = template.split(key).join(value);
  }

  return template;
}

/**
 * Append a lightweight record to automation/data/history/generation-log.jsonl.
 */
function appendHistoryLog(article, finalStatus) {
  const histDir = path.join(ROOT, 'automation/data/history');
  fs.mkdirSync(histDir, { recursive: true });
  const logPath = path.join(histDir, 'generation-log.jsonl');
  const entry = {
    timestamp: new Date().toISOString(),
    title: article.title,
    slug: article.slug,
    category: article.category,
    status: finalStatus,
    wordCount: article.wordCount || 0,
    score: article.review?.score ?? null,
    sourcesCount: Array.isArray(article.sources) ? article.sources.length : 0
  };
  fs.appendFileSync(logPath, JSON.stringify(entry) + '\n', 'utf8');
}

/**
 * Publish a validated article atomically:
 * 1. Validate slug & destination path safety
 * 2. Write static HTML page inside blogs/
 * 3. Atomically update blogs.json (supporting backward-compatible fields + Phase 2 model)
 * 4. Regenerate sitemap.xml
 * 5. Record generation history
 */
function publishArticle(article) {
  log('info', `[publish] Starting publication for: "${article.title}"`);

  const safeSlug = slugify(article.slug || article.title || '');
  if (!safeSlug || !/^[a-z0-9-]+$/.test(safeSlug)) {
    throw new Error(`Invalid or empty article slug: "${article.slug}"`);
  }
  article.slug = safeSlug;
  article.articleUrl = `blogs/${safeSlug}.html`;

  // Enforce strict directory containment inside blogs/
  ensureInsideDir('blogs', `${safeSlug}.html`);

  const blogsData = loadJSON('blogs.json') || [];
  const otherBlogs = blogsData.filter(
    b => (b.slug || slugify(b.title || '')) !== safeSlug && normalizeRelativeUrl(b.url) !== article.articleUrl
  );

  // Enforce validation gate so no mode or caller bypasses validation
  const validation = validateArticle(article, otherBlogs);
  if (!validation.passed) {
    printReport(validation);
    throw new Error(`Refusing to publish invalid article: ${validation.errors.join(' | ')}`);
  }

  const related = findRelatedContent(article, otherBlogs, 3);
  article.relatedArticles = related.relatedArticles;
  article.portfolioLinks = related.portfolioLinks;

  // 1. Render & write HTML atomically
  const html = renderArticleHtml(article, otherBlogs);
  if (!writeFileAtomic(article.articleUrl, html)) {
    throw new Error(`Failed to write HTML file: ${article.articleUrl}`);
  }
  log('pass', `[publish] Wrote HTML to ${article.articleUrl}`);

  // 2. Update blogs.json atomically (keeping backward-compatible keys + Phase 2 fields)
  const newIndexEntry = {
    title: article.title,
    slug: safeSlug,
    description: article.description,
    category: article.category || 'Engineering',
    tags: article.tags || [],
    author: article.author || 'Muskan Kumar',
    date: article.publishedDateHuman || article.publishedAt,
    publishedAt: article.publishedAt,
    updatedAt: article.updatedAt || article.publishedAt,
    readTime: article.readingTime,
    readingTime: article.readingTime,
    status: 'published',
    featured: Boolean(article.featured),
    url: article.articleUrl,
    articleUrl: article.articleUrl,
    relatedArticles: related.relatedArticles.map(r => r.url)
  };

  const nextBlogs = [newIndexEntry, ...otherBlogs];
  if (!writeJSONAtomic('blogs.json', nextBlogs)) {
    throw new Error('Failed to update blogs.json safely');
  }
  log('pass', '[publish] Updated blogs.json index atomically');

  // 3. Update Sitemap
  if (!updateSitemap()) {
    throw new Error('Failed to update sitemap.xml');
  }

  // 4. Verify site links have no broken local refs
  const broken = validateSiteLinks();
  if (broken.length > 0) {
    log('warn', `[publish] Link check found issues: ${JSON.stringify(broken)}`);
  }

  appendHistoryLog(article, 'published');
  log('pass', `[publish] Publication complete for: "${article.title}"`);
  return true;
}

/**
 * Save article JSON to generated/, history/, or rejected/ folders safely.
 */
function saveArticleData(article, folder = 'generated') {
  const allowedFolders = new Set(['generated', 'history', 'rejected']);
  if (!allowedFolders.has(folder)) {
    throw new Error(`Invalid storage folder: ${folder}`);
  }
  const safeSlug = slugify(article.slug || article.title || '') || String(Date.now());
  const fileName = `${safeSlug}.json`;
  const targetDir = path.join('automation', 'data', folder);
  ensureInsideDir(targetDir, fileName);

  const relPath = path.join(targetDir, fileName);
  writeJSONAtomic(relPath, article);
  log('info', `[publish] Saved article JSON to data/${folder}/${fileName}`);
  return relPath;
}

// CLI usage: publish a validated article JSON directly
if (require.main === module) {
  const targetPath = process.argv[2];
  if (!targetPath) {
    console.error('Usage: node automation/scripts/publish.js <path-to-article-json>');
    process.exit(1);
  }
  const article = loadJSON(targetPath);
  if (!article) {
    console.error(`Could not load JSON file: ${targetPath}`);
    process.exit(1);
  }
  try {
    article.status = 'published';
    publishArticle(article);
    saveArticleData(article, 'history');
    process.exit(0);
  } catch (err) {
    log('error', err.message);
    process.exit(1);
  }
}

module.exports = {
  renderArticleHtml,
  publishArticle,
  saveArticleData,
  appendHistoryLog,
  buildStructuredData
};
