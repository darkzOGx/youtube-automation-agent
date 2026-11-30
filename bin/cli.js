#!/usr/bin/env node
'use strict';

require('dotenv').config();
const chalk = require('chalk');
const { version } = require('../package.json');
const { listRecipes, applyRecipeToGeneration } = require('../utils/channel-recipes');

function parseArgs(argv = []) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const [rawKey, inlineVal] = token.slice(2).split('=');
      if (inlineVal !== undefined) {
        flags[rawKey] = inlineVal;
      } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        flags[rawKey] = argv[++i];
      } else {
        flags[rawKey] = true;
      }
    } else if (token === '-h') {
      flags.help = true;
    } else if (token === '-v') {
      flags.version = true;
    } else {
      positional.push(token);
    }
  }
  return { command: positional[0] || 'start', args: positional.slice(1), flags };
}

function printHelp() {
  console.log(`
${chalk.cyan.bold(`YouTube Automation Agent v${version}`)}

${chalk.white.bold('Usage:')}
  youtube-automation-agent <command> [options]

${chalk.white.bold('Commands:')}
  start                             Launch the operator dashboard & scheduler (default)
  demo                              Launch an interactive sandbox dashboard with sample data (no keys needed)
  walkthrough                       Guided interactive setup wizard
  setup                             Classic credential setup
  mcp                               Start the stdio MCP server (for Claude Code, Cursor, Antigravity)
  recipes                           List built-in viral channel recipes
  create <topic> [options]          Generate a video right from the terminal
    --short                         Target short length (2-4 min) and auto-propose 3 vertical Shorts
    --length <short|medium|long>    Target video length
    --style <format>                explainer | tutorial | list | review | story
    --recipe <recipe-id>            Apply a built-in channel recipe (e.g. faceless-history)
    --from-url <url>                Ingest a GitHub repo, blog post, or article as the source
    --captions <style>              kinetic-pop | karaoke-bold | clean-bottom | classic-srt
  export-pack <productionId>        Build a multi-platform export pack (Shorts, TikTok, Reels, X, LinkedIn)
  receipt <productionId>            Generate a shareable Run Receipt (SVG + Markdown summary)

${chalk.white.bold('Examples:')}
  npx youtube-automation-agent demo
  npx youtube-automation-agent create "Why the Concorde failed" --short --recipe faceless-history
  npx youtube-automation-agent create --from-url https://github.com/darkzOGx/youtube-automation-agent --short
  npx youtube-automation-agent mcp
`);
}

async function runCreate({ args, flags }) {
  const { YouTubeAutomationAgent } = require('../index');
  const { SourceIngestService } = require('../utils/source-ingest-service');

  let input = {
    topic: args.join(' ').trim() || null,
    style: flags.style || null,
    length: flags.short ? 'short' : (flags.length || 'medium'),
    captionStyle: flags.captions || (flags.short ? 'kinetic-pop' : undefined),
    source: 'cli'
  };

  if (flags.recipe) {
    input = { ...input, ...applyRecipeToGeneration(flags.recipe, input) };
  }

  let ingested = null;
  if (flags['from-url']) {
    console.log(chalk.cyan(`Ingesting source URL: ${flags['from-url']}...`));
    const ingestService = new SourceIngestService();
    ingested = await ingestService.ingestUrl(flags['from-url']);
    input.topic = input.topic || ingested.suggestedTopic;
    input.strategyContext = {
      ...(input.strategyContext || {}),
      sourceUrl: ingested.url,
      sourceTitle: ingested.title,
      sourceSummary: ingested.summary,
      sourceKeyPoints: ingested.keyPoints,
      ingestedSource: ingested.provenanceSource
    };
    console.log(chalk.green(`✓ Ingested "${ingested.title}" (${ingested.kind})`));
  }

  const agent = new YouTubeAutomationAgent();
  const ok = await agent.initialize();
  if (!ok || agent.setupRequired) {
    console.error(chalk.red('No AI text provider is configured. Run `youtube-automation-agent walkthrough` or set GEMINI_API_KEY / OLLAMA_MODEL.'));
    process.exitCode = 1;
    return;
  }

  console.log(chalk.cyan(`Starting generation: ${input.topic || 'agent-selected topic'} (${input.length})...`));
  const job = await agent.startGenerationJob(input);
  const completed = await agent.waitForGenerationJob(job.id);
  console.log(chalk.green(`\n✓ Generation finished (job ${completed.id}, production ${completed.productionId || 'n/a'})`));

  if (flags.short && completed.productionId && agent.shorts) {
    try {
      const shorts = await agent.shorts.propose(completed.productionId, {
        count: 3,
        captionStyle: input.captionStyle || 'kinetic-pop'
      });
      console.log(chalk.green(`✓ Proposed ${shorts.length} vertical Short drafts with ${input.captionStyle || 'kinetic-pop'} captions.`));
    } catch (error) {
      console.log(chalk.yellow(`Note: Shorts drafts can be created after scenes are ready (${error.message}).`));
    }
  }

  if (completed.productionId) {
    const bundle = await agent.db.getProductionBundle(completed.productionId);
    console.log(chalk.white(`  Title: ${bundle?.seo?.title || bundle?.script?.title || 'Untitled'}`));
    console.log(chalk.white(`  Video: ${bundle?.assets?.finalVideo?.path || 'Not produced'}`));
    console.log(chalk.gray(`  Review in dashboard: npm start → http://localhost:${process.env.PORT || 3456}`));
  }
  await agent.db?.close().catch(() => {});
}

async function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (parsed.flags.version) {
    console.log(version);
    return;
  }
  if (parsed.flags.help || parsed.command === 'help') {
    printHelp();
    return;
  }

  switch (parsed.command) {
    case 'start': {
      const { YouTubeAutomationAgent } = require('../index');
      const agent = new YouTubeAutomationAgent();
      await agent.start();
      return;
    }
    case 'demo': {
      process.env.DEMO_MODE = '1';
      const { YouTubeAutomationAgent } = require('../index');
      const agent = new YouTubeAutomationAgent({ demoMode: true });
      await agent.start();
      return;
    }
    case 'walkthrough': {
      const { SetupWalkthrough } = require('../walkthrough');
      await new SetupWalkthrough().run();
      return;
    }
    case 'setup': {
      require('../setup');
      return;
    }
    case 'mcp': {
      const { startMCPServer } = require('../mcp/server');
      await startMCPServer();
      return;
    }
    case 'recipes': {
      console.log(chalk.cyan.bold('\nBuilt-in Viral Channel Recipes:\n'));
      for (const recipe of listRecipes()) {
        console.log(`${chalk.green.bold(recipe.id)}  [${recipe.badge}]`);
        console.log(`  ${chalk.white(recipe.name)} — ${recipe.tagline}`);
        console.log(`  Format: ${recipe.style} · Length: ${recipe.length} · Captions: ${recipe.captionStyle}`);
        console.log(`  Example: ${chalk.gray(`youtube-automation-agent create --recipe ${recipe.id}`)}\n`);
      }
      return;
    }
    case 'create': {
      await runCreate(parsed);
      return;
    }
    case 'export-pack': {
      const productionId = parsed.args[0];
      if (!productionId) {
        console.error(chalk.red('Usage: youtube-automation-agent export-pack <productionId>'));
        process.exitCode = 1;
        return;
      }
      const { Database } = require('../database/db');
      const { ExportPackService } = require('../utils/export-pack-service');
      const db = new Database();
      await db.initialize();
      const service = new ExportPackService(db);
      const pack = await service.buildExportPack(productionId);
      console.log(chalk.green(`✓ Export pack saved to ${pack.outputDir}`));
      console.log(chalk.white(`  Markdown guide: ${pack.markdownPath}`));
      console.log(chalk.white(`  JSON manifest:  ${pack.manifestPath}`));
      await db.close();
      return;
    }
    case 'receipt': {
      const productionId = parsed.args[0];
      if (!productionId) {
        console.error(chalk.red('Usage: youtube-automation-agent receipt <productionId>'));
        process.exitCode = 1;
        return;
      }
      const { Database } = require('../database/db');
      const { RunReceiptService } = require('../utils/run-receipt-service');
      const db = new Database();
      await db.initialize();
      const service = new RunReceiptService(db);
      const receipt = await service.buildReceipt(productionId);
      console.log(receipt.markdown);
      await db.close();
      return;
    }
    default:
      console.error(chalk.red(`Unknown command: ${parsed.command}`));
      printHelp();
      process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(chalk.red('CLI error:'), error.message);
    process.exit(1);
  });
}

module.exports = { parseArgs, main };
