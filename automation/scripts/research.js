/**
 * Source-Aware Research Layer
 *
 * Classifies topics (EVERGREEN vs CURRENT) and performs genuine external research
 * using zero-auth public technical and academic APIs with timeouts, relevance scoring,
 * source ranking, and deduplication:
 *   - ArXiv (preprints & ML/ECE papers)
 *   - Crossref (peer-reviewed IEEE/ACM/Springer DOI metadata)
 *   - Hacker News Algolia external technical links (recent engineering posts/releases)
 *   - Wikipedia (supplementary foundational reference)
 */

const https = require('https');
const { log } = require('../utils/helpers');

const REQUEST_TIMEOUT_MS = 8000;

const STOP_WORDS = new Set([
  'with', 'from', 'into', 'that', 'this', 'their', 'about', 'what', 'when',
  'where', 'which', 'while', 'using', 'used', 'your', 'more', 'most', 'some',
  'such', 'than', 'then', 'them', 'they', 'were', 'will', 'have', 'been',
  'changing', 'understanding', 'introduction', 'guide', 'practical', 'systems'
]);

/**
 * Derive 3 concise (2-3 word) technical search queries via Gemini, with a deterministic fallback.
 */
async function deriveSearchConcepts(topicTitle) {
  const prompt = `Extract exactly 3 concise technical search phrases (2 to 3 words each, no operators or quotes) to search academic and engineering databases for this topic: "${topicTitle}".
Return a JSON object with a "queries" array of 3 strings. Example: {"queries": ["tinyml microcontrollers", "neural network quantization", "embedded inference"]}`;
  const schema = {
    type: 'OBJECT',
    properties: {
      queries: { type: 'ARRAY', items: { type: 'STRING' } }
    },
    required: ['queries']
  };

  try {
    const { callAI } = require('./generate');
    const raw = await callAI(prompt, 512, schema, 'search_concepts');
    const parsed = JSON.parse(raw);
    const concepts = Array.isArray(parsed) ? parsed : parsed?.queries;
    if (Array.isArray(concepts) && concepts.length > 0) {
      return concepts
        .map(c => String(c).replace(/["']/g, '').trim())
        .filter(Boolean)
        .map(c => c.split(/\s+/).slice(0, 4).join(' '))
        .slice(0, 3);
    }
  } catch (e) {
    log('warn', `[research] Could not derive concepts via AI, using fallback: ${e.message}`);
  }

  return deriveFallbackConcepts(topicTitle);
}

function deriveFallbackConcepts(topicTitle) {
  const cleaned = String(topicTitle || '')
    .replace(/^(how to|how|what is|understanding|introduction to|getting started with|why)\s+/i, '')
    .trim();
  const parts = cleaned.split(':').map(p => p.trim()).filter(Boolean);
  const tokens = cleaned
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !STOP_WORDS.has(w));

  const queries = [];
  if (parts[0]) queries.push(parts[0].split(/\s+/).slice(0, 3).join(' '));
  if (parts[1]) queries.push(parts[1].split(/\s+/).slice(0, 3).join(' '));
  if (tokens.length >= 2) queries.push(tokens.slice(0, 3).join(' '));

  return [...new Set(queries.filter(Boolean))].slice(0, 3);
}

function fetchText(url, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: { 'User-Agent': 'MuskanPortfolioBlogEngine/2.0 (https://muskankumar.in)' } },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return fetchText(res.headers.location, timeoutMs).then(resolve).catch(reject);
        }
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, data }));
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timeout after ${timeoutMs}ms: ${url}`));
    });
    req.on('error', reject);
  });
}

async function fetchJson(url) {
  try {
    const { status, data } = await fetchText(url);
    if (status < 200 || status >= 300) return null;
    return JSON.parse(data);
  } catch (_) {
    return null;
  }
}

async function fetchXml(url) {
  try {
    const { status, data } = await fetchText(url);
    if (status < 200 || status >= 300) return null;
    return data;
  } catch (_) {
    return null;
  }
}

/**
 * Classify a topic as EVERGREEN or CURRENT.
 */
function classifyTopic(title) {
  const currentKeywords = ['latest', '2025', '2026', '2027', 'news', 'announce', 'announcement', 'release', 'recent', 'trend', 'today'];
  const lower = String(title || '').toLowerCase();
  for (const kw of currentKeywords) {
    if (lower.includes(kw)) return 'CURRENT';
  }
  return 'EVERGREEN';
}

function tokenizeQuery(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !STOP_WORDS.has(w));
}

function calculateRelevance(title, summary, referenceText) {
  const refTokens = [...new Set(tokenizeQuery(referenceText))];
  if (refTokens.length === 0) return 0;
  const hayTitle = String(title || '').toLowerCase();
  const hayBody = String(summary || '').toLowerCase();

  let weightedHits = 0;
  for (const token of refTokens) {
    if (hayTitle.includes(token)) weightedHits += 1.5;
    else if (hayBody.includes(token)) weightedHits += 1.0;
  }
  return Math.min(100, Math.round((weightedHits / refTokens.length) * 100));
}

function stripTags(str) {
  return String(str || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function normalizeUrl(url) {
  if (!url) return '';
  let clean = String(url).trim();
  if (clean.startsWith('http://arxiv.org/')) {
    clean = 'https://' + clean.slice('http://'.length);
  }
  return clean.replace(/\/+$/, '');
}

/**
 * Search Wikipedia for foundational reference articles.
 */
async function searchWikipedia(query, topicTitle) {
  const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&utf8=&format=json&srlimit=4`;

  try {
    const json = await fetchJson(url);
    const items = json?.query?.search;
    if (!Array.isArray(items) || items.length === 0) return null;

    let bestMatch = null;
    let highestScore = -1;
    const reference = `${topicTitle} ${query}`;

    for (const item of items) {
      const snippet = stripTags(item.snippet || '');
      if (/may refer to:/i.test(snippet)) continue;
      const score = calculateRelevance(item.title, snippet, reference);
      if (score > highestScore) {
        highestScore = score;
        bestMatch = item;
      }
    }

    if (bestMatch && highestScore >= 30) {
      const pageId = bestMatch.pageid;
      const pageTitle = bestMatch.title;
      const extUrl = `https://en.wikipedia.org/w/api.php?action=query&prop=extracts&exsentences=8&explaintext=1&pageids=${pageId}&format=json`;
      const extJson = await fetchJson(extUrl);
      const extract = extJson?.query?.pages?.[pageId]?.extract;
      if (extract && extract.trim().length > 80) {
        return {
          title: `${pageTitle} - Wikipedia`,
          url: `https://en.wikipedia.org/wiki/${encodeURIComponent(pageTitle.replace(/ /g, '_'))}`,
          publisher: 'Wikipedia',
          publishedAt: '',
          retrievedAt: new Date().toISOString(),
          type: 'general reference',
          content: extract.trim(),
          relevanceScore: highestScore
        };
      }
    }
  } catch (err) {
    log('warn', `[research] Wikipedia search failed: ${err.message}`);
  }
  return null;
}

/**
 * Search ArXiv for academic research papers.
 */
async function searchArxiv(query, topicTitle, isCurrent = false) {
  const sortParam = isCurrent ? '&sortBy=submittedDate&sortOrder=descending' : '';
  const url = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(query)}&start=0&max_results=4${sortParam}`;

  try {
    const xml = await fetchXml(url);
    if (!xml || !xml.includes('<entry>')) return null;

    const entries = xml.split('<entry>').slice(1);
    let bestMatch = null;
    let highestScore = -1;

    for (const entry of entries) {
      const titleMatch = entry.match(/<title>([\s\S]*?)<\/title>/);
      const summaryMatch = entry.match(/<summary>([\s\S]*?)<\/summary>/);
      const idMatch = entry.match(/<id>([\s\S]*?)<\/id>/);
      const pubMatch = entry.match(/<published>([\s\S]*?)<\/published>/);

      if (!titleMatch || !summaryMatch) continue;
      const title = titleMatch[1].replace(/\s+/g, ' ').trim();
      if (!title || title.toLowerCase() === 'error') continue;

      const summary = summaryMatch[1].replace(/\s+/g, ' ').trim();
      const score = calculateRelevance(title, summary, `${topicTitle} ${query}`);
      if (score > highestScore) {
        highestScore = score;
        bestMatch = {
          title: `${title} - ArXiv`,
          url: normalizeUrl(idMatch ? idMatch[1] : ''),
          publisher: 'ArXiv / Cornell University',
          publishedAt: pubMatch ? pubMatch[1].trim() : '',
          retrievedAt: new Date().toISOString(),
          type: 'research paper',
          content: summary,
          relevanceScore: score
        };
      }
    }

    if (bestMatch && bestMatch.url && highestScore >= 30) {
      return bestMatch;
    }
  } catch (err) {
    log('warn', `[research] ArXiv search failed: ${err.message}`);
  }
  return null;
}

/**
 * Search Crossref for peer-reviewed engineering / IEEE / ACM papers with verified DOIs.
 */
async function searchCrossref(query, topicTitle) {
  const url = `https://api.crossref.org/works?query=${encodeURIComponent(query)}&rows=4&sort=relevance`;
  try {
    const json = await fetchJson(url);
    const items = json?.message?.items;
    if (!Array.isArray(items) || items.length === 0) return null;

    let bestMatch = null;
    let highestScore = -1;

    for (const item of items) {
      const title = Array.isArray(item.title) ? item.title[0] : '';
      if (!title || !item.DOI) continue;
      const abstractText = stripTags(item.abstract || '');
      const publisher = item.publisher || 'Academic Publisher';
      const score = calculateRelevance(title, abstractText, `${topicTitle} ${query}`);

      if (score > highestScore) {
        highestScore = score;
        const dateParts = item.published?.['date-parts']?.[0] || [];
        const publishedAt = dateParts.length > 0 ? dateParts.map(p => String(p).padStart(2, '0')).join('-') : '';
        bestMatch = {
          title: title.trim(),
          url: `https://doi.org/${encodeURIComponent(item.DOI).replace(/%2F/g, '/')}`,
          publisher,
          publishedAt,
          retrievedAt: new Date().toISOString(),
          type: 'research paper',
          content: abstractText || `Peer-reviewed publication "${title.trim()}" published by ${publisher}.`,
          relevanceScore: score
        };
      }
    }

    if (bestMatch && highestScore >= 40) {
      return bestMatch;
    }
  } catch (err) {
    log('warn', `[research] Crossref search failed: ${err.message}`);
  }
  return null;
}

/**
 * Search recent engineering stories & official announcements via Hacker News Algolia external links.
 */
async function searchRecentTechLinks(query, topicTitle) {
  const endpoint = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&tags=story&hitsPerPage=8`;
  try {
    const json = await fetchJson(endpoint);
    const hits = json?.hits;
    if (!Array.isArray(hits) || hits.length === 0) return null;

    const cutoffMs = Date.now() - 1000 * 60 * 60 * 24 * 540; // ~18 months
    let best = null;
    let bestScore = -1;

    for (const hit of hits) {
      if (!hit.url || !hit.url.startsWith('http')) continue;
      if ((hit.points || 0) < 15) continue;
      const createdMs = hit.created_at ? Date.parse(hit.created_at) : 0;
      if (createdMs && createdMs < cutoffMs) continue;

      const score = calculateRelevance(hit.title, '', `${topicTitle} ${query}`);
      if (score > bestScore) {
        bestScore = score;
        let publisher = 'Technical Publication';
        try {
          publisher = new URL(hit.url).hostname.replace(/^www\./, '');
        } catch (_) {}

        best = {
          title: hit.title,
          url: normalizeUrl(hit.url),
          publisher,
          publishedAt: hit.created_at || '',
          retrievedAt: new Date().toISOString(),
          type: 'technical publication',
          content: `Recent technical discussion/publication titled "${hit.title}" from ${publisher} (${hit.points} community points).`,
          relevanceScore: score
        };
      }
    }

    if (best && bestScore >= 35) return best;
  } catch (err) {
    log('warn', `[research] Recent tech search failed: ${err.message}`);
  }
  return null;
}

const SOURCE_PRIORITY = {
  'official': 4,
  'research paper': 3,
  'technical publication': 2,
  'general reference': 1
};

function deduplicateAndRankSources(sources, limit = 4) {
  const seenUrls = new Set();
  const unique = [];

  for (const src of sources) {
    const norm = normalizeUrl(src.url);
    if (!norm || seenUrls.has(norm)) continue;
    seenUrls.add(norm);
    unique.push({ ...src, url: norm });
  }

  return unique
    .sort((a, b) => {
      const pDiff = (SOURCE_PRIORITY[b.type] || 0) - (SOURCE_PRIORITY[a.type] || 0);
      if (pDiff !== 0) return pDiff;
      return (b.relevanceScore || 0) - (a.relevanceScore || 0);
    })
    .slice(0, limit);
}

/**
 * Orchestrate research for a topic.
 */
async function conductResearch(topic) {
  log('info', `[research] Starting research for: "${topic.title}"`);
  const classification = classifyTopic(topic.title);
  log('info', `[research] Topic classified as: ${classification}`);

  const rawSources = [];
  const concepts = await deriveSearchConcepts(topic.title);
  log('info', `[research] Derived concepts: ${concepts.join(' | ')}`);

  const isCurrent = classification === 'CURRENT';

  // 1. Academic Preprints (ArXiv)
  for (const concept of concepts) {
    log('info', `[research] Querying ArXiv for: ${concept}`);
    const arxivSource = await searchArxiv(concept, topic.title, isCurrent);
    if (arxivSource) {
      log('pass', `[research] Found ArXiv source: ${arxivSource.title} (Relevance: ${arxivSource.relevanceScore})`);
      rawSources.push(arxivSource);
      break;
    }
  }

  // 2. Peer-Reviewed Academic Metadata (Crossref DOIs)
  for (const concept of concepts.slice(0, 2)) {
    const crossrefSource = await searchCrossref(concept, topic.title);
    if (crossrefSource) {
      log('pass', `[research] Found Crossref source: ${crossrefSource.title} (${crossrefSource.publisher}, Relevance: ${crossrefSource.relevanceScore})`);
      rawSources.push(crossrefSource);
      break;
    }
  }

  // 3. Fresh Technical Links (required for CURRENT, helpful supplement otherwise)
  for (const concept of concepts.slice(0, 2)) {
    const recentSource = await searchRecentTechLinks(concept, topic.title);
    if (recentSource) {
      log('pass', `[research] Found recent tech link: ${recentSource.title} (${recentSource.publisher}, Relevance: ${recentSource.relevanceScore})`);
      rawSources.push(recentSource);
      break;
    }
  }

  // 4. General Technical Reference (Wikipedia)
  for (const concept of concepts) {
    log('info', `[research] Querying Wikipedia for: ${concept}`);
    const wikiSource = await searchWikipedia(concept, topic.title);
    if (wikiSource) {
      log('pass', `[research] Found Wikipedia source: ${wikiSource.title} (Relevance: ${wikiSource.relevanceScore})`);
      rawSources.push(wikiSource);
      break;
    }
  }

  const sources = deduplicateAndRankSources(rawSources, 4);

  if (isCurrent) {
    const hasFreshDatedSource = sources.some(s => Boolean(s.publishedAt));
    if (!hasFreshDatedSource) {
      throw new Error('Could not find sufficient recent dated sources for a CURRENT topic.');
    }
  }

  return { classification, sources };
}

module.exports = {
  conductResearch,
  classifyTopic,
  calculateRelevance,
  deriveFallbackConcepts,
  deduplicateAndRankSources
};
