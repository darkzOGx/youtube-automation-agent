'use strict';

const fs = require('fs').promises;
const path = require('path');
const { Logger } = require('./logger');

const SAFE_WORKSPACE_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const RESERVED_IDS = new Set(['con', 'prn', 'aux', 'nul', 'com1', 'lpt1', 'portfolio', 'select', 'archive']);

function slugifyWorkspaceId(input = '') {
  const cleaned = String(input || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  if (!cleaned || RESERVED_IDS.has(cleaned)) {
    return `ch-${Date.now().toString(36)}`;
  }
  return cleaned;
}

function assertSafeWorkspaceId(workspaceId) {
  const id = String(workspaceId || '').trim();
  if (!SAFE_WORKSPACE_ID.test(id) || RESERVED_IDS.has(id) || id.includes('..')) {
    const error = new Error('Workspace ID must be 1-48 lowercase alphanumeric, hyphen, or underscore characters');
    error.status = 400;
    error.code = 'INVALID_WORKSPACE_ID';
    throw error;
  }
  return id;
}

async function writePrivateJson(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  await fs.writeFile(tempPath, JSON.stringify(value, null, 2), { mode: 0o600 });
  await fs.chmod(tempPath, 0o600).catch(() => {});
  await fs.rename(tempPath, filePath);
}

class ChannelWorkspaceManager {
  constructor(options = {}) {
    this.projectRoot = options.projectRoot || path.resolve(__dirname, '..');
    this.dataRoot = options.dataRoot || path.join(this.projectRoot, 'data');
    this.configRoot = options.configRoot || path.join(this.projectRoot, 'config');
    this.registryPath = options.registryPath || path.join(this.dataRoot, 'workspaces', 'registry.json');
    this.buildRuntime = options.buildRuntime;
    this.logger = options.logger || new Logger('WorkspaceManager');
    this.registry = {
      version: 1,
      activeWorkspaceId: 'default',
      workspaces: []
    };
    this.contexts = new Map();
  }

  resolvePaths(entry) {
    if (entry.isDefault || entry.id === 'default') {
      return {
        dataDir: entry.customDataDir || this.dataRoot,
        dbPath: entry.customDbPath || path.join(this.dataRoot, 'youtube_automation.db'),
        credentialsPath: entry.customCredentialsPath || path.join(this.configRoot, 'credentials.json'),
        tokensPath: entry.customTokensPath || path.join(this.configRoot, 'tokens.json')
      };
    }
    const safeId = assertSafeWorkspaceId(entry.id);
    const dataDir = path.join(this.dataRoot, 'workspaces', safeId);
    const configDir = path.join(this.configRoot, 'workspaces', safeId);
    return {
      dataDir,
      dbPath: path.join(dataDir, 'youtube_automation.db'),
      credentialsPath: path.join(configDir, 'credentials.json'),
      tokensPath: path.join(configDir, 'tokens.json')
    };
  }

  async loadRegistry() {
    try {
      const raw = await fs.readFile(this.registryPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.workspaces)) {
        this.registry = {
          version: 1,
          activeWorkspaceId: parsed.activeWorkspaceId || 'default',
          workspaces: parsed.workspaces
        };
      }
    } catch (_error) {
      this.registry = {
        version: 1,
        activeWorkspaceId: 'default',
        workspaces: []
      };
    }

    if (!this.registry.workspaces.some(item => item.id === 'default')) {
      this.registry.workspaces.unshift({
        id: 'default',
        name: process.env.CHANNEL_NAME || 'Primary Channel',
        isDefault: true,
        isolatedCredentials: false,
        archived: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });
    }
    const active = this.registry.workspaces.find(w => w.id === this.registry.activeWorkspaceId && !w.archived);
    if (!active) {
      this.registry.activeWorkspaceId = 'default';
    }
    await this.saveRegistry();
  }

  async saveRegistry() {
    await writePrivateJson(this.registryPath, this.registry);
  }

  listWorkspaces({ includeArchived = false } = {}) {
    return this.registry.workspaces
      .filter(item => includeArchived || !item.archived)
      .map(item => ({
        ...item,
        active: item.id === this.registry.activeWorkspaceId
      }));
  }

  getActiveWorkspaceId() {
    return this.registry.activeWorkspaceId || 'default';
  }

  getContext(workspaceId) {
    if (!workspaceId) return this.contexts.get(this.getActiveWorkspaceId()) || this.contexts.get('default') || null;
    return this.contexts.get(String(workspaceId)) || null;
  }

  getActiveContext() {
    return this.getContext(this.getActiveWorkspaceId());
  }

  requireContext(workspaceId) {
    const id = workspaceId ? String(workspaceId).trim() : this.getActiveWorkspaceId();
    const entry = this.registry.workspaces.find(item => item.id === id && !item.archived);
    const ctx = entry ? this.contexts.get(id) : null;
    if (!entry || !ctx) {
      const error = new Error(`Channel workspace "${id}" was not found or is archived`);
      error.status = 404;
      error.code = 'WORKSPACE_NOT_FOUND';
      throw error;
    }
    return ctx;
  }

  async initialize(defaultOverridePaths = null) {
    await this.loadRegistry();
    if (defaultOverridePaths) {
      const def = this.registry.workspaces.find(w => w.id === 'default');
      if (def) {
        Object.assign(def, defaultOverridePaths);
      }
    }

    for (const entry of this.registry.workspaces) {
      if (entry.archived) continue;
      await this.ensureRuntime(entry.id);
    }

    // Sync default workspace display name from existing single-channel profile if present
    const defaultCtx = this.contexts.get('default');
    const defaultEntry = this.registry.workspaces.find(w => w.id === 'default');
    if (defaultCtx?.db && defaultEntry) {
      const profile = await defaultCtx.db.getChannelProfile().catch(() => null);
      if (profile?.channel_name && (!defaultEntry.userRenamed || defaultEntry.name === 'Primary Channel')) {
        defaultEntry.name = profile.channel_name;
        await this.saveRegistry();
      }
    }
    return this.listWorkspaces();
  }

  async ensureRuntime(workspaceId) {
    const entry = this.registry.workspaces.find(item => item.id === workspaceId && !item.archived);
    if (!entry) {
      const error = new Error(`Workspace "${workspaceId}" not found`);
      error.status = 404;
      throw error;
    }
    if (this.contexts.has(entry.id)) {
      return this.contexts.get(entry.id);
    }
    if (typeof this.buildRuntime !== 'function') {
      throw new Error('ChannelWorkspaceManager requires a buildRuntime factory');
    }

    const paths = this.resolvePaths(entry);
    await fs.mkdir(paths.dataDir, { recursive: true });
    const ctx = await this.buildRuntime(entry, paths);
    this.contexts.set(entry.id, ctx);
    return ctx;
  }

  async createWorkspace(input = {}) {
    const name = String(input.name || input.channelName || '').trim();
    if (!name || name.length > 80) {
      const error = new Error('Channel workspace name is required (1-80 characters)');
      error.status = 400;
      throw error;
    }

    let candidateId = input.id || input.slug ? assertSafeWorkspaceId(String(input.id || input.slug).toLowerCase()) : slugifyWorkspaceId(name);
    if (candidateId === 'default') candidateId = `ch-${candidateId}-${Date.now().toString(36).slice(-4)}`;
    let suffix = 2;
    const baseId = candidateId;
    while (this.registry.workspaces.some(item => item.id === candidateId)) {
      if (input.id || input.slug) {
        const error = new Error(`Workspace ID "${candidateId}" already exists`);
        error.status = 409;
        throw error;
      }
      candidateId = `${baseId.slice(0, 42)}-${suffix++}`;
    }

    const now = new Date().toISOString();
    const isolatedCredentials = input.isolatedCredentials === true;
    const entry = {
      id: candidateId,
      name,
      isDefault: false,
      userRenamed: true,
      isolatedCredentials,
      archived: false,
      createdAt: now,
      updatedAt: now
    };

    const paths = this.resolvePaths(entry);
    await fs.mkdir(paths.dataDir, { recursive: true });
    // Create empty owner-only credential store so another channel's OAuth tokens can never be read
    await writePrivateJson(paths.credentialsPath, input.credentials && typeof input.credentials === 'object' ? input.credentials : {});
    await writePrivateJson(paths.tokensPath, {});

    this.registry.workspaces.push(entry);
    await this.saveRegistry();

    const ctx = await this.ensureRuntime(entry.id);

    // Seed independent channel profile and fail-closed gates
    await ctx.db.saveChannelProfile({
      channelName: name,
      goal: String(input.goal || '').trim(),
      targetAudience: String(input.targetAudience || '').trim(),
      brandVoice: String(input.brandVoice || 'Clear, credible, engaging').trim(),
      defaultStyle: String(input.defaultStyle || 'explainer').trim(),
      timezone: String(input.timezone || 'America/Chicago').trim(),
      callToAction: String(input.callToAction || '').trim(),
      visualStyle: String(input.visualStyle || '').trim(),
      bannedTopics: Array.isArray(input.bannedTopics)
        ? input.bannedTopics.map(t => String(t).trim()).filter(Boolean)
        : String(input.bannedTopics || '').split(',').map(t => t.trim()).filter(Boolean)
    });

    const approvalRequired = input.approvalRequired !== false;
    await ctx.db.setSetting('approval_required', String(approvalRequired));
    // New channels start with scheduled automation paused until explicitly resumed by the operator
    const startPaused = input.automationPaused !== false;
    await ctx.db.setSetting('automation_paused', String(startPaused));
    await ctx.db.setSetting('audio_loudnorm', 'true');
    if (startPaused && ctx.scheduler?.pauseAutomation) {
      await ctx.scheduler.pauseAutomation();
    }

    if (input.objective && input.audience) {
      const pillars = Array.isArray(input.contentPillars) && input.contentPillars.length
        ? input.contentPillars
        : ['Core tutorials'];
      await ctx.db.saveChannelStrategy({
        objective: String(input.objective).trim().slice(0, 1000),
        audience: String(input.audience).trim().slice(0, 500),
        valueProposition: String(input.valueProposition || '').trim().slice(0, 1000),
        contentPillars: pillars.map(p => String(p).trim()).filter(Boolean).slice(0, 8),
        cadencePerWeek: Math.min(7, Math.max(1, Number(input.cadencePerWeek || 1))),
        videosPerRun: Math.min(5, Math.max(1, Number(input.videosPerRun || 1))),
        defaultFormat: input.defaultStyle || 'explainer',
        defaultLength: 'medium',
        primaryKpi: input.primaryKpi || 'views',
        targetValue: input.targetValue ? Number(input.targetValue) : null,
        targetWindowDays: 28,
        monthlyBudget: input.monthlyBudget !== undefined && input.monthlyBudget !== '' ? Number(input.monthlyBudget) : null,
        outcomeCurrency: String(input.outcomeCurrency || 'USD').toUpperCase().slice(0, 3),
        constraints: String(input.constraints || '').trim().slice(0, 2000),
        status: 'draft'
      });
    }

    if (input.activate === true) {
      await this.setActiveWorkspace(entry.id);
    }

    return this.summarizeWorkspace(entry, ctx);
  }

  async setActiveWorkspace(workspaceId) {
    const ctx = this.requireContext(workspaceId);
    this.registry.activeWorkspaceId = ctx.id;
    await this.saveRegistry();
    return this.summarizeWorkspace(ctx.meta, ctx);
  }

  async updateWorkspace(workspaceId, patch = {}) {
    const ctx = this.requireContext(workspaceId);
    const entry = this.registry.workspaces.find(item => item.id === ctx.id);
    if (patch.name !== undefined) {
      const name = String(patch.name).trim();
      if (!name || name.length > 80) {
        const error = new Error('Workspace name must be between 1 and 80 characters');
        error.status = 400;
        throw error;
      }
      entry.name = name;
      entry.userRenamed = true;
      const profile = (await ctx.db.getChannelProfile()) || {};
      await ctx.db.saveChannelProfile({
        channelName: name,
        goal: profile.goal || '',
        targetAudience: profile.target_audience || '',
        brandVoice: profile.brand_voice || '',
        defaultStyle: profile.default_style || 'explainer',
        timezone: profile.timezone || 'America/Chicago',
        callToAction: profile.call_to_action || '',
        visualStyle: profile.visual_style || '',
        bannedTopics: profile.bannedTopics || []
      });
    }
    if (patch.isolatedCredentials !== undefined && !entry.isDefault) {
      const nextIsolated = Boolean(patch.isolatedCredentials);
      if (nextIsolated !== Boolean(entry.isolatedCredentials)) {
        entry.isolatedCredentials = nextIsolated;
        await this.reloadWorkspaceRuntime(entry.id);
      }
    }
    entry.updatedAt = new Date().toISOString();
    await this.saveRegistry();
    const latestCtx = this.requireContext(entry.id);
    return this.summarizeWorkspace(entry, latestCtx);
  }

  async saveWorkspaceCredentials(workspaceId, credentialsPatch = {}) {
    const ctx = this.requireContext(workspaceId);
    const entry = this.registry.workspaces.find(item => item.id === ctx.id);
    const paths = this.resolvePaths(entry);
    let existing = {};
    try {
      existing = JSON.parse(await fs.readFile(paths.credentialsPath, 'utf8'));
    } catch (_error) {
      existing = {};
    }
    const allowedTopKeys = ['aiProvider', 'openai', 'gemini', 'elevenLabs', 'localTts', 'edgeTts', 'piper', 'pexels', 'pixabay', 'youtube', 'replicate'];
    const merged = { ...existing };
    for (const key of allowedTopKeys) {
      if (credentialsPatch[key] !== undefined) {
        if (credentialsPatch[key] === null) delete merged[key];
        else merged[key] = credentialsPatch[key];
      }
    }
    await writePrivateJson(paths.credentialsPath, merged);
    await this.reloadWorkspaceRuntime(entry.id);
    const reloaded = this.requireContext(entry.id);
    return reloaded.credentials.getSafeCredentialSummary();
  }

  async reloadWorkspaceRuntime(workspaceId) {
    const existing = this.contexts.get(workspaceId);
    if (existing) {
      if (existing.activeJobs?.size > 0) {
        const error = new Error('Cannot reload channel credentials while a generation job is running in this workspace');
        error.status = 409;
        throw error;
      }
      if (existing.scheduler?.stopAutomation) {
        await existing.scheduler.stopAutomation().catch(() => {});
      } else if (existing.scheduler?.pauseAutomation) {
        await existing.scheduler.pauseAutomation().catch(() => {});
      }
      if (existing.db?.close) {
        await existing.db.close().catch(() => {});
      }
      this.contexts.delete(workspaceId);
    }
    return this.ensureRuntime(workspaceId);
  }

  async setChannelAutomation(workspaceId, action) {
    const ctx = this.requireContext(workspaceId);
    if (!['pause', 'resume'].includes(action)) {
      const error = new Error('Automation action must be pause or resume');
      error.status = 400;
      throw error;
    }
    if (action === 'resume' && (ctx.setupRequired || !ctx.scheduler)) {
      const error = new Error('Finish channel setup before resuming automation for this workspace');
      error.status = 409;
      throw error;
    }
    if (action === 'pause') {
      if (ctx.scheduler?.pauseAutomation) await ctx.scheduler.pauseAutomation();
      await ctx.db.setSetting('automation_paused', 'true');
    } else {
      await ctx.readiness?.assertReady('Resuming channel automation');
      await ctx.scheduler.resumeAutomation();
      await ctx.db.setSetting('automation_paused', 'false');
    }
    return this.summarizeWorkspace(ctx.meta, ctx);
  }

  async archiveWorkspace(workspaceId) {
    const id = String(workspaceId || '').trim();
    if (id === 'default') {
      const error = new Error('The default channel workspace cannot be archived');
      error.status = 409;
      throw error;
    }
    const ctx = this.requireContext(id);
    if (ctx.activeJobs?.size > 0) {
      const error = new Error('Wait for active generation jobs to finish before archiving this workspace');
      error.status = 409;
      throw error;
    }
    if (ctx.scheduler?.stopAutomation) {
      await ctx.scheduler.stopAutomation().catch(() => {});
    } else if (ctx.scheduler?.pauseAutomation) {
      await ctx.scheduler.pauseAutomation().catch(() => {});
    }
    if (ctx.db?.close) {
      await ctx.db.close().catch(() => {});
    }
    this.contexts.delete(id);
    const entry = this.registry.workspaces.find(item => item.id === id);
    entry.archived = true;
    entry.archivedAt = new Date().toISOString();
    if (this.registry.activeWorkspaceId === id) {
      this.registry.activeWorkspaceId = 'default';
    }
    await this.saveRegistry();
    return { archived: true, id, activeWorkspaceId: this.registry.activeWorkspaceId };
  }

  async summarizeWorkspace(entry, ctx) {
    const [stats, pipeline, schedule, profile, settings, strategy, readiness, recommendations] = await Promise.all([
      ctx.db.getStats().catch(() => ({ published: 0 })),
      ctx.db.getPipelineOverview(50).catch(() => []),
      ctx.db.getUpcomingSchedule(30).catch(() => []),
      ctx.db.getChannelProfile().catch(() => null),
      ctx.db.getAllSettings().catch(() => ({})),
      ctx.db.getChannelStrategy().catch(() => null),
      ctx.readiness ? ctx.readiness.getSummary().catch(() => ({ status: 'unverified', blockingFailures: [] })) : Promise.resolve({ status: 'unverified', blockingFailures: [] }),
      ctx.db.listLearningRecommendations({ limit: 50 }).catch(() => [])
    ]);

    const analytics = ctx.agents?.analytics?.getRecentAnalytics
      ? await ctx.agents.analytics.getRecentAnalytics(30).catch(() => ({ totalVideos: 0, averagePerformanceScore: 0 }))
      : { totalVideos: 0, averagePerformanceScore: 0 };

    const needsReview = pipeline.filter(item => ['needs_review', 'needs_attention'].includes(item.review_status)).length;
    const scheduled = schedule.filter(item => item.status === 'scheduled').length;
    const automationPaused = ctx.scheduler ? !ctx.scheduler.isEnabled : settings.automation_paused === 'true' || true;
    const approvedLearnings = recommendations.filter(item => item.status === 'approved').length;
    const pendingLearnings = recommendations.filter(item => item.status === 'pending').length;
    const credSummary = ctx.credentials?.getSafeCredentialSummary
      ? ctx.credentials.getSafeCredentialSummary()
      : { youtubeAuthenticated: false, dedicatedAIProvider: false, effectiveAIProvider: false, allowEnvFallback: !entry.isolatedCredentials };

    return {
      id: entry.id,
      name: profile?.channel_name || entry.name,
      isDefault: Boolean(entry.isDefault),
      active: entry.id === this.registry.activeWorkspaceId,
      isolatedCredentials: Boolean(entry.isolatedCredentials),
      setupRequired: Boolean(ctx.setupRequired),
      localOnlyMode: Boolean(ctx.localOnlyMode),
      createdAt: entry.createdAt,
      credentials: credSummary,
      gates: {
        approvalRequired: settings.approval_required !== 'false',
        readinessStatus: readiness.status || 'unverified',
        readinessBlockingFailures: readiness.blockingFailures || [],
        automationPaused,
        monthlyBudget: strategy?.monthly_budget ?? null,
        outcomeCurrency: strategy?.outcome_currency || 'USD'
      },
      metrics: {
        published: Number(stats?.published || 0),
        scheduled,
        needsReview,
        activeJobs: ctx.activeJobs ? ctx.activeJobs.size : 0,
        averagePerformanceScore: Number(analytics.averagePerformanceScore || 0),
        primaryKpi: strategy?.primary_kpi || null,
        targetValue: strategy?.target_value ?? null,
        objective: strategy?.objective || profile?.goal || '',
        approvedLearnings,
        pendingLearnings
      }
    };
  }

  async getPortfolioOverview() {
    const visible = this.registry.workspaces.filter(item => !item.archived);
    const channels = [];
    for (const entry of visible) {
      const ctx = await this.ensureRuntime(entry.id);
      channels.push(await this.summarizeWorkspace(entry, ctx));
    }

    const totals = {
      channels: channels.length,
      totalPublished: channels.reduce((sum, ch) => sum + ch.metrics.published, 0),
      totalScheduled: channels.reduce((sum, ch) => sum + ch.metrics.scheduled, 0),
      totalNeedsReview: channels.reduce((sum, ch) => sum + ch.metrics.needsReview, 0),
      activeJobs: channels.reduce((sum, ch) => sum + ch.metrics.activeJobs, 0),
      channelsReady: channels.filter(ch => ch.gates.readinessStatus === 'ready' || ch.gates.readinessStatus === 'passed').length,
      channelsPaused: channels.filter(ch => ch.gates.automationPaused).length
    };

    return {
      activeWorkspaceId: this.getActiveWorkspaceId(),
      isolationPolicy: 'Each channel workspace uses an isolated SQLite database, private credential/OAuth store, independent readiness/approval/budget gates, and non-shared learning evidence.',
      totals,
      channels
    };
  }

  async closeAll() {
    for (const ctx of this.contexts.values()) {
      if (ctx.scheduler?.stopAutomation) {
        await ctx.scheduler.stopAutomation().catch(() => {});
      } else if (ctx.scheduler?.pauseAutomation) {
        await ctx.scheduler.pauseAutomation().catch(() => {});
      }
      if (ctx.db?.close) {
        await ctx.db.close().catch(() => {});
      }
    }
    this.contexts.clear();
  }
}

module.exports = {
  ChannelWorkspaceManager,
  slugifyWorkspaceId,
  assertSafeWorkspaceId
};
