const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { VideoProvider } = require('./video-providers');
const { AITextService } = require('./ai-text-service');
const { Logger } = require('./logger');
const { editorialRulesText, sourcesForPrompt } = require('./editorial-rules');
const { scriptScenes } = require('./scene-repair-service');

// Contract with history-video-engine (see docs/providers.md):
//   <engine>/scripts/render.mjs      node scripts/render.mjs --episode <file> --out <dir>
//   <engine>/src/episode/schema.mjs  exports episodeSchema (zod) and, optionally, episodeJsonSchema
//   <out>/manifest.json              { video, thumbnail, subtitles, shorts: [] }, paths relative to <out>
const ENGINE_CLI = path.join('scripts', 'render.mjs');
const ENGINE_SCHEMA = path.join('src', 'episode', 'schema.mjs');
const DEFAULT_TIMEOUT_MS = 4 * 60 * 60 * 1000; // a CPU-only ARM server can take hours for a long video
const DEFAULT_EPISODE_TIMEOUT_MS = 30 * 60 * 1000; // one Ollama call on CPU; longer than OLLAMA_TIMEOUT_MS's default
const REPO_ROOT = path.resolve(__dirname, '..');
const CATEGORIES = ['disaster', 'political', 'science', 'archaeology'];
const BLOCK_WORDS = 55;
const MAX_CHAPTERS = 12;
const MAX_SCENES_PER_CHAPTER = 12;

const SCENE_SPEC = `Scene types and their "props":
- map: {"focus": ["Country name in English"], "label": "short caption", "markers": [{"name": "Place", "lon": 0.0, "lat": 0.0}]}  for places
- photo: {"commonsFile": "<copy one listed photo exactly>", "caption": "short caption"}  for people, places, objects
- chart: {"kind": "bars" or "compare", "title": "...", "unit": "", "items": [{"label": "...", "value": 1}]}  only numbers said in that block
- timeline: {"title": "...", "milestones": [{"when": "1666", "year": 1666, "title": "...", "fact": ""}]}  3-8 dates said in that block, in order
- character: {"characters": [{"role": "historian|scientist|ruler|villager|elder|child", "name": "...", "action": "talk|wave|point|nod|walk|gasp|cheer|idle", "mood": "neutral|happy|sad|scared|proud|surprised|determined"}], "speaker": 0}  1-2 people, nothing violent
- title: {"text": "short headline"}  for greetings, transitions and calls to action`;

function enginePathFromEnv() {
  return path.resolve(REPO_ROOT, process.env.HISTORY_ENGINE_PATH || path.join('..', 'history-video-engine'));
}

const words = text => String(text || '').split(/\s+/).filter(Boolean).length;

// The script's own narration, split into numbered blocks (a few sentences each), grouped into chapters
// the same way the scene editor splits the script. The model only picks each block's visual and
// sources, so it never retypes or rewrites the narration (retyping a whole script took a 7B model on
// 4 ARM cores longer than 10 minutes).
function narrationBlocks(script = {}) {
  const blocks = [];
  for (const scene of scriptScenes(script).slice(0, MAX_CHAPTERS)) {
    const chapter = String(scene.label || 'Scene').trim().slice(0, 60) || 'Scene';
    const text = String(scene.scriptText || '').trim();
    if (!text) continue;
    const sentences = text.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) || [text];
    // Long sections get longer blocks; then the shortest neighbours merge until the chapter fits
    // the engine's 12 scenes.
    const budget = Math.max(BLOCK_WORDS, Math.ceil(words(text) / MAX_SCENES_PER_CHAPTER));
    const chunks = [];
    let current = '';
    for (const sentence of sentences) {
      if (current && words(current + sentence) > budget) { chunks.push(current.trim()); current = ''; }
      current += sentence;
    }
    if (current.trim()) chunks.push(current.trim());
    while (chunks.length > MAX_SCENES_PER_CHAPTER) {
      let at = 0;
      for (let i = 1; i < chunks.length - 1; i++) {
        if (words(chunks[i]) + words(chunks[i + 1]) < words(chunks[at]) + words(chunks[at + 1])) at = i;
      }
      chunks.splice(at, 2, `${chunks[at]} ${chunks[at + 1]}`);
    }
    // 900 characters is the engine's narration limit per scene; only a section of over ~10,000
    // characters can reach it.
    for (const chunk of chunks) blocks.push({ id: blocks.length + 1, chapter, text: chunk.slice(0, 900) });
  }
  return blocks;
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
    // This instance is only used for the episode step, which needs longer than a normal text call.
    if (this.textService.client) {
      this.textService.client.timeout = Math.max(1000, Number(process.env.HISTORY_EPISODE_TIMEOUT_MS) || DEFAULT_EPISODE_TIMEOUT_MS);
    }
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

  episodePrompt(script, blocks, issues = null) {
    const research = researchFor(script);
    // Excerpts are trimmed: on a CPU every prompt token costs time too.
    const sources = research.sources.length
      ? sourcesForPrompt(research.sources.map(source => ({ ...source, excerpt: String(source.excerpt || '').slice(0, 800) })))
      : [...research.sourceUrls].join(' ') || 'none were given; use an empty sources list';
    const photos = research.images.length
      ? `Photos (for photo scenes copy one "commonsFile" exactly; do not repeat a photo in a row):\n${research.images.map(image => `- ${image.title} (${image.license})`).join('\n')}`
      : 'No photos are available: do not use photo scenes.';
    return [
      'You choose the visuals for a 2D animated history explainer. The narration below is fixed: do not write or change it.',
      `For EVERY numbered narration block choose one scene. Reply with only JSON:\n{"category": "${CATEGORIES.join('|')}", "blocks": [{"id": 1, "type": "map", "sources": ["url"], "date": "", "props": {}}]}`,
      SCENE_SPEC,
      '"sources": the listed URLs that state the facts in that block ([] only for title and character). "date": an optional short tag such as "1666". Mix the scene types.',
      `Editorial rules:\n${editorialRulesText()}`,
      `Source URLs:\n${sources}`,
      photos,
      `Narration blocks:\n${blocks.map(block => `[${block.id}] (${block.chapter}) ${block.text}`).join('\n')}`,
      issues ? `Your previous answer had these problems. Fix exactly these and keep everything else:\n${issues}` : ''
    ].filter(Boolean).join('\n\n');
  }

  // Builds episode.json from the fixed narration blocks and the model's per-block choices.
  // Returns the episode plus where each scene came from, so validation errors can name the block.
  assembleEpisode(script, blocks, reply) {
    const answers = new Map((Array.isArray(reply?.blocks) ? reply.blocks : []).map(item => [Number(item?.id), item]));
    const chapters = [];
    const origin = [];
    const missing = [];
    for (const block of blocks) {
      const answer = answers.get(block.id);
      let chapter = chapters[chapters.length - 1];
      if (!chapter || chapter.title !== block.chapter) {
        chapter = { title: block.chapter, scenes: [] };
        chapters.push(chapter);
        origin.push([]);
      }
      if (!answer?.type) missing.push(block.id);
      const scene = answer?.type
        ? { type: answer.type, narration: block.text, sources: Array.isArray(answer.sources) ? answer.sources : [], props: answer.props || {} }
        : { type: 'title', narration: block.text, sources: [], props: { text: block.chapter } };
      if (answer?.date) scene.date = String(answer.date).slice(0, 24);
      chapter.scenes.push(scene);
      origin[origin.length - 1].push(block.id);
    }
    const episode = {
      metadata: { title: String(script.title || 'History').slice(0, 100), category: reply?.category, language: 'en', formats: ['16:9', '9:16'], shorts: 2 },
      chapters
    };
    return { episode, origin, missing };
  }

  async buildEpisode(script) {
    const { schema } = await this.loadSchema();
    const blocks = narrationBlocks(script);
    if (!blocks.length) throw new Error('The script has no narration to build an episode from');
    const text = this.ollama();
    const research = researchFor(script);
    // Validation messages use chapters.C.scenes.S; the model knows blocks by number.
    const byBlock = (issues, origin) => issues.replace(/chapters\.(\d+)\.scenes\.(\d+)/g, (match, c, s) => {
      const id = origin[Number(c)]?.[Number(s)];
      return id ? `block ${id}` : match;
    });
    let issues = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      // json: true makes Ollama use its JSON format option and retries once on unparseable output.
      const reply = await text.generateText(this.episodePrompt(script, blocks, issues), { json: true, maxTokens: 4096, temperature: 0.2 });
      let parsed;
      try {
        parsed = JSON.parse(String(reply).trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, ''));
      } catch (error) {
        issues = `- the reply was not valid JSON (${error.message})`;
        continue;
      }
      const { episode, origin, missing } = this.assembleEpisode(script, blocks, parsed);
      const result = schema.safeParse(episode);
      const found = [
        result.success ? episodeIssues(result.data, research) : formatIssues(result.error),
        // A skipped block becomes a plain title card; ask once for a real scene, then accept it.
        attempt === 1 && missing.length ? `- blocks ${missing.join(', ')}: no scene was chosen` : ''
      ].filter(Boolean).join('\n');
      issues = byBlock(found, origin);
      if (!issues) return result.data;
      this.logger.warn(`episode.json failed validation (attempt ${attempt}):\n${issues}`);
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

module.exports = { HistoryRemotionProvider, enginePathFromEnv, narrationBlocks, collectSourceUrls, researchFor, episodeIssues };
