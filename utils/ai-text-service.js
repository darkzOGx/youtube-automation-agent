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

const OLLAMA_DEFAULT_BASE_URL = 'http://127.0.0.1:11434/v1';
// CPU-only inference of a 7B model can take minutes for a full script.
const OLLAMA_DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const OLLAMA_STRICT_JSON_INSTRUCTION =
  'Your previous answer was not valid JSON. Respond with one valid JSON object only: no markdown, no code fences, no comments, no text before or after it. Use double quotes for every key and string.';

function ollamaBaseURL(baseURL) {
  return String(baseURL || process.env.OLLAMA_BASE_URL || OLLAMA_DEFAULT_BASE_URL).replace(/\/+$/, '');
}

function ollamaTimeoutMs() {
  const value = Number(process.env.OLLAMA_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : OLLAMA_DEFAULT_TIMEOUT_MS;
}

function isValidJSON(text) {
  const cleaned = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
  try {
    JSON.parse(cleaned);
    return true;
  } catch (_error) {
    return false;
  }
}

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
    name: 'Ollama (local)',
    baseURL: OLLAMA_DEFAULT_BASE_URL,
    defaultModel: 'qwen2.5:7b',
    models: ['qwen2.5:7b'],
    // No API key: setting OLLAMA_MODEL is what selects Ollama from the environment.
    envKey: 'OLLAMA_MODEL',
    local: true,
  },
};

class AITextService {
  constructor(credentials = {}) {
    this.logger = new Logger('AITextService');
    this.client = null;
    this.gemini = null;
    this.model = null;
    this.providerName = null;
    this.isOllama = false;
    this.baseURL = null;

    this._init(credentials);
  }

  _init(credentials) {
    const provider = credentials.aiProvider?.provider;
    const apiKey = credentials.aiProvider?.apiKey;
    const model = credentials.aiProvider?.model;

    if (provider && PROVIDERS[provider]?.local) {
      return this._initOllama(credentials.aiProvider.baseURL, model || process.env.OLLAMA_MODEL || process.env.AI_MODEL);
    }

    if (provider && PROVIDERS[provider] && apiKey) {
      return this._initOpenAICompatible(PROVIDERS[provider], apiKey, model || process.env.AI_MODEL);
    }

    if (credentials.openai?.apiKey) {
      return this._initOpenAICompatible(
        PROVIDERS.openai,
        credentials.openai.apiKey,
        credentials.openai.model || process.env.OPENAI_MODEL || process.env.AI_MODEL
      );
    }

    // An explicit OLLAMA_MODEL wins over cloud keys in .env, which are often
    // present only for images and narration.
    if (process.env.OLLAMA_MODEL) {
      return this._initOllama(null, process.env.OLLAMA_MODEL);
    }

    for (const [id, preset] of Object.entries(PROVIDERS)) {
      if (preset.local) continue;
      const key = process.env[preset.envKey];
      if (key) {
        const envModel = (id === 'openai' ? process.env.OPENAI_MODEL : null) || process.env.AI_MODEL;
        return this._initOpenAICompatible(preset, key, envModel);
      }
    }

    const geminiKey = credentials.gemini?.apiKey || process.env.GEMINI_API_KEY;
    if (geminiKey) {
      return this._initGemini(geminiKey, credentials.gemini?.model || process.env.GEMINI_MODEL || process.env.AI_MODEL);
    }

    this.logger.warn('No AI text provider configured — text generation unavailable');
  }

  _initOpenAICompatible(preset, apiKey, model) {
    this.client = new OpenAI({ apiKey, baseURL: preset.baseURL });
    this.model = model || preset.defaultModel;
    this.providerName = preset.name;
    this.logger.info(`${preset.name} initialized (model: ${this.model})`);
  }

  _initOllama(baseURL, model) {
    this.baseURL = ollamaBaseURL(baseURL);
    // Ollama ignores the key, but the SDK requires one. No SDK retries: a
    // timed-out CPU generation should not silently run two more times.
    this.client = new OpenAI({ apiKey: 'ollama', baseURL: this.baseURL, timeout: ollamaTimeoutMs(), maxRetries: 0 });
    this.model = model || PROVIDERS.ollama.defaultModel;
    this.providerName = PROVIDERS.ollama.name;
    this.isOllama = true;
    this.logger.info(`Ollama initialized (${this.baseURL}, model: ${this.model})`);
  }

  // Configured means the server answers GET /api/tags and lists the model.
  async checkOllama({ timeoutMs = 5000 } = {}) {
    const root = this.baseURL.replace(/\/v1$/, '');
    let response;
    try {
      response = await fetch(`${root}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      return { ok: false, message: `Ollama server at ${root} did not respond (${error.message}). Start Ollama or set OLLAMA_BASE_URL.` };
    }
    if (!response.ok) {
      return { ok: false, message: `Ollama server at ${root} returned HTTP ${response.status} for /api/tags.` };
    }
    const body = await response.json().catch(() => ({}));
    const names = (Array.isArray(body.models) ? body.models : []).flatMap(entry => [entry.name, entry.model]).filter(Boolean);
    const wanted = this.model.includes(':') ? this.model : `${this.model}:latest`;
    if (!names.includes(this.model) && !names.includes(wanted)) {
      return { ok: false, message: `Ollama model "${this.model}" is not installed. Run: ollama pull ${this.model}` };
    }
    return { ok: true, message: `Ollama is running at ${root} with model ${this.model}.` };
  }

  // Streams the reply. A non-streamed request sends no response headers until the whole answer is
  // generated, and Node's fetch (undici) drops a request after 5 minutes without headers, whatever
  // the SDK timeout says; long CPU-only generations hit that. Streaming sends headers at once.
  async _ollamaCompletion(request) {
    const response = await this.client.chat.completions.create({ ...request, stream: true });
    if (!response || typeof response[Symbol.asyncIterator] !== 'function') return this._extractContent(response);
    let text = '';
    for await (const chunk of response) text += chunk?.choices?.[0]?.delta?.content || '';
    return text;
  }

  async _generateOllama(prompt, { model, maxTokens, temperature, json }) {
    const request = {
      model,
      messages: [{ role: 'user', content: prompt }],
      temperature,
      max_tokens: maxTokens,
    };
    if (!json) {
      return this._ollamaCompletion(request);
    }

    // Ollama maps json_object to its format: "json" constrained decoding.
    request.response_format = { type: 'json_object' };
    const first = await this._ollamaCompletion(request);
    if (isValidJSON(first)) return first;

    this.logger.warn('Ollama returned invalid JSON; retrying once with a stricter prompt');
    const retry = await this._ollamaCompletion({
      ...request,
      messages: [{ role: 'system', content: OLLAMA_STRICT_JSON_INSTRUCTION }, ...request.messages],
      temperature: Math.min(temperature, 0.2),
    });
    if (!isValidJSON(retry)) {
      throw new Error(`Ollama model ${model} returned invalid JSON twice. Try a larger model or raise maxTokens.`);
    }
    return retry;
  }

  _initGemini(apiKey, model) {
    try {
      const { GoogleGenAI } = require('@google/genai');
      this.gemini = new GoogleGenAI({ apiKey });
      this.model = model || GEMINI_DEFAULT_MODEL;
      this.providerName = 'Google Gemini';
      this.logger.info(`Gemini initialized (model: ${this.model})`);
    } catch (error) {
      this.logger.error('Failed to initialize Gemini:', error.message);
    }
  }

  async generateText(prompt, options = {}) {
    const model = options.model || this.model;
    const maxTokens = options.maxTokens || 2048;
    const temperature = options.temperature ?? 0.7;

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

    if (this.isOllama) {
      return this._generateOllama(prompt, { model, maxTokens, temperature, json: Boolean(options.json) });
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
        this.isOllama
          ? `${this.providerName} returned an empty response. Check that model ${this.model} is installed and the request did not time out.`
          : `${this.providerName} returned an empty response. Check the API key and model quota.`
      );
    }
    return content;
  }

  isAvailable() {
    return !!(this.client || this.gemini);
  }
}

module.exports = { AITextService, PROVIDERS, GEMINI_MODELS, GEMINI_DEFAULT_MODEL };
