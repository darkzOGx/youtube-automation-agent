const OpenAI = require('openai');
const { Logger } = require('./logger');

const GEMINI_MODELS = [
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
];
const GEMINI_DEFAULT_MODEL = GEMINI_MODELS[0];
// Floor for the single retry after a thinking model exhausts a small budget.
const GEMINI_THINKING_RETRY_MIN_TOKENS = 1024;

const PROVIDERS = {
  openai: {
    name: 'OpenAI',
    baseURL: 'https://api.openai.com/v1',
    defaultModel: 'gpt-6.2-sol',
    models: ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-luna'],
    envKey: 'OPENAI_API_KEY',
  },
  openrouter: {
    name: 'OpenRouter',
    baseURL: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-6.2-sol',
    models: [
      'openai/gpt-6.2-sol',
      'anthropic/claude-fable-5.2',
      'anthropic/claude-sonnet-5.5',
      'google/gemini-4-hydrogen',
      'moonshotai/kimi-k3.1-pro',
      'z-ai/glm-5.3',
      'deepseek/deepseek-v4.1-flash',
      'minimax/minimax-m3.1-flash',
    ],
    envKey: 'OPENROUTER_API_KEY',
  },
  kimi: {
    name: 'Kimi (Moonshot AI)',
    baseURL: 'https://api.moonshot.ai/v1',
    defaultModel: 'kimi-k3.1-pro',
    models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3'],
    envKey: 'MOONSHOT_API_KEY',
  },
  mimo: {
    name: 'MiMo (Xiaomi)',
    baseURL: 'https://api.xiaomimimo.com/v1',
    defaultModel: 'mimo-v2.6-pro',
    models: ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'],
    envKey: 'MIMO_API_KEY',
  },
  glm: {
    name: 'GLM (Zhipu AI)',
    baseURL: 'https://api.z.ai/api/paas/v4/',
    defaultModel: 'glm-5.3',
    models: ['glm-5.3', 'glm-5.3-flash', 'glm-5.3-prime'],
    envKey: 'GLM_API_KEY',
  },
  deepseek: {
    name: 'DeepSeek',
    baseURL: 'https://api.deepseek.com',
    defaultModel: 'deepseek-flash',
    models: ['deepseek-flash', 'deepseek-v4-pro'],
    envKey: 'DEEPSEEK_API_KEY',
  },
  minimax: {
    name: 'MiniMax',
    baseURL: 'https://api.minimax.io/v1',
    defaultModel: 'MiniMax-M3.1-Flash',
    models: ['MiniMax-M3.1-Flash', 'MiniMax-M3'],
    // MINIMAX_API_KEY already selects MiniMax H3 video; reusing it here would
    // silently switch Gemini users with a video key over to MiniMax text.
    envKey: 'MINIMAX_TEXT_API_KEY',
  },
  ollama: {
    name: 'Ollama (Local)',
    baseURL: 'http://127.0.0.1:11434/v1',
    defaultModel: 'llama3.3',
    models: ['llama3.3', 'qwen2.5:14b', 'qwen2.5:7b', 'gemma3', 'mistral'],
    envKey: 'OLLAMA_MODEL',
    baseURLEnvKey: 'OLLAMA_BASE_URL',
    local: true,
  },
  local_llm: {
    name: 'Local OpenAI-Compatible (LM Studio / vLLM)',
    baseURL: 'http://127.0.0.1:1234/v1',
    defaultModel: 'local-model',
    models: ['local-model'],
    envKey: 'LOCAL_LLM_BASE_URL',
    baseURLEnvKey: 'LOCAL_LLM_BASE_URL',
    local: true,
  },
};

// Claude has its own API shape, so it sits outside the OpenAI-compatible presets.
const ANTHROPIC_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
const ANTHROPIC_DEFAULT_MODEL = ANTHROPIC_MODELS[0];

class AITextService {
  constructor(credentials = {}, options = {}) {
    this.logger = new Logger('AITextService');
    this.client = null;
    this.gemini = null;
    this.model = null;
    this.defaultModel = null;
    this.providerName = null;
    const allowEnv = options.allowEnvFallback !== false;

    this._init(credentials || {}, allowEnv);
  }

  _init(credentials, allowEnv = true) {
    const provider = credentials.aiProvider?.provider;
    const apiKey = credentials.aiProvider?.apiKey;
    const model = credentials.aiProvider?.model;
    const customBaseURL = credentials.aiProvider?.baseURL;

    if (provider === 'anthropic' && apiKey) {
      return this._initAnthropic(apiKey, model || (allowEnv ? process.env.ANTHROPIC_MODEL : null));
    }
    // From the environment only when asked for, so that a stray ANTHROPIC_API_KEY
    // never starts billing on its own.
    if (!provider && allowEnv && process.env.AI_PROVIDER === 'anthropic' && process.env.ANTHROPIC_API_KEY) {
      return this._initAnthropic(process.env.ANTHROPIC_API_KEY, process.env.ANTHROPIC_MODEL);
    }

    if (provider && PROVIDERS[provider] && (apiKey || PROVIDERS[provider].local)) {
      const preset = PROVIDERS[provider];
      const effectiveBaseURL = customBaseURL || (allowEnv && preset.baseURLEnvKey ? process.env[preset.baseURLEnvKey] : null) || preset.baseURL;
      return this._initOpenAICompatible(
        { ...preset, baseURL: effectiveBaseURL },
        apiKey || (preset.local ? 'local-no-key' : ''),
        model || (allowEnv ? process.env.AI_MODEL : null)
      );
    }

    if (credentials.openai?.apiKey) {
      return this._initOpenAICompatible(
        PROVIDERS.openai,
        credentials.openai.apiKey,
        credentials.openai.model || (allowEnv ? (process.env.OPENAI_MODEL || process.env.AI_MODEL) : null)
      );
    }

    if (credentials.gemini?.apiKey) {
      return this._initGemini(
        credentials.gemini.apiKey,
        credentials.gemini.model || (allowEnv ? (process.env.GEMINI_MODEL || process.env.AI_MODEL) : null)
      );
    }

    if (allowEnv) {
      for (const [id, preset] of Object.entries(PROVIDERS)) {
        const envVal = process.env[preset.envKey];
        const localBaseVal = preset.local && preset.baseURLEnvKey ? process.env[preset.baseURLEnvKey] : null;
        if (envVal || localBaseVal) {
          const effectiveBaseURL = localBaseVal || preset.baseURL;
          const effectiveKey = preset.local ? (process.env.LOCAL_LLM_API_KEY || 'local-no-key') : envVal;
          const envModel =
            (id === 'openai' ? process.env.OPENAI_MODEL : null) ||
            (id === 'ollama' ? process.env.OLLAMA_MODEL : null) ||
            (id === 'local_llm' ? process.env.LOCAL_LLM_MODEL : null) ||
            process.env.AI_MODEL;
          return this._initOpenAICompatible({ ...preset, baseURL: effectiveBaseURL }, effectiveKey, envModel);
        }
      }

      if (process.env.GEMINI_API_KEY) {
        return this._initGemini(process.env.GEMINI_API_KEY, process.env.GEMINI_MODEL || process.env.AI_MODEL);
      }
    }

    this.logger.warn('No AI text provider configured — text generation unavailable');
  }

  _initOpenAICompatible(preset, apiKey, model) {
    this.client = new OpenAI({ apiKey, baseURL: preset.baseURL });
    this.defaultModel = model || preset.defaultModel;
    this.model = this.defaultModel;
    this.providerName = preset.name;
    this.logger.info(`${preset.name} initialized (model: ${this.model})`);
  }

  _initGemini(apiKey, model) {
    try {
      const { GoogleGenAI } = require('@google/genai');
      this.gemini = new GoogleGenAI({ apiKey });
      this.defaultModel = model || GEMINI_DEFAULT_MODEL;
      this.model = this.defaultModel;
      this.providerName = 'Google Gemini';
      this.logger.info(`Gemini initialized (model: ${this.model})`);
    } catch (error) {
      this.logger.error('Failed to initialize Gemini:', error.message);
    }
  }

  _initAnthropic(apiKey, model) {
    const Anthropic = require('@anthropic-ai/sdk');
    this.anthropic = new Anthropic({ apiKey });
    this.defaultModel = model || ANTHROPIC_DEFAULT_MODEL;
    this.model = this.defaultModel;
    this.providerName = 'Anthropic';
    this.logger.info(`Anthropic initialized (model: ${this.model})`);
  }

  async _generateAnthropicText(model, prompt, maxTokens) {
    // Thinking counts against max_tokens, so the small budgets the agents ask
    // for would cut replies off. Current models reject temperature.
    const request = {
      model,
      max_tokens: Math.max(maxTokens, 16000),
      messages: [{ role: 'user', content: prompt }]
    };
    // Models with safety classifiers can retry a declined request on a fallback.
    if (/^claude-(opus-5|sonnet-5-5|fable-5)/.test(model)) {
      request.betas = ['server-side-fallback-2026-07-01'];
      request.fallbacks = 'default';
    }

    const response = await this.anthropic.beta.messages.stream(request).finalMessage();
    if (response.stop_reason === 'refusal') {
      throw new Error('Anthropic declined this request. Rephrase the topic and try again.');
    }
    if (response.stop_reason === 'max_tokens') {
      throw new Error('Anthropic ran out of output tokens before finishing the reply.');
    }
    const text = response.content.filter(block => block.type === 'text').map(block => block.text).join('');
    if (!this._hasText(text)) {
      throw new Error('Anthropic returned an empty response.');
    }
    return text;
  }

  setModelOverride(model) {
    const trimmed = String(model || '').trim();
    this.model = trimmed || this.defaultModel || this.model;
    return this.model;
  }

  async generateText(prompt, options = {}) {
    const model = options.model || this.model;
    const maxTokens = options.maxTokens || 2048;
    const temperature = options.temperature ?? 0.7;

    if (this.anthropic) return this._generateAnthropicText(model, prompt, maxTokens);

    if (this.gemini) {
      const config = { maxOutputTokens: maxTokens };
      if (!/^gemini-(?:3\.(?:[5-9]|\d{2,})|[4-9]|\d{2,})[.-]/.test(model)) config.temperature = temperature;
      let response = await this.gemini.models.generateContent({
        model,
        contents: prompt,
        config,
      });
      let text = response && response.text;

      // Thinking models (gemini-3.x flash/pro) count thoughts against
      // maxOutputTokens, so a small budget can be spent before any text is
      // written. Retry once with room for the thoughts plus the answer.
      if (!this._hasText(text) && this._geminiFinishReason(response) === 'MAX_TOKENS') {
        const retryTokens = Math.max(maxTokens * 4, GEMINI_THINKING_RETRY_MIN_TOKENS);
        response = await this.gemini.models.generateContent({
          model,
          contents: prompt,
          config: { ...config, maxOutputTokens: retryTokens },
        });
        text = response && response.text;
      }

      if (!this._hasText(text)) {
        throw new Error(this._geminiEmptyResponseMessage(response));
      }
      return text;
    }

    if (!this.client) {
      throw new Error('No AI text provider configured');
    }

    const params = {
      model,
      messages: [{ role: 'user', content: prompt }],
      temperature,
    };

    const tokenParams = [
      { max_completion_tokens: maxTokens },
      { max_tokens: maxTokens },
    ];

    let lastError = null;
    for (let index = 0; index < tokenParams.length; index++) {
      const request = { ...params, ...tokenParams[index] };
      try {
        const response = await this.client.chat.completions.create(request);
        return this._extractContent(response);
      } catch (error) {
        lastError = error;
        const message = error?.message || '';
        const unsupportedTemperature =
          error?.status === 400 &&
          /temperature/i.test(message) &&
          /(unsupported value|does not support|only the default)/i.test(message);

        if (unsupportedTemperature) {
          const { temperature: _temperature, ...withoutTemperature } = request;
          try {
            const response = await this.client.chat.completions.create(withoutTemperature);
            return this._extractContent(response);
          } catch (retryError) {
            lastError = retryError;
          }
        }

        // Older models and some providers reject max_completion_tokens with a
        // 400; retry with the legacy max_tokens spelling. This also applies if
        // the temperature-compatible retry exposed the token incompatibility.
        if (
          index === 0 &&
          lastError?.status === 400 &&
          /max(_completion)?_tokens/i.test(lastError.message || '')
        ) {
          continue;
        }
        throw lastError;
      }
    }

    throw lastError;
  }

  _hasText(text) {
    return typeof text === 'string' && text.trim().length > 0;
  }

  _geminiFinishReason(response) {
    return response?.candidates?.[0]?.finishReason || null;
  }

  _geminiEmptyResponseMessage(response) {
    const finishReason = this._geminiFinishReason(response);
    const blockReason = response?.promptFeedback?.blockReason;
    if (finishReason === 'MAX_TOKENS') {
      const thoughts = response?.usageMetadata?.thoughtsTokenCount;
      return `${this.providerName} spent its whole output budget${thoughts ? ` (${thoughts} thinking tokens)` : ''} before writing any text. Raise maxTokens, or choose a model that does not think, such as gemini-3.5-flash-lite.`;
    }
    if (blockReason || ['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION'].includes(finishReason)) {
      return `${this.providerName} blocked the response (${blockReason || finishReason}). Rephrase the prompt or topic and try again.`;
    }
    return `${this.providerName} returned an empty response${finishReason ? ` (finishReason: ${finishReason})` : ''}. Check the API key and model quota — free-tier Gemini keys are rate-limited and can return empty output.`;
  }

  _extractContent(response) {
    const content =
      response &&
      response.choices &&
      response.choices[0] &&
      response.choices[0].message
        ? response.choices[0].message.content
        : null;

    if (typeof content !== 'string' || !content.trim()) {
      // A null/empty body used to surface as cryptic "Unexpected end of JSON input"
      // in the agents' JSON parsers. Report the real cause instead.
      throw new Error(
        `${this.providerName} returned an empty response. Check the API key and model quota.`
      );
    }
    return content;
  }

  isAvailable() {
    return !!(this.client || this.gemini || this.anthropic);
  }
}

module.exports = { ANTHROPIC_MODELS, ANTHROPIC_DEFAULT_MODEL, AITextService, PROVIDERS, GEMINI_MODELS, GEMINI_DEFAULT_MODEL };
