const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { VideoProvider } = require('./video-providers');
const { AITextService } = require('./ai-text-service');
const { Logger } = require('./logger');
const { editorialRulesText, sourcesForPrompt } = require('./editorial-rules');

// Contract with history-video-engine (see docs/providers.md):
//   <engine>/scripts/render.mjs      node scripts/render.mjs --episode <file> --out <dir>
//   <engine>/src/episode/schema.mjs  exports episodeSchema (zod) and, optionally, episodeJsonSchema
//   <out>/manifest.json              { video, thumbnail, subtitles, shorts: [] }, paths relative to <out>
const ENGINE_CLI = path.join('scripts', 'render.mjs');
const ENGINE_SCHEMA = path.join('src', 'episode', 'schema.mjs');
const DEFAULT_TIMEOUT_MS = 4 * 60 * 60 * 1000; // a CPU-only ARM server can take hours for a long video
const REPO_ROOT = path.resolve(__dirname, '..');

function enginePathFromEnv() {
  return path.resolve(REPO_ROOT, process.env.HISTORY_ENGINE_PATH || path.join('..', 'history-video-engine'));
}

function scriptToText(script = {}) {
  const lines = [`Title: ${script.title || 'Untitled'}`];
  if (script.hook?.text) lines.push(`Hook: ${script.hook.text}`);
  for (const section of script.mainContent?.sections || []) {
    const body = typeof section.content === 'string'
      ? section.content
      : (section.items || section.steps || []).map(item => `${item.title || ''} ${item.description || ''}`.trim()).join(' ');
    lines.push(`Section "${section.title || ''}": ${body}`);
  }
  if (script.conclusion?.finalThought) lines.push(`Conclusion: ${script.conclusion.finalThought}`);
  return lines.join('\n');
}

function collectSourceUrls(value) {
  return [...new Set(JSON.stringify(value || {}).match(/https?:\/\/[^\s"'<>\\)]+/g) || [])];
}

// What the research step found for this script: the only sources and Commons photos the episode may use.
function researchFor(script = {}) {
  const strategy = script.metadata?.strategy || {};
  const sources = (strategy.researchSources || []).filter(source => source?.url);
  const images = (strategy.researchImages || []).filter(image => /^File:/.test(image?.title || ''));
  return { sources, images, sourceUrls: new Set(sources.length ? sources.map(source => source.url) : collectSourceUrls(script)) };
}

// Checks the schema cannot make: every source URL and photo must come from the research step,
// so a small model cannot invent a citation or a Commons file name.
function episodeIssues(episode, research) {
  const allowedPhotos = new Set(research.images.map(image => image.title));
  const issues = [];
  (episode.chapters || []).forEach((chapter, c) => (chapter.scenes || []).forEach((scene, s) => {
    const at = `chapters.${c}.scenes.${s}`;
    for (const url of scene.sources || []) {
      if (!research.sourceUrls.has(url)) issues.push(`- ${at}.sources: "${url}" is not one of the listed source URLs`);
    }
    if (scene.type === 'photo' && !allowedPhotos.has(scene.props?.commonsFile)) {
      issues.push(`- ${at}.props.commonsFile: "${scene.props?.commonsFile}" is not one of the listed photos${allowedPhotos.size ? '' : ' (there are none: use another scene type)'}`);
    }
  }));
  return issues.join('\n');
}

function formatIssues(error) {
  return (error?.issues || []).slice(0, 20)
    .map(issue => `- ${(issue.path || []).join('.') || '(root)'}: ${issue.message}`).join('\n') || String(error?.message || error);
}

class HistoryRemotionProvider extends VideoProvider {
  constructor(credentials = {}, options = {}) {
    super('history-remotion', {
      model: 'remotion-local',
      capabilities: { local: true, text: true, fullVideo: true, maxDuration: Infinity }
    });
    this.credentials = credentials?.credentials || credentials || {};
    this.enginePath = options.enginePath || enginePathFromEnv();
    this.timeoutMs = Math.max(1000, Number(options.timeoutMs ?? process.env.HISTORY_RENDER_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS));
    this.spawn = options.spawn || spawn;
    this.textService = options.textService || null;
    this.loadSchemaModule = options.loadSchemaModule || (file => import(pathToFileURL(file).href));
    this.logger = options.logger || new Logger('HistoryRemotion');
  }

  get cliPath() { return path.join(this.enginePath, ENGINE_CLI); }
  get schemaPath() { return path.join(this.enginePath, ENGINE_SCHEMA); }

  isAvailable() {
    return fs.existsSync(this.cliPath) && fs.existsSync(this.schemaPath);
  }

  unavailableReason() {
    if (!fs.existsSync(this.enginePath)) return `history-video-engine was not found at ${this.enginePath}. Set HISTORY_ENGINE_PATH.`;
    if (!fs.existsSync(this.cliPath)) return `history-video-engine at ${this.enginePath} has no ${ENGINE_CLI}`;
    if (!fs.existsSync(this.schemaPath)) return `history-video-engine at ${this.enginePath} has no ${ENGINE_SCHEMA}`;
    return null;
  }

  describe() {
    return { ...super.describe(), enginePath: this.enginePath, unavailableReason: this.isAvailable() ? null : this.unavailableReason() };
  }

  // Used by the capability and readiness checks: engine files, schema module and Ollama, no render.
  async checkReadiness() {
    const reason = this.unavailableReason();
    if (reason) return { ok: false, message: reason };
    try {
      await this.loadSchema();
    } catch (error) {
      return { ok: false, message: `Could not load the engine schema: ${error.message}` };
    }
    const status = await this.ollama().checkOllama();
    if (!status.ok) return { ok: false, message: `history-remotion needs Ollama for episode.json: ${status.message}` };
    return { ok: true, message: `history-video-engine is ready at ${this.enginePath}; ${status.message}` };
  }

  ollama() {
    if (this.textService) return this.textService;
    const configured = new AITextService(this.credentials);
    // The episode step always runs locally, even when a cloud provider writes the scripts.
    this.textService = configured.isOllama ? configured : new AITextService({
      aiProvider: { provider: 'ollama', baseURL: process.env.OLLAMA_BASE_URL, model: process.env.OLLAMA_MODEL }
    });
    return this.textService;
  }

  async loadSchema() {
    const module = await this.loadSchemaModule(this.schemaPath);
    const schema = module.episodeSchema || module.default?.episodeSchema;
    if (!schema || typeof schema.safeParse !== 'function') {
      throw new Error(`${ENGINE_SCHEMA} must export episodeSchema (a zod schema)`);
    }
    return { schema, jsonSchema: module.episodeJsonSchema || module.default?.episodeJsonSchema || null };
  }

  episodePrompt(script, jsonSchema, issues = null) {
    const research = researchFor(script);
    const sources = research.sources.length
      ? sourcesForPrompt(research.sources)
      : [...research.sourceUrls].join(' ') || 'none were given; use an empty sources list';
    const photos = research.images.length
      ? `For photo scenes use ONLY these commonsFile values (copy them exactly):\n${research.images.map(image => `- ${image.title} (${image.license})`).join('\n')}`
      : 'No photos are available: do not use photo scenes.';
    return [
      'Convert this approved YouTube script into an episode.json for a 2D animated history explainer.',
      'Reply with ONE JSON object that matches the JSON Schema below. No markdown, no comments.',
      jsonSchema ? `JSON Schema:\n${JSON.stringify(jsonSchema)}` : 'Follow the episode.json format of history-video-engine.',
      `Editorial rules:\n${editorialRulesText()}`,
      `Source URLs (each scene's "sources" may only use these exact URLs):\n${sources}`,
      photos,
      `Script:\n${scriptToText(script)}`,
      issues ? `Your previous answer failed validation. Fix exactly these problems and keep everything else:\n${issues}` : ''
    ].filter(Boolean).join('\n\n');
  }

  async buildEpisode(script) {
    const { schema, jsonSchema } = await this.loadSchema();
    const text = this.ollama();
    let issues = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      // json: true makes Ollama use its JSON format option and retries once on unparseable output.
      const reply = await text.generateText(this.episodePrompt(script, jsonSchema, issues), { json: true, maxTokens: 8192, temperature: 0.2 });
      let parsed;
      try {
        parsed = JSON.parse(String(reply).trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, ''));
      } catch (error) {
        issues = `- the reply was not valid JSON (${error.message})`;
        continue;
      }
      const result = schema.safeParse(parsed);
      issues = result.success ? episodeIssues(result.data, researchFor(script)) : formatIssues(result.error);
      if (!issues) return result.data;
      this.logger.warn(`episode.json failed schema validation (attempt ${attempt}):\n${issues}`);
    }
    throw new Error(`Ollama could not produce a valid episode.json after a stricter retry:\n${issues}`);
  }

  runCli(episodePath, outDir) {
    return new Promise((resolve, reject) => {
      const windows = process.platform === 'win32';
      // process.execPath + a script path: no shell, no npm.cmd, same on Windows and Linux.
      const child = this.spawn(process.execPath, [this.cliPath, '--episode', episodePath, '--out', outDir], {
        cwd: this.enginePath,
        env: process.env,
        windowsHide: true,
        detached: !windows, // own process group on Linux so a timeout also stops headless Chrome
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let tail = '';
      const keep = chunk => { tail = (tail + chunk.toString()).slice(-4000); };
      child.stdout?.on('data', keep);
      child.stderr?.on('data', keep);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        this.killTree(child);
      }, this.timeoutMs);
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', code => {
        clearTimeout(timer);
        if (timedOut) return reject(new Error(`history-video-engine render timed out after ${this.timeoutMs} ms (HISTORY_RENDER_TIMEOUT_MS)`));
        if (code !== 0) return reject(new Error(`history-video-engine render exited with code ${code}: ${tail.trim().split(/\r?\n/).slice(-5).join(' | ')}`));
        resolve();
      });
    });
  }

  killTree(child) {
    try {
      if (process.platform === 'win32') {
        this.spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        process.kill(-child.pid, 'SIGKILL');
      }
    } catch (_error) {
      child.kill('SIGKILL');
    }
  }

  readManifest(outDir) {
    const manifestPath = path.join(outDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) throw new Error(`history-video-engine finished without ${manifestPath}`);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const root = path.resolve(outDir);
    const resolve = (relative, label) => {
      if (typeof relative !== 'string' || !relative) return null;
      const full = path.resolve(root, relative);
      // The manifest is engine output: never follow a path out of the render folder.
      if (full !== root && !full.startsWith(root + path.sep)) throw new Error(`manifest.json ${label} points outside ${root}`);
      if (!fs.existsSync(full)) throw new Error(`manifest.json ${label} file is missing: ${relative}`);
      return full;
    };
    const video = resolve(manifest.video, 'video');
    if (!video || path.extname(video).toLowerCase() !== '.mp4') throw new Error('manifest.json has no .mp4 video');
    return {
      manifestPath,
      video,
      thumbnail: resolve(manifest.thumbnail, 'thumbnail'),
      subtitles: resolve(manifest.subtitles, 'subtitles'),
      shorts: (Array.isArray(manifest.shorts) ? manifest.shorts : []).map((item, index) => resolve(item, `shorts[${index}]`)).filter(Boolean)
    };
  }

  async render({ script, productionId, outputDir }) {
    const reason = this.unavailableReason();
    if (reason) throw new Error(reason);
    const workDir = path.resolve(outputDir, 'history-remotion', productionId);
    const outDir = path.join(workDir, 'render');
    await fs.promises.mkdir(outDir, { recursive: true });
    const episode = await this.buildEpisode(script);
    const episodePath = path.join(workDir, 'episode.json');
    await fs.promises.writeFile(episodePath, JSON.stringify(episode, null, 2));
    this.logger.info(`Rendering ${episodePath} with history-video-engine (timeout ${this.timeoutMs} ms)`);
    await this.runCli(episodePath, outDir);
    return { episodePath, ...this.readManifest(outDir) };
  }
}

module.exports = { HistoryRemotionProvider, enginePathFromEnv, scriptToText, collectSourceUrls, researchFor, episodeIssues };
