# Automated AI Blog Publishing System

This is the automated AI editorial engine for Muskan Kumar's static portfolio (`https://muskankumar.in`). It uses Google Gemini (with automatic model fallback and quota cooldowns) plus external technical/academic research to generate, technically review, validate, and publish static engineering articles through GitHub Actions without needing any backend server.

## Architecture

- **Topic Engine (`automation/scripts/topics.js`)**: Reads `blogs.json` and `automation/data/history/generation-log.jsonl`, filters out published slugs and near-duplicate titles, scores candidate topics across technical depth, originality, profile fit, search utility, and category weights, and computes contextual internal-linking targets (`relatedArticles` + portfolio pages).
- **Research Layer (`automation/scripts/research.js`)**: Classifies topics as `EVERGREEN` or `CURRENT`, extracts concise search phrases, queries **ArXiv**, **Crossref (DOIs)**, **Hacker News Algolia external links**, and **Wikipedia**, ranks sources by authority and relevance score, and rejects `CURRENT` topics if fresh dated sources cannot be verified.
- **Generation Engine (`automation/scripts/generate.js`)**: Runs `Research Brief -> Outline -> Semantic HTML Draft -> Full-Draft Technical Review -> Targeted 1-Pass Polish (if score < 95 or missing topics/issues exist) -> Re-Review -> Structured SEO Metadata`. Automatically falls back across `settings.ai.models` (`gemini-3.6-flash` -> `gemini-3.5-flash-lite`) with in-memory quota cooldown tracking.
- **Deterministic Quality Gates (`automation/scripts/validate.js`)**: Enforces required metadata, slug/title uniqueness, minimum word count (`1200+`), plain-text/HTML hygiene (blocks raw LaTeX `$...$`, leftover Markdown `**`, robotic meta-headings, XSS/scripts, `localhost`), canonical domain lock (`https://muskankumar.in/blogs/<slug>.html`), internal link resolution, and secret/API-key leak scanning.
- **Atomic Publishing (`automation/scripts/publish.js` & `seo.js`)**: Renders `automation/templates/article.html` with escaped metadata and `BlogPosting` + `BreadcrumbList` JSON-LD, writes static HTML inside `blogs/`, updates `blogs.json` atomically via `.tmp` write-parse-rename, updates `sitemap.xml`, checks `robots.txt` & internal links, and appends an audit log entry.

## Directory Structure

```text
automation/
├── config/
│   ├── settings.json       # Models, mode, word count, thresholds, retries
│   └── topics.json         # Categories, weights, prohibited phrases
├── data/
│   ├── generated/          # Validated articles saved in draft/review mode
│   ├── history/            # Published backups & generation-log.jsonl
│   └── rejected/           # Rejected drafts (gitignored)
├── scripts/
│   ├── generate.js         # Gemini client, fallback, sanitization, prompts
│   ├── publish.js          # HTML rendering, atomic blogs.json & history updates
│   ├── research.js         # ArXiv, Crossref, HN external links, Wikipedia
│   ├── run.js              # Pipeline orchestrator CLI
│   ├── seo.js              # Sitemap generator & site link validator
│   ├── topics.js           # Topic scoring & internal linking engine
│   └── validate.js         # Deterministic validation & leak checks
├── templates/
│   └── article.html        # Portfolio-matched article reader template
├── tests/
│   └── run-tests.js        # Automated unit & DOM validation test suite
└── utils/
    └── helpers.js          # Atomic file I/O, path guards, HTML escaping
```

## Required GitHub Secrets & Environment Variables

- `GEMINI_API_KEY`: Google Gemini API key stored in **GitHub Repository Settings -> Secrets and variables -> Actions**. Never commit API keys or `.env` files to the repository.
- Optional env var: `RUN_MODE` (`draft` | `review` | `publish`).

## Running Locally

### PowerShell (Windows)

```powershell
# 1. Install dependencies (for tests)
npm ci

# 2. Run test suite (no API key needed)
npm test

# 3. Set API key in current terminal session only
$env:GEMINI_API_KEY="YOUR_GEMINI_API_KEY"

# Draft / Review mode (safe: does NOT modify blogs.json, blogs/, or sitemap.xml)
node automation/scripts/run.js --mode=review

# Target a custom topic
node automation/scripts/run.js --mode=review --topic "How SPI Protocol Timing Works" --category "Embedded"
```

### Publishing Articles

**Option A — Publish a specific reviewed article from `automation/data/generated/`:**
```powershell
node automation/scripts/publish.js automation/data/generated/<slug>.json
```
*(Note: `publish.js` re-runs full validation automatically before touching production files.)*

**Option B — Generate and publish immediately in one command:**
```powershell
$env:RUN_MODE="publish"
node automation/scripts/run.js
```

**Option C — GitHub Actions (Manual or Scheduled Daily Auto-Publish):**
1. Add `GEMINI_API_KEY` in GitHub repo **Settings -> Secrets and variables -> Actions**.
2. To run manually: go to **Actions -> Automated AI Blog Publisher -> Run workflow** and choose `review` or `publish`.
3. To enable automatic daily publishing on cron schedule: edit `.github/workflows/blog-generator.yml` and change `RUN_MODE: ${{ github.event.inputs.mode || 'review' }}` to `'publish'` (and adjust `generation.blogsPerRun` in `automation/config/settings.json`). Vercel will automatically rebuild and deploy on every commit.

## Configuration

- **Frequency**: Edit `generation.blogsPerRun` in `automation/config/settings.json` (and cron expression in `.github/workflows/blog-generator.yml`).
- **Categories**: Edit `automation/config/topics.json`.
- **Quality Thresholds**: Edit `generation.qualityThreshold` (min pass score, default `85`) and `generation.polishThreshold` (auto-polish trigger, default `95`) in `automation/config/settings.json`.
- **Disable Automation**: Disable the workflow in GitHub **Actions -> Automated AI Blog Publisher -> Disable workflow** or remove the `schedule:` block.

## Adding a Blog Manually

1. Create `blogs/<your-slug>.html` following `automation/templates/article.html` (or author a JSON file and run `node automation/scripts/publish.js <file.json>`).
2. Add the entry to `blogs.json` using relative URL `blogs/<your-slug>.html`.
3. Run `npm run blog:seo` and `npm run blog:check` to update `sitemap.xml` and verify all links.
4. Commit and push.
