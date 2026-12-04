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
// One beat = about one spoken sentence (3-4 s), so the picture changes as often as in popular
// animated history videos (a new picture every ~2 s, measured on a 1.2M-view example).
// 22 words made most beats two sentences (~8 s) and the Great Fire run missed the pacing target.
const BLOCK_WORDS = 14;
const MAX_CHAPTERS = 12;
const MAX_SCENES_PER_CHAPTER = 12;

const SCENE_SPEC = `Scene types (animated, hand-drawn) and their "props". Pick the one that ACTS OUT the sentence:
- street: {"fire": 0.0-1.0, "people": "none|calm|running|watching", "time": "day|night", "label": "place name"}  people and houses in a town street
- panorama: {"fire": 0.0-1.0, "landmark": "building name", "time": "day|night"}  the whole city from afar
- oldmap: {"focus": ["Country name in English"], "places": [{"name": "Place", "lon": <its real longitude>, "lat": <its real latitude>}], "label": "...", "spread": false}  where it happened
- interior: {"room": "bakery|palace|study|home", "characters": [{"role": "historian|scientist|ruler|villager|elder|child", "name": "...", "action": "talk|wave|point|nod|walk|gasp|cheer|idle", "mood": "neutral|happy|sad|scared|proud|surprised|determined"}], "fire": 0.0}  inside a room
- stat: {"value": 13200, "unit": "houses", "label": "short phrase"}  one number said in the sentence
- calendar: {"day": 2, "month": "September", "year": 1666, "label": "short"}  when the story moves to a new date
- portrait: {"role": "historian|scientist|ruler|villager|elder|child", "name": "real person", "title": "who they were", "action": "point|nod|wave|idle"}  a named real person
- thennow: {"then": "1666", "now": "TODAY", "label": "short"}  what we can still see today
- photo: {"commonsFile": "<copy one listed photo exactly>", "caption": "short caption"}  real evidence, at most once every 5 sentences
Role "ruler" is drawn with a crown: only for kings, queens and emperors. Mayors, ministers and other officials are "elder".
Never violent or graphic. Fire level: 0 none, 0.3 small, 0.6 big, 0.9 the whole place burning.`;

function enginePathFromEnv() {
  return path.resolve(REPO_ROOT, process.env.HISTORY_ENGINE_PATH || path.join('..', 'history-video-engine'));
}

const words = text => String(text || '').split(/\s+/).filter(Boolean).length;
// Every scene type except title and character states facts, so it needs a source (engine rule).
const FACTUAL_TYPES = new Set(['map', 'timeline', 'photo', 'chart', 'street', 'panorama', 'oldmap', 'interior', 'stat', 'calendar', 'portrait', 'thennow']);
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// An animated set piece that fits a sentence, used when the model's choice is missing or invalid:
// a number becomes a stat card, a date a calendar page, fire words a burning street or city.
function fallbackSet(text, index) {
  const lower = String(text).toLowerCase();
  const month = MONTHS.find(name => lower.includes(name.toLowerCase()));
  const day = lower.match(/\b([0-3]?\d)(?:st|nd|rd|th)?\s+(?:of\s+)?(?:january|february|march|april|may|june|july|august|september|october|november|december)/);
  const year = lower.match(/\b(1\d{3}|20\d{2})\b/);
  if (month && day && year) return { type: 'calendar', props: { day: Number(day[1]), month, year: Number(year[1]) } };
  const number = String(text).replace(/(\d),(\d{3})/g, '$1$2').match(/\b(\d{2,7})\b\s+([a-z]+)/i);
  // A year ("1666", "79 AD") is a date, not a statistic.
  if (number && !/^(1\d{3}|20\d{2})$/.test(number[1]) && !/^(ad|bc|ce|bce)$/i.test(number[2])) {
    return { type: 'stat', props: { value: Number(number[1]), unit: number[2].slice(0, 20), label: String(text).trim().replace(/[.!?]+$/, '').slice(0, 50) || number[2] } };
  }
  const fire = /\b(fire|flame|burn|blaze|smoke|ash)/.test(lower) ? 0.6 : 0;
  const people = /\b(flee|run|escape|crowd|people)/.test(lower) ? 'running' : 'calm';
  return index % 2
    ? { type: 'panorama', props: { fire, time: fire > 0.4 ? 'night' : 'day' } }
    : { type: 'street', props: { fire, people, time: fire > 0.4 ? 'night' : 'day' } };
}
// Engine text limits a 7B model ignores: "Sir Thomas Bloodworth" (21) breaks the 20-character character
// name and the whole interior scene was replaced. Leading words go first, so it becomes "Thomas Bloodworth".
function shortName(name, max) {
  let words = String(name || '').trim().split(/\s+/);
  while (words.join(' ').length > max && words.length > 1) words = words.slice(1);
  return words.join(' ').slice(0, max);
}

function fitText(scene) {
  const props = scene.props;
  if (Array.isArray(props.characters)) props.characters = props.characters.map(item => ({ ...item, name: shortName(item?.name, 20) }));
  if (scene.type === 'portrait') {
    // The ruler skin wears a crown; the model drew the Lord Mayor of London with one.
    if (props.role === 'ruler' && /\b(mayor|minister|governor|official|alderman|judge|general|chancellor|secretary)\b/i.test(`${props.title || ''} ${props.name || ''}`)) props.role = 'elder';
    props.name = shortName(props.name, 30);
    if (props.title) props.title = String(props.title).slice(0, 50);
  }
  if (scene.type === 'oldmap') {
    // The model copied the prompt's example coordinates (0, 0: open sea) and focused "England",
    // which is not a country on the map, so the Great Fire map was blank paper.
    props.focus = (Array.isArray(props.focus) ? props.focus : []).map(name => (/^(england|scotland|wales|britain|great britain|uk)$/i.test(String(name).trim()) ? 'United Kingdom' : String(name)));
    props.places = (Array.isArray(props.places) ? props.places : []).filter(place => {
      const lon = Number(place?.lon), lat = Number(place?.lat);
      return Number.isFinite(lon) && Number.isFinite(lat) && Math.abs(lon) <= 180 && Math.abs(lat) <= 90 && (lon !== 0 || lat !== 0);
    });
  }
  if (typeof props.label === 'string' && props.label.length > 40) props.label = props.label.slice(0, 41).replace(/\s+\S*$/, '');
}

// The model picked the city panorama for 8 of 14 beats on the server run. A third street or panorama
// in a row becomes the other one; both keep the fire and time of day.
function varied(scene, previous) {
  if (!['street', 'panorama'].includes(scene.type) || previous.length < 2 || previous.slice(-2).some(type => type !== scene.type)) return null;
  const { fire = 0, time = 'day', label } = scene.props;
  return scene.type === 'panorama'
    ? { ...scene, type: 'street', props: { fire, time, people: fire > 0.4 ? 'running' : 'calm', ...(label ? { label } : {}) } }
    : { ...scene, type: 'panorama', props: { fire, time, ...(label ? { label } : {}) } };
}
const contentWords = text => new Set(String(text || '').toLowerCase().match(/[a-z0-9]{4,}/g) || []);

// The research sources whose fetched text shares the most words with a block's narration.
function bestSources(text, research, limit = 2) {
  const want = contentWords(text);
  const scored = research.sources
    .map(source => {
      const have = contentWords(`${source.title || ''} ${source.excerpt || ''}`);
      return { url: source.url, score: [...want].filter(word => have.has(word)).length };
    })
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score);
  return (scored.length ? scored.map(item => item.url) : [...research.sourceUrls]).slice(0, limit);
}

// Fallback when the model returns no valid category: keyword match on the title and hook.
function inferCategory(script = {}) {
  const text = `${script.title || ''} ${script.hook?.text || ''}`.toLowerCase();
  if (/\b(fire|flood|earthquake|erupt|volcan|plague|famine|disaster|tsunami|storm|sink|shipwreck|collapse)/.test(text)) return 'disaster';
  if (/\b(war|empire|king|queen|revolution|election|independence|treaty|government|parliament|president|minister|dynasty|partition)/.test(text)) return 'political';
  if (/\b(scien|discover|invent|physics|chemistry|medicine|astronom|theory|experiment|vaccine)/.test(text)) return 'science';
  return 'archaeology';
}

// The script's own narration, split into numbered blocks (a few sentences each), grouped into chapters
// the same way the scene editor splits the script. The model only picks each block's visual and
// sources, so it never retypes or rewrites the narration (retyping a whole script took a 7B model on
// 4 ARM cores longer than 10 minutes).
function narrationBlocks(script = {}) {
  const scenes = scriptScenes(script).filter(scene => !['Call to action', 'Introduction'].includes(scene.label));
  const firstStory = scenes.find(scene => !['Hook', 'Conclusion'].includes(scene.label));
  // Sentences grouped into consecutive chapters first, so a chapter that also holds the hook is
  // still capped as a whole.
  const chapters = [];
  for (const scene of scenes) {
    // The hook belongs to the first story chapter; the conclusion is the story's ending.
    const label = scene.label === 'Hook' && firstStory ? firstStory.label : scene.label === 'Conclusion' ? 'Today' : scene.label;
    const chapter = String(label || 'Scene').trim().slice(0, 60) || 'Scene';
    const text = String(scene.scriptText || '').trim();
    if (!text) continue;
    const last = chapters[chapters.length - 1];
    if (last && last.chapter === chapter) last.texts.push(text);
    else chapters.push({ chapter, texts: [text] });
  }
  const blocks = [];
  for (const { chapter, texts } of chapters.slice(0, MAX_CHAPTERS)) {
    const text = texts.join(' ');
    const sentences = text.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) || [text];
    // About one sentence per beat; long chapters get longer beats, then the shortest neighbours
    // merge until the chapter fits the engine's 12 scenes.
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
    const sceneSchema = module.sceneSchema || module.default?.sceneSchema || null;
    return { schema, sceneSchema: typeof sceneSchema?.safeParse === 'function' ? sceneSchema : null, jsonSchema: module.episodeJsonSchema || module.default?.episodeJsonSchema || null };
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
      `There are ${blocks.length} narration blocks. Return exactly ${blocks.length} entries in "blocks", one for each id from 1 to ${blocks.length}. Reply with only JSON, for example:\n{"category": "${CATEGORIES.join('|')}", "blocks": [{"id": 1, "type": "map", "sources": ["url"], "date": "1666", "props": {}}, {"id": 2, "type": "photo", "sources": ["url"], "date": "", "props": {}}]}`,
      SCENE_SPEC,
      '"sources": the listed URLs that state the facts in that block ([] only for title and character). "date": an optional short tag such as "1666". Mix the scene types: portrait when a sentence names a real person, oldmap for where it happened, calendar when the date changes, stat for a number; never the same type 3 times in a row.',
      `Editorial rules:\n${editorialRulesText()}`,
      `Source URLs:\n${sources}`,
      photos,
      `Narration blocks:\n${blocks.map(block => `[${block.id}] (${block.chapter}) ${block.text}`).join('\n')}`,
      issues ? `Your previous answer had these problems. Fix exactly these and keep everything else:\n${issues}` : ''
    ].filter(Boolean).join('\n\n');
  }

  // Builds episode.json from the fixed narration blocks and the model's per-block choices, repairing
  // what a 7B model gets wrong instead of asking it again (each call takes minutes on a CPU):
  // sources outside the research step are dropped, a factual scene left without sources gets the
  // research sources that best match its narration, an unknown photo is swapped for a research photo,
  // and a scene that still fails the engine's scene schema becomes a photo or title card.
  // Returns the episode, where each scene came from (to name blocks in errors) and every repair made.
  assembleEpisode(script, blocks, reply, sceneSchema = null) {
    const research = researchFor(script);
    const answers = new Map((Array.isArray(reply?.blocks) ? reply.blocks : []).map(item => [Number(item?.id), item]));
    const allowedPhotos = research.images.map(image => image.title);
    const repairs = [];
    let photoTurn = 0;
    let lastPhoto = null;
    let photosUsed = 0;
    const nextPhoto = () => {
      if (!allowedPhotos.length) return null;
      let photo = allowedPhotos[photoTurn++ % allowedPhotos.length];
      if (photo === lastPhoto && allowedPhotos.length > 1) photo = allowedPhotos[photoTurn++ % allowedPhotos.length];
      return photo;
    };
    const fits = scene => !sceneSchema || sceneSchema.safeParse(scene).success;
    const chapters = [];
    const origin = [];
    const types = [];
    const rooms = new Set();
    for (const block of blocks) {
      const answer = answers.get(block.id);
      const note = message => repairs.push(`block ${block.id}: ${message}`);
      let chapter = chapters[chapters.length - 1];
      if (!chapter || chapter.title !== block.chapter) {
        chapter = { title: block.chapter, scenes: [] };
        chapters.push(chapter);
        origin.push([]);
      }
      let scene = null;
      if (answer?.type) {
        const given = Array.isArray(answer.sources) ? answer.sources.map(String) : [];
        const sources = given.filter(url => research.sourceUrls.has(url));
        if (sources.length < given.length) note(`dropped sources not from the research step: ${given.filter(url => !sources.includes(url)).join(', ')}`);
        scene = { type: String(answer.type), narration: block.text, sources, props: answer.props && typeof answer.props === 'object' ? { ...answer.props } : {} };
        // Photos are evidence, not the main visual: never two in a row, at most one in five beats.
        if (scene.type === 'photo' && (lastPhoto || photosUsed >= Math.max(1, Math.ceil(blocks.length / 5)))) {
          note('too many photos; animated instead');
          scene = null;
        }
        if (scene?.type === 'photo' && !allowedPhotos.includes(scene.props.commonsFile)) {
          const photo = nextPhoto();
          note(`photo "${scene.props.commonsFile}" is not a research photo; ${photo ? `used ${photo}` : 'animated instead'}`);
          if (photo) scene.props.commonsFile = photo; else scene = null;
        }
        if (scene && FACTUAL_TYPES.has(scene.type) && !scene.sources.length) {
          scene.sources = bestSources(block.text, research);
          note(`no source given; matched ${scene.sources.join(', ') || 'none'}`);
        }
        if (scene) fitText(scene);
        if (scene?.type === 'interior' && !fits(scene) && scene.props.characters?.length) {
          note('interior characters did not fit the engine schema; room without characters');
          scene.props.characters = [];
        }
        if (scene?.type === 'interior' && !scene.props.characters?.length) {
          note('interior without characters (nothing moves); replaced');
          scene = null;
        }
        // The Great Fire run showed the same baker in the same bakery for three unrelated sentences.
        const room = scene?.type === 'interior' ? `${scene.props.room}|${scene.props.characters.map(c => c?.name).join(',')}` : null;
        if (room && rooms.has(room)) {
          note('same room and characters as an earlier beat; replaced');
          scene = null;
        }
        if (room && scene) rooms.add(room);
        if (scene && !fits(scene)) {
          note(`${scene.type} scene did not fit the engine schema; replaced`);
          scene = null;
        }
      } else {
        note('no scene chosen');
      }
      if (!scene) {
        // An animated set piece that fits the sentence, never a static card.
        const set = fallbackSet(block.text, block.id);
        scene = { ...set, narration: block.text, sources: bestSources(block.text, research) };
        if (!fits(scene)) scene = { type: 'street', narration: block.text, sources: scene.sources, props: { fire: 0, people: 'calm', time: 'day' } };
        if (!fits(scene)) scene = { type: 'title', narration: block.text, sources: [], props: { text: block.chapter } };
      }
      const swapped = varied(scene, types);
      if (swapped && fits(swapped)) {
        note(`third ${scene.type} in a row; used ${swapped.type}`);
        scene = swapped;
      }
      types.push(scene.type);
      if (answer?.date) scene.date = String(answer.date).slice(0, 24);
      lastPhoto = scene.type === 'photo' ? scene.props.commonsFile : null;
      if (lastPhoto) photosUsed++;
      chapter.scenes.push(scene);
      origin[origin.length - 1].push(block.id);
    }
    let category = reply?.category;
    if (!CATEGORIES.includes(category)) {
      category = inferCategory(script);
      repairs.push(`category "${reply?.category}" is not allowed; inferred ${category}`);
    }
    const episode = {
      metadata: { title: String(script.title || 'History').slice(0, 100), category, language: 'en', formats: ['16:9', '9:16'], shorts: 2 },
      chapters
    };
    return { episode, origin, repairs };
  }

  async buildEpisode(script) {
    const { schema, sceneSchema } = await this.loadSchema();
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
      // Filling a few skipped blocks is fine; a reply that covers only a few blocks is asked for again once.
      const answered = new Set((Array.isArray(parsed?.blocks) ? parsed.blocks : []).filter(item => item?.type).map(item => Number(item.id)));
      const skipped = blocks.filter(block => !answered.has(block.id)).map(block => block.id);
      if (attempt === 1 && skipped.length > blocks.length / 4) {
        issues = `- you returned scenes for ${blocks.length - skipped.length} of ${blocks.length} blocks; also return blocks ${skipped.join(', ')}`;
        this.logger.warn(`episode.json covered too few blocks (attempt 1):\n${issues}`);
        continue;
      }
      const { episode, origin, repairs } = this.assembleEpisode(script, blocks, parsed, sceneSchema);
      if (repairs.length) this.logger.warn(`episode.json repairs (attempt ${attempt}):\n- ${repairs.join('\n- ')}`);
      const result = schema.safeParse(episode);
      // After repairs only a structural problem (wrong episode shape) is left to send back to the model.
      issues = byBlock(result.success ? episodeIssues(result.data, research) : formatIssues(result.error), origin);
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

module.exports = { HistoryRemotionProvider, enginePathFromEnv, narrationBlocks, collectSourceUrls, researchFor, episodeIssues, bestSources, inferCategory, fallbackSet };
