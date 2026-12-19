# Automated AI Blog Publishing System

This is the automated AI editorial engine for Muskan Kumar's static portfolio (`https://muskankumar.in`). It uses **OpenRouter free-tier AI models** (with automatic multi-model fallback, quota cooldowns, response healing, and optional Gemini backup) plus external technical/academic research to generate, review, validate, and publish static engineering articles automatically through GitHub Actions without needing any backend server.

## Architecture

- **Topic Engine (`automation/scripts/topics.js`)**: Reads `blogs.json` and `automation/data/history/generation-log.jsonl`, filters out published slugs and near-duplicate titles, scores candidate topics, automatically expands topics via AI once seed topics are exhausted, and computes contextual internal-linking targets (`relatedArticles` + portfolio pages).
- **Research Layer (`automation/scripts/research.js`)**: Classifies topics as `EVERGREEN` or `CURRENT`, extracts concise search phrases, queries **ArXiv**, **Crossref (DOIs)**, **Hacker News Algolia external links**, and **Wikipedia**, ranks sources by authority and relevance score, and rejects `CURRENT` topics if fresh dated sources cannot be verified.
- **Generation Engine (`automation/scripts/generate.js`)**: Runs `Research Brief -> Outline -> Semantic HTML Draft -> Full-Draft Technical Review -> Targeted 1-Pass Polish (if score < 95 or missing topics/issues exist) -> Re-Review -> Structured SEO Metadata`. Uses OpenRouter free models configured in `automation/config/settings.json` (`z-ai/glm-5.3:free`, `nvidia/nemotron-3.5-super-vl:free`, `prime-intellect/intellect-4:free`, `google/gemma-4-31b-it:free`, `openrouter/free`) with automatic parameter & model fallback and optional `GEMINI_API_KEY` backup.
- **Deterministic Quality Gates (`automation/scripts/validate.js`)**: Enforces required metadata, slug/title uniqueness, minimum word count (`1200+`), plain-text/HTML hygiene (blocks raw LaTeX `$...$`, leftover Markdown `**`, robotic meta-headings, XSS/scripts, `localhost`), canonical domain lock (`https://muskankumar.in/blogs/<slug>.html`), internal link resolution, and secret/API-key leak scanning (`sk-or-v1-...`, `AIza...`, `AQ....`).
- **Atomic Publishing (`automation/scripts/publish.js` & `seo.js`)**: Renders `automation/templates/article.html` with escaped metadata and `BlogPosting` + `BreadcrumbList` JSON-LD, writes static HTML inside `blogs/`, updates `blogs.json` atomically via `.tmp` write-parse-rename, updates `sitemap.xml`, checks `robots.txt` & internal links, and appends an audit log entry.

## Where to Keep Your API Key for Daily Automation

### GitHub Actions (Automatic Daily Publishing)
1. Get a free API key from **https://openrouter.ai/keys**.
2. Open your GitHub repository -> **Settings** -> **Secrets and variables** -> **Actions**.
3. Click **New repository secret**:
   - **Name**: `OPENROUTER_API_KEY`
   - **Secret**: paste your OpenRouter key (`sk-or-v1-...`)
4. Optional backup: you can also store `GEMINI_API_KEY` in Secrets; if every OpenRouter free endpoint is unavailable, the pipeline falls back to Gemini automatically.
5. Make sure Actions permissions allow commits: **Settings -> Actions -> General -> Workflow permissions -> Read and write permissions**.
6. The workflow `.github/workflows/blog-generator.yml` runs automatically every day at **10:00 UTC (3:30 PM IST)** in `publish` mode, validates the generated article, commits it to `main`, and Vercel auto-deploys your site.

### Running Locally (PowerShell)

```powershell
# 1. Install dependencies (for tests)
npm ci

# 2. Run automated test suite (no API key needed)
npm test

# 3. Set OpenRouter key in current terminal session only (never commit keys!)
$env:OPENROUTER_API_KEY="sk-or-v1-..."

# Review mode (safe: saves JSON to automation/data/generated/ without editing live site)
node automation/scripts/run.js --mode=review

# Publish a reviewed JSON file directly
node automation/scripts/publish.js automation/data/generated/<slug>.json

# Or generate + validate + publish in one shot
$env:RUN_MODE="publish"
node automation/scripts/run.js
```

## Configuration

- **AI Provider & Free Models**: Edit `ai.provider` and `ai.models` in `automation/config/settings.json`.
- **Daily Frequency**: Edit `generation.blogsPerRun` in `automation/config/settings.json` (and the `cron` expression in `.github/workflows/blog-generator.yml`).
- **Categories & Topics**: Edit `automation/config/topics.json` or seed topics in `automation/scripts/topics.js`.
- **Disable Automation**: Disable **Automated AI Blog Publisher** under the repository's **Actions** tab or remove the `schedule:` block.
