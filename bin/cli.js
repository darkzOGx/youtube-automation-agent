#!/usr/bin/env node
'use strict';

if (require.main === module) require('dotenv').config();
const chalk = require('chalk');
const { version } = require('../package.json');
const { listRecipes } = require('../utils/channel-recipes');

const toggle = { type: 'boolean' };
const value = { type: 'string' };
const optionsByCommand = {
  create: { 'review-script': toggle, short: toggle, length: value, style: value, recipe: value, 'from-url': value, captions: value },
  storyboard: { vertical: toggle, image: value, audio: value, output: value },
  'export-pack': { zip: value }
};

function parseArgs(argv = []) {
  // A misspelled review flag must never silently start a billable render.
  const { positionals, values: flags } = require('node:util').parseArgs({
    args: argv, allowPositionals: true,
    options: Object.assign({ help: { ...toggle, short: 'h' }, version: { ...toggle, short: 'v' } }, ...Object.values(optionsByCommand))
  });
  const [command = 'start', ...args] = positionals;
  for (const [key, flag] of Object.entries(flags)) {
    if (key === 'version' || key === 'help') continue;
    if (!Object.hasOwn(optionsByCommand[command] || {}, key)) throw new Error('--' + key + ' is not a ' + command + ' option.');
    if (typeof flag === 'string' && !flag.trim()) throw new Error('Provide a value for --' + key + '.');
  }
  return { command, args, flags };
}

async function checkDestination(file, option, extension) {
  if (!file.toLowerCase().endsWith(extension)) throw new Error('Choose a ' + extension + ' file with --' + option + '.');
  try {
    await require('node:fs/promises').lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw new Error('Output already exists at ' + file + '. Choose a new file with --' + option + '.');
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
  storyboard [file.txt]             Render blank-line-separated slides offline (built-in example if omitted)
    --vertical                      Render a 9:16 video instead of 16:9
    --image <file>                  Use your own background image
    --audio <file>                  Time the video to a local voiceover or music file
    --output <file.mp4>             Save to a new file (default: data/videos/storyboard-<time>.mp4)
  create <topic> [options]          Generate a video right from the terminal
    --review-script                 Pause for script edits in Overview before producing media
    --short                         Target 2–4 minutes. Direct renders also propose up to 3 Shorts
    --length <short|medium|long>    Target video length
    --style <format>                explainer | tutorial | list | review | story
    --recipe <recipe-id>            Apply a built-in channel recipe (e.g. faceless-history)
    --from-url <url>                Ingest a GitHub repo, blog post, or article as the source
    --captions <style>              kinetic-pop | karaoke-bold | clean-bottom | classic-srt | none
  export-pack <productionId>        Build a multi-platform export pack (Markdown and JSON)
    --zip <file.zip>                Save a portable review archive instead, including media
  receipt <productionId>            Generate a shareable Run Receipt (SVG + Markdown summary)

${chalk.white.bold('Examples:')}
  node bin/cli.js demo
  node bin/cli.js create "Why the Concorde failed" --short --recipe faceless-history
  node bin/cli.js create --from-url https://github.com/darkzOGx/youtube-automation-agent --short
  node bin/cli.js mcp
`);
}

async function runCreate({ args, flags }) {
  const { YouTubeAutomationAgent } = require('../index');
  const { SourceIngestService } = require('../utils/source-ingest-service');

  const input = {
    topic: args.join(' ').trim() || null,
    style: flags.style || null,
    length: flags.short ? 'short' : flags.length,
    recipeId: flags.recipe,
    captionStyle: flags.captions || (flags.short ? 'kinetic-pop' : undefined),
    reviewScript: flags['review-script'] === true,
    source: 'cli'
  };

  if (flags['from-url']) {
    console.log(chalk.cyan(`Ingesting source URL: ${flags['from-url']}...`));
    const ingestService = new SourceIngestService();
    const ingested = await ingestService.ingestUrl(flags['from-url']);
    input.topic = input.topic || ingested.suggestedTopic;
    input.strategyContext = {
      ...(input.strategyContext || {}),
      sourceUrl: ingested.url,
      sourceTitle: ingested.title.slice(0, 250),
      sourceSummary: ingested.summary,
      sourceKeyPoints: ingested.keyPoints.map(point => point.slice(0, 300))
    };
    console.log(chalk.green(`✓ Ingested "${ingested.title}" (${ingested.kind})`));
  }

  const agent = new YouTubeAutomationAgent({ oneShot: true });
  try {
    if (!await agent.initialize()) throw new Error('Could not initialize the studio.');
    if (agent.setupRequired) throw new Error('Configure text and voice with npm run walkthrough or try npm run sample.');
    console.log(chalk.cyan('Starting generation in the default workspace…'));
    const job = await agent.startGenerationJob(input);
    const completed = await agent.waitForGenerationJob(job.id);
    if (completed.status === 'awaiting_script') {
      console.log('Script ready. Run npm start and open Overview → Review script to edit and render. Job ' + job.id);
      return;
    }
    const id = completed.production_id;
    if (completed.status !== 'completed' || !id) {
      throw new Error('Job ' + job.id + ' ' + completed.status + ' at ' + completed.stage + ' — ' + (completed.error || 'No production saved.'));
    }
    const bundle = await agent.db.getProductionBundle(id);
    if (!bundle || !await agent.activation.validRealVideo(bundle)) {
      throw new Error('Production ' + id + ' has no usable MP4. Check narration and FFmpeg in Pipeline.');
    }
    console.log(chalk.green('✓ MP4 created · ' + id + ' · ' + completed.stage));
    console.log('  Title: ' + (bundle.seo?.title || bundle.script?.title || 'Untitled'));
    console.log('  Video: ' + bundle.assets.finalVideo.path);
    if (flags.short) {
      try {
        const shorts = await agent.shorts.propose(id, { count: 3, captionStyle: input.captionStyle });
        console.log('  Vertical Short drafts: ' + shorts.length);
      } catch (error) {
        console.log(chalk.yellow('  Shorts unavailable: ' + error.message));
      }
    }
    console.log(chalk.gray('  Review in dashboard: npm start → http://localhost:' + (process.env.PORT || 3456)));
  } finally {
    await agent.shutdown();
  }
}

async function runStoryboard({ args, flags }) {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const { withStoryboard } = require('../utils/storyboard');
  if (args.length > 1) {
    throw new Error('Usage: storyboard [file.txt] [--vertical] [--image file] [--audio file] [--output file.mp4]');
  }
  const source = args[0] || path.join(__dirname, '..', 'assets', 'demo', 'storyboard.txt');
  const output = path.resolve(flags.output || path.join('data', 'videos', 'storyboard-' + Date.now() + '.mp4'));
  await checkDestination(output, 'output', '.mp4');
  const text = await fs.readFile(source, 'utf8');
  const localFile = file => file ? path.resolve(file) : undefined;
  await withStoryboard({
    text, format: flags.vertical ? 'vertical' : 'landscape', backdrop: args[0] ? 'abstract' : 'bridge'
  }, async file => {
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.copyFile(file, output, fs.constants.COPYFILE_EXCL);
  }, { image: localFile(flags.image), audio: localFile(flags.audio) });
  console.log(chalk.green('✓ Storyboard saved to ' + output));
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
      const { YouTubeAutomationSetup } = require('../setup');
      await new YouTubeAutomationSetup().run();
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
    case 'storyboard':
      return runStoryboard(parsed);
    case 'create': {
      await runCreate(parsed);
      return;
    }
    case 'export-pack':
    case 'receipt': {
      const productionId = parsed.args[0];
      if (!productionId || parsed.args.length !== 1) throw new Error('Usage: ' + parsed.command + ' <productionId>');
      if (parsed.flags.zip) await checkDestination(parsed.flags.zip, 'zip', '.zip');
      const { Database } = require('../database/db');
      const db = new Database();
      try {
        await db.initialize();
        if (parsed.command === 'receipt') {
          const { RunReceiptService } = require('../utils/run-receipt-service');
          console.log((await new RunReceiptService(db).buildReceipt(productionId)).markdown);
        } else {
          const { ExportPackService } = require('../utils/export-pack-service');
          const service = new ExportPackService(db);
          if (parsed.flags.zip) {
            const file = parsed.flags.zip;
            const fs = require('node:fs');
            const { prepareReviewArchive } = require('../utils/review-archive');
            const write = await prepareReviewArchive(service, productionId);
            const handle = await fs.promises.open(file, 'wx');
            try {
              await write(handle.createWriteStream());
            } catch (error) {
              await handle.close();
              await fs.promises.rm(file, { force: true });
              throw error;
            }
            console.log(chalk.green('✓ Review archive saved to ' + file));
            return;
          }
          const pack = await service.buildExportPack(productionId);
          console.log(chalk.green('✓ Export pack saved to ' + pack.outputDir));
        }
      } finally {
        await db.close();
      }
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
