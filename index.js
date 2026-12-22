if (require.main === module) require('dotenv').config();

const express = require('express');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const { Logger } = require('./utils/logger');
const { Database } = require('./database/db');
const { CredentialManager } = require('./utils/credential-manager');
const { ContentStrategyAgent } = require('./agents/content-strategy-agent');
const { ScriptWriterAgent } = require('./agents/script-writer-agent');
const { ThumbnailDesignerAgent } = require('./agents/thumbnail-designer-agent');
const { SEOOptimizerAgent } = require('./agents/seo-optimizer-agent');
const { ProductionManagementAgent } = require('./agents/production-management-agent');
const { PublishingSchedulingAgent } = require('./agents/publishing-scheduling-agent');
const { AnalyticsOptimizationAgent } = require('./agents/analytics-optimization-agent');
const { DailyAutomation } = require('./schedules/daily-automation');
const { OperatorService } = require('./utils/operator-service');
const { AutonomousChannelOperator } = require('./utils/autonomous-channel-operator');
const { ActivationMetrics } = require('./utils/activation-metrics');
const { AnonymousTelemetry } = require('./utils/anonymous-telemetry');
const { ProductionReadinessService } = require('./utils/production-readiness-service');
const { GenerationRecoveryService, GENERATION_STAGES } = require('./utils/generation-recovery-service');
const { ProvenanceService } = require('./utils/provenance-service');
const { SceneRepairService } = require('./utils/scene-repair-service');
const { ShortsRepurposingService } = require('./utils/shorts-repurposing-service');
const { AudienceEngagementService } = require('./utils/audience-engagement-service');
const { GrowthExperimentService } = require('./utils/growth-experiment-service');
const { AITextService } = require('./utils/ai-text-service');
const { DiscoverabilityService } = require('./utils/discoverability-service');
const { listRecipes, applyRecipeToGeneration } = require('./utils/channel-recipes');
const { listCaptionStyles, isValidCaptionStyle } = require('./utils/kinetic-captions-service');
const { SourceIngestService, briefSources } = require('./utils/source-ingest-service');
const { workspaceMedia } = require('./utils/workspace-media');
const { prepareReviewArchive } = require('./utils/review-archive');
const { reviewedScript } = require('./utils/script-review');
const { withStoryboard } = require('./utils/storyboard');
const { ExportPackService } = require('./utils/export-pack-service');
const { RunReceiptService } = require('./utils/run-receipt-service');
const { FeedSimulatorService } = require('./utils/feed-simulator-service');
const { OpportunityRadarService } = require('./utils/opportunity-radar-service');
const { LocalizationDubbingService, SUPPORTED_LANGUAGES } = require('./utils/localization-dubbing-service');
const { DemoSeedService } = require('./utils/demo-seed-service');
const { AIVideoGenerator } = require('./utils/ai-video-generator');
const { formatPronunciationLexicon } = require('./utils/audio-mastering-service');
const { SSEHub } = require('./utils/sse-hub');
const { channelMadeForKids } = require('./utils/made-for-kids');
const { ChannelWorkspaceManager } = require('./utils/channel-workspace-manager');
const { createWorkspacesRouter } = require('./routes/workspaces-routes');
const crypto = require('crypto');

const WORKSPACE_SCOPED_PROPS = [
  'db', 'credentials', 'agents', 'activeJobs', 'operator', 'autonomous',
  'activation', 'telemetry', 'readiness', 'recovery', 'provenance', 'scenes',
  'shorts', 'engagement', 'experiments', 'discoverability', 'exportPack',
  'receipts', 'feedSimulator', 'radar', 'localization', 'scheduler',
  'setupRequired', 'localOnlyMode'
];

function createEmptyWorkspaceContext(id = 'default', meta = null, paths = null) {
  return {
    id,
    meta: meta || { id, name: process.env.CHANNEL_NAME || 'Primary Channel', isDefault: id === 'default', isolatedCredentials: false },
    paths,
    db: null,
    credentials: null,
    agents: {},
    activeJobs: new Map(),
    operator: null,
    autonomous: null,
    activation: null,
    telemetry: null,
    readiness: null,
    recovery: null,
    provenance: null,
    scenes: null,
    shorts: null,
    engagement: null,
    experiments: null,
    discoverability: null,
    exportPack: null,
    receipts: null,
    feedSimulator: null,
    radar: null,
    localization: null,
    scheduler: null,
    setupRequired: false,
    localOnlyMode: false
  };
}
const { version } = require('./package.json');
const chalk = require('chalk');

function isLoopbackHost(host) {
  return ['127.0.0.1', '::1', 'localhost'].includes(String(host).toLowerCase()) || /^127\./.test(String(host));
}

function isLoopbackAddress(address = '') {
  const normalized = String(address || '').trim().toLowerCase();
  if (!normalized) return true;
  return normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === 'localhost' ||
    /^127\./.test(normalized) ||
    /^::ffff:127\./.test(normalized);
}

function safeEqualSecret(actual, expected) {
  const a = Buffer.from(String(actual || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (a.length !== b.length || b.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

class YouTubeAutomationAgent {
  constructor(options = {}) {
    this.logger = new Logger('MainAgent');
    this.app = express();
    this.isInitialized = false;
    this.sourceIngest = new SourceIngestService({ logger: this.logger });
    this.demoMode = Boolean(options.demoMode || process.env.DEMO_MODE === '1' || process.argv.includes('--demo'));
    this.demoAssetsDir = null;
    this.oneShot = options.oneShot === true;
    this.dataRoot = options.dataRoot || path.join(__dirname, 'data');
    this.configRoot = options.configRoot || path.join(__dirname, 'config');
    this.sse = new SSEHub();
    this.workspaceStorage = new AsyncLocalStorage();
    this.workspaces = null;
    this._rootContext = createEmptyWorkspaceContext('default');

    for (const prop of WORKSPACE_SCOPED_PROPS) {
      Object.defineProperty(this, prop, {
        enumerable: true,
        configurable: true,
        get: () => this._currentContext()[prop],
        set: value => { this._currentContext()[prop] = value; }
      });
    }
  }

  _currentContext() {
    const bound = this.workspaceStorage.getStore();
    if (bound) return bound;
    const active = this.workspaces?.getActiveContext?.();
    return active || this._rootContext;
  }

  currentWorkspaceId() {
    return this._currentContext()?.id || 'default';
  }

  runInWorkspace(workspaceId, fn) {
    const ctx = this.workspaces ? this.workspaces.requireContext(workspaceId) : this._rootContext;
    return this.workspaceStorage.run(ctx, fn);
  }

  async shutdown() {
    this.sse?.closeAll();
    if (this.workspaces) {
      await this.workspaces.closeAll();
    } else if (this._rootContext?.db?.close) {
      await this._rootContext.db.close().catch(() => {});
    }
  }

  emitEvent(event, payload = {}, workspaceId = null) {
    if (!this.sse) return;
    const wsId = workspaceId || this.currentWorkspaceId?.() || 'default';
    this.sse.broadcast(event, payload, wsId);
  }

  applyTextModelOverride(modelOverride) {
    const services = [
      this.agents?.strategy?.aiTextService,
      this.agents?.scriptWriter?.aiTextService,
      this.agents?.seoOptimizer?.aiTextService,
      this.engagement?.aiTextService,
      this.localization?.aiTextService
    ].filter(Boolean);
    for (const svc of services) {
      if (typeof svc.setModelOverride === 'function') {
        svc.setModelOverride(modelOverride);
      }
    }
  }

  async initialize() {
    try {
      console.log(chalk.cyan.bold(`\n🎬 YouTube Automation Agent v${version}${this.demoMode ? ' [INTERACTIVE DEMO SANDBOX]' : ''}`));
      console.log(chalk.gray('─'.repeat(50)));

      if (this.demoMode) {
        const seeder = new DemoSeedService({ logger: this.logger });
        const demoDir = await seeder.createIsolatedDemoDir();
        this.demoAssetsDir = path.join(demoDir, 'assets');
        this.workspaces = new ChannelWorkspaceManager({
          projectRoot: demoDir,
          dataRoot: demoDir,
          configRoot: path.join(demoDir, 'config'),
          logger: this.logger,
          buildRuntime: async (entry, paths) => {
            const ctx = createEmptyWorkspaceContext(entry.id, entry, paths);
            return this.workspaceStorage.run(ctx, async () => {
              ctx.db = new Database({ dbPath: paths.dbPath });
              await ctx.db.initialize();
              if (entry.id === 'default') {
                await seeder.seed(ctx.db, this.demoAssetsDir);
              }
              ctx.credentials = new CredentialManager({
                workspaceId: entry.id,
                credentialsPath: paths.credentialsPath,
                tokensPath: paths.tokensPath,
                allowEnvFallback: false,
                quiet: true
              });
              ctx.operator = new OperatorService(ctx.db, {
                onNotify: note => this.emitEvent('notification', { title: note.title, level: note.level, type: note.type }, entry.id)
              });
              ctx.provenance = new ProvenanceService(ctx.db);
              ctx.discoverability = new DiscoverabilityService(ctx.db, { logger: this.logger });
              ctx.activation = new ActivationMetrics(ctx.db);
              ctx.readiness = new ProductionReadinessService(ctx.db, ctx.credentials);
              ctx.shorts = new ShortsRepurposingService(ctx.db, null, { logger: this.logger, dataRoot: path.join(paths.dataDir, 'shorts') });
              ctx.exportPack = new ExportPackService(ctx.db, { logger: this.logger, outputRoot: path.join(paths.dataDir, 'exports') });
              ctx.receipts = new RunReceiptService(ctx.db, { logger: this.logger });
              ctx.feedSimulator = new FeedSimulatorService(ctx.db, null, { logger: this.logger });
              ctx.radar = new OpportunityRadarService(ctx.db, null, { logger: this.logger });
              ctx.localization = new LocalizationDubbingService(ctx.db, null, null, null, { logger: this.logger, dataRoot: path.join(paths.dataDir, 'localizations') });
              ctx.setupRequired = false;
              return ctx;
            });
          }
        });
        await this.workspaces.initialize({
          customDbPath: path.join(demoDir, 'demo_sandbox.db'),
          customDataDir: demoDir
        });
        await this.workspaces.createWorkspace({
          id: 'ai-workflow-lab',
          name: 'AI Workflow Lab',
          goal: 'Practical open-source AI engineering breakdowns for small teams',
          targetAudience: 'Developers and technical founders',
          defaultStyle: 'tutorial',
          objective: 'Grow high-intent developer subscribers with reproducible local benchmarks',
          audience: 'Software engineers and technical operators',
          contentPillars: ['Local LLM benchmarks', 'Agent workflows', 'Cost breakdowns'],
          primaryKpi: 'subscribers',
          targetValue: 1000,
          monthlyBudget: 150,
          outcomeCurrency: 'USD',
          isolatedCredentials: true
        });
        this._rootContext = this.workspaces.getContext('default');
        this.setupAPI();
        this.isInitialized = true;
        this.logger.success('Interactive Demo Sandbox initialized (multi-channel temp sandbox; publishing disabled).');
        return true;
      }

      this.workspaces = new ChannelWorkspaceManager({
        projectRoot: __dirname,
        dataRoot: this.dataRoot,
        configRoot: this.configRoot,
        logger: this.logger,
        buildRuntime: (entry, paths) => this.buildWorkspaceRuntime(entry, paths)
      });
      if (this.oneShot) {
        await this.workspaces.loadRegistry();
        this._rootContext = await this.workspaces.ensureRuntime('default');
        this.isInitialized = true;
        return true;
      }
      await this.workspaces.initialize();
      this._rootContext = this.workspaces.getContext('default') || this._rootContext;

      if (this.setupRequired) {
        console.log(chalk.yellow('\n⚠️  No AI text provider configured yet.'));
        console.log(chalk.yellow('Run: npm run walkthrough  (or try the sandbox: npm run demo)'));
        this.logger.warn('Local storyboards are available. AI production and publishing are disabled.');
      } else {
        if (this.localOnlyMode) {
          console.log(chalk.cyan('\n💡 Local Studio mode active — generating real MP4s locally without YouTube OAuth.'));
          console.log(chalk.gray('   Connect YouTube later via `npm run walkthrough` when you are ready to auto-upload.'));
        }
        const capabilities = await this.logCapabilitySummary();
        if (capabilities.hasText && capabilities.hasFFmpeg && capabilities.hasUpload) {
          await this.activation.markSetupReady(capabilities);
        }
      }

      // Setup API endpoints once; workspace middleware routes requests to the target channel
      this.setupAPI();
      this.isInitialized = true;
      this.logger.success(`YouTube Automation Agent initialized (${this.workspaces.listWorkspaces().length} channel workspace(s) active)!`);
      return true;
    } catch (error) {
      this.logger.error('Failed to initialize:', error);
      return false;
    }
  }

  async buildWorkspaceRuntime(entry, paths) {
    const ctx = createEmptyWorkspaceContext(entry.id, entry, paths);
    return this.workspaceStorage.run(ctx, async () => {
      this.logger.info(`Initializing workspace "${entry.id}" (${paths.dbPath})...`);
      ctx.db = new Database({ dbPath: paths.dbPath });
      await ctx.db.initialize();
      if (!this.oneShot) await ctx.db.markInterruptedJobs();
      ctx.recovery = new GenerationRecoveryService(ctx.db, {
        logger: this.logger,
        updateJobStage: (...args) => this.runInWorkspace(entry.id, () => this.updateJobStage(...args))
      });
      ctx.operator = new OperatorService(ctx.db, {
        onNotify: note => this.emitEvent('notification', { title: note.title, level: note.level, type: note.type }, entry.id)
      });
      ctx.provenance = new ProvenanceService(ctx.db);
      ctx.discoverability = new DiscoverabilityService(ctx.db, { logger: this.logger });
      ctx.exportPack = new ExportPackService(ctx.db, { logger: this.logger, outputRoot: path.join(paths.dataDir, 'exports') });
      ctx.receipts = new RunReceiptService(ctx.db, { logger: this.logger });
      ctx.autonomous = new AutonomousChannelOperator(ctx.db, {
        researchAndPlan: strategy => this.runInWorkspace(entry.id, () => {
          if (!ctx.agents.strategy) throw new Error('The strategy agent is not configured');
          return ctx.agents.strategy.researchAndPlanChannel(strategy);
        }),
        startGenerationJob: input => this.runInWorkspace(entry.id, () => this.startGenerationJob(input)),
        resumeGenerationJob: (jobId, opts) => this.runInWorkspace(entry.id, () => this.resumeGenerationJob(jobId, opts)),
        waitForGenerationJob: jobId => this.runInWorkspace(entry.id, () => this.waitForGenerationJob(jobId)),
        notify: notification => ctx.operator.notify(notification)
      });
      ctx.activation = new ActivationMetrics(ctx.db);
      ctx.telemetry = new AnonymousTelemetry(ctx.db, this.logger);

      ctx.credentials = new CredentialManager({
        workspaceId: entry.id,
        credentialsPath: paths.credentialsPath,
        tokensPath: paths.tokensPath,
        allowEnvFallback: !entry.isolatedCredentials,
        quiet: !entry.isDefault
      });
      const credentialsValid = await ctx.credentials.validateAll();
      ctx.readiness = new ProductionReadinessService(ctx.db, ctx.credentials);
      ctx.feedSimulator = new FeedSimulatorService(ctx.db, ctx.credentials, { logger: this.logger });
      ctx.radar = new OpportunityRadarService(ctx.db, ctx.credentials, { logger: this.logger });

      const localGenReady = !credentialsValid && ctx.credentials.hasLocalGenerationReady();
      if (!credentialsValid && !localGenReady) {
        ctx.setupRequired = true;
        return ctx;
      }

      if (localGenReady) {
        ctx.localOnlyMode = true;
      }

      await this.initializeAgents(paths.dataDir);
      ctx.scenes = ctx.agents.production?.sceneRepair || new SceneRepairService(
        ctx.db,
        ctx.agents.production?.aiVideoGenerator,
        { logger: this.logger }
      );
      ctx.shorts = new ShortsRepurposingService(ctx.db, ctx.agents.publishing, {
        logger: this.logger,
        dataRoot: path.join(paths.dataDir, 'shorts')
      });
      const allowEnv = !entry.isolatedCredentials;
      ctx.engagement = new AudienceEngagementService(
        ctx.db,
        ctx.credentials,
        new AITextService(ctx.credentials?.credentials || {}, { allowEnvFallback: allowEnv }),
        { logger: this.logger }
      );
      ctx.experiments = new GrowthExperimentService(
        ctx.db,
        ctx.agents.analytics,
        ctx.agents.publishing,
        { logger: this.logger }
      );
      ctx.localization = new LocalizationDubbingService(
        ctx.db,
        new AITextService(ctx.credentials?.credentials || {}, { allowEnvFallback: allowEnv }),
        ctx.agents.production?.aiVideoGenerator,
        ctx.credentials,
        { logger: this.logger, dataRoot: path.join(paths.dataDir, 'localizations') }
      );

      const savedTextModel = await ctx.db.getSetting('ai_text_model');
      if (savedTextModel) {
        this.applyTextModelOverride(savedTextModel);
      }

      if (this.oneShot) return ctx;
      ctx.scheduler = new DailyAutomation(ctx.agents, ctx.db, {
        generateContent: input => this.runInWorkspace(entry.id, () => this.queueScheduledContent(input)),
        engagement: ctx.engagement,
        experiments: ctx.experiments
      });
      await ctx.scheduler.initialize();

      if (await ctx.db.getSetting('automation_paused') === 'true') {
        await ctx.scheduler.pauseAutomation();
      }
      return ctx;
    });
  }

  async initializeAgents(dataDir = this.dataRoot) {
    const hasYouTubeAuth = !this.oneShot && Boolean(this.credentials?.credentials?.youtube && this.credentials?.tokens?.youtube);
    this.agents = {
      strategy: new ContentStrategyAgent(this.db, this.credentials),
      scriptWriter: new ScriptWriterAgent(this.db, this.credentials),
      thumbnailDesigner: new ThumbnailDesignerAgent(this.db, this.credentials, { dataRoot: dataDir }),
      seoOptimizer: new SEOOptimizerAgent(this.db, this.credentials),
      production: new ProductionManagementAgent(this.db, this.credentials, { dataRoot: dataDir }),
      ...(hasYouTubeAuth ? {
        publishing: new PublishingSchedulingAgent(this.db, this.credentials),
        analytics: new AnalyticsOptimizationAgent(this.db, this.credentials)
      } : {})
    };

    // Initialize each agent
    for (const [name, agent] of Object.entries(this.agents)) {
      await agent.initialize();
      this.logger.info(`✓ ${name} agent initialized`);
    }
  }

  async logCapabilitySummary() {
    const { checkFFmpeg, ffmpegInstallHint } = require('./utils/ffmpeg');
    const creds = this.credentials.credentials || {};

    const hasText = this.credentials.hasAITextProvider();
    const hasGemini = Boolean(creds.gemini?.apiKey || process.env.GEMINI_API_KEY);
    const hasImages = Boolean(creds.openai?.apiKey || process.env.OPENAI_API_KEY || hasGemini);
    const hasElevenLabs = Boolean(
      (creds.elevenLabs?.apiKey || process.env.ELEVENLABS_API_KEY) &&
      (creds.elevenLabs?.voiceId || process.env.ELEVENLABS_VOICE_ID)
    );
    const hasTTS = Boolean(
      creds.openai?.apiKey || process.env.OPENAI_API_KEY ||
      hasElevenLabs ||
      hasGemini ||
      this.credentials.hasLocalTTSProvider()
    );
    const hasStockBRoll = Boolean(creds.pexels?.apiKey || process.env.PEXELS_API_KEY || creds.pixabay?.apiKey || process.env.PIXABAY_API_KEY);
    const hasFFmpeg = await checkFFmpeg();
    const hasUpload = Boolean(creds.youtube && this.credentials.tokens?.youtube);

    const capabilities = [
      { name: 'Script & strategy generation', ok: hasText, hint: 'configure any AI provider or Ollama (npm run walkthrough)' },
      { name: 'Visuals (AI images / Stock B-roll)', ok: hasImages || hasStockBRoll, hint: 'set OpenAI/Gemini or free Pexels/Pixabay key — otherwise Ken Burns slides are used' },
      { name: 'Voice narration (TTS)', ok: hasTTS, hint: 'configure ElevenLabs, OpenAI, Gemini, Kokoro (KOKORO_TTS_URL), Edge-TTS, or Piper' },
      { name: 'Video assembly (FFmpeg + Kinetic Captions)', ok: hasFFmpeg, hint: ffmpegInstallHint() },
      { name: 'YouTube auto-upload (optional for local MP4s)', ok: hasUpload, hint: 'optional — connect YouTube via `npm run walkthrough` when ready to publish' }
    ];

    console.log(chalk.cyan('\n🔎 Capability check:'));
    for (const cap of capabilities) {
      if (cap.ok) {
        console.log(chalk.green(`  ✓ ${cap.name}`));
      } else {
        console.log(chalk.yellow(`  ✗ ${cap.name} — ${cap.hint}`));
      }
    }

    if (!hasFFmpeg) {
      this.logger.warn('FFmpeg is missing: no .mp4 files can be produced until it is installed.');
    }
    console.log('');
    return { hasText, hasImages, hasTTS, hasFFmpeg, hasUpload };
  }

  requireAPIKey() {
    return (req, res, next) => {
      const configuredKey = process.env.API_KEY;
      if (configuredKey) {
        if (!safeEqualSecret(req.get('x-api-key'), configuredKey)) {
          return res.status(401).json({ success: false, error: 'Unauthorized' });
        }
        return next();
      }

      const listenHost = this.listenHost || process.env.HOST || '127.0.0.1';
      const remoteAddr = req.socket?.remoteAddress || req.ip || '';
      if (!isLoopbackHost(listenHost) && !isLoopbackAddress(remoteAddr) && process.env.ALLOW_UNAUTHENTICATED_NETWORK !== '1') {
        return res.status(401).json({
          success: false,
          error: 'API_KEY is required for non-loopback mutating requests. Set API_KEY in .env and configure it in Channel setup.'
        });
      }

      return next();
    };
  }

  validateGenerateRequestBody(body = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { valid: false, status: 400, error: 'Request body must be a JSON object' };
    }

    const value = {
      topic: null,
      style: null,
      length: typeof body.length === 'string' ? body.length.toLowerCase() : 'medium',
      strategyContext: null
    };

    // JSON has no `undefined`, so clients send `null` to mean "no value provided".
    // Both are treated as "not set" here: topic/style are optional and default to
    // auto-selection, which is exactly what `null` already represents internally.
    if (body.topic !== undefined && body.topic !== null) {
      if (typeof body.topic !== 'string') {
        return { valid: false, status: 400, error: 'topic must be a string' };
      }

      const topic = body.topic.trim();
      if (topic.length > 200) {
        return { valid: false, status: 400, error: 'topic must be 200 characters or less' };
      }
      value.topic = topic || null;
    }

    if (body.style !== undefined && body.style !== null) {
      if (typeof body.style !== 'string') {
        return { valid: false, status: 400, error: 'style must be a string' };
      }

      const allowedStyles = new Set([
        'tutorial',
        'explainer',
        'list',
        'review',
        'story',
        'educational',
        'informative',
        'engaging',
        'professional',
        'ethereal'
      ]);
      const style = body.style.trim();

      if (style.length > 50) {
        return { valid: false, status: 400, error: 'style must be 50 characters or less' };
      }

      value.style = allowedStyles.has(style.toLowerCase()) ? style.toLowerCase() : style || null;
    }

    if (!['short', 'medium', 'long'].includes(value.length)) {
      return { valid: false, status: 400, error: 'length must be short, medium, or long' };
    }

    if (body.strategyContext !== undefined && body.strategyContext !== null) {
      if (typeof body.strategyContext !== 'object' || Array.isArray(body.strategyContext)) {
        return { valid: false, status: 400, error: 'strategyContext must be an object' };
      }
      const limits = { angle: 500, rationale: 1000, audience: 500, objective: 1000, valueProposition: 1000, constraints: 2000, pillar: 100, sourceUrl: 2048, sourceTitle: 250, sourceSummary: 1500, recipeId: 60, recipeName: 120 };
      value.strategyContext = {};
      for (const [key, max] of Object.entries(limits)) {
        if (body.strategyContext[key] === undefined || body.strategyContext[key] === null) continue;
        if (typeof body.strategyContext[key] !== 'string' || body.strategyContext[key].length > max) {
          return { valid: false, status: 400, error: `strategyContext.${key} must be a string of ${max} characters or less` };
        }
        value.strategyContext[key] = body.strategyContext[key].trim();
      }
      try {
        const sources = briefSources(body.strategyContext);
        if (sources.length) value.strategyContext.researchSources = sources;
        if (body.strategyContext.sourceKeyPoints) value.strategyContext.sourceKeyPoints = body.strategyContext.sourceKeyPoints;
      } catch (error) {
        return { valid: false, status: 400, error: error.message };
      }
    }

    if (body.reviewScript !== undefined && typeof body.reviewScript !== 'boolean') {
      return { valid: false, status: 400, error: 'reviewScript must be a boolean' };
    }
    if (body.reviewScript) value.reviewScript = true;

    if (body.captionStyle !== undefined && body.captionStyle !== null && body.captionStyle !== '') {
      if (!isValidCaptionStyle(body.captionStyle)) {
        return { valid: false, status: 400, error: 'captionStyle must be none, kinetic-pop, karaoke-bold, clean-bottom, or classic-srt' };
      }
      value.captionStyle = body.captionStyle;
    }

    if (body.motionEffect !== undefined && body.motionEffect !== null && body.motionEffect !== '') {
      if (!['kenburns', 'static'].includes(String(body.motionEffect).toLowerCase())) {
        return { valid: false, status: 400, error: 'motionEffect must be kenburns or static' };
      }
      value.motionEffect = String(body.motionEffect).toLowerCase();
    }

    if (body.recipeId !== undefined && body.recipeId !== null && body.recipeId !== '') {
      try {
        const applied = applyRecipeToGeneration(body.recipeId, {
          topic: value.topic || undefined,
          style: value.style || undefined,
          length: body.length || undefined,
          captionStyle: value.captionStyle || undefined,
          motionEffect: value.motionEffect || undefined,
          strategyContext: value.strategyContext || undefined
        });
        value.topic = applied.topic;
        value.style = applied.style;
        value.length = applied.length;
        value.captionStyle = applied.captionStyle;
        value.motionEffect = applied.motionEffect;
        value.recipeId = applied.recipeId;
        value.strategyContext = applied.strategyContext;
      } catch (error) {
        return { valid: false, status: 400, error: error.message };
      }
    }

    return { valid: true, value };
  }

  validateChannelStrategy(body = {}, current = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('Channel strategy must be a JSON object');
    }
    const text = (key, fallback, max) => {
      const value = String(body[key] ?? fallback ?? '').trim();
      if (value.length > max) throw new Error(`${key} must be ${max} characters or less`);
      return value;
    };
    const objective = text('objective', current.objective, 1000);
    const audience = text('audience', current.audience, 500);
    if (!objective) throw new Error('A channel objective is required');
    if (!audience) throw new Error('A target audience is required');

    const rawPillars = body.contentPillars ?? current.contentPillars ?? [];
    if (!Array.isArray(rawPillars)) throw new Error('contentPillars must be an array');
    const contentPillars = rawPillars.map(value => String(value).trim()).filter(Boolean);
    if (!contentPillars.length || contentPillars.length > 8 || contentPillars.some(value => value.length > 100)) {
      throw new Error('Provide 1 to 8 content pillars, each 100 characters or less');
    }

    const integer = (key, fallback, min, max) => {
      const value = Number(body[key] ?? fallback);
      if (!Number.isInteger(value) || value < min || value > max) {
        throw new Error(`${key} must be an integer from ${min} to ${max}`);
      }
      return value;
    };
    const defaultFormat = text('defaultFormat', current.default_format || 'explainer', 20).toLowerCase();
    const defaultLength = text('defaultLength', current.default_length || 'medium', 20).toLowerCase();
    const status = text('status', current.status || 'draft', 20).toLowerCase();
    const primaryKpi = text('primaryKpi', current.primary_kpi || 'views', 30).toLowerCase();
    const outcomeCurrency = text('outcomeCurrency', current.outcome_currency || 'USD', 3).toUpperCase();
    if (!['explainer', 'tutorial', 'list', 'review', 'story'].includes(defaultFormat)) {
      throw new Error('defaultFormat is not supported');
    }
    if (!['short', 'medium', 'long'].includes(defaultLength)) throw new Error('defaultLength is not supported');
    if (!['draft', 'active', 'paused'].includes(status)) throw new Error('status must be draft, active, or paused');
    if (!['views', 'watch_hours', 'subscribers', 'engagement', 'revenue'].includes(primaryKpi)) {
      throw new Error('primaryKpi is not supported');
    }
    if (!/^[A-Z]{3}$/.test(outcomeCurrency)) throw new Error('outcomeCurrency must be a three-letter currency code');
    const optionalNumber = (key, fallback, min, max) => {
      const raw = body[key] ?? fallback;
      if (raw === undefined || raw === null || raw === '') return null;
      const value = Number(raw);
      if (!Number.isFinite(value) || value < min || value > max) {
        throw new Error(`${key} must be a number from ${min} to ${max}`);
      }
      return value;
    };

    return {
      objective,
      audience,
      valueProposition: text('valueProposition', current.value_proposition, 1000),
      contentPillars,
      cadencePerWeek: integer('cadencePerWeek', current.cadence_per_week || 1, 1, 7),
      videosPerRun: integer('videosPerRun', current.videos_per_run || 1, 1, 5),
      defaultFormat,
      defaultLength,
      successMetric: text('successMetric', current.success_metric, 300),
      primaryKpi,
      targetValue: optionalNumber('targetValue', current.target_value, 0.01, 1000000000),
      targetWindowDays: integer('targetWindowDays', current.target_window_days || 28, 7, 365),
      monthlyBudget: optionalNumber('monthlyBudget', current.monthly_budget, 0, 10000000),
      outcomeCurrency,
      constraints: text('constraints', current.constraints, 2000),
      status
    };
  }
  resolveWorkspaceMiddleware() {
    return (req, res, next) => {
      const requested = req.get('x-workspace-id') || req.query.workspace || null;
      if (!this.workspaces) {
        if (requested && String(requested).trim() !== 'default') {
          return res.status(404).json({ success: false, error: `Channel workspace "${requested}" was not found`, code: 'WORKSPACE_NOT_FOUND' });
        }
        return next();
      }
      try {
        const ctx = this.workspaces.requireContext(requested);
        return this.workspaceStorage.run(ctx, () => next());
      } catch (error) {
        return res.status(error.status || 404).json({ success: false, error: error.message, code: error.code });
      }
    };
  }

  setupAPI() {
    this.app.use(express.json({ limit: '1mb' }));
    this.app.use(express.static(path.join(__dirname, 'dashboard')));

    if (!process.env.API_KEY) {
      this.logger.warn('API_KEY is not set; mutating API routes are unprotected');
    }
    
    // Main dashboard route
    this.app.get('/', (req, res) => {
      res.sendFile(path.join(__dirname, 'dashboard', 'index.html'));
    });
    
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        status: this.setupRequired ? 'setup_required' : 'healthy',
        version,
        initialized: this.isInitialized,
        setupRequired: this.setupRequired,
        workspaces: this.workspaces ? this.workspaces.listWorkspaces().length : 1,
        activeWorkspaceId: this.workspaces ? this.workspaces.getActiveWorkspaceId() : 'default',
        agents: Object.keys(this.agents),
        uptime: process.uptime(),
        timestamp: new Date().toISOString()
      });
    });

    // Multi-Channel Command Center routes (portfolio, switcher, workspace creation, per-channel controls)
    this.app.use('/api/workspaces', createWorkspacesRouter(this, this.requireAPIKey()));

    // Scope all subsequent API & media routes strictly to the target channel workspace
    this.app.use(this.resolveWorkspaceMiddleware());

    // Manual content generation
    this.app.post('/generate', this.requireAPIKey(), async (req, res) => {
      try {
        if (this.setupRequired) {
          return res.status(503).json({ success: false, error: 'Finish setup with npm run walkthrough before generating content' });
        }
        if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
          return res.status(400).json({ success: false, error: 'Request body must be a JSON object' });
        }
        const result = await this.startGenerationJob({ ...req.body, source: 'manual' });
        res.status(202).json({ success: true, result });
      } catch (error) {
        res.status(error.status || 500).json({ success: false, error: error.message });
      }
    });

    // Get analytics
    this.app.get('/analytics', async (req, res) => {
      try {
        if (!this.agents.analytics) return res.json({ totalVideos: 0, averagePerformanceScore: 0, topPerformers: [], insights: [], learning: null });
        const analytics = await this.agents.analytics.getRecentAnalytics();
        const learning = await this.agents.analytics.getLearningSummary();
        res.json({ ...analytics, learning });
      } catch (error) {
        res.status(500).json({ error: error.message });
      }
    });

    this.app.get('/api/analytics/channel', async (req, res) => {
      try {
        if (!this.agents.analytics?.getChannelSnapshot) {
          return res.json({ success: true, result: { available: false, reason: 'Connect YouTube with npm run walkthrough to see channel statistics.' } });
        }
        const result = await this.agents.analytics.getChannelSnapshot({ refresh: req.query.refresh === '1' });
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(500).json({ success: false, error: error.message });
      }
    });

    this.app.get('/api/outcomes', async (_req, res) => {
      try {
        const learning = this.agents.analytics?.getLearningSummary
          ? await this.agents.analytics.getLearningSummary()
          : { outcome: null };
        return res.json({ success: true, result: learning.outcome || null });
      } catch (error) {
        return res.status(500).json({ success: false, error: error.message });
      }
    });

    // Get upcoming schedule
    this.app.get('/schedule', async (req, res) => {
      try {
        const schedule = await this.db.getUpcomingSchedule();
        res.json(schedule);
      } catch (error) {
        res.status(500).json({ error: error.message });
      }
    });

    // Manual publish
    this.app.post('/publish/:contentId', this.requireAPIKey(), async (req, res) => {
      try {
        if (this.demoMode) return res.status(403).json({ success: false, error: 'Publishing to YouTube is disabled in interactive demo mode' });
        if (!this.agents.publishing) return res.status(503).json({ success: false, error: 'YouTube publishing is not configured' });
        const { contentId } = req.params;
        const bundle = await this.db.getProductionBundle(contentId);
        const short = bundle ? null : await this.db.getShortClip(contentId);
        if ((!bundle || bundle.review_status !== 'approved') && (!short || !['scheduled', 'uploading', 'reconciliation_required'].includes(short.status))) {
          return res.status(409).json({ success: false, error: 'Content must pass review and be approved before publishing' });
        }
        const result = await this.agents.publishing.publishContent(contentId);
        res.json({ success: true, result });
      } catch (error) {
        res.status(error.status || 500).json({ success: false, error: error.message });
      }
    });

    this.setupOperatorAPI();
  }

  setupOperatorAPI() {
    const protect = this.requireAPIKey();
    let renderingStoryboard = false;
    this.app.post('/api/storyboard', protect, async (req, res) => {
      if (!req.is('application/json')) return res.status(415).json({ error: 'Send a JSON storyboard' });
      if (renderingStoryboard) return res.status(429).json({ error: 'A storyboard is already rendering. Try again in a moment.' });
      renderingStoryboard = true;
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      try {
        await withStoryboard(req.body, file => new Promise((resolve, reject) => {
          res.download(file, 'storyboard.mp4', error => error ? reject(error) : resolve());
        }), { signal: controller.signal });
      } catch (error) {
        if (res.headersSent || res.destroyed) return;
        res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not render the storyboard. Check FFmpeg and available disk space.' });
      } finally {
        renderingStoryboard = false;
      }
    });


    this.app.get('/api/events', (req, res) => {
      const wsId = req.query.workspace ? String(req.query.workspace) : (this.currentWorkspaceId?.() || 'default');
      this.sse.subscribe(req, res, wsId);
    });

    this.app.get('/api/dashboard', async (_req, res) => {
      try {
        const [stats, jobs, pipeline, schedule, events, notifications, profile, settings, ideas, analytics, learning, activation, channelStrategy, operatorRuns, readiness, engagement, experiments, opportunities] = await Promise.all([
          this.db.getStats(),
          this.db.listGenerationJobs(20, true),
          this.db.getPipelineOverview(50),
          this.db.getUpcomingSchedule(30),
          this.db.getRecentAutomationEvents(20),
          this.db.listNotifications(20),
          this.db.getChannelProfile(),
          this.db.getAllSettings(),
          this.db.listContentIdeas(),
          this.agents.analytics
            ? this.agents.analytics.getRecentAnalytics(30)
            : Promise.resolve({ totalVideos: 0, averagePerformanceScore: 0, topPerformers: [], insights: [] }),
          this.agents.analytics?.getLearningSummary
            ? this.agents.analytics.getLearningSummary()
            : Promise.resolve({ measuredVideos: 0, snapshotCount: 0, baseline: {}, recommendations: [], approvedCount: 0, pendingCount: 0 }),
          this.activation
            ? this.activation.getSummary()
            : Promise.resolve({ privacy: 'local-only', counts: {}, milestones: {} }),
          this.db.getChannelStrategy(),
          this.db.listOperatorRuns(10),
          this.readiness
            ? this.readiness.getSummary()
            : Promise.resolve({ status: 'unverified', stale: false, blockingFailures: [], checks: [] }),
          this.engagement
            ? this.engagement.getSummary()
            : Promise.resolve({
                videosTracked: 0, pendingDrafts: 0, postedToday: 0, needsAttentionCount: 0,
                pendingAudienceIdeas: 0, postingEnabled: false, postingDisabledReason: 'setup_required',
                insights: [], recentThemes: [],
                evidencePolicy: 'Comments are fetched read-only from YouTube. Replies post only after operator approval, and fallback analysis never proposes drafts or ideas.'
              }),
          this.experiments
            ? this.experiments.getSummary()
            : Promise.resolve({ experiments: [], candidates: [], activeCount: 0, awaitingDecisionCount: 0, evidencePolicy: 'Finish setup to create a controlled growth experiment.' }),
          this.radar
            ? this.radar.listOpportunities({ limit: 40 })
            : Promise.resolve([])
        ]);
        if (this.telemetry) void this.telemetry.sync(activation);
        const portfolio = this.workspaces
          ? await this.workspaces.getPortfolioOverview()
          : {
              activeWorkspaceId: 'default',
              totals: { channels: 1, totalPublished: Number(stats?.published || 0), totalScheduled: schedule.length, totalNeedsReview: 0, activeJobs: this.activeJobs.size, channelsReady: 0, channelsPaused: 1 },
              channels: [{ id: 'default', name: profile?.channel_name || 'Primary Channel', isDefault: true, active: true, gates: { approvalRequired: settings.approval_required !== 'false', readinessStatus: readiness.status || 'unverified', automationPaused: true }, metrics: { published: Number(stats?.published || 0), scheduled: schedule.length, needsReview: 0, activeJobs: this.activeJobs.size, averagePerformanceScore: 0, approvedLearnings: 0, pendingLearnings: 0 } }]
            };
        const currentWorkspaceId = this.currentWorkspaceId();
        res.json({
          workspaceId: currentWorkspaceId,
          portfolio,
          stats, jobs, pipeline, schedule, events, notifications, profile, settings, ideas, analytics, learning, activation,
          channelStrategy, operatorRuns, readiness, engagement, experiments, opportunities,
          recipes: listRecipes(),
          captionStyles: listCaptionStyles(),
          supportedLanguages: SUPPORTED_LANGUAGES,
          system: {
            version,
            initialized: this.isInitialized,
            setupRequired: this.setupRequired,
            demoMode: this.demoMode,
            localOnlyMode: this.localOnlyMode,
            uptime: process.uptime(),
            activeJobs: this.activeJobs.size,
            automationPaused: this.scheduler ? !this.scheduler.isEnabled : true,
            agents: Object.keys(this.agents),
            autonomousRunning: Boolean(await this.db.getActiveOperatorRun()),
            videoProviders: this.agents.production?.aiVideoGenerator?.mediaGeneration?.listProviders() || [],
            ttsProviders: (this.agents.production?.aiVideoGenerator || new AIVideoGenerator(this.credentials || {}, { db: this.db })).listTTSProviders(),
            textProvider: {
              provider: this.agents.strategy?.aiTextService?.providerName || null,
              model: this.agents.strategy?.aiTextService?.model || null,
              defaultModel: this.agents.strategy?.aiTextService?.defaultModel || null
            },
            stockBrollAvailable: Boolean(
              this.credentials?.credentials?.pexels?.apiKey || process.env.PEXELS_API_KEY ||
              this.credentials?.credentials?.pixabay?.apiKey || process.env.PIXABAY_API_KEY
            ),
            sseEnabled: true
          }
        });
      } catch (error) {
        res.status(500).json({ error: error.message });
      }
    });

    this.app.get('/api/jobs/:jobId', async (req, res) => {
      const job = await this.db.getGenerationJob(req.params.jobId);
      if (!job) return res.status(404).json({ error: 'Job not found' });
      job.checkpoints = await this.db.listGenerationCheckpoints(job.id);
      job.mediaTasks = await this.db.listMediaGenerationTasks(job.id);
      job.resumeFrom = this.recovery?.resumePoint(job.checkpoints);
      return res.json(job);
    });

    this.app.post('/api/jobs/:jobId/approve-script', protect, async (req, res) => {
      try {
        const result = await this.resumeGenerationJob(req.params.jobId, { review: req.body || {} });
        return res.status(202).json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ error: error.message });
      }
    });

    this.app.post('/api/jobs/:jobId/resume', protect, async (req, res) => {
      try {
        const result = await this.resumeGenerationJob(req.params.jobId, { stage: req.body?.stage });
        return res.status(202).json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    this.app.get('/api/readiness', async (_req, res) => {
      if (!this.readiness) return res.status(503).json({ error: 'Readiness service is not initialized' });
      return res.json(await this.readiness.getSummary());
    });

    this.app.post('/api/readiness/run', protect, async (req, res) => {
      try {
        if (!this.readiness) return res.status(503).json({ error: 'Readiness service is not initialized' });
        const result = await this.readiness.run({
          includePaidMedia: req.body?.includePaidMedia === true,
          includePaidVideo: req.body?.includePaidVideo === true
        });
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 500).json({ success: false, error: error.message });
      }
    });

    this.app.post('/api/jobs/:jobId/cancel', protect, async (req, res) => {
      const job = await this.db.getGenerationJob(req.params.jobId);
      if (!job) return res.status(404).json({ error: 'Job not found' });
      if (job.status === 'awaiting_script') {
        try {
          await this.db.claimScriptReview(job.id, job.details.reviewId, 'cancelled');
          this.emitEvent('job_updated', { jobId: job.id, status: 'cancelled' });
          return res.json({ success: true, result: await this.db.getGenerationJob(job.id) });
        } catch (error) {
          return res.status(error.status || 400).json({ error: error.message });
        }
      }
      if (!['queued', 'running'].includes(job.status)) {
        return res.status(409).json({ error: 'Only queued or running jobs can be cancelled' });
      }
      const updated = await this.db.updateGenerationJob(job.id, { cancelRequested: true, details: { cancelReason: req.body?.reason || 'Cancelled by operator' } });
      return res.json({ success: true, result: updated });
    });

    this.app.get('/api/content/:productionId', async (req, res) => {
      let bundle = await this.db.getProductionBundle(req.params.productionId);
      if (!bundle) return res.status(404).json({ error: 'Content not found' });
      if (this.scenes && !bundle.scenes?.length) {
        await this.scenes.ensureManifest(bundle);
        bundle = await this.db.getProductionBundle(req.params.productionId);
      }
      const decorated = this.decorateContentBundle(bundle);
      decorated.localizations = this.db.listProductionLocalizations
        ? await this.db.listProductionLocalizations(bundle.id)
        : [];
      decorated.captionStyles = listCaptionStyles();
      decorated.supportedLanguages = SUPPORTED_LANGUAGES;
      decorated.channelMadeForKids = channelMadeForKids(this.currentWorkspaceId());
      return res.json(decorated);
    });

    this.app.get('/api/content/:productionId/scenes/:sceneId/estimate', async (req, res) => {
      try {
        if (!this.scenes) return res.status(503).json({ error: 'Scene repair requires completed setup' });
        const result = await this.scenes.regenerationEstimate(req.params.productionId, req.params.sceneId, {
          provider: req.query.provider
        });
        return res.json(result);
      } catch (error) {
        return res.status(error.status || 400).json({ error: error.message, code: error.code, details: error.details });
      }
    });

    this.app.patch('/api/content/:productionId/scenes/:sceneId', protect, async (req, res) => {
      try {
        if (!this.scenes) return res.status(503).json({ error: 'Scene repair requires completed setup' });
        const result = await this.scenes.updateScene(req.params.productionId, req.params.sceneId, req.body || {});
        await this.refreshContentReview(req.params.productionId, 'Scene changes require review before scheduling');
        return res.json({ success: true, result: this.scenes.decorateScene(result, req.params.productionId) });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code, details: error.details });
      }
    });

    this.app.post('/api/content/:productionId/scenes/reorder', protect, async (req, res) => {
      try {
        if (!this.scenes) return res.status(503).json({ error: 'Scene repair requires completed setup' });
        const result = await this.scenes.reorder(req.params.productionId, req.body?.sceneIds);
        await this.refreshContentReview(req.params.productionId, 'Timeline order changed; rebuild and review before scheduling');
        return res.json({ success: true, result: result.map(scene => this.scenes.decorateScene(scene, req.params.productionId)) });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code, details: error.details });
      }
    });

    this.app.post('/api/content/:productionId/scenes/:sceneId/regenerate', protect, async (req, res) => {
      try {
        if (!this.scenes) return res.status(503).json({ error: 'Scene repair requires completed setup' });
        const result = await this.scenes.regenerate(req.params.productionId, req.params.sceneId, req.body || {});
        await this.refreshContentReview(req.params.productionId, 'Regenerated scene must be rebuilt and reviewed');
        return res.status(202).json({ success: true, result: {
          ...result,
          scene: this.scenes.decorateScene(result.scene, req.params.productionId)
        } });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code, details: error.details });
      }
    });

    this.app.post('/api/content/:productionId/shorts/propose', protect, async (req, res) => {
      try {
        if (!this.shorts) return res.status(503).json({ error: 'Shorts repurposing requires completed setup' });
        const result = await this.shorts.propose(req.params.productionId, req.body || {});
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
      }
    });

    this.app.patch('/api/content/:productionId/shorts/:clipId', protect, async (req, res) => {
      try {
        if (!this.shorts) return res.status(503).json({ error: 'Shorts repurposing requires completed setup' });
        const result = await this.shorts.update(req.params.productionId, req.params.clipId, req.body || {});
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
      }
    });

    this.app.post('/api/content/:productionId/shorts/:clipId/render', protect, async (req, res) => {
      try {
        if (!this.shorts) return res.status(503).json({ error: 'Shorts repurposing requires completed setup' });
        const result = await this.shorts.render(req.params.productionId, req.params.clipId);
        return res.status(202).json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
      }
    });

    this.app.post('/api/content/:productionId/shorts/:clipId/approve', protect, async (req, res) => {
      try {
        if (!this.shorts) return res.status(503).json({ error: 'Shorts repurposing requires completed setup' });
        const result = await this.shorts.approve(req.params.productionId, req.params.clipId, req.body || {});
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
      }
    });

    this.app.get('/api/content/:productionId/shorts/:clipId/asset/:kind', async (req, res) => {
      try {
        const clip = await this.db.getShortClip(req.params.clipId);
        if (!clip || clip.productionId !== req.params.productionId) return res.status(404).json({ error: 'Short asset not found' });
        const filePath = req.params.kind === 'video' ? clip.outputPath : req.params.kind === 'captions' ? clip.captionsPath : null;
        if (!filePath) return res.status(404).json({ error: 'Short asset not found' });
        const root = this._currentContext().paths?.dataDir || this.dataRoot;
        const resolved = await workspaceMedia(filePath, root);
        return res.sendFile(resolved);
      } catch (_error) {
        return res.status(404).json({ error: 'Short asset not found' });
      }
    });

    this.app.post('/api/content/:productionId/scenes/:sceneId/narration', protect, async (req, res) => {
      try {
        if (!this.scenes) return res.status(503).json({ error: 'Narration recovery requires completed setup' });
        const result = await this.scenes.regenerateNarration(req.params.productionId, req.params.sceneId, req.body || {});
        await this.refreshContentReview(req.params.productionId, 'Narration regenerated; rebuild the final video before approval');
        return res.status(202).json({ success: true, result: this.scenes.decorateScene(result, req.params.productionId) });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code, details: error.details });
      }
    });

    this.app.post('/api/content/:productionId/narration/silence', protect, async (req, res) => {
      try {
        if (!this.scenes) return res.status(503).json({ error: 'Narration recovery requires completed setup' });
        const result = await this.scenes.setSilenceOverride(req.params.productionId, req.body || {});
        await this.refreshContentReview(
          req.params.productionId,
          result.enabled ? 'Intentional silence recorded; rebuild and review before approval' : 'Narration is required again; regenerate it before approval'
        );
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code, details: error.details });
      }
    });

    this.app.put(
      '/api/content/:productionId/scenes/:sceneId/asset',
      protect,
      express.raw({ type: ['image/*', 'video/*'], limit: '100mb' }),
      async (req, res) => {
        try {
          if (!this.scenes) return res.status(503).json({ error: 'Scene repair requires completed setup' });
          const result = await this.scenes.replaceAsset(req.params.productionId, req.params.sceneId, {
            buffer: req.body,
            contentType: req.get('content-type'),
            filename: req.get('x-file-name'),
            rightsConfirmed: req.get('x-rights-confirmed') === 'true',
            containsSyntheticMedia: req.get('x-synthetic-media') === 'true'
          });
          await this.refreshContentReview(req.params.productionId, 'Replacement scene asset must be rebuilt and reviewed');
          return res.json({ success: true, result: this.scenes.decorateScene(result, req.params.productionId) });
        } catch (error) {
          return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code, details: error.details });
        }
      }
    );

    this.app.post('/api/content/:productionId/scenes/rebuild', protect, async (req, res) => {
      try {
        if (!this.scenes) return res.status(503).json({ error: 'Scene repair requires completed setup' });
        const result = await this.scenes.rebuild(req.params.productionId);
        await this.refreshContentReview(req.params.productionId, 'Scene repair rebuilt; final approval is required');
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code, details: error.details });
      }
    });

    this.app.get('/api/content/:productionId/scenes/:sceneId/asset', async (req, res) => {
      try {
        const scene = await this.db.getProductionScene(req.params.productionId, req.params.sceneId);
        if (!scene?.assetPath) return res.status(404).json({ error: 'Scene asset not found' });
        const root = this._currentContext().paths?.dataDir || this.dataRoot;
        const resolved = await workspaceMedia(scene.assetPath, root);
        return res.sendFile(resolved);
      } catch (_error) {
        return res.status(404).json({ error: 'Scene asset not found' });
      }
    });

    this.app.patch('/api/content/:productionId', protect, async (req, res) => {
      try {
        const bundle = await this.db.getProductionBundle(req.params.productionId);
        if (!bundle) return res.status(404).json({ error: 'Content not found' });
        if (bundle.review_status === 'approved' && bundle.schedule?.status === 'published') {
          return res.status(409).json({ error: 'Published content cannot be edited here' });
        }
        const editorData = this.validateEditorData(req.body, bundle.editorData);
        const result = await this.db.saveContentReview(bundle.id, {
          status: bundle.review_status || 'needs_review',
          editorData,
          qualityChecks: bundle.qualityChecks,
          reviewNotes: req.body.reviewNotes ?? bundle.review_notes,
          reviewedAt: bundle.reviewed_at
        });
        return res.json({ success: true, result: this.decorateContentBundle(result) });
      } catch (error) {
        return res.status(400).json({ success: false, error: error.message });
      }
    });

    this.app.post('/api/content/:productionId/approve', protect, async (req, res) => {
      try {
        const result = await this.approveContent(req.params.productionId, req.body || {});
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, quality: error.quality });
      }
    });

    this.app.post('/api/content/:productionId/reject', protect, async (req, res) => {
      const bundle = await this.db.getProductionBundle(req.params.productionId);
      if (!bundle) return res.status(404).json({ error: 'Content not found' });
      await this.db.saveContentReview(bundle.id, {
        status: 'rejected',
        editorData: bundle.editorData,
        qualityChecks: bundle.qualityChecks,
        reviewNotes: req.body?.notes || 'Rejected by operator',
        reviewedAt: new Date().toISOString()
      });
      await this.db.updateProductionStatus(bundle.id, 'rejected');
      return res.json({ success: true });
    });

    this.app.post('/api/content/:productionId/retry', protect, async (req, res) => {
      const bundle = await this.db.getProductionBundle(req.params.productionId);
      if (!bundle) return res.status(404).json({ error: 'Content not found' });
      const job = await this.startGenerationJob({
        topic: bundle.strategy.topic || bundle.editorData.title || null,
        style: bundle.strategy.requestedStyle || bundle.strategy.contentType || null,
        length: bundle.strategy.requestedLengthKey || 'medium',
        reviewScript: Boolean(bundle.script.metadata?.mediaApprovedAt),
        captionStyle: bundle.assets.captions?.disabled ? 'none' : bundle.assets.captions?.shortStyle,
        motionEffect: bundle.assets.finalVideo?.provider?.motionEffect,
        strategyContext: {
          researchSources: bundle.strategy.researchSources || [],
          sourceKeyPoints: bundle.strategy.sourceKeyPoints || []
        },
        source: 'retry'
      });
      return res.status(202).json({ success: true, result: job });
    });

    this.app.get('/api/content/:productionId/asset/:kind', async (req, res) => {
      try {
        const bundle = await this.db.getProductionBundle(req.params.productionId);
        if (!bundle) return res.status(404).json({ error: 'Content not found' });
        const allowed = {
          video: bundle.assets?.finalVideo?.path,
          thumbnail: bundle.assets?.thumbnail?.path,
          captions: bundle.assets?.captions?.path,
          script: bundle.assets?.script?.originalPath
        };
        const experimentMatch = req.params.kind.match(/^experiment-thumbnail-(\d+)$/);
        const experimentPath = experimentMatch
          ? bundle.editorData?.packagingExperiment?.thumbnailVariants?.[Number(experimentMatch[1])]?.path
          : null;
        const filePath = allowed[req.params.kind] || experimentPath;
        if (!filePath) return res.status(404).json({ error: 'Asset not found' });
        const root = this._currentContext().paths?.dataDir || this.dataRoot;
        const resolved = await workspaceMedia(filePath, root, { legacyThumbnail: !!experimentPath || req.params.kind === 'thumbnail' });
        return res.sendFile(resolved);
      } catch (_error) {
        return res.status(404).json({ error: 'Asset not found' });
      }
    });

    this.app.put('/api/profile', protect, async (req, res) => {
      try {
        const profile = this.validateProfile(req.body || {});
        const saved = await this.db.saveChannelProfile(profile);
        if (this.workspaces && profile.channelName) {
          const entry = this.workspaces.registry?.workspaces?.find(w => w.id === this.currentWorkspaceId());
          if (entry) {
            entry.name = profile.channelName;
            entry.userRenamed = true;
            await this.workspaces.saveRegistry();
            this.sse?.broadcast('portfolio_updated', { action: 'profile_renamed', workspaceId: entry.id });
          }
        }
        return res.json({ success: true, result: saved });
      } catch (error) {
        return res.status(400).json({ success: false, error: error.message });
      }
    });

    this.app.put('/api/operator/strategy', protect, async (req, res) => {
      try {
        const current = await this.db.getChannelStrategy() || {};
        const strategy = this.validateChannelStrategy(req.body || {}, current);
        return res.json({ success: true, result: await this.db.saveChannelStrategy(strategy) });
      } catch (error) {
        return res.status(400).json({ success: false, error: error.message });
      }
    });

    this.app.post('/api/operator/start', protect, async (req, res) => {
      try {
        if (this.setupRequired || !this.agents.strategy) {
          return res.status(503).json({ success: false, error: 'Finish setup with npm run walkthrough before activating the autonomous operator' });
        }
        if (this.activeJobs.size) {
          return res.status(409).json({ success: false, error: 'Wait for the current generation job to finish before starting an autonomous run' });
        }
        await this.readiness?.assertReady('Autonomous production');
        const current = await this.db.getChannelStrategy() || {};
        const strategy = this.validateChannelStrategy({ ...(req.body || {}), status: 'active' }, current);
        const saved = await this.db.saveChannelStrategy(strategy);
        const run = await this.autonomous.start(saved);
        return res.status(202).json({ success: true, result: run });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    this.app.post('/api/operator/pause', protect, async (_req, res) => {
      const strategy = await this.db.getChannelStrategy();
      if (!strategy) return res.status(404).json({ error: 'Channel strategy not found' });
      const active = await this.db.getActiveOperatorRun();
      if (active) await this.autonomous.cancel(active.id);
      const saved = await this.db.saveChannelStrategy({ ...strategy, status: 'paused' });
      return res.json({ success: true, result: saved });
    });

    this.app.post('/api/operator/runs/:runId/cancel', protect, async (req, res) => {
      const run = await this.autonomous.cancel(req.params.runId);
      if (!run) return res.status(404).json({ error: 'Operator run not found' });
      return res.json({ success: true, result: run });
    });

    this.app.put('/api/content/:productionId/provenance', protect, async (req, res) => {
      try {
        const bundle = await this.db.getProductionBundle(req.params.productionId);
        if (!bundle) return res.status(404).json({ error: 'Content not found' });
        if (bundle.review_status === 'approved' || bundle.schedule) {
          return res.status(409).json({ error: 'Provenance is locked after content is approved or scheduled' });
        }
        if (!this.provenance) this.provenance = new ProvenanceService(this.db);
        await this.provenance.review(bundle.id, req.body || {});
        const updated = await this.db.getProductionBundle(bundle.id);
        const profile = await this.db.getChannelProfile() || {};
        const quality = await this.operator.runQualityChecks({
          ...updated,
          scheduledPublishTime: updated.scheduled_publish_time
        }, profile);
        const reviewStatus = quality.passed ? 'needs_review' : 'needs_attention';
        const result = await this.db.saveContentReview(bundle.id, {
          status: reviewStatus,
          editorData: updated.editorData,
          qualityChecks: quality.checks,
          reviewNotes: quality.passed ? null : `Blocking checks failed: ${quality.blockingFailures.join(', ')}`,
          reviewedAt: null
        });
        return res.json({ success: true, result: this.decorateContentBundle(result) });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    this.app.post('/api/operator/runs/:runId/resume', protect, async (req, res) => {
      try {
        if (this.setupRequired || !this.agents.strategy) {
          return res.status(503).json({ success: false, error: 'Finish setup before resuming the autonomous operator' });
        }
        await this.readiness?.assertReady('Autonomous production recovery');
        const strategy = await this.db.getChannelStrategy();
        const run = await this.autonomous.resume(req.params.runId, strategy);
        return res.status(202).json({ success: true, result: run });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    this.app.post('/api/learning/recommendations/:recommendationId/:action', protect, async (req, res) => {
      const { recommendationId, action } = req.params;
      if (!['approve', 'reject'].includes(action)) {
        return res.status(400).json({ error: 'Action must be approve or reject' });
      }
      const status = action === 'approve' ? 'approved' : 'rejected';
      const recommendation = await this.db.reviewLearningRecommendation(recommendationId, status);
      if (!recommendation) return res.status(404).json({ error: 'Learning recommendation not found' });
      await this.operator.notify({
        type: 'learning_recommendation_reviewed',
        level: action === 'approve' ? 'success' : 'info',
        title: action === 'approve' ? 'Channel learning approved' : 'Channel learning rejected',
        message: recommendation.title,
        data: { recommendationId, status }
      });
      return res.json({ success: true, result: recommendation });
    });

    this.app.post('/api/content/:productionId/discoverability/run', protect, async (req, res) => {
      try {
        const bundle = await this.db.getProductionBundle(req.params.productionId);
        if (!bundle) return res.status(404).json({ success: false, error: 'Content not found' });
        const profile = await this.db.getChannelProfile() || {};
        const audit = await this.discoverability.auditProduction(bundle, profile, req.body?.platform || 'youtube');
        if (bundle.review_status !== 'approved' && !bundle.schedule) {
          const updated = await this.db.getProductionBundle(bundle.id);
          const quality = await this.operator.runQualityChecks({
            ...updated,
            scheduledPublishTime: updated.scheduled_publish_time
          }, profile);
          await this.db.saveContentReview(bundle.id, {
            status: quality.passed ? 'needs_review' : 'needs_attention',
            editorData: updated.editorData,
            qualityChecks: quality.checks,
            reviewNotes: quality.passed ? null : `Blocking checks failed: ${quality.blockingFailures.join(', ')}`,
            reviewedAt: null
          });
        }
        const result = await this.db.getProductionBundle(bundle.id);
        return res.json({ success: true, result: this.decorateContentBundle(result), audit });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    this.app.patch('/api/content/:productionId/schedule', protect, async (req, res) => {
      try {
        if (!this.agents.publishing) return res.status(503).json({ error: 'Publishing requires completed setup' });
        const result = await this.agents.publishing.rescheduleContent(req.params.productionId, req.body?.publishTime);
        await this.db.updateProductionStatus(req.params.productionId, 'scheduled');
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
      }
    });

    this.app.post('/api/content/:productionId/publish-now', protect, async (req, res) => {
      try {
        if (this.demoMode) return res.status(403).json({ error: 'Publishing to YouTube is disabled in interactive demo mode' });
        if (!this.agents.publishing) return res.status(503).json({ error: 'Publishing requires completed setup' });
        const result = await this.agents.publishing.emergencyPublish(req.params.productionId);
        await this.db.updateProductionStatus(req.params.productionId, result.status);
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
      }
    });

    this.app.delete('/api/content/:productionId/schedule', protect, async (req, res) => {
      try {
        if (!this.agents.publishing) return res.status(503).json({ error: 'Publishing requires completed setup' });
        const result = await this.agents.publishing.deleteScheduledContent(req.params.productionId);
        await this.db.updateProductionStatus(req.params.productionId, 'approved');
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
      }
    });

    this.app.patch('/api/discoverability/findings/:findingId', protect, async (req, res) => {
      try {
        const finding = await this.discoverability.reviewFinding(req.params.findingId, req.body || {});
        const audit = await this.db.getLatestDiscoverabilityAudit(finding.production_id, finding.platform);
        return res.json({ success: true, result: { finding, audit } });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    this.app.get('/api/experiments', async (_req, res) => {
      try {
        const summary = this.experiments
          ? await this.experiments.getSummary()
          : { experiments: [], candidates: [], activeCount: 0, awaitingDecisionCount: 0 };
        return res.json({ success: true, result: summary });
      } catch (error) {
        return res.status(500).json({ success: false, error: error.message });
      }
    });

    this.app.post('/api/experiments', protect, async (req, res) => {
      try {
        if (!this.experiments) return res.status(503).json({ error: 'Finish setup before creating experiments' });
        const experiment = await this.experiments.create(req.body || {});
        return res.status(201).json({ success: true, result: experiment });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
      }
    });

    this.app.post('/api/experiments/:experimentId/:action', protect, async (req, res) => {
      try {
        if (!this.experiments) return res.status(503).json({ error: 'Finish setup before controlling experiments' });
        const actions = {
          approve: () => this.experiments.approve(req.params.experimentId, req.body),
          start: () => this.experiments.start(req.params.experimentId, req.body),
          refresh: () => this.experiments.refresh(req.params.experimentId),
          adopt: () => this.experiments.adoptWinner(req.params.experimentId, req.body),
          cancel: () => this.experiments.cancel(req.params.experimentId, req.body)
        };
        if (!actions[req.params.action]) return res.status(400).json({ error: 'Unsupported experiment action' });
        const experiment = await actions[req.params.action]();
        await this.operator.notify({
          type: 'growth_experiment_updated',
          level: ['adopt', 'approve'].includes(req.params.action) ? 'success' : 'info',
          title: `Growth experiment ${req.params.action}`,
          message: experiment.title,
          data: { experimentId: experiment.id, status: experiment.status }
        });
        return res.json({ success: true, result: experiment });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
      }
    });

    this.app.get('/api/retention/:videoId', async (req, res) => {
      const videoId = String(req.params.videoId || '').trim();
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(videoId)) {
        return res.status(400).json({ error: 'A valid YouTube video ID is required' });
      }
      const snapshots = await this.db.listRetentionSnapshots({ videoId, limit: 10 });
      return res.json({ success: true, result: snapshots });
    });

    this.app.post('/api/retention/:videoId/refresh', protect, async (req, res) => {
      try {
        const videoId = String(req.params.videoId || '').trim();
        const measurementWindow = String(req.body?.measurementWindow || 'rolling');
        if (!/^[A-Za-z0-9_-]{1,100}$/.test(videoId)) {
          return res.status(400).json({ error: 'A valid YouTube video ID is required' });
        }
        if (!['24h', '7d', 'rolling'].includes(measurementWindow)) {
          return res.status(400).json({ error: 'Measurement window must be 24h, 7d, or rolling' });
        }
        if (!this.agents.analytics) {
          return res.status(503).json({ error: 'YouTube Analytics is not initialized' });
        }
        const report = await this.agents.analytics.analyzeVideoPerformance(videoId, { measurementWindow });
        return res.json({
          success: true,
          result: report.retentionSnapshot || null,
          retention: report.retention
        });
      } catch (error) {
        return res.status(error.status || 400).json({ error: error.message });
      }
    });

    const ENGAGEMENT_VIDEO_ID = /^[A-Za-z0-9_-]{1,100}$/;

    this.app.get('/api/engagement/:videoId', async (req, res) => {
      try {
        const videoId = String(req.params.videoId || '').trim();
        if (!ENGAGEMENT_VIDEO_ID.test(videoId)) {
          return res.status(400).json({ error: 'A valid YouTube video ID is required' });
        }
        const [insight, comments, drafts] = await Promise.all([
          this.db.getEngagementInsight(videoId),
          this.db.listAudienceComments({ videoId, limit: 200 }),
          this.db.listReplyDrafts({ videoId, limit: 100 })
        ]);
        return res.json({ success: true, result: { insight, comments, drafts } });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    this.app.post('/api/engagement/:videoId/sync', protect, async (req, res) => {
      try {
        if (!this.engagement) return res.status(503).json({ error: 'Audience engagement requires completed setup' });
        const videoId = String(req.params.videoId || '').trim();
        if (!ENGAGEMENT_VIDEO_ID.test(videoId)) {
          return res.status(400).json({ error: 'A valid YouTube video ID is required' });
        }
        const sync = await this.engagement.syncVideoComments(videoId, req.body || {});
        const insight = sync.fetched > 0 || req.body?.analyze === true
          ? await this.engagement.analyzeVideo(videoId)
          : sync.insight;
        return res.status(202).json({ success: true, result: { ...sync, insight } });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
      }
    });

    this.app.post('/api/engagement/:videoId/draft-replies', protect, async (req, res) => {
      try {
        if (!this.engagement) return res.status(503).json({ error: 'Audience engagement requires completed setup' });
        const videoId = String(req.params.videoId || '').trim();
        if (!ENGAGEMENT_VIDEO_ID.test(videoId)) {
          return res.status(400).json({ error: 'A valid YouTube video ID is required' });
        }
        const result = await this.engagement.draftReplies(videoId, req.body || {});
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
      }
    });

    this.app.patch('/api/engagement/replies/:draftId', protect, async (req, res) => {
      try {
        if (!this.engagement) return res.status(503).json({ error: 'Audience engagement requires completed setup' });
        const result = await this.engagement.updateReplyDraft(req.params.draftId, req.body || {});
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
      }
    });

    this.app.post('/api/engagement/replies/:draftId/approve', protect, async (req, res) => {
      try {
        if (!this.engagement) return res.status(503).json({ error: 'Audience engagement requires completed setup' });
        const result = await this.engagement.approveReplyDraft(req.params.draftId, req.body || {});
        // The reply is already live on YouTube; a notification failure must not report an error.
        try {
          await this.operator.notify({
            type: 'audience_reply_posted',
            level: 'success',
            title: 'Audience reply posted',
            message: `A reply was posted on video ${result.videoId}`,
            data: { draftId: result.id, videoId: result.videoId, postedCommentId: result.postedCommentId }
          });
        } catch (notifyError) {
          this.logger.warn(`Posted reply notification failed: ${notifyError.message}`);
        }
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
      }
    });

    this.app.post('/api/ideas', protect, async (req, res) => {
      const topic = String(req.body?.topic || '').trim();
      if (!topic || topic.length > 200) return res.status(400).json({ error: 'A topic of 200 characters or less is required' });
      const idea = await this.db.createContentIdea({ ...req.body, topic });
      return res.status(201).json({ success: true, result: idea });
    });

    this.app.patch('/api/ideas/:ideaId', protect, async (req, res) => {
      const idea = await this.db.updateContentIdea(req.params.ideaId, req.body || {});
      if (!idea) return res.status(404).json({ error: 'Idea not found' });
      return res.json({ success: true, result: idea });
    });

    this.app.post('/api/ideas/:ideaId/generate', protect, async (req, res) => {
      const idea = await this.db.updateContentIdea(req.params.ideaId, { status: 'generating' });
      if (!idea) return res.status(404).json({ error: 'Idea not found' });
      const job = await this.startGenerationJob({ topic: idea.topic, style: idea.style, length: req.body?.length || 'medium', source: 'idea' });
      await this.db.updateContentIdea(idea.id, { status: 'generated' });
      return res.status(202).json({ success: true, result: job });
    });

    this.app.post('/api/automation/:action', protect, async (req, res) => {
      if (!this.scheduler) return res.status(409).json({ error: 'Finish setup before controlling automation' });
      const { action } = req.params;
      if (action === 'pause') {
        await this.scheduler.pauseAutomation();
        await this.db.setSetting('automation_paused', 'true');
      } else if (action === 'resume') {
        await this.scheduler.resumeAutomation();
        await this.db.setSetting('automation_paused', 'false');
      } else {
        return res.status(400).json({ error: 'Action must be pause or resume' });
      }
      return res.json({ success: true, paused: !this.scheduler.isEnabled });
    });

    this.app.put('/api/settings', protect, async (req, res) => {
      const allowed = ['approval_required', 'notification_enabled', 'channel_timezone', 'max_daily_posts', 'content_buffer_days'];
      for (const key of allowed) {
        if (req.body?.[key] !== undefined) await this.db.setSetting(key, String(req.body[key]));
      }
      const provider = req.body?.video_provider;
      if (provider !== undefined) {
        const supported = ['slideshow', 'auto', 'seedance', 'minimax_h3', 'google_omni', 'kling', 'wan'];
        if (!supported.includes(provider)) return res.status(400).json({ error: 'Unsupported video provider' });
        await this.db.setSetting('video_provider', provider);
      }
      const mode = req.body?.video_generation_mode;
      if (mode !== undefined) {
        if (!['hybrid', 'slideshow'].includes(mode)) return res.status(400).json({ error: 'Unsupported video generation mode' });
        await this.db.setSetting('video_generation_mode', mode);
      }
      if (req.body?.video_clip_duration !== undefined) {
        const value = Number(req.body.video_clip_duration);
        if (!Number.isInteger(value) || value < 3 || value > 30) return res.status(400).json({ error: 'Clip duration must be between 3 and 30 seconds' });
        await this.db.setSetting('video_clip_duration', String(value));
      }
      if (req.body?.video_max_generated_seconds !== undefined) {
        const value = Number(req.body.video_max_generated_seconds);
        if (!Number.isInteger(value) || value < 0 || value > 600) return res.status(400).json({ error: 'Generated seconds cap must be between 0 and 600' });
        await this.db.setSetting('video_max_generated_seconds', String(value));
      }
      if (req.body?.tts_provider !== undefined) {
        const ttsProvider = String(req.body.tts_provider || 'auto').trim().toLowerCase();
        const supportedTts = ['auto', 'local', 'elevenlabs', 'gemini', 'openai', 'local_tts', 'edge_tts', 'piper'];
        if (!supportedTts.includes(ttsProvider)) return res.status(400).json({ error: 'Unsupported TTS provider' });
        await this.db.setSetting('tts_provider', ttsProvider);
      }
      if (req.body?.tts_voice !== undefined) {
        const ttsVoice = String(req.body.tts_voice ?? '').trim();
        if (ttsVoice.length > 120) return res.status(400).json({ error: 'TTS voice must be 120 characters or less' });
        await this.db.setSetting('tts_voice', ttsVoice);
      }
      if (req.body?.ai_text_model !== undefined) {
        const aiTextModel = String(req.body.ai_text_model ?? '').trim();
        if (aiTextModel.length > 120) return res.status(400).json({ error: 'Text model must be 120 characters or less' });
        await this.db.setSetting('ai_text_model', aiTextModel);
        this.applyTextModelOverride(aiTextModel);
      }
      if (req.body?.default_caption_style !== undefined) {
        const captionStyle = String(req.body.default_caption_style || '').trim();
        if (!isValidCaptionStyle(captionStyle)) return res.status(400).json({ error: 'Unsupported default caption style' });
        await this.db.setSetting('default_caption_style', captionStyle);
      }
      if (req.body?.video_motion_effect !== undefined) {
        const motion = String(req.body.video_motion_effect || '').trim().toLowerCase();
        if (!['kenburns', 'static'].includes(motion)) return res.status(400).json({ error: 'Motion effect must be kenburns or static' });
        await this.db.setSetting('video_motion_effect', motion);
      }
      if (req.body?.stock_broll_enabled !== undefined) {
        await this.db.setSetting('stock_broll_enabled', String(Boolean(req.body.stock_broll_enabled && String(req.body.stock_broll_enabled) !== 'false')));
      }
      if (req.body?.bgm_track_path !== undefined) {
        const bgmPath = String(req.body.bgm_track_path ?? '').trim();
        if (bgmPath.length > 500 || bgmPath.includes('\0')) return res.status(400).json({ error: 'Invalid background music track path' });
        await this.db.setSetting('bgm_track_path', bgmPath);
      }
      if (req.body?.bgm_volume !== undefined && req.body.bgm_volume !== '') {
        const bgmVolume = Number(req.body.bgm_volume);
        if (!Number.isFinite(bgmVolume) || bgmVolume < 0.02 || bgmVolume > 0.6) {
          return res.status(400).json({ error: 'Background music volume must be between 0.02 and 0.60' });
        }
        await this.db.setSetting('bgm_volume', bgmVolume.toFixed(2));
      }
      if (req.body?.audio_loudnorm !== undefined) {
        await this.db.setSetting('audio_loudnorm', String(Boolean(req.body.audio_loudnorm && String(req.body.audio_loudnorm) !== 'false')));
      }
      if (req.body?.pronunciation_lexicon !== undefined) {
        const rawLexicon = String(req.body.pronunciation_lexicon ?? '');
        if (rawLexicon.length > 8000) return res.status(400).json({ error: 'Pronunciation lexicon must be 8000 characters or less' });
        await this.db.setSetting('pronunciation_lexicon', formatPronunciationLexicon(rawLexicon));
      }
      this.emitEvent('refresh', { reason: 'settings_updated' });
      return res.json({ success: true, result: await this.db.getAllSettings() });
    });

    this.app.post('/api/notifications/:notificationId/read', protect, async (req, res) => {
      await this.db.markNotificationRead(req.params.notificationId);
      return res.json({ success: true });
    });

    // ── Channel Recipes & Caption Styles ──────────────────────────────────
    this.app.get('/api/recipes', (_req, res) => {
      return res.json({
        success: true,
        recipes: listRecipes(),
        captionStyles: listCaptionStyles(),
        supportedLanguages: SUPPORTED_LANGUAGES
      });
    });

    // ── URL / GitHub Repo / Blog Ingest ───────────────────────────────────
    this.app.post('/api/ingest-url', protect, async (req, res) => {
      try {
        const rawUrl = String(req.body?.url || '').trim();
        const rawText = String(req.body?.text || '').trim();
        let brief;
        if (rawUrl) {
          brief = await this.sourceIngest.ingestUrl(rawUrl);
        } else if (rawText) {
          brief = this.sourceIngest.ingestText({
            title: req.body?.title,
            text: rawText,
            sourceUrl: req.body?.sourceUrl || null
          });
        } else {
          return res.status(400).json({ success: false, error: 'Provide either a public url or source text' });
        }
        return res.json({ success: true, result: brief });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    // ── Content Opportunity Radar (Outlier Finder) ────────────────────────
    this.app.get('/api/opportunities', async (req, res) => {
      try {
        const status = req.query.status ? String(req.query.status) : 'all';
        const limit = Number(req.query.limit || 50);
        const opportunities = this.radar
          ? await this.radar.listOpportunities({ status, limit })
          : [];
        return res.json({ success: true, result: opportunities });
      } catch (error) {
        return res.status(500).json({ success: false, error: error.message });
      }
    });

    this.app.post('/api/opportunities/scan', protect, async (req, res) => {
      try {
        if (!this.radar) return res.status(503).json({ success: false, error: 'Opportunity Radar is not initialized' });
        if (this.demoMode) {
          const opportunities = await this.radar.listOpportunities({ limit: 50 });
          return res.json({
            success: true,
            result: {
              cached: true,
              demoMode: true,
              scannedAt: new Date().toISOString(),
              discoveredCount: 0,
              opportunities,
              skippedSources: [{ source: 'youtube_live', reason: 'Demo sandbox uses pre-seeded outlier samples.' }]
            }
          });
        }
        const result = await this.radar.scan({
          force: req.body?.force === true,
          query: req.body?.query || null,
          competitorChannelIds: Array.isArray(req.body?.competitorChannelIds) ? req.body.competitorChannelIds : undefined
        });
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    this.app.post('/api/opportunities/:id/approve', protect, async (req, res) => {
      try {
        if (!this.radar) return res.status(503).json({ success: false, error: 'Opportunity Radar is not initialized' });
        const result = await this.radar.approveOpportunity(req.params.id, req.body || {});
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    this.app.post('/api/opportunities/:id/dismiss', protect, async (req, res) => {
      try {
        if (!this.radar) return res.status(503).json({ success: false, error: 'Opportunity Radar is not initialized' });
        const result = await this.radar.dismissOpportunity(req.params.id, req.body || {});
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    // ── YouTube Feed Simulator ────────────────────────────────────────────
    this.app.get('/api/content/:productionId/feed-preview', async (req, res) => {
      try {
        if (!this.feedSimulator) return res.status(503).json({ success: false, error: 'Feed simulator is not initialized' });
        const result = await this.feedSimulator.simulateFeed(req.params.productionId, {
          keyword: req.query.keyword ? String(req.query.keyword) : undefined,
          includeLive: !this.demoMode && req.query.live !== '0'
        });
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    // ── Shareable Run Receipt Card ────────────────────────────────────────
    this.app.get('/api/content/:productionId/receipt', async (req, res) => {
      try {
        if (!this.receipts) return res.status(503).json({ success: false, error: 'Run receipts are not initialized' });
        const result = await this.receipts.buildReceipt(req.params.productionId);
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    this.app.get('/api/content/:productionId/receipt.svg', async (req, res) => {
      try {
        if (!this.receipts) return res.status(503).send('Run receipts are not initialized');
        const result = await this.receipts.buildReceipt(req.params.productionId);
        res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
        res.setHeader('Content-Disposition', `inline; filename="receipt_${req.params.productionId}.svg"`);
        return res.send(result.svg);
      } catch (error) {
        return res.status(error.status || 404).send(error.message);
      }
    });

    // ── Multi-Platform Distribution Export Pack ───────────────────────────
    this.app.post('/api/content/:productionId/review.zip', protect, async (req, res) => {
      try {
        const write = await prepareReviewArchive(this.exportPack, req.params.productionId);
        res.attachment('review.zip').set('Cache-Control', 'no-store');
        await write(res);
      } catch (error) {
        if (res.headersSent || res.destroyed) return;
        res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not build the review archive.' });
      }
    });

    this.app.get('/api/content/:productionId/export-pack', async (req, res) => {
      try {
        if (!this.exportPack) return res.status(503).json({ success: false, error: 'Export pack service is not initialized' });
        const result = await this.exportPack.buildExportPack(req.params.productionId, { writeFiles: false });
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    this.app.post('/api/content/:productionId/export-pack', protect, async (req, res) => {
      try {
        if (!this.exportPack) return res.status(503).json({ success: false, error: 'Export pack service is not initialized' });
        const result = await this.exportPack.buildExportPack(req.params.productionId, { writeFiles: true });
        return res.status(201).json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    // ── Localization & Dubbing Studio ─────────────────────────────────────
    this.app.get('/api/content/:productionId/localizations', async (req, res) => {
      try {
        const items = this.localization
          ? await this.localization.listLocalizations(req.params.productionId)
          : [];
        return res.json({ success: true, result: items, supportedLanguages: SUPPORTED_LANGUAGES });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    this.app.post('/api/content/:productionId/localizations', protect, async (req, res) => {
      try {
        if (!this.localization) return res.status(503).json({ success: false, error: 'Localization studio is not initialized' });
        const result = await this.localization.createLocalization(req.params.productionId, req.body || {});
        return res.status(201).json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    this.app.patch('/api/content/:productionId/localizations/:locId', protect, async (req, res) => {
      try {
        if (!this.localization) return res.status(503).json({ success: false, error: 'Localization studio is not initialized' });
        const result = await this.localization.updateLocalization(req.params.locId, req.body || {});
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    this.app.post('/api/content/:productionId/localizations/:locId/approve', protect, async (req, res) => {
      try {
        if (!this.localization) return res.status(503).json({ success: false, error: 'Localization studio is not initialized' });
        const result = await this.localization.approveLocalization(req.params.locId, req.body || {});
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });

    this.app.post('/api/content/:productionId/localizations/:locId/publish', protect, async (req, res) => {
      try {
        if (this.demoMode) return res.status(403).json({ success: false, error: 'Publishing localizations is disabled in interactive demo mode' });
        if (!this.localization) return res.status(503).json({ success: false, error: 'Localization studio is not initialized' });
        const result = await this.localization.publishLocalization(req.params.locId, req.body || {});
        return res.json({ success: true, result });
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
    });
  }

  async startGenerationJob(input = {}) {
    if (this.setupRequired || !this.agents.strategy) {
      const error = new Error('Finish setup with npm run walkthrough before generating content');
      error.status = 503;
      throw error;
    }
    if (['scheduler', 'autonomous_operator'].includes(input.source)) {
      await this.readiness?.assertReady('Automated generation');
    }
    const maxConcurrent = Math.max(1, parseInt(process.env.MAX_CONCURRENT_JOBS || '1', 10));
    if (this.activeJobs.size >= maxConcurrent) {
      const error = new Error(`Generation is busy (${this.activeJobs.size}/${maxConcurrent} active jobs). Try again when the current job finishes.`);
      error.status = 429;
      throw error;
    }

    const validation = this.validateGenerateRequestBody(input);
    if (!validation.valid) {
      const error = new Error(validation.error);
      error.status = validation.status;
      throw error;
    }

    const job = await this.db.createGenerationJob({
      ...validation.value,
      source: input.source || 'manual'
    });

    const work = this.runGenerationJob(job.id, validation.value)
      .catch(error => this.logger.error(`Generation job ${job.id} failed:`, error))
      .finally(() => this.activeJobs.delete(job.id));
    this.activeJobs.set(job.id, work);
    return job;
  }

  async resumeGenerationJob(jobId, options = {}) {
    if (this.setupRequired || !this.agents.strategy) {
      const error = new Error('Finish setup with npm run walkthrough before resuming content generation');
      error.status = 503;
      throw error;
    }
    const job = await this.db.getGenerationJob(jobId);
    if (!job) {
      const error = new Error('Generation job not found');
      error.status = 404;
      throw error;
    }
    if (options.review) {
      if (job.status !== 'awaiting_script' || !job.details.reviewScript || !job.details.reviewId ||
          job.details.reviewId !== options.review.reviewId) {
        throw Object.assign(new Error('This script is no longer awaiting that review.'), { status: 409 });
      }
    } else if (!['failed', 'interrupted'].includes(job.status)) {
      const error = new Error('Only failed or interrupted generation jobs can be resumed');
      error.status = 409;
      throw error;
    }
    if (this.activeJobs.has(job.id)) {
      const error = new Error('This generation job is already running');
      error.status = 409;
      throw error;
    }
    const maxConcurrent = Math.max(1, parseInt(process.env.MAX_CONCURRENT_JOBS || '1', 10));
    if (this.activeJobs.size >= maxConcurrent) {
      const error = new Error(`Generation is busy (${this.activeJobs.size}/${maxConcurrent} active jobs). Try again when the current job finishes.`);
      error.status = 429;
      throw error;
    }
    if (['scheduler', 'autonomous_operator'].includes(job.source)) {
      await this.readiness?.assertReady('Automated generation recovery');
    }

    const checkpoints = await this.db.listGenerationCheckpoints(job.id);
    const resumeFrom = options.stage || this.recovery.resumePoint(checkpoints);
    if (!GENERATION_STAGES.includes(resumeFrom)) {
      const error = new Error('Resume stage is not supported');
      error.status = 400;
      throw error;
    }
    if (options.review) {
      const checkpoint = checkpoints.find(item => item.stage === 'script');
      if (resumeFrom !== 'thumbnail' || !checkpoint?.artifact) {
        throw Object.assign(new Error('This job has no complete script to review.'), { status: 409 });
      }
      const artifact = reviewedScript(checkpoint.artifact, options.review, this.agents.scriptWriter);
      await this.db.claimScriptReview(job.id, options.review.reviewId, 'queued');
      try {
        await this.db.saveGenerationCheckpoint(job.id, 'script', { artifact });
      } catch (error) {
        await this.db.updateGenerationJob(job.id, { status: 'interrupted', error: 'Script save failed. Resume to review again.' });
        throw error;
      }
    }
    if (options.stage) await this.recovery.resetFrom(job.id, resumeFrom);
    const input = {
      topic: job.topic,
      style: job.style,
      length: job.length || 'medium',
      reviewScript: job.details?.reviewScript,
      captionStyle: job.details?.captionStyle,
      motionEffect: job.details?.motionEffect,
      strategyContext: job.details?.strategyContext || {}
    };
    const updated = await this.db.updateGenerationJob(job.id, {
      status: 'queued',
      stage: resumeFrom,
      error: null,
      cancelRequested: false,
      completedAt: null,
      details: {
        resumeCount: Number(job.details?.resumeCount || 0) + 1,
        resumeFrom,
        failedStage: null
      }
    });
    const work = this.runGenerationJob(job.id, input)
      .catch(error => this.logger.error(`Resumed generation job ${job.id} failed:`, error))
      .finally(() => this.activeJobs.delete(job.id));
    this.activeJobs.set(job.id, work);
    return updated;
  }

  async waitForGenerationJob(jobId) {
    const work = this.activeJobs.get(jobId);
    if (work) await work;
    const job = await this.db.getGenerationJob(jobId);
    if (!job) throw new Error(`Generation job ${jobId} was not found after it ran`);
    return job;
  }

  async queueScheduledContent(input = {}) {
    const strategy = await this.db.getChannelStrategy();
    if (strategy?.status === 'active') {
      const weeklyOutput = await this.db.getRow(
        `SELECT COUNT(*) AS count FROM generation_jobs
         WHERE source = 'autonomous_operator' AND status = 'completed'
         AND created_at >= datetime('now', '-7 days')`
      );
      const remaining = Math.max(1, strategy.cadence_per_week - Number(weeklyOutput?.count || 0));
      return this.autonomous.start({
        ...strategy,
        videos_per_run: Math.min(strategy.videos_per_run, remaining)
      });
    }
    return this.startGenerationJob(input);
  }

  async runGenerationJob(jobId, input) {
    try {
      await this.db.updateGenerationJob(jobId, { status: 'running', progress: 2, error: null, completedAt: null });
      this.emitEvent('job_updated', { jobId, status: 'running', stage: 'starting', progress: 2 });
      const result = await this.generateContent(input.topic, input.style, input.length, {
        jobId,
        strategyContext: input.strategyContext,
        reviewScript: input.reviewScript,
        captionStyle: input.captionStyle,
        motionEffect: input.motionEffect
      });
      if (result.awaitingScript) {
        await this.updateJobStage(jobId, 'script', 25);
        await this.db.updateGenerationJob(jobId, {
          status: 'awaiting_script', title: result.title, details: { reviewId: crypto.randomUUID() }
        });
        this.emitEvent('job_updated', { jobId, status: 'awaiting_script', stage: 'script' });
        return result;
      }
      await this.db.updateGenerationJob(jobId, {
        status: 'completed',
        stage: result.reviewStatus === 'approved' ? 'scheduled' : result.reviewStatus,
        progress: 100,
        productionId: result.contentId,
        title: result.title,
        details: { reviewStatus: result.reviewStatus, qualityScore: result.qualityScore },
        completedAt: new Date().toISOString()
      });
      this.emitEvent('job_updated', { jobId, status: 'completed', stage: result.reviewStatus, progress: 100, productionId: result.contentId });
      await this.db.setSetting('last_content_generation', new Date().toISOString());
      return result;
    } catch (error) {
      const cancelled = error.code === 'JOB_CANCELLED';
      const current = await this.db.getGenerationJob(jobId);
      const failedStage = current?.stage || 'starting';
      await this.db.updateGenerationJob(jobId, {
        status: cancelled ? 'cancelled' : 'failed',
        stage: failedStage,
        error: error.message,
        details: { failedStage },
        completedAt: new Date().toISOString()
      });
      this.emitEvent('job_updated', { jobId, status: cancelled ? 'cancelled' : 'failed', stage: failedStage, error: error.message });
      await this.operator.notify({
        type: cancelled ? 'generation_cancelled' : 'generation_failure',
        level: cancelled ? 'warning' : 'error',
        title: cancelled ? 'Generation cancelled' : 'Generation failed',
        message: error.message,
        data: { jobId }
      });
      throw error;
    }
  }

  async updateJobStage(jobId, stage, progress, details = {}) {
    if (!jobId) return;
    const job = await this.db.getGenerationJob(jobId);
    if (job?.cancelRequested) {
      const error = new Error(job.details?.cancelReason || 'Generation cancelled by operator');
      error.code = 'JOB_CANCELLED';
      throw error;
    }
    await this.db.updateGenerationJob(jobId, { stage, progress, details });
    this.emitEvent('job_updated', { jobId, status: 'running', stage, progress });
  }

  async generateContent(topic = null, style = null, length = 'medium', options = {}) {
    this.logger.info('Starting content generation pipeline...');
    const { jobId = null, strategyContext: rawStrategyContext = {} } = options;
    const strategyContext = rawStrategyContext || {};
    const profile = await this.db.getChannelProfile() || {};
    const lengthLabels = { short: '2-4 minutes', medium: '8-12 minutes', long: '15-20 minutes' };

    // Step 1: Strategy
    const strategy = await this.runGenerationStage(jobId, 'strategy', 10, async () => {
      const generated = await this.agents.strategy.generateContentStrategy(topic);
      const contentStyles = new Set(['tutorial', 'explainer', 'list', 'review', 'story']);
      const requestedStyle = style || profile.default_style || null;
      if (requestedStyle && contentStyles.has(requestedStyle.toLowerCase())) {
        generated.contentType = requestedStyle.charAt(0).toUpperCase() + requestedStyle.slice(1).toLowerCase();
      }
      generated.requestedStyle = requestedStyle;
      generated.requestedLengthKey = length;
      generated.requestedLength = lengthLabels[length] || lengthLabels.medium;
      generated.angle = strategyContext.angle || generated.angle;
      generated.planRationale = strategyContext.rationale || null;
      generated.targetAudience = strategyContext.audience || profile.target_audience || generated.targetAudience;
      generated.brandVoice = profile.brand_voice || null;
      generated.channelGoal = strategyContext.objective || profile.goal || null;
      generated.channelValueProposition = strategyContext.valueProposition || null;
      generated.channelConstraints = strategyContext.constraints || null;
      generated.contentPillar = strategyContext.pillar || null;
      generated.callToAction = profile.call_to_action || null;
      generated.sourceKeyPoints = strategyContext.sourceKeyPoints || [];
      generated.researchSources = Array.isArray(strategyContext.researchSources)
        ? strategyContext.researchSources
        : [];
      return generated;
    });
    this.logger.info(`Strategy generated: ${strategy.topic}`);

    // Step 2: Script Writing
    const script = await this.runGenerationStage(
      jobId,
      'script',
      25,
      () => this.agents.scriptWriter.generateScript(strategy)
    );
    this.logger.info(`Script generated: ${script.title}`);

    if (options.reviewScript && !script.metadata?.mediaApprovedAt) {
      return { awaitingScript: true, title: script.title };
    }

    // Step 3: Thumbnail Design
    const thumbnail = await this.runGenerationStage(
      jobId,
      'thumbnail',
      40,
      () => this.agents.thumbnailDesigner.generateThumbnail(script)
    );
    this.logger.info('Thumbnail generated');

    // Step 4: SEO Optimization
    const seoData = await this.runGenerationStage(
      jobId,
      'seo',
      52,
      () => this.agents.seoOptimizer.optimize(script, strategy)
    );
    this.logger.info('SEO optimization complete');

    // Step 5: Production Management
    const productionData = await this.runGenerationStage(
      jobId,
      'production',
      62,
      () => this.agents.production.processContent({
        strategy,
        script,
        thumbnail,
        seo: seoData,
        jobId,
        captionStyle: options.captionStyle,
        motionEffect: options.motionEffect
      })
    );
    this.logger.info('Production processing complete');

    // Re-persist reused production artifacts in case a restart happened between checkpointing and persistence.
    const contentId = await this.db.saveProductionData(productionData);
    await this.db.saveProductionSnapshot(productionData);
    if (!this.provenance) this.provenance = new ProvenanceService(this.db);
    productionData.provenance = await this.provenance.initialize(contentId, productionData);
    productionData.discoverability = this.discoverability
      ? await this.discoverability.auditProduction(productionData, profile, 'youtube')
      : null;
    this.logger.info(`Content saved with ID: ${contentId}`);

    // Step 6: Quality and approval gate
    return this.runGenerationStage(jobId, 'quality_review', 90, async () => {
      const approvalRequired = options.reviewScript || !this.agents.publishing || await this.db.getSetting('approval_required') !== 'false';
      const packagingExperiment = approvalRequired
        ? await this.preparePackagingExperiment(thumbnail, productionData, seoData, script)
        : null;
      const quality = await this.operator.runQualityChecks(productionData, profile);
      const reviewStatus = quality.passed
        ? (approvalRequired ? 'needs_review' : 'approved')
        : 'needs_attention';
      await this.db.saveContentReview(contentId, {
        status: reviewStatus,
        qualityChecks: quality.checks,
        editorData: packagingExperiment ? {
          packagingExperiment,
          selectedTitleVariant: 0,
          selectedThumbnailVariant: 0
        } : {},
        reviewNotes: quality.passed ? null : `Blocking checks failed: ${quality.blockingFailures.join(', ')}`,
        reviewedAt: approvalRequired ? null : new Date().toISOString()
      });

      let scheduleEntry = null;
      if (reviewStatus === 'approved') {
        scheduleEntry = await this.agents.publishing.scheduleContent(productionData);
        await this.db.updateProductionStatus(contentId, scheduleEntry ? 'scheduled' : productionData.status);
      } else {
        await this.db.updateProductionStatus(contentId, reviewStatus);
        await this.operator.notify({
          type: 'review_required',
          level: quality.passed ? 'info' : 'warning',
          title: quality.passed ? 'Content ready for review' : 'Content needs attention',
          message: `${script.title} ${quality.passed ? 'is ready for approval' : 'failed one or more quality checks'}`,
          data: { contentId, qualityScore: quality.score }
        });
      }

      return {
        contentId,
        title: script.title,
        status: productionData.status,
        reviewStatus,
        qualityScore: quality.score,
        scheduledFor: scheduleEntry ? scheduleEntry.publishTime : null
      };
    });
  }

  async runGenerationStage(jobId, stage, progress, producer) {
    if (!jobId) {
      await this.updateJobStage(jobId, stage, progress);
      return producer();
    }
    if (!this.recovery) {
      this.recovery = new GenerationRecoveryService(this.db, {
        logger: this.logger,
        updateJobStage: (...args) => this.updateJobStage(...args)
      });
    }
    return this.recovery.run(jobId, stage, progress, producer);
  }

  validateEditorData(input = {}, existing = {}) {
    const output = { ...existing };
    if (input.title !== undefined) {
      const title = String(input.title).trim();
      if (!title || title.length > 100) throw new Error('Title must be between 1 and 100 characters');
      output.title = title;
    }
    if (input.description !== undefined) {
      const description = String(input.description).trim();
      if (description.length > 5000) throw new Error('Description must be 5,000 characters or less');
      output.description = description;
    }
    if (input.tags !== undefined) {
      const tags = Array.isArray(input.tags)
        ? input.tags
        : String(input.tags).split(',');
      output.tags = tags.map(tag => String(tag).trim()).filter(Boolean).slice(0, 30);
    }
    if (input.publishTime !== undefined) {
      const date = new Date(input.publishTime);
      if (Number.isNaN(date.getTime())) throw new Error('Publish time must be a valid date');
      output.publishTime = date.toISOString();
    }
    if (input.privacyStatus !== undefined) {
      if (!['private', 'unlisted', 'public'].includes(input.privacyStatus)) throw new Error('Invalid privacy status');
      output.privacyStatus = input.privacyStatus;
    }
    if (input.factChecked !== undefined) output.factChecked = input.factChecked === true;
    if (input.rightsConfirmed !== undefined) output.rightsConfirmed = input.rightsConfirmed === true;
    const experiment = output.packagingExperiment;
    if (input.selectedTitleVariant !== undefined) {
      const selected = Number(input.selectedTitleVariant);
      if (!Number.isInteger(selected) || !experiment?.titleVariants?.[selected]) {
        throw new Error('Selected title variant is invalid');
      }
      output.selectedTitleVariant = selected;
    }
    if (input.selectedThumbnailVariant !== undefined) {
      const selected = Number(input.selectedThumbnailVariant);
      if (!Number.isInteger(selected) || !experiment?.thumbnailVariants?.[selected]) {
        throw new Error('Selected thumbnail variant is invalid');
      }
      output.selectedThumbnailVariant = selected;
    }
    return output;
  }

  buildTitleExperimentVariants(title) {
    const control = String(title || '').trim().slice(0, 100);
    const withoutPunctuation = control.replace(/[.!?]+$/, '');
    return [
      { label: 'Control', title: control },
      { label: 'Step-by-step', title: `${withoutPunctuation}: Step-by-Step`.slice(0, 100) },
      { label: 'Curiosity', title: `${withoutPunctuation}: What Most People Miss`.slice(0, 100) }
    ];
  }

  async preparePackagingExperiment(thumbnail, productionData, seoData, script) {
    const approved = await this.db.listLearningRecommendations({ status: 'approved', limit: 25 });
    const recommendation = approved.find(item => item.proposedChange?.experiment === 'title_thumbnail_variant');
    if (!recommendation) return null;
    try {
      const generated = await this.agents.thumbnailDesigner.generateABVariants(thumbnail.concept);
      return {
        sourceRecommendationId: recommendation.id,
        hypothesis: recommendation.title,
        status: 'draft',
        titleVariants: this.buildTitleExperimentVariants(seoData.title || script.title),
        thumbnailVariants: [
          { label: 'Control', path: productionData.assets?.thumbnail?.path, concept: thumbnail.concept },
          ...generated
        ],
        createdAt: new Date().toISOString()
      };
    } catch (error) {
      this.logger.warn(`Packaging experiment preparation failed without blocking production: ${error.message}`);
      return null;
    }
  }

  validateProfile(input) {
    const textFields = ['channelName', 'goal', 'targetAudience', 'brandVoice', 'defaultStyle', 'callToAction', 'visualStyle', 'timezone'];
    const result = {};
    for (const field of textFields) {
      if (input[field] !== undefined) {
        const value = String(input[field]).trim();
        if (value.length > 500) throw new Error(`${field} is too long`);
        result[field] = value;
      }
    }
    if (input.bannedTopics !== undefined) {
      const topics = Array.isArray(input.bannedTopics) ? input.bannedTopics : String(input.bannedTopics).split(',');
      result.bannedTopics = topics.map(topic => String(topic).trim()).filter(Boolean).slice(0, 50);
    }
    return result;
  }

  decorateContentBundle(bundle) {
    const experiment = bundle.editorData?.packagingExperiment;
    const sceneLabels = new Map((bundle.scenes || []).map(scene => [scene.id, scene.label]));
    const wsId = this.currentWorkspaceId();
    const withWs = url => {
      if (!url || wsId === 'default') return url;
      return `${url}${url.includes('?') ? '&' : '?'}workspace=${encodeURIComponent(wsId)}`;
    };
    return {
      ...bundle,
      workspaceId: wsId,
      scenes: (bundle.scenes || []).map(scene => {
        const decorated = this.scenes ? this.scenes.decorateScene(scene, bundle.id) : scene;
        return decorated?.assetUrl ? { ...decorated, assetUrl: withWs(decorated.assetUrl) } : decorated;
      }),
      shorts: (bundle.shorts || []).map(clip => ({
        ...clip,
        sourceSceneLabels: clip.sourceSceneIds.map(id => sceneLabels.get(id)).filter(Boolean),
        assetUrls: {
          video: clip.outputPath ? withWs(`/api/content/${bundle.id}/shorts/${clip.id}/asset/video`) : null,
          captions: clip.captionsPath ? withWs(`/api/content/${bundle.id}/shorts/${clip.id}/asset/captions`) : null
        }
      })),
      assetUrls: {
        video: bundle.assets?.finalVideo?.path && !bundle.assets?.finalVideo?.simulated ? withWs(`/api/content/${bundle.id}/asset/video`) : null,
        thumbnail: bundle.assets?.thumbnail?.path && !bundle.assets?.thumbnail?.simulated ? withWs(`/api/content/${bundle.id}/asset/thumbnail`) : null,
        experimentThumbnails: (experiment?.thumbnailVariants || []).map((_variant, index) =>
          withWs(`/api/content/${bundle.id}/asset/experiment-thumbnail-${index}`)
        ),
        captions: bundle.assets?.captions?.path ? withWs(`/api/content/${bundle.id}/asset/captions`) : null,
        script: bundle.assets?.script?.originalPath ? withWs(`/api/content/${bundle.id}/asset/script`) : null
      }
    };
  }

  async refreshContentReview(productionId, reviewNotes) {
    const bundle = await this.db.getProductionBundle(productionId);
    if (!bundle) return null;
    const profile = await this.db.getChannelProfile() || {};
    const quality = await this.operator.runQualityChecks({
      ...bundle,
      scheduledPublishTime: bundle.scheduled_publish_time
    }, profile);
    const status = quality.passed ? 'needs_review' : 'needs_attention';
    return this.db.saveContentReview(productionId, {
      status,
      editorData: { ...(bundle.editorData || {}), factChecked: false, rightsConfirmed: false },
      qualityChecks: quality.checks,
      reviewNotes: reviewNotes || (quality.passed ? null : `Blocking checks failed: ${quality.blockingFailures.join(', ')}`),
      reviewedAt: null
    });
  }

  async approveContent(productionId, input) {
    const bundle = await this.db.getProductionBundle(productionId);
    if (!bundle) {
      const error = new Error('Content not found');
      error.status = 404;
      throw error;
    }
    if (bundle.schedule?.status === 'published') {
      const error = new Error('Content is already published');
      error.status = 409;
      throw error;
    }

    const editorData = this.validateEditorData(input, bundle.editorData);
    const packagingExperiment = editorData.packagingExperiment;
    const thumbnailVariant = packagingExperiment?.thumbnailVariants?.[editorData.selectedThumbnailVariant];
    const titleVariant = packagingExperiment?.titleVariants?.[editorData.selectedTitleVariant];
    if (titleVariant && input.title === undefined) editorData.title = titleVariant.title;
    if (!editorData.factChecked || !editorData.rightsConfirmed) {
      const error = new Error('Confirm the factual review and media rights checks before approval');
      error.status = 409;
      throw error;
    }
    const productionData = {
      id: bundle.id,
      status: bundle.status,
      strategy: bundle.strategy,
      script: { ...bundle.script, title: editorData.title || bundle.script.title },
      thumbnail: bundle.thumbnail,
      seo: {
        ...bundle.seo,
        title: editorData.title || bundle.seo.title,
        description: editorData.description || bundle.seo.description,
        tags: editorData.tags || bundle.seo.tags
      },
      assets: thumbnailVariant
        ? { ...bundle.assets, thumbnail: { ...bundle.assets.thumbnail, path: thumbnailVariant.path } }
        : bundle.assets,
      timeline: bundle.timeline,
      scheduledPublishTime: editorData.publishTime || input.publishTime || bundle.scheduled_publish_time,
      priority: bundle.priority,
      estimatedDuration: bundle.estimated_duration,
      privacyStatus: editorData.privacyStatus || process.env.DEFAULT_PRIVACY_STATUS || 'private',
      provenance: bundle.provenance,
      containsSyntheticMedia: bundle.provenance?.containsSyntheticMedia === true,
      scenes: bundle.scenes || []
    };
    const profile = await this.db.getChannelProfile() || {};
    const quality = await this.operator.runQualityChecks(productionData, profile);
    if (!quality.passed) {
      await this.db.saveContentReview(bundle.id, {
        status: 'needs_attention', editorData, qualityChecks: quality.checks,
        reviewNotes: `Blocking checks failed: ${quality.blockingFailures.join(', ')}`
      });
      const error = new Error('Content still has blocking quality failures');
      error.status = 409;
      error.quality = quality;
      throw error;
    }

    let scheduleEntry = bundle.schedule;
    if (!scheduleEntry) {
      scheduleEntry = await this.agents.publishing.scheduleContent(productionData);
    } else if (scheduleEntry.status !== 'published') {
      scheduleEntry.title = productionData.script.title;
      scheduleEntry.publishTime = productionData.scheduledPublishTime;
      scheduleEntry.status = 'scheduled';
      scheduleEntry.metadata = {
        ...scheduleEntry.metadata,
        seo: productionData.seo,
        thumbnail: productionData.assets.thumbnail,
        video: productionData.assets.finalVideo,
        audio: productionData.assets.audio,
        captions: productionData.assets.captions,
        privacyStatus: editorData.privacyStatus || process.env.DEFAULT_PRIVACY_STATUS || 'private',
        containsSyntheticMedia: productionData.containsSyntheticMedia
      };
      await this.db.updateScheduleEntry(scheduleEntry);
      await this.agents.publishing.loadPublishQueue();
    }
    if (!scheduleEntry) {
      const error = new Error('A real MP4 is required before content can be approved for scheduling');
      error.status = 409;
      throw error;
    }

    await this.db.saveContentReview(bundle.id, {
      status: 'approved', editorData, qualityChecks: quality.checks,
      reviewNotes: input.reviewNotes || 'Approved by operator', reviewedAt: new Date().toISOString()
    });
    await this.db.updateProductionStatus(bundle.id, 'scheduled');
    await this.operator.notify({
      type: 'content_approved', level: 'success', title: 'Content approved',
      message: `${productionData.script.title} is scheduled for ${scheduleEntry.publishTime}`,
      data: { productionId, publishTime: scheduleEntry.publishTime }
    });
    return { productionId, reviewStatus: 'approved', qualityScore: quality.score, schedule: scheduleEntry };
  }

  async start() {
    const initialized = await this.initialize();
    
    if (!initialized) {
      console.log(chalk.red('\n❌ Failed to initialize. Please check your configuration.'));
      process.exit(1);
    }
    
    const PORT = process.env.PORT || 3456;
    // Loopback by default: mutating routes are open whenever API_KEY is unset,
    // so the dashboard must not be reachable from the network unless asked.
    const HOST = process.env.HOST || '127.0.0.1';
    this.listenHost = HOST;
    this.app.listen(PORT, HOST, () => {
      console.log(chalk.green(`\n✅ YouTube Automation Agent running on ${HOST}:${PORT}`));
      if (!isLoopbackHost(HOST) && !process.env.API_KEY) {
        console.log(chalk.yellow(`⚠️  HOST=${HOST} exposes the dashboard to your network without API_KEY. Set API_KEY in .env to protect generation, approval, and publishing routes.`));
      }
      console.log(chalk.gray('─'.repeat(50)));
      console.log(chalk.white('📊 Dashboard: ') + chalk.cyan(`http://localhost:${PORT}`));
      console.log(chalk.white('🔧 API Health: ') + chalk.cyan(`http://localhost:${PORT}/health`));
      console.log(chalk.white('📅 Schedule: ') + chalk.cyan(`http://localhost:${PORT}/schedule`));
      console.log(chalk.white('📈 Analytics: ') + chalk.cyan(`http://localhost:${PORT}/analytics`));
      console.log(chalk.gray('─'.repeat(50)));
      if (this.demoMode) {
        console.log(chalk.magenta('\n🧪 Interactive Demo Sandbox active — isolated temp database; YouTube publishing is disabled.'));
      } else if (this.setupRequired) {
        console.log(chalk.yellow('\n⚙️  Open Create video for a local storyboard. Run npm run walkthrough to set up AI production.'));
      } else if (this.localOnlyMode) {
        console.log(chalk.cyan('\n🎬 Local Studio mode active — create real MP4s, Shorts, Export Packs, and Dubs locally without YouTube OAuth.'));
      } else {
        console.log(chalk.yellow('\n🤖 Automation is active. Approved content will be published on schedule.'));
      }
    });
  }
}

// Start the agent
if (require.main === module) {
  const agent = new YouTubeAutomationAgent();
  agent.start().catch(error => {
    console.error(chalk.red('Fatal error:'), error);
    process.exit(1);
  });
}

module.exports = { YouTubeAutomationAgent };
