const crypto = require('crypto');
const { AITextService } = require('./ai-text-service');
const { Logger } = require('./logger');
const { scriptScenes } = require('./scene-repair-service');
const { editorialRulesText } = require('./editorial-rules');

const MIN_WAIVER_NOTE = 10;
const BATCH = 8;
// Below this share of a sentence's content words in the best passage, the passage is about something else.
const MIN_COVERAGE = 0.4;

// Comparison form: lower case, straight quotes, single spaces, no thousands separators.
function normalize(text) {
  return String(text || '').toLowerCase()
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-')
    .replace(/(\d),(?=\d{3}\b)/g, '$1')
    .replace(/\s+/g, ' ').trim();
}

function numbersIn(text) {
  return [...new Set(normalize(text).match(/\d+(?:\.\d+)?/g) || [])];
}

// Whole-number match: "5" is not found inside "1.5" or "150".
function hasNumber(text, number) {
  return new RegExp(`(^|[^\\d.])${number.replace('.', '\\.')}(?![\\d]|\\.\\d)`).test(text);
}

// Linking words and common verbs carry no checkable fact, so their absence from a source means nothing.
const STOP_WORDS = new Set(('the and for from with that this these those was were are been being its their his her into onto over under ' +
  'about than then also very more most such only just not but yet per one ones many much some other others each every both ' +
  'after before during while which who whom whose where when what how why have has had made make makes become became becoming ' +
  'sent send including include includes included leading lead led several there here they them it\'s can could would should ' +
  'may might will did does done get got went came come take took known called still even well like').split(' '));

function contentWords(text) {
  return [...new Set(normalize(text).replace(/[^a-z0-9\s'-]/g, ' ').split(' ')
    .map(word => word.replace(/^['-]+|['-]+$/g, ''))
    .filter(word => word.length >= 3 && !/^\d/.test(word) && !STOP_WORDS.has(word)))];
}

// Rough stem so "buried"/"burying"/"bury" and "layer"/"layers" match.
function stem(word) {
  return word.replace(/(ies|ied)$/, 'y').replace(/(ing|ed|es|s)$/, '').replace(/(.)\1$/, '$1');
}

function hasWord(text, word) {
  const target = stem(word);
  return String(text || '').split(/[^a-z0-9'-]+/).some(candidate => candidate && stem(candidate) === target);
}

function sentencesOf(text) {
  // "St. Paul's" is one sentence: no split after common abbreviations.
  return String(text || '').split(/(?<!\b(?:St|Mr|Mrs|Ms|Dr|Sr|Jr|Mt|Ft|Gen|Col|Capt|Rev|No|vs)\.)(?<=[.!?])\s+(?=["'(“]?[A-Z0-9])/).map(item => item.trim()).filter(Boolean);
}

function claimId(scene, sentence) {
  return crypto.createHash('sha1').update(`${scene}\n${normalize(sentence)}`).digest('hex').slice(0, 16);
}

// Retrieval in code: the window of up to 3 consecutive source sentences that holds most of the claim's
// content words. A 7B model asked to quote a source copied the narration back instead (tested live).
function bestPassage(sentence, sources) {
  const words = contentWords(sentence);
  let best = { url: '', passage: '', coverage: 0, absent: words };
  for (const source of sources) {
    const lines = sentencesOf(String(source.text || source.excerpt || '').replace(/\s+/g, ' '));
    for (let start = 0; start < lines.length; start += 1) {
      const passage = lines.slice(start, start + 3).join(' ');
      const text = normalize(passage);
      const absent = words.filter(word => !hasWord(text, word));
      const coverage = words.length ? 1 - absent.length / words.length : 0;
      if (coverage > best.coverage) best = { url: source.url, passage: passage.slice(0, 700), coverage, absent };
    }
  }
  return best;
}

function parseJSON(reply) {
  return JSON.parse(String(reply).trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, ''));
}

// Second pass after scripting. Code finds the source passage that best matches each sentence and checks
// its numbers; the model judges whether the passage states every fact in the sentence. Anything
// unproven is flagged. A reviewer
// can waive a flag with a note. Approval stays blocked until every flag is cleared or waived, and any
// failure to run fails closed.
class ClaimCheckService {
  constructor(credentials = {}, options = {}) {
    this.credentials = credentials?.credentials || credentials || {};
    this.textService = options.textService || null;
    this.logger = options.logger || new Logger('ClaimCheck');
    this.now = options.now || (() => new Date());
  }

  ollama() {
    if (this.textService) return this.textService;
    const configured = new AITextService(this.credentials);
    this.textService = configured.isOllama ? configured : new AITextService({
      aiProvider: { provider: 'ollama', baseURL: process.env.OLLAMA_BASE_URL, model: process.env.OLLAMA_MODEL }
    });
    return this.textService;
  }

  groundingPrompt(items) {
    return `You check a history YouTube narration against research sources.
Each numbered sentence comes with the source passage that matches it best. For EVERY sentence return one entry:
- "factual": true if it states a checkable fact (names, dates, numbers, events, causes, descriptions such as weather or time of day), false only for questions and transitions with no facts.
- "supported": true only if the passage states every fact in the sentence. Be strict: a detail the passage does not state (a date, a name, the weather, a cause) means false.
- "missing": the facts in the sentence that the passage does not state, or "".
- "rule": the editorial rule the sentence breaks, or "" if none.
Return only JSON: {"sentences": [{"id": 1, "factual": true, "supported": false, "missing": "", "rule": ""}]}

Editorial rules:
${editorialRulesText()}

${items.map(item => `${item.id}. Sentence: ${item.sentence}\n   Passage: ${item.match.passage || '(no matching passage)'}`).join('\n')}`;
  }

  // scenes: [{label, scriptText}] (the edited scene narration on a re-run); defaults to the script.
  // previous: the last result, whose waivers carry over to unchanged sentences.
  async check({ script = {}, sources = [], scenes = null, previous = null } = {}) {
    const sentences = [];
    for (const scene of (scenes?.length ? scenes : scriptScenes(script))) {
      const label = String(scene.label || 'Scene');
      // Subscribe/like lines state no facts (and are not narrated in history-remotion videos).
      if (/^call to action$/i.test(label)) continue;
      for (const sentence of sentencesOf(scene.scriptText)) sentences.push({ id: sentences.length + 1, scene: label, sentence });
    }
    const usable = sources.filter(source => source?.url);
    for (const item of sentences) item.match = bestPassage(item.sentence, usable);
    const result = { checkedAt: this.now().toISOString(), status: 'error', unsupported: [], waivers: [], checkedSentences: sentences.length, message: '', model: null };
    const service = this.ollama();
    result.model = service.model || null;
    try {
      const status = await service.checkOllama();
      if (!status.ok) throw new Error(status.message);
      // Batches keep each prompt and its JSON reply well inside a 4k-token context.
      const answers = new Map();
      for (let start = 0; start < sentences.length; start += BATCH) {
        const batch = sentences.slice(start, start + BATCH);
        const grounding = parseJSON(await service.generateText(this.groundingPrompt(batch), { json: true, maxTokens: 2048, temperature: 0 }));
        if (!Array.isArray(grounding?.sentences)) throw new Error('The grounding reply had no "sentences" list');
        for (const answer of grounding.sentences) if (batch.some(item => item.id === Number(answer?.id))) answers.set(Number(answer.id), answer);
      }

      const flags = [];
      for (const item of sentences) {
        const answer = answers.get(item.id);
        const { url, passage: quote, coverage, absent } = item.match;
        const flag = (reason, extra = {}) => flags.push({ id: claimId(item.scene, item.sentence), scene: item.scene, claim: item.sentence, reason, ...extra });
        if (answer?.rule) flag(`Breaks an editorial rule: ${String(answer.rule).slice(0, 200)}`);
        // A sentence the model skipped is treated as factual: unproven means flagged.
        if (answer && answer.factual === false) continue;
        if (coverage < MIN_COVERAGE) { flag('No research source states this', url ? { url, quote } : {}); continue; }
        const missingNumbers = numbersIn(item.sentence).filter(number => !hasNumber(normalize(quote), number));
        if (missingNumbers.length) { flag(`Numbers not in the source passage: ${missingNumbers.join(', ')}`, { url, quote }); continue; }
        // The model judges paraphrase; code guards the numbers and that the passage is about this sentence.
        const missing = String(answer?.missing || '').trim();
        if (answer?.supported !== true || missing) {
          flag(`Not stated in the source${missing ? `: ${missing.slice(0, 200)}` : absent.length ? `; words not in the passage: ${absent.join(', ')}` : ''}`, { url, quote });
        }
      }

      // One entry per sentence; keep reviewer waivers for sentences that did not change.
      result.unsupported = [...new Map(flags.map(item => [item.id, item])).values()].slice(0, 100);
      const flagged = new Set(result.unsupported.map(item => item.id));
      result.waivers = (previous?.waivers || []).filter(waiver => flagged.has(waiver.claimId));
      return ClaimCheckService.summarize(result);
    } catch (error) {
      result.message = `Claim check could not run: ${error.message}. Start Ollama and re-run the claim check.`;
      this.logger.warn(result.message);
      return result;
    }
  }

  // Records a reviewer's note for one flagged claim and recomputes the status.
  static waive(claimCheck, claimIdToWaive, note) {
    const text = String(note || '').trim();
    if (text.length < MIN_WAIVER_NOTE) throw Object.assign(new Error(`A waiver needs a note of at least ${MIN_WAIVER_NOTE} characters saying how the claim was verified`), { status: 400 });
    if (!claimCheck || claimCheck.status === 'error') throw Object.assign(new Error('Re-run the claim check before waiving claims'), { status: 409 });
    if (!(claimCheck.unsupported || []).some(item => item.id === claimIdToWaive)) throw Object.assign(new Error('That claim is not flagged by the current claim check'), { status: 404 });
    const waivers = (claimCheck.waivers || []).filter(waiver => waiver.claimId !== claimIdToWaive);
    waivers.push({ claimId: claimIdToWaive, note: text.slice(0, 1000), waivedAt: new Date().toISOString() });
    return ClaimCheckService.summarize({ ...claimCheck, waivers });
  }

  static summarize(result) {
    const waived = new Set((result.waivers || []).map(waiver => waiver.claimId));
    const open = (result.unsupported || []).filter(item => !waived.has(item.id)).length;
    const waivedCount = (result.unsupported || []).length - open;
    result.status = open ? 'failed' : 'passed';
    result.message = open
      ? `${open} claim${open === 1 ? '' : 's'} without a verified source${waivedCount ? ` (${waivedCount} waived)` : ''}`
      : waivedCount ? `Every flagged claim was waived by a reviewer (${waivedCount})` : 'Every factual sentence is backed by a verified source quote';
    return result;
  }
}

module.exports = { ClaimCheckService, normalize, numbersIn, sentencesOf, claimId, contentWords, hasWord, bestPassage };
