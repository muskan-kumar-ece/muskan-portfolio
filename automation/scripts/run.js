/**
 * Blog Automation Orchestrator
 *
 * Runs the complete editorial pipeline:
 *   Topic Selection -> Research -> Generation -> Technical Review -> Validation -> Action (draft/review/publish)
 *
 * Usage:
 *   node automation/scripts/run.js
 *   node automation/scripts/run.js --mode=review
 *   node automation/scripts/run.js --mode=publish
 *   node automation/scripts/run.js --topic "How SPI Works" --category "Embedded"
 */

const { loadSettings, log, loadJSON } = require('../utils/helpers');
const { selectTopicsOrExpand } = require('./topics');
const { generateArticle } = require('./generate');
const { validateArticle, printReport } = require('./validate');
const { publishArticle, saveArticleData, appendHistoryLog } = require('./publish');
const { checkRobotsTxt } = require('./seo');

function parseCliArgs(argv) {
  const args = { mode: null, topic: null, category: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--mode=')) args.mode = a.split('=')[1];
    else if (a === '--mode' && argv[i + 1]) args.mode = argv[++i];
    else if (a === '--topic' && argv[i + 1]) args.topic = argv[++i];
    else if (a === '--category' && argv[i + 1]) args.category = argv[++i];
  }
  return args;
}

async function runPipeline() {
  log('info', '==================================================');
  log('info', 'Starting AI Blog Generation Pipeline');
  log('info', '==================================================');

  const settings = loadSettings();
  if (!settings) {
    log('error', 'Failed to load settings.json');
    process.exit(1);
  }

  const cli = parseCliArgs(process.argv.slice(2));
  const mode = (cli.mode || process.env.RUN_MODE || settings.generation.mode || 'review').toLowerCase();
  if (!['draft', 'review', 'publish'].includes(mode)) {
    log('error', `Invalid RUN_MODE "${mode}". Allowed: draft, review, publish`);
    process.exit(1);
  }

  const blogsPerRun = settings.generation.blogsPerRun || 1;
  log('info', `Mode: ${mode.toUpperCase()} | Target blogs: ${blogsPerRun}`);

  // 1. Topic Selection
  log('info', '\n[STAGE 1] Topic Selection');
  const selectedTopics = cli.topic
    ? [{ title: cli.topic, category: cli.category || 'Engineering', score: 60 }]
    : await selectTopicsOrExpand(blogsPerRun);

  if (selectedTopics.length === 0) {
    log('warn', 'No suitable topics found. Exiting.');
    process.exit(0);
  }

  const existingBlogs = loadJSON('blogs.json') || [];
  let publishedCount = 0;
  let generatedCount = 0;

  for (const topic of selectedTopics) {
    log('info', '\n--------------------------------------------------');
    log('info', `Processing topic: "${topic.title}"`);
    log('info', '--------------------------------------------------');

    try {
      // 2. Generation
      log('info', '\n[STAGE 2] Content Generation');
      const article = await generateArticle(topic);
      if (!article) {
        log('error', 'Generation returned null');
        continue;
      }

      // 3. Validation
      log('info', '\n[STAGE 3] Validation & Quality Checks');
      const report = validateArticle(article, existingBlogs);
      printReport(report);

      if (!report.passed) {
        article.status = 'rejected';
        log('warn', 'Article failed validation. Saving to rejected folder.');
        saveArticleData(article, 'rejected');
        appendHistoryLog(article, 'rejected');
        continue;
      }

      // 4. Publishing Action (based on mode)
      log('info', '\n[STAGE 4] Action');
      if (mode === 'draft') {
        article.status = 'draft';
        saveArticleData(article, 'generated');
        appendHistoryLog(article, 'draft');
        generatedCount++;
        log('info', 'Draft mode: Article saved to automation/data/generated/. Production files untouched.');
      } else if (mode === 'review') {
        article.status = 'review';
        const savedPath = saveArticleData(article, 'generated');
        appendHistoryLog(article, 'review');
        generatedCount++;
        log('info', `Review mode: Article saved to ${savedPath} for manual review.`);
        log('info', `To publish this article now, run: node automation/scripts/publish.js ${savedPath}`);
      } else if (mode === 'publish') {
        article.status = 'published';
        publishArticle(article);
        saveArticleData(article, 'history');
        checkRobotsTxt();
        publishedCount++;
        generatedCount++;
        log('pass', 'Publish mode: Article published successfully!');

        existingBlogs.unshift({
          title: article.title,
          slug: article.slug,
          description: article.description,
          date: article.publishedDateHuman,
          readTime: article.readingTime,
          category: article.category,
          tags: article.tags,
          url: article.articleUrl
        });
      }
    } catch (err) {
      log('error', `Failed to process topic "${topic.title}": ${err.message}`);
      if (/OPENROUTER_API_KEY|GEMINI_API_KEY|authentication error|API error|429|All configured AI models failed/i.test(err.message)) {
        log('error', 'Critical API failure. Halting pipeline safely.');
        process.exit(1);
      }
    }
  }

  log('info', '\n==================================================');
  log('info', `Pipeline Complete. Generated: ${generatedCount} | Published: ${publishedCount}`);
  log('info', '==================================================');
}

if (!process.env.OPENROUTER_API_KEY && !process.env.GEMINI_API_KEY) {
  log('warn', 'OPENROUTER_API_KEY environment variable is missing (and no GEMINI_API_KEY fallback set).');
  log('warn', 'Generation will fail without an API key.');
}

runPipeline().catch(err => {
  log('error', `Pipeline crashed: ${err.message}`);
  process.exit(1);
});
