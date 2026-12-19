/**
 * Shared utility functions for the blog automation system.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../');

/**
 * Resolve a relative path and verify it stays strictly inside baseDir (path-traversal guard).
 */
function ensureInsideDir(baseDir, targetRelPath) {
  const base = path.resolve(ROOT, baseDir);
  const resolved = path.resolve(base, targetRelPath);
  const rel = path.relative(base, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Unsafe path traversal detected: "${targetRelPath}"`);
  }
  return resolved;
}

/**
 * Escape special HTML characters to prevent XSS and attribute injection.
 */
function escapeHtml(unsafe) {
  if (unsafe === null || unsafe === undefined) return '';
  return String(unsafe)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Normalize a relative site path (strip leading slashes and redundant ./).
 */
function normalizeRelativeUrl(url) {
  if (!url) return '';
  return String(url).trim().replace(/^\/+/, '').replace(/^\.\//, '');
}

/**
 * Load JSON file safely. Returns null on error.
 */
function loadJSON(filePath) {
  try {
    const abs = path.resolve(ROOT, filePath);
    const raw = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch (err) {
    console.error(`[helpers] Failed to load JSON: ${filePath} — ${err.message}`);
    return null;
  }
}

/**
 * Write JSON file atomically (write to temp, validate JSON parse, then rename).
 * Prevents corruption if the process is interrupted mid-write.
 */
function writeJSONAtomic(filePath, data) {
  const abs = path.resolve(ROOT, filePath);
  const tmp = abs + '.tmp';
  try {
    const serialized = JSON.stringify(data, null, 2) + '\n';
    JSON.parse(serialized);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(tmp, serialized, 'utf8');
    fs.renameSync(tmp, abs);
    return true;
  } catch (err) {
    console.error(`[helpers] Failed to write JSON: ${filePath} — ${err.message}`);
    try { fs.unlinkSync(tmp); } catch (_) {}
    return false;
  }
}

/**
 * Write a UTF-8 text file atomically without BOM.
 */
function writeFileAtomic(filePath, content) {
  const abs = path.resolve(ROOT, filePath);
  const tmp = abs + '.tmp';
  try {
    const clean = String(content).replace(/^\uFEFF/, '');
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(tmp, clean, 'utf8');
    fs.renameSync(tmp, abs);
    return true;
  } catch (err) {
    console.error(`[helpers] Failed to write file: ${filePath} — ${err.message}`);
    try { fs.unlinkSync(tmp); } catch (_) {}
    return false;
  }
}

/**
 * Convert a title to a URL-safe slug.
 * Sanitized: only lowercase letters, digits, hyphens.
 */
function slugify(title) {
  return title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80); // max 80 chars
}

/**
 * Estimate reading time from word count (avg 200 wpm).
 */
function estimateReadingTime(text) {
  const words = text.trim().split(/\s+/).length;
  const minutes = Math.max(1, Math.ceil(words / 200));
  return `${minutes} min read`;
}

/**
 * Format a Date object as YYYY-MM-DD.
 */
function formatDate(date = new Date()) {
  return date.toISOString().split('T')[0];
}

/**
 * Format a Date as human-readable: "August 24, 2026".
 */
function formatDateHuman(date = new Date()) {
  return date.toLocaleDateString('en-US', {
    year: 'numeric', month: 'long', day: 'numeric'
  });
}

/**
 * Count words in a string.
 */
function wordCount(text) {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Calculate cosine similarity between two strings (simple token overlap).
 * Returns 0–1. Used for duplicate detection.
 */
function textSimilarity(a, b) {
  const tokenize = s => new Set(
    String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter(w => w.length > 3)
  );
  const setA = tokenize(a);
  const setB = tokenize(b);
  const minSize = Math.min(setA.size, setB.size);
  if (minSize === 0) return 0;
  const intersection = [...setA].filter(t => setB.has(t)).length;
  // Require meaningful token count so 1-2 word strings don't score 1.0 on a common word
  if (minSize < 3 && intersection < 2) return 0;
  return intersection / minSize;
}

/**
 * Load settings.json from automation/config/.
 */
function loadSettings() {
  return loadJSON('automation/config/settings.json');
}

/**
 * Load topics.json from automation/config/.
 */
function loadTopicsConfig() {
  return loadJSON('automation/config/topics.json');
}

/**
 * Log with timestamp prefix.
 */
function log(level, message) {
  const ts = new Date().toISOString();
  const prefix = { info: '[INFO]', warn: '[WARN]', error: '[ERROR]', pass: '[PASS]', fail: '[FAIL]' }[level] || '[LOG]';
  console.log(`${ts} ${prefix} ${message}`);
}

module.exports = {
  ROOT,
  ensureInsideDir,
  escapeHtml,
  normalizeRelativeUrl,
  loadJSON,
  writeJSONAtomic,
  writeFileAtomic,
  slugify,
  estimateReadingTime,
  formatDate,
  formatDateHuman,
  wordCount,
  textSimilarity,
  loadSettings,
  loadTopicsConfig,
  log
};
