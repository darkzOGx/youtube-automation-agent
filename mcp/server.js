#!/usr/bin/env node
'use strict';

if (require.main === module) require('dotenv').config();
const { version } = require('../package.json');
const { Database } = require('../database/db');
const { listRecipes, applyRecipeToGeneration } = require('../utils/channel-recipes');
const { SourceIngestService } = require('../utils/source-ingest-service');
const { ExportPackService } = require('../utils/export-pack-service');
const { RunReceiptService } = require('../utils/run-receipt-service');
const { OpportunityRadarService } = require('../utils/opportunity-radar-service');
const { ShortsRepurposingService } = require('../utils/shorts-repurposing-service');
const { ChannelGrowthService, stepIds } = require('../utils/channel-growth-service');

const PROTOCOL_VERSION = '2024-11-05';

// Keep saved scripts, provider payloads, absolute paths and checkpoints out of status responses.
function scheduleSummary({ id, productionId, title, publishTime, status, youtubeUrl }) {
  return { id, productionId, title, publishTime, status, youtubeUrl };
}

const MCP_TOOLS = [
  {
    name: 'get_pipeline_status',
    description: 'Inspect productions awaiting review, scheduled uploads, recent generation jobs, and production readiness.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum productions to return (default 10)' }
      }
    }
  },
  {
    name: 'list_channel_recipes',
    description: 'List built-in viral channel recipes (faceless documentary, AI digest, Shorts storytime, GitHub explainer, trivia quiz).',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'ingest_source_url',
    description: 'Fetch and structure a GitHub repo, blog post, or article into a video topic brief and verified Evidence Desk source.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public http/https URL (GitHub repository, release notes, or article)' }
      },
      required: ['url']
    }
  },
  {
    name: 'create_content_idea',
    description: 'Add a researched topic or ingested brief into the editorial idea backlog for human review.',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'Video topic (<= 200 chars)' },
        angle: { type: 'string', description: 'Distinctive editorial angle' },
        rationale: { type: 'string', description: 'Why viewers will watch this now' },
        style: { type: 'string', enum: ['explainer', 'tutorial', 'list', 'review', 'story'] }
      },
      required: ['topic']
    }
  },
  {
    name: 'propose_shorts',
    description: 'Propose 1-5 vertical 9:16 Short drafts with kinetic captions from an existing production without spending AI credits.',
    inputSchema: {
      type: 'object',
      properties: {
        productionId: { type: 'string', description: 'Existing production ID' },
        count: { type: 'number', description: 'Number of Short drafts (1-5, default 3)' },
        captionStyle: { type: 'string', enum: ['kinetic-pop', 'karaoke-bold', 'clean-bottom', 'classic-srt', 'none'] }
      },
      required: ['productionId']
    }
  },
  {
    name: 'build_export_pack',
    description: 'Build a multi-platform export pack (YouTube Shorts, TikTok, Instagram Reels, X Thread, LinkedIn) for a production.',
    inputSchema: {
      type: 'object',
      properties: {
        productionId: { type: 'string', description: 'Production ID' }
      },
      required: ['productionId']
    }
  },
  {
    name: 'get_run_receipt',
    description: 'Generate a truthful Run Receipt card (duration, Shorts count, models, cost, provenance verification, SVG + Markdown) for a production.',
    inputSchema: {
      type: 'object',
      properties: {
        productionId: { type: 'string', description: 'Production ID' }
      },
      required: ['productionId']
    }
  },
  {
    name: 'list_opportunities',
    description: 'List scored Content Opportunity Radar items (including competitor viral outliers and audience requests).',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'Filter by status (discovered, approved, dismissed, all)' },
        limit: { type: 'number', description: 'Maximum items to return' }
      }
    }
  },
  {
    name: 'check_retention',
    description: 'Read stored scene-aware audience retention snapshots.',
    inputSchema: {
      type: 'object',
      properties: {
        videoId: { type: 'string', description: 'Optional YouTube video ID filter' },
        limit: { type: 'number', description: 'Maximum snapshots to return' }
      }
    }
  },
  {
    name: 'generate_strategy',
    description: 'Generate a structured strategy brief from a topic or channel recipe (never auto-publishes).',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'Optional video topic' },
        recipeId: { type: 'string', description: 'Optional built-in recipe ID' },
        targetAudience: { type: 'string', description: 'Target audience description' }
      }
    }
  },
  {
    name: 'grow_channel',
    description: 'Growth playbook for the whole channel loop (niche, branding, 90-day plan, script, titles, SEO, Shorts, analytics), with the channel\u2019s own profile, retention, opportunities and idea backlog. Returns instructions; the client writes the answers. Never publishes.',
    inputSchema: {
      type: 'object',
      properties: {
        step: { type: 'string', enum: stepIds(), description: 'Optional: return only this step\u2019s instructions' }
      }
    }
  },
  {
    name: 'get_content_calendar',
    description: 'Get upcoming scheduled releases and queued editorial ideas.',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: 'Number of days ahead (default 14)' }
      }
    }
  }
];

const MCP_RESOURCES = [
  {
    uri: 'yaa://pipeline/overview',
    name: 'Pipeline Overview',
    description: 'Current productions, schedules, jobs, and readiness snapshot',
    mimeType: 'application/json'
  },
  {
    uri: 'yaa://recipes',
    name: 'Viral Channel Recipes',
    description: 'Built-in niche templates for Autonomous Operator and quick video creation',
    mimeType: 'application/json'
  },
  {
    uri: 'yaa://opportunities',
    name: 'Content Opportunity Radar',
    description: 'Scored viral outlier and audience-demand opportunities',
    mimeType: 'application/json'
  }
];

class YouTubeAutomationMCPServer {
  constructor(options = {}) {
    this.db = options.db || null;
    this.credentials = options.credentials || null;
    this.ingestService = options.ingestService || new SourceIngestService();
    this.ownsDb = !options.db;
    this.initialized = false;
  }

  async ensureInitialized() {
    if (this.initialized) return;
    if (!this.db) {
      this.db = new Database();
      await this.db.initialize();
    }
    this.exportPack = new ExportPackService(this.db);
    this.receipts = new RunReceiptService(this.db);
    this.radar = new OpportunityRadarService(this.db, this.credentials);
    this.shorts = new ShortsRepurposingService(this.db, null);
    this.growth = new ChannelGrowthService(this.db);
    this.initialized = true;
  }

  async close() {
    if (this.ownsDb && this.db?.close) {
      await this.db.close().catch(() => {});
    }
  }

  async callTool(name, args = {}) {
    await this.ensureInitialized();

    switch (name) {
      case 'get_pipeline_status': {
        const limit = Math.min(50, Math.max(1, Math.trunc(Number(args.limit)) || 10));
        const [pipeline, jobs, schedule, readiness] = await Promise.all([
          this.db.getPipelineOverview(limit),
          this.db.listGenerationJobs(limit),
          this.db.getUpcomingSchedule(30),
          this.db.getLatestReadinessRun ? this.db.getLatestReadinessRun() : null
        ]);
        return {
          pipelineCount: pipeline.length,
          needsReviewCount: pipeline.filter(item => ['needs_review', 'needs_attention'].includes(item.review_status)).length,
          scheduledCount: schedule.filter(item => item.status === 'scheduled').length,
          readinessStatus: readiness?.status || 'unverified',
          pipeline: pipeline.map(({ id, title, status, review_status, publish_time }) =>
            ({ id, title, status, review_status, publish_time })),
          jobs: jobs.map(({ id, topic, status, stage, progress, production_id }) =>
            ({ id, topic, status, stage, progress, production_id })),
          schedule: schedule.map(scheduleSummary)
        };
      }
      case 'list_channel_recipes':
        return { recipes: listRecipes() };
      case 'ingest_source_url':
        return this.ingestService.ingestUrl(args.url);
      case 'create_content_idea': {
        const topic = String(args.topic || '').trim();
        if (!topic || topic.length > 200) throw new Error('topic must be between 1 and 200 characters');
        return this.db.createContentIdea({
          topic,
          angle: args.angle || '',
          rationale: args.rationale || 'Added via MCP server',
          style: args.style || 'explainer'
        });
      }
      case 'propose_shorts':
        return this.shorts.propose(args.productionId, {
          count: args.count || 3,
          captionStyle: args.captionStyle
        });
      case 'build_export_pack':
        return this.exportPack.buildExportPack(args.productionId);
      case 'get_run_receipt':
        return this.receipts.buildReceipt(args.productionId);
      case 'list_opportunities':
        return this.radar.listOpportunities({
          status: args.status || 'all',
          limit: args.limit || 25
        });
      case 'check_retention':
        return this.db.listRetentionSnapshots({
          videoId: args.videoId || undefined,
          limit: args.limit || 10
        });
      case 'generate_strategy': {
        if (args.recipeId) {
          return applyRecipeToGeneration(args.recipeId, { topic: args.topic });
        }
        const profile = await this.db.getChannelProfile() || {};
        return {
          topic: args.topic || 'Channel strategy brief',
          targetAudience: args.targetAudience || profile.target_audience || 'General audience',
          style: profile.default_style || 'explainer',
          note: 'Review and queue in the dashboard or call create_content_idea to add to the backlog.'
        };
      }
      case 'grow_channel':
        return this.growth.buildBrief({ step: args.step });
      case 'get_content_calendar': {
        const days = Math.min(90, Math.max(1, Math.trunc(Number(args.days)) || 14));
        const [schedule, ideas] = await Promise.all([
          this.db.getUpcomingSchedule(days),
          this.db.listContentIdeas()
        ]);
        return { days, schedule: schedule.map(scheduleSummary), ideas: ideas.slice(0, 25) };
      }
      default:
        throw new Error(`Unknown MCP tool: ${name}`);
    }
  }

  async readResource(uri) {
    await this.ensureInitialized();
    if (uri === 'yaa://pipeline/overview') {
      const payload = await this.callTool('get_pipeline_status', { limit: 15 });
      return { uri, mimeType: 'application/json', text: JSON.stringify(payload, null, 2) };
    }
    if (uri === 'yaa://recipes') {
      return { uri, mimeType: 'application/json', text: JSON.stringify(listRecipes(), null, 2) };
    }
    if (uri === 'yaa://opportunities') {
      const payload = await this.radar.listOpportunities({ limit: 25 });
      return { uri, mimeType: 'application/json', text: JSON.stringify(payload, null, 2) };
    }
    throw new Error(`Unknown MCP resource URI: ${uri}`);
  }

  async handleMessage(message) {
    if (!message || typeof message !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request' } };
    }

    const { id, method, params = {} } = message;
    // Notifications have no id and expect no response
    if (method === 'notifications/initialized' || (id === undefined && String(method || '').startsWith('notifications/'))) {
      return null;
    }

    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false }
            },
            serverInfo: {
              name: 'youtube-automation-agent',
              version
            }
          }
        };
      }

      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      }

      if (method === 'tools/call') {
        const result = await this.callTool(params.name, params.arguments || {});
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: false
          }
        };
      }

      if (method === 'resources/list') {
        return { jsonrpc: '2.0', id, result: { resources: MCP_RESOURCES } };
      }

      if (method === 'resources/read') {
        const resource = await this.readResource(params.uri);
        return {
          jsonrpc: '2.0',
          id,
          result: { contents: [resource] }
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` }
      };
    } catch (error) {
      if (method === 'tools/call') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ error: error.message }) }],
            isError: true
          }
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: error.message }
      };
    }
  }
}

async function startMCPServer(options = {}) {
  const server = new YouTubeAutomationMCPServer(options);
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  // Stdio is a protocol stream. Console diagnostics belong on stderr.
  const previousLog = console.log;
  if (output === process.stdout) console.log = console.error;
  let pending = Promise.resolve();
  let buffer = Buffer.alloc(0);
  let usesContentLength = false;

  const sendResponse = payload => {
    if (!payload) return;
    const json = JSON.stringify(payload);
    if (usesContentLength) {
      const header = `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n`;
      output.write(header + json);
    } else {
      output.write(`${json}\n`);
    }
  };

  const dispatch = async text => {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      sendResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } });
      return;
    }
    sendResponse(await server.handleMessage(message));
  };

  const processBuffer = async () => {
    while (buffer.length > 0) {
      const textStart = buffer.toString('utf8', 0, Math.min(buffer.length, 64));
      if (/^Content-Length:\s*\d+/i.test(textStart)) {
        usesContentLength = true;
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const headerStr = buffer.subarray(0, headerEnd).toString('utf8');
        const match = headerStr.match(/Content-Length:\s*(\d+)/i);
        const contentLength = match ? Number(match[1]) : 0;
        const bodyStart = headerEnd + 4;
        if (buffer.length < bodyStart + contentLength) return;
        const body = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
        buffer = buffer.subarray(bodyStart + contentLength);
        await dispatch(body);
      } else {
        const newlineIndex = buffer.indexOf('\n');
        if (newlineIndex === -1) return;
        const line = buffer.subarray(0, newlineIndex).toString('utf8').trim();
        buffer = buffer.subarray(newlineIndex + 1);
        if (!line) continue;
        await dispatch(line);
      }
    }
  };

  input.on('data', chunk => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')]);
    pending = pending.then(processBuffer).catch(error => {
      sendResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: error.message } });
    });
  });

  input.on('end', () => {
    pending.then(() => server.close()).finally(() => {
      if (output === process.stdout) console.log = previousLog;
    });
  });

  return server;
}

if (require.main === module) {
  startMCPServer().catch(error => {
    process.stderr.write(`MCP server failed: ${error.message}\n`);
    process.exit(1);
  });
}

module.exports = {
  YouTubeAutomationMCPServer,
  startMCPServer,
  MCP_TOOLS,
  MCP_RESOURCES
};
