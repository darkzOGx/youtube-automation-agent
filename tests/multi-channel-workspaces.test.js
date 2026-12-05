'use strict';

const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const { Database } = require('../database/db');
const { YouTubeAutomationAgent } = require('../index');
const { assertSafeWorkspaceId } = require('../utils/channel-workspace-manager');

async function testMultiChannelMigrationAndIsolation() {
  // 1. Validate strict workspace slug/ID guards against path traversal & reserved names
  for (const unsafe of ['../evil', 'a/b', 'a\\b', 'con', 'portfolio', 'UPPERCASE', '']) {
    let rejected = false;
    try {
      assertSafeWorkspaceId(unsafe);
    } catch (_error) {
      rejected = true;
    }
    if (!rejected) {
      throw new Error(`Workspace ID guard failed to reject unsafe identifier "${unsafe}"`);
    }
  }

  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yaa-multichannel-'));
  const dataRoot = path.join(rootDir, 'data');
  const configRoot = path.join(rootDir, 'config');
  await fs.mkdir(dataRoot, { recursive: true });
  await fs.mkdir(configRoot, { recursive: true });

  // 2. Pre-seed legacy single-channel data BEFORE initializing Multi-Channel Command Center
  const legacyDbPath = path.join(dataRoot, 'youtube_automation.db');
  const legacyDb = new Database({ dbPath: legacyDbPath });
  await legacyDb.initialize();
  await legacyDb.saveChannelProfile({
    channelName: 'Legacy Engineering Channel',
    goal: 'Deep systems breakdowns',
    targetAudience: 'Systems engineers',
    brandVoice: 'Rigorous',
    defaultStyle: 'explainer',
    timezone: 'America/Chicago',
    bannedTopics: ['rumors']
  });
  await legacyDb.createContentIdea({
    topic: 'How SQLite WAL mode actually works',
    angle: 'Page cache internals',
    rationale: 'Evergreen systems demand',
    style: 'explainer'
  });
  const legacyJob = await legacyDb.createGenerationJob({
    topic: 'Zero-copy networking',
    style: 'tutorial',
    length: 'medium',
    source: 'manual'
  });
  await legacyDb.updateGenerationJob(legacyJob.id, { status: 'running', stage: 'script', progress: 30 });
  await legacyDb.saveGenerationCheckpoint(legacyJob.id, 'strategy', {
    status: 'completed',
    artifact: { topic: 'Zero-copy networking', angle: 'Kernel bypass' }
  });
  const savedRec = await legacyDb.saveLearningRecommendation({
    fingerprint: 'legacy-hook-pace',
    category: 'pacing',
    title: 'Land technical thesis within 10 seconds',
    rationale: '7-day retention held 82%',
    evidence: { videos: 4 },
    proposedChange: { hookSeconds: 10 },
    confidence: 'high'
  });
  await legacyDb.reviewLearningRecommendation(savedRec.id, 'approved');
  await legacyDb.close();

  await fs.writeFile(
    path.join(configRoot, 'credentials.json'),
    JSON.stringify({
      aiProvider: { provider: 'ollama', apiKey: 'ollama', model: 'llama3.3', baseURL: 'http://127.0.0.1:11434/v1' },
      youtube: { client_id: 'legacy-yt-client', client_secret: 'legacy-yt-secret', redirect_uris: ['http://localhost:8080/oauth2callback'] }
    }, null, 2),
    { mode: 0o600 }
  );
  await fs.writeFile(
    path.join(configRoot, 'tokens.json'),
    JSON.stringify({ youtube: { access_token: 'legacy-token-only-for-default' } }, null, 2),
    { mode: 0o600 }
  );

  // 3. Boot full agent and verify lossless default workspace adoption
  const agent = new YouTubeAutomationAgent({ dataRoot, configRoot });
  const ok = await agent.initialize();
  if (!ok) throw new Error('Multi-channel agent failed to initialize over legacy single-channel data');

  const server = await new Promise(resolve => {
    const s = agent.app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const base = `http://127.0.0.1:${server.address().port}`;

    // Default workspace preserved profile, ideas, interrupted resumable job, checkpoints, and approved learnings
    const defaultDash = await fetch(`${base}/api/dashboard`).then(r => r.json());
    if (defaultDash.workspaceId !== 'default' || defaultDash.profile?.channel_name !== 'Legacy Engineering Channel') {
      throw new Error('Legacy single-channel profile was not adopted into default workspace');
    }
    if (defaultDash.ideas?.length !== 1 || defaultDash.ideas[0].topic !== 'How SQLite WAL mode actually works') {
      throw new Error('Legacy single-channel ideas were lost during workspace initialization');
    }
    const migratedJob = defaultDash.jobs?.find(j => j.id === legacyJob.id);
    if (!migratedJob || migratedJob.status !== 'interrupted' || migratedJob.stage !== 'script') {
      throw new Error('Interrupted generation job state was not preserved for resumable recovery');
    }
    const checkpoints = await agent.db.listGenerationCheckpoints(legacyJob.id);
    if (checkpoints.length !== 1 || checkpoints[0].stage !== 'strategy') {
      throw new Error('Generation checkpoints were lost during workspace adoption');
    }

    // 4. Unknown workspace header MUST fail closed with 404 (never mutate default!)
    const badWsMutation = await fetch(`${base}/api/ideas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-workspace-id': 'typo-channel' },
      body: JSON.stringify({ topic: 'Should never land in default' })
    });
    if (badWsMutation.status !== 404) {
      throw new Error(`Expected 404 for unknown x-workspace-id, got ${badWsMutation.status}`);
    }

    // 5. Create two isolated secondary channel workspaces
    const financeRes = await fetch(`${base}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Finance Brief Daily',
        slug: 'finance-brief',
        goal: 'Clear macro explainers without hype',
        targetAudience: 'Retail investors',
        defaultStyle: 'list',
        objective: 'Reach 50k monthly watch hours',
        audience: 'Long-term investors',
        contentPillars: ['Index funds', 'Interest rates'],
        primaryKpi: 'watch_hours',
        targetValue: 50000,
        monthlyBudget: 300,
        outcomeCurrency: 'USD',
        isolatedCredentials: true
      })
    }).then(r => r.json());

    if (!financeRes.success || financeRes.result.id !== 'finance-brief' || !financeRes.result.isolatedCredentials) {
      throw new Error('Failed to create strict-isolated finance-brief workspace');
    }
    // Strict key isolation + no dedicated credentials yet => setupRequired must be true and YouTube OAuth must NOT leak from default!
    if (!financeRes.result.setupRequired || financeRes.result.credentials.youtubeAuthenticated) {
      throw new Error('Credentials or YouTube OAuth leaked from default workspace into strict-isolated workspace!');
    }

    // Fail-closed automation gate: unconfigured workspace must refuse resume with 409
    const prematureResume = await fetch(`${base}/api/workspaces/finance-brief/automation/resume`, { method: 'POST' });
    if (prematureResume.status !== 409) {
      throw new Error(`Unconfigured workspace must fail-closed on automation resume with 409, got ${prematureResume.status}`);
    }

    // Provision dedicated local credentials ONLY to finance-brief and verify raw secrets are never returned
    const credSave = await fetch(`${base}/api/workspaces/finance-brief/credentials`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        aiProvider: { provider: 'ollama', apiKey: 'finance-secret-token', model: 'qwen2.5:14b', baseURL: 'http://127.0.0.1:11434/v1' }
      })
    }).then(r => r.json());
    if (!credSave.success || JSON.stringify(credSave).includes('finance-secret-token') || !credSave.result.dedicatedAIProvider) {
      throw new Error('Workspace credential update either failed or leaked raw secret in response');
    }

    // Mutate ideas, settings, and profile inside finance-brief using x-workspace-id while active workspace is still default
    await fetch(`${base}/api/workspaces/default/select`, { method: 'POST' });
    await fetch(`${base}/api/ideas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-workspace-id': 'finance-brief' },
      body: JSON.stringify({ topic: 'Yield curve inversions explained', style: 'explainer' })
    });
    await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-workspace-id': 'finance-brief' },
      body: JSON.stringify({ approval_required: true, default_caption_style: 'karaoke-bold', pronunciation_lexicon: 'FOMC = F O M C' })
    });

    // Verify strict data & learning isolation between default and finance-brief
    const [dashDefaultAfter, dashFinanceAfter, portfolioRes] = await Promise.all([
      fetch(`${base}/api/dashboard`, { headers: { 'x-workspace-id': 'default' } }).then(r => r.json()),
      fetch(`${base}/api/dashboard`, { headers: { 'x-workspace-id': 'finance-brief' } }).then(r => r.json()),
      fetch(`${base}/api/workspaces/portfolio`).then(r => r.json())
    ]);

    if (dashDefaultAfter.ideas.some(i => i.topic.includes('Yield curve'))) {
      throw new Error('Finance workspace idea leaked into default workspace!');
    }
    if (dashFinanceAfter.ideas.length !== 1 || dashFinanceAfter.ideas[0].topic !== 'Yield curve inversions explained') {
      throw new Error('Finance workspace did not persist its own isolated idea backlog');
    }
    if (dashDefaultAfter.settings.default_caption_style === 'karaoke-bold' || dashFinanceAfter.settings.pronunciation_lexicon !== 'FOMC = F O M C') {
      throw new Error('Settings leaked or failed to isolate across channel workspaces');
    }
    // Approved learnings from default must NOT appear in finance-brief
    if ((dashFinanceAfter.learning?.approvedCount || 0) !== 0) {
      throw new Error('Approved channel learnings leaked from default into finance-brief!');
    }

    const channels = portfolioRes.result?.channels || [];
    const defaultSummary = channels.find(c => c.id === 'default');
    const financeSummary = channels.find(c => c.id === 'finance-brief');
    if (channels.length !== 2 || defaultSummary.metrics.approvedLearnings !== 1 || financeSummary.gates.monthlyBudget !== 300) {
      throw new Error('Portfolio overview did not report accurate cross-channel comparison metrics');
    }

    // Archive secondary workspace safely (default cannot be archived)
    const archiveDefault = await fetch(`${base}/api/workspaces/default/archive`, { method: 'POST' });
    if (archiveDefault.status !== 409) {
      throw new Error('Default workspace must refuse archiving with 409');
    }
    const archiveFinance = await fetch(`${base}/api/workspaces/finance-brief/archive`, { method: 'POST' }).then(r => r.json());
    if (!archiveFinance.success || !archiveFinance.result.archived) {
      throw new Error('Failed to archive secondary workspace');
    }
    // Archived DB file remains safely preserved on disk
    const preservedStat = await fs.stat(path.join(dataRoot, 'workspaces', 'finance-brief', 'youtube_automation.db'));
    if (!preservedStat.isFile() || preservedStat.size === 0) {
      throw new Error('Archiving a workspace must preserve its SQLite database on disk');
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    await agent.shutdown();
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  }
}

function getMultiChannelSuites() {
  return [
    { name: 'Multi-Channel Command Center (Migration & Isolation)', test: testMultiChannelMigrationAndIsolation }
  ];
}

module.exports = { getMultiChannelSuites };
