/**
 * Topic Selection & Internal Linking Engine
 *
 * Reads existing blogs.json and generation history, detects covered topics,
 * scores candidate topics, filters collisions/duplicates, and computes
 * contextual internal-link suggestions for generated articles.
 *
 * Usage: node automation/scripts/topics.js [count]
 */

const fs = require('fs');
const path = require('path');
const {
  ROOT,
  loadJSON,
  loadSettings,
  loadTopicsConfig,
  log,
  textSimilarity,
  slugify,
  normalizeRelativeUrl
} = require('../utils/helpers');

const PORTFOLIO_PAGES = [
  {
    title: 'Hardware & AI Experiments in the Lab',
    url: 'lab.html',
    keywords: ['ai', 'ml', 'tinyml', 'edge', 'embedded', 'microcontroller', 'hardware', 'iot', 'robotics', 'experiment', 'neural', 'signal', 'dsp', 'arduino', 'stm32', 'esp32', 'fpga']
  },
  {
    title: 'Production Systems & Projects Ecosystem',
    url: 'ecosystem.html',
    keywords: ['software', 'architecture', 'api', 'backend', 'python', 'javascript', 'system', 'cloud', 'web', 'product', 'startup', 'enquebet', 'open source', 'rust']
  },
  {
    title: 'Engineering Certifications & Technical Proof',
    url: 'proof.html',
    keywords: ['career', 'certification', 'ece', 'engineering', 'electronics', 'semiconductor', 'vlsi', 'achievement', 'portfolio', 'interview']
  }
];

/**
 * Load slugs/titles already recorded in generation history (published entries).
 */
function loadPublishedHistory() {
  const histPath = path.join(ROOT, 'automation/data/history/generation-log.jsonl');
  if (!fs.existsSync(histPath)) return { titles: new Set(), slugs: new Set() };

  const titles = new Set();
  const slugs = new Set();
  const lines = fs.readFileSync(histPath, 'utf8').split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      if (entry.status === 'published') {
        if (entry.title) titles.add(entry.title.toLowerCase());
        if (entry.slug) slugs.add(entry.slug);
      }
    } catch (_) {}
  }
  return { titles, slugs };
}

/**
 * Extract all existing covered topics from blogs.json and published history.
 */
function getExistingTopics(blogs) {
  const history = loadPublishedHistory();
  const titles = blogs.map(b => (b.title || '').toLowerCase());
  history.titles.forEach(t => { if (!titles.includes(t)) titles.push(t); });

  const slugs = new Set(blogs.map(b => b.slug || slugify(b.title || '')));
  history.slugs.forEach(s => slugs.add(s));

  return {
    titles,
    slugs,
    tags: new Set(blogs.flatMap(b => (b.tags || []).map(t => String(t).toLowerCase()))),
    categories: new Set(blogs.map(b => (b.category || '').toLowerCase()))
  };
}

/**
 * Score a candidate topic.
 * Returns 0-60 total score across 6 dimensions (max 10 each).
 */
function scoreTopic(topic, existing, topicsConfig) {
  const titleLower = topic.title.toLowerCase();
  let score = 0;

  // 1. Technical value
  const technicalKeywords = [
    'how', 'why', 'what is', 'implement', 'build', 'design', 'architecture',
    'system', 'protocol', 'algorithm', 'circuit', 'hardware', 'software',
    'embedded', 'ai', 'ml', 'deep learning', 'optimization', 'performance', 'tinyml', 'fpga'
  ];
  const hasTechnical = technicalKeywords.some(k => titleLower.includes(k));
  score += hasTechnical ? 9 : 5;

  // 2. Originality vs existing titles
  const maxSimilarity = existing.titles.reduce((max, t) =>
    Math.max(max, textSimilarity(titleLower, t)), 0);
  if (maxSimilarity < 0.15) score += 10;
  else if (maxSimilarity < 0.30) score += 7;
  else if (maxSimilarity < 0.50) score += 4;
  else score += 0;

  // 3. Profile fit (electronics / embedded / AI / software engineering)
  const profileKeywords = [
    'electronics', 'embedded', 'ai', 'machine learning', 'microcontroller',
    'iot', 'robotics', 'sensor', 'pcb', 'fpga', 'python', 'c programming',
    'signal', 'semiconductor', 'engineering', 'developer', 'software', 'tinyml', 'stm32', 'rtos'
  ];
  const profileMatch = profileKeywords.filter(k => titleLower.includes(k)).length;
  score += Math.min(10, profileMatch * 3 + 4);

  // 4. Evergreen vs time-sensitive balance
  const timeKeywords = ['2026', '2027', 'latest', 'new', 'update', 'release', 'today'];
  const isTimeSensitive = timeKeywords.some(k => titleLower.includes(k));
  score += isTimeSensitive ? 7 : 9;

  // 5. Search usefulness (clear, specific, answerable length)
  const words = topic.title.split(/\s+/).length;
  if (words >= 6 && words <= 12) score += 10;
  else if (words >= 4 && words <= 14) score += 7;
  else score += 4;

  // 6. Category weight from config
  const catConfig = topicsConfig?.categories?.[topic.category];
  const categoryWeight = catConfig ? (catConfig.weight || 1.0) : 1.0;
  score += Math.min(10, 7 * categoryWeight);

  return Math.round(score);
}

/**
 * Check if a topic violates prohibited patterns.
 */
function isProhibited(title, prohibitedPatterns) {
  const lower = String(title || '').toLowerCase();
  return prohibitedPatterns.some(p => lower.includes(p.toLowerCase()));
}

/**
 * Seed candidate topics aligned with the engineering portfolio profile.
 */
function generateCandidateTopics() {
  return [
    { title: 'Edge AI on Microcontrollers: How TinyML Is Changing Embedded Systems', category: 'AI' },
    { title: 'How UART, SPI, and I2C Communication Protocols Work in Embedded Systems', category: 'Embedded' },
    { title: 'How ARM Cortex-M Processors Work: Architecture and Memory Map Explained', category: 'Electronics' },
    { title: 'Getting Started with FreeRTOS on STM32 Microcontrollers', category: 'Embedded' },
    { title: 'Understanding MQTT Protocol Architecture for Reliable IoT Telemetry', category: 'IoT' },
    { title: 'How to Design Your First 4-Layer PCB: Routing, Ground Planes, and EMI', category: 'Electronics' },
    { title: 'Python vs C for Embedded Systems: Memory, Determinism, and Trade-Offs', category: 'Software' },
    { title: 'What Is an FPGA and When Should Hardware Engineers Choose One Over an MCU?', category: 'Electronics' },
    { title: 'Understanding PID Controllers for Robotics and Closed-Loop Motor Control', category: 'Robotics' },
    { title: 'RTOS Fundamentals: Tasks, Queues, Mutexes, and Priority Inversion Explained', category: 'Embedded' },
    { title: 'Building Deterministic Firmware: Fault Handling and Watchdogs in Embedded C', category: 'Embedded' },
    { title: 'How Low-Power Sleep Modes Extend Battery Life in Embedded IoT Nodes', category: 'Electronics' },
    { title: 'IoT Security Fundamentals: Hardware Root of Trust, TLS, and Secure Boot', category: 'IoT' },
    { title: 'How Convolutional Neural Networks Extract Spatial Features from Images', category: 'AI' },
    { title: 'Signal Processing Fundamentals: Nyquist Sampling, FFT, and Digital Filters for ECE', category: 'Engineering' },
    { title: 'How Semiconductor Lithography and CMOS Fabrication Turn Sand into Silicon', category: 'Electronics' },
    { title: 'Why Rust Is Gaining Traction in Bare-Metal Systems and Firmware Engineering', category: 'Software' },
    { title: 'Understanding Git Internals: Blobs, Trees, Commits, and Content Addressing', category: 'Software' },
    { title: 'What Is Edge Computing and Why Latency-Sensitive IoT Depends on It', category: 'IoT' },
    { title: 'How Neural Networks Learn: Gradient Descent and Backpropagation Under the Hood', category: 'AI' },
    { title: 'Sensor Interfacing and ADC Calibration Techniques in Precision Hardware Projects', category: 'Electronics' },
    { title: 'Building Production REST APIs with Django: Architecture and Query Optimization', category: 'Software' },
    { title: 'Introduction to Embedded Computer Vision: Thresholding, Edge Detection, and Tracking', category: 'AI' },
    { title: 'How to Contribute Meaningful Pull Requests to Open Source as an Engineering Student', category: 'Career' }
  ];
}

/**
 * Find related published articles + contextual portfolio links for internal linking (Phase 13).
 */
function findRelatedContent(articleOrTopic, existingBlogs = [], maxResults = 3) {
  const selfSlug = articleOrTopic.slug || slugify(articleOrTopic.title || '');
  const selfText = [
    articleOrTopic.title || '',
    articleOrTopic.description || '',
    articleOrTopic.category || '',
    ...(articleOrTopic.tags || [])
  ].join(' ').toLowerCase();

  const scoredArticles = existingBlogs
    .filter(b => {
      const bSlug = b.slug || slugify(b.title || '');
      const bUrl = normalizeRelativeUrl(b.url || b.articleUrl);
      return bSlug && bSlug !== selfSlug && bUrl;
    })
    .map(b => {
      const bUrl = normalizeRelativeUrl(b.url || b.articleUrl);
      const targetText = [b.title || '', b.description || '', b.category || '', ...(b.tags || [])].join(' ').toLowerCase();
      let score = textSimilarity(selfText, targetText) * 10;
      if (b.category && articleOrTopic.category && b.category.toLowerCase() === articleOrTopic.category.toLowerCase()) {
        score += 3;
      }
      const tagsA = new Set((articleOrTopic.tags || []).map(t => String(t).toLowerCase()));
      for (const tag of (b.tags || [])) {
        if (tagsA.has(String(tag).toLowerCase())) score += 2;
      }
      return {
        title: b.title,
        url: bUrl,
        category: b.category || 'Article',
        _score: score
      };
    })
    .sort((a, b) => b._score - a._score)
    .slice(0, maxResults)
    .map(({ title, url, category }) => ({ title, url, category }));

  const portfolioLinks = PORTFOLIO_PAGES
    .map(p => {
      const hits = p.keywords.filter(kw => selfText.includes(kw)).length;
      return { title: p.title, url: p.url, _hits: hits };
    })
    .filter(p => p._hits > 0)
    .sort((a, b) => b._hits - a._hits)
    .slice(0, 2)
    .map(({ title, url }) => ({ title, url }));

  return { relatedArticles: scoredArticles, portfolioLinks };
}

function scoreAndFilterTopics(candidates, existing, topicsConfig, count) {
  const prohibited = topicsConfig.prohibitedPatterns || [];
  return candidates
    .filter(t => t && t.title && t.category && !isProhibited(t.title, prohibited))
    .filter(t => {
      const slug = slugify(t.title);
      return slug && !existing.slugs.has(slug);
    })
    .filter(t => {
      const maxSim = existing.titles.reduce((m, e) => Math.max(m, textSimilarity(t.title, e)), 0);
      return maxSim < 0.50;
    })
    .map(t => ({
      title: String(t.title).trim(),
      category: String(t.category).trim(),
      score: scoreTopic(t, existing, topicsConfig)
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, count);
}

/**
 * Main synchronous topic selection from curated seed pool.
 */
function selectTopics(count = 1) {
  const settings = loadSettings();
  const topicsConfig = loadTopicsConfig();
  const blogs = loadJSON('blogs.json') || [];

  if (!settings || !topicsConfig) {
    log('error', 'Failed to load config files');
    return [];
  }

  const existing = getExistingTopics(blogs);
  const candidates = generateCandidateTopics(topicsConfig);
  const selected = scoreAndFilterTopics(candidates, existing, topicsConfig, count);

  log('info', `Scored ${candidates.length} seed topics -> selected ${selected.length}`);
  selected.forEach(t => log('info', `  Selected [${t.score}/60]: ${t.title}`));

  return selected;
}

/**
 * Async topic selection: uses curated seed pool first, and seamlessly expands via AI
 * once all curated topics have been published so daily cron runs never run dry.
 */
async function selectTopicsOrExpand(count = 1) {
  const seedSelected = selectTopics(count);
  if (seedSelected.length >= count) return seedSelected;

  const settings = loadSettings();
  const topicsConfig = loadTopicsConfig();
  const blogs = loadJSON('blogs.json') || [];
  const existing = getExistingTopics(blogs);

  const categories = Object.keys(topicsConfig?.categories || {});
  const recentTitles = existing.titles.slice(0, 25).join('; ');
  const prompt = `Suggest 8 original, deep technical engineering blog topics for an ECE / AI / software builder portfolio.
Allowed categories (exact spelling): ${categories.join(', ')}.
Topics already published (DO NOT repeat or overlap): ${recentTitles || 'None'}.
Focus on concrete hardware/software mechanisms (embedded systems, Edge AI, microcontrollers, electronics, PCB, IoT, robotics, systems software, engineering careers). Avoid clickbait.`;

  const schema = {
    type: 'OBJECT',
    properties: {
      topics: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            title: { type: 'STRING' },
            category: { type: 'STRING' }
          },
          required: ['title', 'category']
        }
      }
    },
    required: ['topics']
  };

  try {
    const { callAI } = require('./generate');
    log('info', '[topics] Curated pool exhausted; generating fresh candidate topics via AI...');
    const raw = await callAI(prompt, 1024, schema, 'topic_candidates');
    const parsed = JSON.parse(raw);
    const aiCandidates = Array.isArray(parsed?.topics) ? parsed.topics : [];
    const combined = [...seedSelected, ...scoreAndFilterTopics(aiCandidates, existing, topicsConfig, count - seedSelected.length)];
    combined.forEach(t => log('info', `  AI Selected [${t.score}/60]: ${t.title}`));
    return combined.slice(0, count);
  } catch (err) {
    log('warn', `[topics] AI topic expansion unavailable: ${err.message}`);
    return seedSelected;
  }
}

if (require.main === module) {
  const count = parseInt(process.argv[2], 10) || 2;
  const selected = selectTopics(count);
  console.log(JSON.stringify(selected, null, 2));
}

module.exports = {
  selectTopics,
  selectTopicsOrExpand,
  scoreTopic,
  generateCandidateTopics,
  findRelatedContent,
  getExistingTopics
};
