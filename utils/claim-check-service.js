const { AITextService } = require('./ai-text-service');
const { Logger } = require('./logger');
const { scriptScenes } = require('./scene-repair-service');
const { editorialRulesText, sourcesForPrompt } = require('./editorial-rules');

// Second pass after scripting: a local Ollama model lists every narration claim that no research
// source supports. Approval stays blocked until a check passes, so any failure here fails closed.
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

  prompt(scenes, sources) {
    return `You are a strict fact checker for a history YouTube video.
For every factual claim in the narration below, check whether one of the research sources states it.
Return only JSON: {"unsupported": [{"scene": "scene label", "claim": "the exact claim text from the narration", "reason": "why no source supports it"}]}
Return {"unsupported": []} when every factual claim is supported. Ignore greetings, questions and calls to subscribe.
Also list claims that break these editorial rules:
${editorialRulesText()}

Research sources:
${sourcesForPrompt(sources)}

Narration:
${scenes.map(scene => `[${scene.label}] ${scene.scriptText}`).join('\n')}`;
  }

  // scenes: [{label, scriptText}] (the edited scene narration on a re-run); defaults to the script.
  async check({ script = {}, sources = [], scenes = null } = {}) {
    const narration = (scenes?.length ? scenes : scriptScenes(script))
      .map(scene => ({ label: String(scene.label || 'Scene'), scriptText: String(scene.scriptText || '').trim() }))
      .filter(scene => scene.scriptText);
    const result = { checkedAt: this.now().toISOString(), status: 'error', unsupported: [], message: '', model: null };
    const service = this.ollama();
    result.model = service.model || null;
    try {
      const status = await service.checkOllama();
      if (!status.ok) throw new Error(status.message);
      const reply = await service.generateText(this.prompt(narration, sources), { json: true, maxTokens: 2048, temperature: 0 });
      const parsed = JSON.parse(String(reply).trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, ''));
      if (!Array.isArray(parsed?.unsupported)) throw new Error('The claim check reply had no "unsupported" list');
      result.unsupported = parsed.unsupported.slice(0, 50).map(item => ({
        scene: String(item?.scene || '').slice(0, 120),
        claim: String(item?.claim || '').trim().slice(0, 1000),
        reason: String(item?.reason || '').trim().slice(0, 500)
      })).filter(item => item.claim);
      result.status = result.unsupported.length ? 'failed' : 'passed';
      result.message = result.unsupported.length
        ? `${result.unsupported.length} claim${result.unsupported.length === 1 ? '' : 's'} without a matching source`
        : 'Every factual claim maps to a research source';
    } catch (error) {
      result.message = `Claim check could not run: ${error.message}. Start Ollama and re-run the claim check.`;
      this.logger.warn(result.message);
    }
    return result;
  }
}

module.exports = { ClaimCheckService };
