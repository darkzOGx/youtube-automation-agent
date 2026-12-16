const OpenAI = require('openai');
const Replicate = require('replicate');
const fs = require('fs').promises;
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const axios = require('axios');
const sharp = require('sharp');
const { Logger } = require('./logger');
const { runFFmpeg, getMediaDuration, checkFFmpeg, ffmpegInstallHint } = require('./ffmpeg');
const { MediaGenerationService } = require('./media-generation-service');
const { StockBRollService } = require('./stock-broll-service');
const { buildBurnFilter } = require('./kinetic-captions-service');
const {
  isLoudnormEnabled,
  buildLoudnormFilter,
  applyPronunciationLexicon
} = require('./audio-mastering-service');

const execFileAsync = promisify(execFile);
const DEFAULT_OPENAI_IMAGE_MODEL = 'gpt-image-2.6-flare';

// Turns an image provider SDK error into one readable line that leads with the
// fix when the cause is recognisable. @google/genai puts the raw JSON error
// body in error.message, which is unreadable on a console.
function describeImageProviderError(provider, model, error) {
  const raw = String(error?.message || error || 'Unknown error');
  let status = Number(error?.status) || null;
  let code = String(error?.code || '');
  let detail = raw;
  try {
    const body = JSON.parse(raw.slice(raw.indexOf('{')));
    if (body?.error) {
      status = status || Number(body.error.code) || null;
      code = body.error.status || code;
      detail = body.error.message || raw;
    }
  } catch (_error) { /* not a JSON error body */ }

  const text = `${code} ${detail}`;
  let fix = null;
  if (provider === 'Gemini') {
    if (/limit:\s*0\b/i.test(text) || (status === 429 && /free.?tier/i.test(text))) {
      fix = `this key has no quota for ${model}. Gemini image models are not on the free tier: turn on billing for the Google Cloud project that owns this API key (AI Studio → API keys → Set up billing). A paid account does not help if the key belongs to a different project.`;
    } else if (status === 429 || /RESOURCE_EXHAUSTED/i.test(code)) {
      fix = 'Gemini rate-limited this key. Wait a minute and retry, or raise the project quota.';
    } else if (/API key not valid|API key expired|API_KEY_INVALID/i.test(text)) {
      fix = 'the Gemini API key was rejected. Create a new key in Google AI Studio and save it in Settings.';
    } else if (/location is not supported|user location/i.test(text)) {
      fix = 'Gemini image generation is not available in your region for this key.';
    } else if (status === 404 || /NOT_FOUND|not supported for generateContent/i.test(text)) {
      fix = `${model} is not available to this key. Set GEMINI_IMAGE_MODEL to an image model your key can use (for example gemini-3.1-flash-image).`;
    } else if (status === 403 || /PERMISSION_DENIED|SERVICE_DISABLED/i.test(text)) {
      fix = "this key's Google Cloud project cannot call the Gemini API. Enable the Generative Language API for that project, or create the key in Google AI Studio.";
    }
  } else if (provider === 'OpenAI') {
    if (status === 401 || /invalid_api_key|Incorrect API key/i.test(text)) {
      fix = 'the OpenAI API key was rejected. Check the key in Settings.';
    } else if (/insufficient_quota|billing/i.test(text)) {
      fix = 'the OpenAI account has no remaining credit. Add billing at platform.openai.com.';
    } else if (status === 403 && /verif/i.test(text)) {
      fix = `${model} requires a verified OpenAI organization (platform.openai.com → Settings → Organization → Verify).`;
    } else if (status === 429) {
      fix = 'OpenAI rate-limited this key. Wait a minute and retry.';
    }
  }

  const label = [status, code && code !== String(status) ? code : null].filter(Boolean).join(' ');
  const summary = `${provider} image generation (${model}) failed${label ? ` [${label}]` : ''}.`;
  const shortDetail = detail.replace(/\s+/g, ' ').trim().slice(0, 220);
  return fix ? `${summary} Fix: ${fix} Details: ${shortDetail}` : `${summary} ${shortDetail}`;
}

class AIVideoGenerator {
  constructor(credentials, options = {}) {
    this.logger = new Logger('AIVideoGenerator');
    const resolvedCredentials = credentials?.credentials || credentials || {};
    this.db = options.db || null;
    this.getMediaDuration = options.getMediaDuration || getMediaDuration;
    this.lastVideoResult = null;
    this.lastNarrationResult = null;
    
    // Initialize AI services with graceful fallback
    const openaiKey = resolvedCredentials.openai?.apiKey || process.env.OPENAI_API_KEY;
    const replicateKey = resolvedCredentials.replicate?.apiKey || process.env.REPLICATE_API_TOKEN || process.env.REPLICATE_API_KEY;
    
    if (openaiKey) {
      this.openai = new OpenAI({ apiKey: openaiKey });
      this.logger.info('OpenAI service initialized');
    } else {
      this.logger.warn('OpenAI API key not found - AI features will be simulated');
    }
    
    if (replicateKey) {
      this.replicate = new Replicate({ auth: replicateKey });
      this.logger.info('Replicate service initialized');
    } else {
      this.logger.warn('Replicate API key not found - advanced video generation unavailable');
    }

    // Gemini media generation (images + native TTS) — free-tier alternative to OpenAI
    const geminiKey = resolvedCredentials.gemini?.apiKey || process.env.GEMINI_API_KEY;
    if (geminiKey) {
      try {
        const { GoogleGenAI } = require('@google/genai');
        this.gemini = new GoogleGenAI({ apiKey: geminiKey });
        this.logger.info('Gemini media service initialized (images + TTS)');
      } catch (error) {
        this.logger.warn('Failed to initialize Gemini media service:', error.message);
      }
    }
    
    // ElevenLabs configuration
    this.elevenLabsApiKey = resolvedCredentials.elevenLabs?.apiKey || process.env.ELEVENLABS_API_KEY;
    this.elevenLabsVoiceId = resolvedCredentials.elevenLabs?.voiceId || process.env.ELEVENLABS_VOICE_ID;
    this.elevenLabsModel = process.env.ELEVENLABS_TTS_MODEL || 'eleven_v4';

    // Local / zero-key TTS configuration (Kokoro / OpenedAI Speech / Edge-TTS / Piper)
    this.localTtsUrl = resolvedCredentials.localTts?.baseURL || process.env.KOKORO_TTS_URL || process.env.LOCAL_TTS_URL || null;
    this.localTtsVoice = resolvedCredentials.localTts?.voice || process.env.LOCAL_TTS_VOICE || process.env.KOKORO_TTS_VOICE || 'af_heart';
    this.localTtsModel = resolvedCredentials.localTts?.model || process.env.LOCAL_TTS_MODEL || 'kokoro';
    this.edgeTtsVoice = resolvedCredentials.edgeTts?.voice || process.env.EDGE_TTS_VOICE || null;
    this.piperModelPath = resolvedCredentials.piper?.modelPath || process.env.PIPER_MODEL_PATH || null;

    // Free stock B-roll (Pexels / Pixabay) and background music defaults
    this.stockBRoll = options.stockBRoll || new StockBRollService(resolvedCredentials, { logger: this.logger });
    this.lastStockAssets = [];

    this.mediaGeneration = options.mediaGeneration || (this.db
      ? new MediaGenerationService(this.db, resolvedCredentials, { logger: this.logger })
      : null);
  }

  async getStudioMediaSettings() {
    const stored = this.db?.getAllSettings ? await this.db.getAllSettings() : {};
    return {
      stored,
      ttsProvider: String(process.env.TTS_PROVIDER || stored.tts_provider || 'auto').trim().toLowerCase(),
      ttsVoice: String(stored.tts_voice || '').trim() || null,
      captionStyle: String(process.env.DEFAULT_CAPTION_STYLE || stored.default_caption_style || 'clean-bottom').trim(),
      motionEffect: String(process.env.VIDEO_MOTION_EFFECT || stored.video_motion_effect || 'kenburns').trim().toLowerCase(),
      stockBrollEnabled: String(process.env.STOCK_BROLL_ENABLED ?? stored.stock_broll_enabled ?? 'true').toLowerCase() !== 'false',
      bgmPath: process.env.BGM_TRACK_PATH || stored.bgm_track_path || null,
      bgmVolume: Number(process.env.BGM_VOLUME ?? stored.bgm_volume ?? 0.16),
      loudnorm: isLoudnormEnabled(stored),
      pronunciationLexicon: process.env.PRONUNCIATION_LEXICON || stored.pronunciation_lexicon || ''
    };
  }

  listTTSProviders() {
    const openaiModel = process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts';
    const geminiModel = process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts';
    return [
      { id: 'elevenlabs', label: 'ElevenLabs', model: this.elevenLabsModel, available: Boolean(this.elevenLabsApiKey && this.elevenLabsVoiceId) },
      { id: 'gemini', label: 'Google Gemini TTS', model: geminiModel, available: Boolean(this.gemini) },
      { id: 'openai', label: 'OpenAI TTS (retires legacy HTTP Jan 2027)', model: openaiModel, available: Boolean(this.openai) },
      { id: 'local_tts', label: 'Local OpenAI-Compatible TTS (Kokoro)', model: this.localTtsModel, available: Boolean(this.localTtsUrl) },
      { id: 'edge_tts', label: 'Edge-TTS CLI', model: this.edgeTtsVoice || 'en-US-AndrewNeural', available: Boolean(this.edgeTtsVoice) },
      { id: 'piper', label: 'Piper Local TTS', model: this.piperModelPath ? path.basename(this.piperModelPath) : 'piper', available: Boolean(this.piperModelPath) }
    ];
  }

  buildTTSCandidates(preferred = 'auto', voiceOverride = null) {
    const openaiModel = process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts';
    const geminiModel = process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts';
    const pool = [];
    if (this.elevenLabsApiKey && this.elevenLabsVoiceId) {
      pool.push({
        id: 'elevenlabs',
        model: this.elevenLabsModel,
        localFree: false,
        run: (spoken, out) => this.generateElevenLabsTTS(spoken, out, voiceOverride)
      });
    }
    if (this.gemini) {
      pool.push({
        id: 'gemini',
        model: geminiModel,
        localFree: false,
        run: (spoken, out) => this.generateGeminiTTS(spoken, out, voiceOverride)
      });
    }
    if (this.openai) {
      pool.push({
        id: 'openai',
        model: openaiModel,
        localFree: false,
        run: (spoken, out) => this.generateOpenAITTS(spoken, out, voiceOverride)
      });
    }
    if (this.localTtsUrl) {
      pool.push({
        id: 'local_tts',
        model: this.localTtsModel,
        localFree: true,
        run: (spoken, out) => this.generateLocalOpenAITTS(spoken, out, voiceOverride)
      });
    }
    if (this.edgeTtsVoice) {
      pool.push({
        id: 'edge_tts',
        model: voiceOverride || this.edgeTtsVoice,
        localFree: true,
        run: (spoken, out) => this.generateEdgeTTS(spoken, out, voiceOverride)
      });
    }
    if (this.piperModelPath) {
      pool.push({
        id: 'piper',
        model: path.basename(this.piperModelPath),
        localFree: true,
        run: (spoken, out) => this.generatePiperTTS(spoken, out)
      });
    }

    const pref = String(preferred || 'auto').toLowerCase();
    if (pref === 'local') {
      const localFirst = pool.filter(item => item.localFree);
      const rest = pool.filter(item => !item.localFree);
      return [...localFirst, ...rest];
    }
    if (pref && pref !== 'auto') {
      const chosen = pool.filter(item => item.id === pref);
      const rest = pool.filter(item => item.id !== pref);
      return [...chosen, ...rest];
    }
    return pool;
  }

  describeTTSError(providerId, model, error) {
    const raw = String(error?.message || error || 'Unknown TTS error').replace(/\s+/g, ' ').trim().slice(0, 220);
    if (providerId === 'openai' && /404|model_not_found|deprecat|retir|not supported/i.test(raw)) {
      return `OpenAI TTS (${model}) failed: legacy HTTP TTS models are retiring in January 2027 — configure Gemini TTS (GEMINI_API_KEY), ElevenLabs, or local Kokoro TTS. Details: ${raw}`;
    }
    return `${providerId} (${model}) failed: ${raw}`;
  }

  async generateTTSAudio(text, outputPath, options = {}) {
    this.logger.info('Generating TTS audio...');
    this.lastNarrationResult = null;
    const settings = await this.getStudioMediaSettings();
    const lexicon = options.pronunciationLexicon !== undefined ? options.pronunciationLexicon : settings.pronunciationLexicon;
    const spokenText = applyPronunciationLexicon(text, lexicon);
    const preferred = options.ttsProvider || settings.ttsProvider || 'auto';
    const voiceOverride = options.ttsVoice || settings.ttsVoice || null;
    const candidates = this.buildTTSCandidates(preferred, voiceOverride);

    if (!candidates.length) {
      const generatedPath = await this.simulateTTSGeneration(spokenText, outputPath);
      this.lastNarrationResult = {
        status: 'unavailable',
        path: generatedPath,
        provider: 'simulation',
        model: null,
        externalTaskId: null,
        generatedAt: new Date().toISOString(),
        simulated: true,
        lexiconApplied: spokenText !== String(text ?? ''),
        cost: { provider: 'simulation', amount: 0, currency: 'USD', invoiceRequired: false }
      };
      return generatedPath;
    }

    const ordered = options.allowFallback === false ? candidates.slice(0, 1) : candidates;
    const providerFailures = [];
    for (const [index, candidate] of ordered.entries()) {
      try {
        const generatedPath = await candidate.run(spokenText, outputPath);
        const usable = await this.isUsableAudioFile(generatedPath);
        if (!usable) {
          throw new Error('Provider returned an empty or unusable audio file');
        }
        this.lastNarrationResult = {
          status: 'ready',
          path: generatedPath,
          provider: candidate.id,
          model: candidate.model,
          externalTaskId: null,
          generatedAt: new Date().toISOString(),
          simulated: false,
          lexiconApplied: spokenText !== String(text ?? ''),
          fallbackFrom: index > 0 ? ordered[0].id : null,
          providerFailures,
          cost: {
            provider: candidate.id,
            amount: candidate.localFree ? 0 : null,
            currency: candidate.localFree ? 'USD' : null,
            invoiceRequired: !candidate.localFree
          }
        };
        return generatedPath;
      } catch (error) {
        const summary = this.describeTTSError(candidate.id, candidate.model, error);
        providerFailures.push(summary);
        if (index < ordered.length - 1) {
          this.logger.warn(`${summary} Falling back to ${ordered[index + 1].id}.`);
        }
      }
    }

    const primary = ordered[0];
    const finalMessage = providerFailures.join(' | ');
    this.lastNarrationResult = {
      status: 'failed',
      path: null,
      provider: primary.id,
      model: primary.model,
      externalTaskId: null,
      generatedAt: new Date().toISOString(),
      simulated: false,
      error: finalMessage,
      providerFailures,
      cost: { provider: primary.id, amount: null, currency: null, invoiceRequired: !primary.localFree }
    };
    const finalError = new Error(finalMessage);
    finalError.providerFailures = providerFailures;
    this.logger.error('TTS generation failed across all configured providers:', finalError);
    throw finalError;
  }

  async generateLocalOpenAITTS(text, outputPath, voiceOverride = null) {
    const base = String(this.localTtsUrl || '').replace(/\/+$/, '');
    const endpoint = /\/audio\/speech$/i.test(base)
      ? base
      : /\/v1$/i.test(base)
        ? `${base}/audio/speech`
        : `${base}/v1/audio/speech`;
    const response = await axios({
      method: 'POST',
      url: endpoint,
      data: {
        model: this.localTtsModel,
        voice: voiceOverride || this.localTtsVoice,
        input: text,
        response_format: 'mp3'
      },
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.LOCAL_TTS_API_KEY ? { Authorization: `Bearer ${process.env.LOCAL_TTS_API_KEY}` } : {})
      },
      responseType: 'arraybuffer',
      timeout: 120000
    });
    const buffer = Buffer.from(response.data);
    if (!buffer.length) {
      throw new Error('Local TTS endpoint returned empty audio');
    }
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, buffer);
    this.logger.info(`Local TTS generation complete (${this.localTtsModel})`);
    return outputPath;
  }

  async generateEdgeTTS(text, outputPath, voiceOverride = null) {
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    const voice = voiceOverride || this.edgeTtsVoice || 'en-US-AndrewNeural';
    await execFileAsync('edge-tts', ['--voice', voice, '--text', text, '--write-media', outputPath], {
      timeout: 120000
    });
    this.logger.info(`Edge-TTS generation complete (${voice})`);
    return outputPath;
  }

  async generatePiperTTS(text, outputPath) {
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    const wavPath = outputPath.replace(/\.[^.]+$/, '.wav');
    await new Promise((resolve, reject) => {
      const child = execFile('piper', ['--model', this.piperModelPath, '--output_file', wavPath], { timeout: 120000 }, error => {
        if (error) reject(error);
        else resolve();
      });
      child.stdin.write(String(text || ''));
      child.stdin.end();
    });
    if (wavPath !== outputPath) {
      await runFFmpeg(['-y', '-i', wavPath, '-c:a', 'libmp3lame', '-b:a', '192k', outputPath]);
      await fs.unlink(wavPath).catch(() => {});
    }
    this.logger.info('Piper local TTS generation complete');
    return outputPath;
  }

  async generateElevenLabsTTS(text, outputPath, voiceOverride = null) {
    const voiceId = voiceOverride || this.elevenLabsVoiceId;
    const url = `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`;
    
    const data = {
      text: text,
      model_id: this.elevenLabsModel,
      voice_settings: {
        stability: 0.5,
        similarity_boost: 0.8,
        style: 0.0,
        use_speaker_boost: true
      }
    };

    const response = await axios({
      method: 'POST',
      url: url,
      data: data,
      headers: {
        'Accept': 'audio/mpeg',
        'Content-Type': 'application/json',
        'xi-api-key': this.elevenLabsApiKey
      },
      responseType: 'stream'
    });

    const writer = require('fs').createWriteStream(outputPath);
    response.data.pipe(writer);

    return new Promise((resolve, reject) => {
      writer.on('finish', () => {
        this.logger.info('ElevenLabs TTS generation complete');
        resolve(outputPath);
      });
      writer.on('error', reject);
    });
  }

  async generateOpenAITTS(text, outputPath, voiceOverride = null) {
    const model = process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts';
    const voice = voiceOverride || process.env.OPENAI_TTS_VOICE || 'coral';
    const response = await this.openai.audio.speech.create({
      model,
      voice,
      input: text,
      speed: 1.0
    });

    const buffer = Buffer.from(await response.arrayBuffer());
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, buffer);

    this.logger.info(`OpenAI TTS generation complete (${model})`);
    return outputPath;
  }

  async generateGeminiTTS(text, outputPath, voiceOverride = null) {
    const model = process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts';
    const voiceName = voiceOverride || process.env.GEMINI_TTS_VOICE || 'Kore';

    const response = await this.gemini.models.generateContent({
      model,
      contents: [{ parts: [{ text }] }],
      config: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName }
          }
        }
      }
    });

    const audioData = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    if (!audioData) {
      throw new Error('Gemini TTS returned no audio data');
    }

    // Gemini returns raw PCM (24kHz, mono, 16-bit); encode to the requested container via FFmpeg
    const pcmPath = outputPath + '.pcm';
    await fs.writeFile(pcmPath, Buffer.from(audioData, 'base64'));
    await runFFmpeg(['-y', '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', pcmPath, outputPath]);
    await fs.unlink(pcmPath).catch(() => {});

    this.logger.info('Gemini TTS generation complete');
    return outputPath;
  }

  async generateVisualAssets(prompt, style = "ethereal", count = 1) {
    this.logger.info(`Generating ${count} visual assets with style: ${style}`);

    try {
      const studioSettings = await this.getStudioMediaSettings();
      if (!this.openai && !this.gemini) {
        if (this.stockBRoll?.isAvailable() && studioSettings.stockBrollEnabled) {
          const stockPhotos = await this.stockBRoll.fetchForScenes([prompt], {
            mediaType: 'photo',
            orientation: 'landscape',
            maxClips: count
          });
          if (stockPhotos.length) {
            this.lastStockAssets.push(...stockPhotos);
            return stockPhotos.map(item => item.localPath);
          }
        }
        return await this.simulateVisualAssets(prompt, style, count);
      }

      const enhancedPrompt = this.enhanceVisualPrompt(prompt, style);
      const localPaths = [];

      for (let i = 0; i < count; i++) {
        const imagePath = path.join(__dirname, '..', 'data', 'assets', `visual_${Date.now()}_${i}.png`);
        await this.generateImage(enhancedPrompt, imagePath);
        localPaths.push(imagePath);
      }

      this.logger.info(`Generated ${localPaths.length} visual assets`);
      return localPaths;
    } catch (error) {
      this.logger.error('Visual asset generation failed:', error);
      return await this.simulateVisualAssets(prompt, style, count);
    }
  }

  async generateImage(prompt, imagePath) {
    await fs.mkdir(path.dirname(imagePath), { recursive: true });

    const providers = [];
    if (this.openai) {
      providers.push({ name: 'OpenAI', model: this.openaiImageModel(), run: () => this.generateOpenAIImage(prompt, imagePath) });
    }
    if (this.gemini) {
      providers.push({ name: 'Gemini', model: this.geminiImageModel(), run: () => this.generateGeminiImage(prompt, imagePath) });
    }
    if (!providers.length) {
      throw new Error('No image generation provider configured');
    }

    // Try every configured provider before giving up, so a broken OpenAI key
    // does not hide a working Gemini key (or the reverse).
    const failures = [];
    for (const [index, provider] of providers.entries()) {
      try {
        return await provider.run();
      } catch (error) {
        const description = describeImageProviderError(provider.name, provider.model, error);
        failures.push(description);
        if (index < providers.length - 1) {
          this.logger.warn(`${description} Trying ${providers[index + 1].name} instead.`);
        }
      }
    }

    const error = new Error(failures.join(' | '));
    error.providerFailures = failures;
    throw error;
  }

  openaiImageModel() {
    return process.env.OPENAI_IMAGE_MODEL || DEFAULT_OPENAI_IMAGE_MODEL;
  }

  geminiImageModel() {
    return process.env.GEMINI_IMAGE_MODEL || 'gemini-3.1-flash-image';
  }

  async generateOpenAIImage(prompt, imagePath) {
    const response = await this.openai.images.generate({
      model: this.openaiImageModel(),
      prompt: prompt,
      n: 1,
      size: "1536x1024",
      quality: "high",
    });

    if (response.data[0].b64_json) {
      const buffer = Buffer.from(response.data[0].b64_json, 'base64');
      await fs.writeFile(imagePath, buffer);
    } else {
      await this.downloadImage(response.data[0].url, imagePath);
    }

    return imagePath;
  }

  async generateGeminiImage(prompt, imagePath) {
    const model = this.geminiImageModel();

    const response = await this.gemini.models.generateContent({
      model,
      contents: prompt,
      config: {
        responseModalities: ['IMAGE'],
        imageConfig: {
          aspectRatio: '16:9',
          imageSize: '1K'
        }
      }
    });

    const parts = response.candidates?.[0]?.content?.parts || [];
    const imageParts = parts.filter(part =>
      part.inlineData?.data && (!part.inlineData.mimeType || part.inlineData.mimeType.startsWith('image/'))
    );
    const renderedImages = imageParts.filter(part => part.thought !== true);
    const imagePart = (renderedImages.length ? renderedImages : imageParts).at(-1);
    if (!imagePart) {
      throw new Error('Gemini image generation returned no image data');
    }

    const imageBuffer = Buffer.from(imagePart.inlineData.data, 'base64');
    const metadata = await sharp(imageBuffer, { failOn: 'error' }).metadata();
    if (!metadata.width || !metadata.height) {
      throw new Error('Gemini image generation returned an invalid image asset');
    }

    const extension = path.extname(imagePath).toLowerCase();
    const output = sharp(imageBuffer, { failOn: 'error' });
    if (extension === '.jpg' || extension === '.jpeg') {
      await output.jpeg({ quality: 92 }).toFile(imagePath);
    } else if (extension === '.webp') {
      await output.webp({ quality: 92 }).toFile(imagePath);
    } else {
      await output.png().toFile(imagePath);
    }
    return imagePath;
  }

  enhanceVisualPrompt(prompt, style) {
    const styleEnhancements = {
      ethereal: "ethereal, dreamy, mystical, soft lighting, floating particles, cosmic background",
      modern: "modern, clean, minimalist, professional, sleek design, contemporary",
      animated: "animated style, cartoon, vibrant colors, expressive, dynamic",
      cinematic: "cinematic lighting, dramatic, movie poster style, high contrast",
      abstract: "abstract art, geometric shapes, gradient colors, artistic composition"
    };

    const normalizedStyle = String(style || '').trim().toLowerCase();
    const enhancement = styleEnhancements[normalizedStyle] || String(style || '').trim() || styleEnhancements.ethereal;
    return `${prompt}, ${enhancement}, high quality, 16:9 aspect ratio, digital art`;
  }

  async downloadImage(url, outputPath) {
    const response = await axios({
      method: 'GET',
      url: url,
      responseType: 'stream'
    });

    const writer = require('fs').createWriteStream(outputPath);
    response.data.pipe(writer);

    return new Promise((resolve, reject) => {
      writer.on('finish', resolve);
      writer.on('error', reject);
    });
  }

  async generateVideo(script, visualAssets, audioPath, outputPath, options = {}) {
    this.logger.info('Generating video from assets...');
    this.lastVideoResult = null;
    try {
      if (this.mediaGeneration && options.productionId) {
        const narrationSeconds = await this.resolveNarrationSeconds(script, audioPath);
        const generated = await this.mediaGeneration.generateClips({
          jobId: options.jobId || null,
          productionId: options.productionId,
          script,
          visualAssets,
          outputDir: path.dirname(outputPath),
          narration: { durationSeconds: narrationSeconds }
        });
        if (generated.clips.length || generated.plan) {
          const produced = await this.generateHybridVideo(
            generated,
            visualAssets,
            audioPath,
            outputPath,
            narrationSeconds,
            options
          );
          const clipFor = scene => generated.clips.find(clip => clip.index === scene.index) || {};
          const planScenes = generated.plan ? generated.plan.scenes : generated.clips;
          this.lastVideoResult = {
            requestedProvider: generated.requestedProvider,
            actualProvider: generated.actualProvider,
            model: generated.model,
            mode: generated.settings.mode,
            generatedSeconds: generated.clips.reduce((total, clip) => total + clip.duration, 0),
            budgetSeconds: generated.settings.maxGeneratedSeconds,
            ledger: generated.ledger || null,
            plan: generated.plan || null,
            failures: generated.failures || [],
            tasks: generated.clips.map(clip => ({ scene: clip.index, taskId: clip.taskId, provider: clip.provider, model: clip.model })),
            scenes: planScenes.map(scene => {
              const clip = clipFor(scene);
              return {
                index: scene.index,
                label: scene.label,
                prompt: scene.prompt || scene.visualPrompt || '',
                duration: scene.durationSeconds ?? scene.duration,
                shots: scene.shots || null,
                path: clip.path || null,
                taskId: clip.taskId || null,
                provider: clip.provider || null,
                model: clip.model || null
              };
            })
          };
          return produced;
        }
      }

      // Optional free stock B-roll video clips (Pexels / Pixabay) when configured
      const studioSettings = await this.getStudioMediaSettings();
      if (this.stockBRoll?.isAvailable() && studioSettings.stockBrollEnabled) {
        const prompts = [
          script?.hook?.text || script?.title,
          ...((script?.mainContent?.sections || []).map(section => `${section.title || ''} ${typeof section.content === 'string' ? section.content : ''}`))
        ].filter(Boolean);
        const stockClips = await this.stockBRoll.fetchForScenes(prompts, {
          mediaType: 'video',
          orientation: options.orientation || 'landscape',
          maxClips: Math.min(6, Math.max(2, prompts.length))
        });
        if (stockClips.length) {
          this.lastStockAssets = stockClips;
          const totalSeconds = this.parseDurationSeconds(options.estimatedDuration || this.calculateScriptDuration(script));
          const perClip = Math.max(4, totalSeconds / stockClips.length);
          const segments = stockClips.map(clip => ({
            type: 'video',
            path: clip.localPath,
            duration: Math.min(clip.duration || perClip, perClip)
          }));
          const produced = await this.generateHybridVideo(
            segments.map((seg, index) => ({ ...seg, index, label: `Stock ${index + 1}` })),
            visualAssets,
            audioPath,
            outputPath,
            totalSeconds,
            options
          );
          this.lastVideoResult = {
            requestedProvider: 'stock_broll',
            actualProvider: stockClips[0].provider,
            model: `${stockClips[0].provider}-stock-video`,
            mode: 'stock_broll',
            generatedSeconds: 0,
            stockAssets: stockClips.map(clip => ({
              provider: clip.provider,
              externalId: clip.externalId,
              sourceUrl: clip.sourceUrl,
              creator: clip.creator,
              license: clip.license,
              localPath: clip.localPath
            })),
            tasks: [],
            scenes: stockClips.map((clip, index) => ({
              index, label: `Stock B-roll ${index + 1}`, prompt: clip.query, duration: clip.duration,
              path: clip.localPath, provider: clip.provider, model: 'stock-video'
            }))
          };
          return produced;
        }
      }

      const effectiveMotion = options.motionEffect || studioSettings.motionEffect || 'kenburns';
      const produced = await this.generateSlideshowVideo(script, visualAssets, audioPath, outputPath, {
        ...options,
        motionEffect: effectiveMotion
      });
      this.lastVideoResult = {
        requestedProvider: 'slideshow',
        actualProvider: 'slideshow',
        model: 'local-ffmpeg',
        mode: 'slideshow',
        motionEffect: effectiveMotion,
        generatedSeconds: 0,
        tasks: [],
        scenes: []
      };
      return produced;
    } catch (error) {
      // The Logger's console line only shows the message string, so put the real
      // reason inline. Previously the stack alone went to the file transport and
      // the console printed "Video generation failed:" with no detail.
      const reason = error && error.message ? error.message : String(error);
      this.logger.error(`Video provider generation failed; using the local slideshow: ${reason}`, error);
      try {
        const produced = await this.generateSlideshowVideo(script, visualAssets, audioPath, outputPath);
        this.lastVideoResult = {
          requestedProvider: this.lastVideoResult?.requestedProvider || 'configured-provider',
          actualProvider: 'slideshow', model: 'local-ffmpeg', mode: 'fallback', generatedSeconds: 0,
          fallbackReason: reason, tasks: [], scenes: []
        };
        return produced;
      } catch (fallbackError) {
        this.logger.error(`Local slideshow fallback failed: ${fallbackError.message}`, fallbackError);
        const produced = await this.simulateVideoGeneration(script, visualAssets, audioPath, outputPath);
        this.lastVideoResult = {
          requestedProvider: 'configured-provider', actualProvider: 'simulation', model: null,
          mode: 'simulation', generatedSeconds: 0, fallbackReason: `${reason}; ${fallbackError.message}`, tasks: [], scenes: []
        };
        return produced;
      }
    }
  }

  async resolveNarrationSeconds(script, audioPath) {
    try {
      if (audioPath && await this.isUsableAudioFile(audioPath)) {
        const duration = await this.getMediaDuration(audioPath);
        if (Number.isFinite(duration) && duration > 0) return duration;
      }
    } catch (error) {
      this.logger.warn(`Could not measure narration duration, using estimate: ${error.message}`);
    }
    return this.calculateScriptDuration(script);
  }

  isLocalImagePath(value) {
    if (typeof value !== 'string') return false;
    return new Set(['.png', '.jpg', '.jpeg', '.webp']).has(path.extname(value).toLowerCase());
  }

  async resolveVisualStyle(options = {}) {
    if (options.visualStyle) return options.visualStyle;
    try {
      const profile = await this.db?.getChannelProfile?.() || {};
      return profile.visual_style || 'ethereal';
    } catch (_error) {
      return 'ethereal';
    }
  }

  // Each scene keeps its own still (never a positional image borrowed from another
  // scene); generate one lazily only when the pre-generated assets do not cover it.
  async resolveSceneImage(scene, visualAssets, style, cache) {
    if (cache.has(scene.index)) return cache.get(scene.index);
    let image = null;
    const candidate = visualAssets[scene.index];
    if (this.isLocalImagePath(candidate)) {
      try { await fs.access(candidate); image = candidate; } catch (_error) { image = null; }
    }
    if (!image) {
      try {
        const assets = await this.generateVisualAssets(scene.prompt || scene.label || 'scene', style, 1);
        image = (assets || []).find(asset => this.isLocalImagePath(asset)) || null;
      } catch (error) {
        this.logger.warn(`Could not generate a still for scene ${scene.index}: ${error.message}`);
      }
    }
    if (!image) image = (await this.filterLocalImageAssets(visualAssets))[0] || null;
    cache.set(scene.index, image);
    return image;
  }

  splitStillDuration(duration, stillMax) {
    const total = Math.max(0, Number(duration) || 0);
    const max = Math.max(0.5, Number(stillMax) || 6);
    if (total <= 0) return [];
    if (total <= max) return [total];
    const count = Math.ceil(total / max);
    const each = total / count;
    const pieces = [];
    let remaining = total;
    for (let i = 0; i < count && remaining > 0; i++) {
      const value = i === count - 1 ? remaining : Math.min(each, remaining);
      pieces.push(value);
      remaining -= value;
    }
    return pieces;
  }

  async generateHybridVideo(generated, visualAssets, audioPath, outputPath, totalDuration, options = {}) {
    if (!(await checkFFmpeg())) throw new Error(ffmpegInstallHint());
    const validImages = await this.filterLocalImageAssets(visualAssets);
    const isPlan = Boolean(generated && !Array.isArray(generated) && generated.plan);
    const clips = Array.isArray(generated) ? generated : (generated?.clips || []);
    const motion = String(options.motionEffect || process.env.VIDEO_MOTION_EFFECT || 'kenburns').toLowerCase();
    const stillMax = Number(generated?.settings?.maxStillSeconds) || 6;
    const segments = [];

    if (isPlan) {
      const style = await this.resolveVisualStyle(options);
      const imageCache = new Map();
      const clipByScene = new Map(clips.map(clip => [clip.index, clip]));
      for (const scene of generated.plan.scenes) {
        const clip = clipByScene.get(scene.index);
        const image = await this.resolveSceneImage(scene, visualAssets, style, imageCache);
        for (const shot of scene.shots || []) {
          const duration = Number(shot.durationSeconds) || 0;
          if (duration <= 0) continue;
          if (shot.kind === 'video' && clip && clip.path) {
            segments.push({ type: 'video', path: clip.path, duration });
          } else {
            // A still shot, or a video shot that failed at generation time. Either
            // way it is split into short stills so nothing freezes for long.
            for (const piece of this.splitStillDuration(duration, stillMax)) {
              if (!image) continue;
              segments.push({ type: 'image', path: image, duration: piece, motion });
            }
          }
        }
      }
    } else {
      const clipSegments = clips.map(clip => ({ type: 'video', path: clip.path, duration: clip.duration }));
      const generatedDuration = clipSegments.reduce((sum, item) => sum + item.duration, 0);
      const remaining = Math.max(0, this.parseDurationSeconds(totalDuration) - generatedDuration);
      segments.push(...clipSegments);
      if (remaining && validImages.length) {
        const perImage = Math.max(2, remaining / validImages.length);
        for (const imagePath of validImages) segments.push({ type: 'image', path: imagePath, duration: perImage, motion });
      }
    }

    if (!segments.length) throw new Error('No usable provider clips or still images were generated');

    const visualPath = outputPath.replace(/\.mp4$/i, '_hybrid_visual.mp4');
    await this.renderMediaTimeline(segments, visualPath);
    await this.addAudioToVideo(visualPath, audioPath, outputPath, { ...options, loopVideo: true });
    await fs.unlink(visualPath).catch(() => {});
    return outputPath;
  }

  buildKenBurnsShotFilter(inputIndex, durationSeconds, variant = 0) {
    const frames = Math.max(30, Math.round(Number(durationSeconds) * 30));
    const mode = Math.abs(variant) % 3;
    let zoompan;
    if (mode === 1) {
      zoompan = "zoompan=z='max(1.10-0.0006*on,1.0)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=1920x1080:fps=30";
    } else if (mode === 2) {
      zoompan = `zoompan=z='1.06':x='(iw-iw/zoom)*(on/${frames})':y='ih/2-(ih/zoom/2)':d=1:s=1920x1080:fps=30`;
    } else {
      zoompan = "zoompan=z='min(1.0+0.0006*on,1.10)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=1920x1080:fps=30";
    }
    return `[${inputIndex}:v]scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,${zoompan},fps=30,format=yuv420p,trim=duration=${Number(durationSeconds).toFixed(2)},setpts=PTS-STARTPTS[v${inputIndex}]`;
  }

  async renderMediaTimeline(segments, outputPath) {
    const args = ['-y'];
    for (const segment of segments) {
      const duration = Number(segment.duration).toFixed(2);
      if (segment.type === 'image') args.push('-loop', '1', '-t', duration, '-framerate', '30', '-i', segment.path);
      // Loop short clips to fill their slot, but bound the input: an unbounded
      // -stream_loop keeps FFmpeg decoding long after trim has what it needs.
      else args.push('-stream_loop', '-1', '-t', duration, '-i', segment.path);
    }
    const motionFor = index => String(segments[index]?.motion || process.env.VIDEO_MOTION_EFFECT || '').toLowerCase();
    const filters = segments.map((segment, index) => {
      const duration = Number(segment.duration).toFixed(2);
      const motion = motionFor(index);
      if (segment.type === 'image' && motion && motion !== 'static') {
        return this.buildKenBurnsShotFilter(index, Number(segment.duration), index);
      }
      return `[${index}:v]scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:black,fps=30,format=yuv420p,trim=duration=${duration},setpts=PTS-STARTPTS[v${index}]`;
    });
    filters.push(`${segments.map((_, index) => `[v${index}]`).join('')}concat=n=${segments.length}:v=1:a=0[vout]`);
    args.push('-filter_complex', filters.join(';'), '-map', '[vout]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', outputPath);
    await runFFmpeg(args);
    return outputPath;
  }

  async filterLocalImageAssets(visualAssets = []) {
    const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp']);
    const images = [];
    for (const asset of visualAssets) {
      if (typeof asset !== 'string' || !imageExtensions.has(path.extname(asset).toLowerCase())) continue;
      try {
        await fs.access(asset);
        images.push(asset);
      } catch (_error) { /* ignore missing assets */ }
    }
    return images;
  }

  parseDurationSeconds(value) {
    if (Number.isFinite(Number(value))) return Math.max(0, Number(value));
    const parts = String(value || '').split(':').map(Number);
    if (parts.length === 2 && parts.every(Number.isFinite)) return Math.max(0, parts[0] * 60 + parts[1]);
    if (parts.length === 3 && parts.every(Number.isFinite)) return Math.max(0, parts[0] * 3600 + parts[1] * 60 + parts[2]);
    return 0;
  }

  async generateReplicateVideo(script, visualAssets, audioPath, outputPath) {
    const output = await this.replicate.run(
      "wan-video/wan-2.7-i2v",
      {
        input: {
          image: visualAssets[0],
          prompt: script.title || "smooth cinematic motion",
          duration: 5,
          resolution: "720p"
        }
      }
    );

    // Download the generated video
    if (output && output.length > 0) {
      await this.downloadVideo(output[0], outputPath);
      
      // Add audio track
      await this.addAudioToVideo(outputPath, audioPath, outputPath);
    }

    return outputPath;
  }

  async generateSlideshowVideo(script, visualAssets, audioPath, outputPath, options = {}) {
    this.logger.info('Creating slideshow video...');

    if (!(await checkFFmpeg())) {
      throw new Error(ffmpegInstallHint());
    }

    const { chromium } = require('playwright');
    const browser = await chromium.launch();
    const slidesDir = path.join(path.dirname(outputPath), 'slides');

    try {
      const page = await browser.newPage();
      await page.setViewportSize({ width: 1920, height: 1080 });

      // Create HTML for slideshow (only real image files can be embedded)
      const imageAssets = await this.filterImageAssets(visualAssets);
      await page.setContent(this.createSlideshowHTML(script, imageAssets));

      // Freeze CSS transitions/animations so each still is captured fully rendered
      await page.addStyleTag({ content: '* { transition: none !important; animation: none !important; }' });
      await page.waitForTimeout(1000); // Wait for assets to load

      // Capture ONE still per slide instead of screenshotting at 30fps —
      // FFmpeg turns the stills into a Ken Burns motion video with crossfades.
      const slideCount = await page.evaluate(() => document.querySelectorAll('.slide').length);
      await fs.mkdir(slidesDir, { recursive: true });

      const stills = [];
      for (let i = 0; i < slideCount; i++) {
        await page.evaluate((index) => {
          document.querySelectorAll('.slide').forEach((slide, s) => {
            slide.classList.toggle('active', s === index);
          });
        }, i);

        const stillPath = path.join(slidesDir, `slide_${String(i).padStart(3, '0')}.png`);
        await page.screenshot({ path: stillPath });
        stills.push(stillPath);
      }

      const videoPath = outputPath.replace('.mp4', '_visual.mp4');
      const duration = await this.resolveSlideshowDuration(script, audioPath);
      await this.renderSlidesToVideo(stills, duration, videoPath, {
        motionEffect: options.motionEffect || process.env.VIDEO_MOTION_EFFECT || 'kenburns'
      });

      // Add audio (plus optional auto-ducked background music & burned captions)
      await this.addAudioToVideo(videoPath, audioPath, outputPath, options);

      return outputPath;
    } finally {
      await browser.close().catch(() => {});
      await this.cleanupDirectory(slidesDir);
    }
  }

  async resolveSlideshowDuration(script, audioPath) {
    try {
      return (await this.getMediaDuration(audioPath)) + 0.5;
    } catch (error) {
      this.logger.warn(`Could not read narration duration, falling back to word-count estimate: ${error.message}`);
      return this.calculateScriptDuration(script);
    }
  }

  buildKenBurnsFilter(inputIndex, frames, width, height, variant = 0) {
    const safeFrames = Math.max(30, Math.round(frames));
    const mode = variant % 3;
    let zoompan;
    if (mode === 0) {
      zoompan = `zoompan=z='min(zoom+0.0006,1.10)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${safeFrames}:s=${width}x${height}:fps=30`;
    } else if (mode === 1) {
      zoompan = `zoompan=z='if(lte(on,1),1.10,max(1.0,zoom-0.0006))':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${safeFrames}:s=${width}x${height}:fps=30`;
    } else {
      zoompan = `zoompan=z='1.06':x='(iw-iw/zoom)*(on/${safeFrames})':y='ih/2-(ih/zoom/2)':d=${safeFrames}:s=${width}x${height}:fps=30`;
    }
    return `[${inputIndex}:v]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},${zoompan},setpts=PTS-STARTPTS,setsar=1,format=yuv420p[s${inputIndex}]`;
  }

  async renderSlidesToVideo(stills, totalDuration, videoPath, options = {}) {
    if (stills.length === 0) {
      throw new Error('No slides to render');
    }

    const fade = 0.5;
    const overlapDuration = fade * Math.max(0, stills.length - 1);
    const perSlide = Math.max(2, (totalDuration + overlapDuration) / stills.length);
    const motionEffect = String(options.motionEffect || process.env.VIDEO_MOTION_EFFECT || 'kenburns').toLowerCase();
    const useKenBurns = motionEffect !== 'static';

    let width = 1920;
    let height = 1080;
    try {
      const meta = await sharp(stills[0]).metadata();
      if (meta.width && meta.height) {
        width = meta.width % 2 === 0 ? meta.width : meta.width - 1;
        height = meta.height % 2 === 0 ? meta.height : meta.height - 1;
      }
    } catch (_error) { /* keep 1920x1080 default */ }

    const args = ['-y'];
    const filters = [];

    if (useKenBurns) {
      const frames = Math.max(30, Math.round(perSlide * 30));
      for (let i = 0; i < stills.length; i++) {
        args.push('-i', stills[i]);
        filters.push(this.buildKenBurnsFilter(i, frames, width, height, i));
      }
      if (stills.length === 1) {
        args.push(
          '-filter_complex', filters.join(';'),
          '-map', '[s0]',
          '-c:v', 'libx264',
          '-preset', 'veryfast',
          '-r', '30',
          videoPath
        );
        await runFFmpeg(args);
        return videoPath;
      }
      let prev = '[s0]';
      const transitions = ['fade', 'smoothleft', 'dissolve', 'smoothright'];
      for (let i = 1; i < stills.length; i++) {
        const out = `[v${i}]`;
        const offset = (i * (perSlide - fade)).toFixed(2);
        const transition = transitions[(i - 1) % transitions.length];
        filters.push(`${prev}[s${i}]xfade=transition=${transition}:duration=${fade}:offset=${offset}${out}`);
        prev = out;
      }
      filters.push(`${prev}format=yuv420p[vfinal]`);
      args.push(
        '-filter_complex', filters.join(';'),
        '-map', '[vfinal]',
        '-c:v', 'libx264',
        '-preset', 'veryfast',
        '-r', '30',
        videoPath
      );
      await runFFmpeg(args);
      return videoPath;
    }

    for (const still of stills) {
      args.push('-loop', '1', '-t', perSlide.toFixed(2), '-framerate', '30', '-i', still);
    }

    if (stills.length === 1) {
      args.push('-vf', 'format=yuv420p', '-c:v', 'libx264', videoPath);
      await runFFmpeg(args);
      return videoPath;
    }

    // Chain crossfades: transition k starts fade seconds before slide k ends
    let prev = '[0:v]';
    for (let i = 1; i < stills.length; i++) {
      const out = `[v${i}]`;
      const offset = (i * (perSlide - fade)).toFixed(2);
      filters.push(`${prev}[${i}:v]xfade=transition=fade:duration=${fade}:offset=${offset}${out}`);
      prev = out;
    }
    filters.push(`${prev}format=yuv420p[vfinal]`);

    args.push(
      '-filter_complex', filters.join(';'),
      '-map', '[vfinal]',
      '-c:v', 'libx264',
      '-r', '30',
      videoPath
    );

    await runFFmpeg(args);
    return videoPath;
  }

  async filterImageAssets(visualAssets = []) {
    const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp']);
    const mimeTypes = {
      jpeg: 'image/jpeg',
      png: 'image/png',
      webp: 'image/webp'
    };
    const images = [];

    for (const asset of visualAssets) {
      if (typeof asset !== 'string' || !imageExtensions.has(path.extname(asset).toLowerCase())) {
        continue;
      }

      try {
        const imageBuffer = await fs.readFile(asset);
        const metadata = await sharp(imageBuffer, { failOn: 'error' }).metadata();
        const mimeType = mimeTypes[metadata.format];
        if (mimeType && metadata.width && metadata.height) {
          images.push(`data:${mimeType};base64,${imageBuffer.toString('base64')}`);
        }
      } catch (_error) {
        // Skip missing or invalid image files
      }
    }

    return images;
  }

  createSlideshowHTML(script, visualAssets) {
    return `
<!DOCTYPE html>
<html>
<head>
    <style>
        body {
            margin: 0;
            padding: 0;
            width: 1920px;
            height: 1080px;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            font-family: 'Arial', sans-serif;
            overflow: hidden;
        }
        
        .slide {
            position: absolute;
            width: 100%;
            height: 100%;
            display: flex;
            align-items: center;
            justify-content: center;
            opacity: 0;
            transition: opacity 2s ease-in-out;
        }
        
        .slide.active {
            opacity: 1;
        }
        
        .content {
            position: relative;
            z-index: 2;
            text-align: center;
            color: white;
            max-width: 80%;
        }
        
        h1 {
            font-size: 72px;
            margin-bottom: 30px;
            text-shadow: 2px 2px 4px rgba(0,0,0,0.5);
        }
        
        h2 {
            font-size: 48px;
            margin-bottom: 20px;
            text-shadow: 2px 2px 4px rgba(0,0,0,0.5);
        }
        
        p {
            font-size: 36px;
            line-height: 1.4;
            text-shadow: 1px 1px 2px rgba(0,0,0,0.5);
        }
        
        .background-image {
            position: absolute;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            object-fit: cover;
            z-index: 0;
        }

        /* Darkens the image just enough to keep the slide text readable */
        .scrim {
            position: absolute;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            background: linear-gradient(180deg, rgba(0,0,0,0.15) 0%, rgba(0,0,0,0.6) 100%);
            z-index: 1;
        }

        .particles {
            position: absolute;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            overflow: hidden;
            z-index: -1;
        }
        
        .particle {
            position: absolute;
            background: rgba(255,255,255,0.8);
            border-radius: 50%;
            animation: float 6s ease-in-out infinite;
        }
        
        @keyframes float {
            0%, 100% { transform: translateY(0px); }
            50% { transform: translateY(-20px); }
        }
    </style>
</head>
<body>
    <div class="particles"></div>
    
    <!-- Title Slide -->
    <div class="slide active">
        ${visualAssets[0] ? `<img class="background-image" src="${visualAssets[0]}" /><div class="scrim"></div>` : ''}
        <div class="content">
            <h1>${script.title}</h1>
        </div>
    </div>

    ${this.generateContentSlides(script, visualAssets).join('')}

    <!-- Subscribe Slide -->
    <div class="slide">
        <div class="content">
            <h2>Thanks for watching</h2>
            <p>Subscribe for more videos like this</p>
        </div>
    </div>
    
    <script>
        // Create floating particles
        function createParticles() {
            const container = document.querySelector('.particles');
            for (let i = 0; i < 20; i++) {
                const particle = document.createElement('div');
                particle.className = 'particle';
                particle.style.left = Math.random() * 100 + '%';
                particle.style.top = Math.random() * 100 + '%';
                particle.style.width = (Math.random() * 4 + 2) + 'px';
                particle.style.height = particle.style.width;
                particle.style.animationDelay = Math.random() * 6 + 's';
                container.appendChild(particle);
            }
        }
        
        let currentSlide = 0;
        const slides = document.querySelectorAll('.slide');
        
        function advanceAnimation() {
            slides[currentSlide].classList.remove('active');
            currentSlide = (currentSlide + 1) % slides.length;
            slides[currentSlide].classList.add('active');
        }
        
        window.advanceAnimation = advanceAnimation;
        createParticles();
    </script>
</body>
</html>`;
  }

  generateContentSlides(script, visualAssets) {
    const slides = [];
    
    if (script.mainContent && script.mainContent.sections) {
      script.mainContent.sections.forEach((section, index) => {
        const assetIndex = Math.min(index + 1, visualAssets.length - 1);
        
        slides.push(`
        <div class="slide">
            ${visualAssets[assetIndex] ? `<img class="background-image" src="${visualAssets[assetIndex]}" /><div class="scrim"></div>` : ''}
            <div class="content">
                <h2>${section.title}</h2>
                ${this.formatSectionContent(section)}
            </div>
        </div>`);
      });
    }
    
    return slides;
  }

  formatSectionContent(section) {
    if (section.items && Array.isArray(section.items)) {
      return section.items.slice(0, 3).map(item => 
        `<p>${item.number}. ${item.title}</p>`
      ).join('');
    }
    
    if (section.steps && Array.isArray(section.steps)) {
      return section.steps.slice(0, 3).map(step => 
        `<p>${step.title}</p>`
      ).join('');
    }
    
    // Script writers store spoken lines as an array of strings
    if (Array.isArray(section.content)) {
      return section.content
        .filter(line => typeof line === 'string' && line.trim())
        .slice(0, 3)
        .map(line => `<p>${line.slice(0, 120)}${line.length > 120 ? '...' : ''}</p>`)
        .join('');
    }

    if (typeof section.content === 'string') {
      return `<p>${section.content.slice(0, 200)}${section.content.length > 200 ? '...' : ''}</p>`;
    }

    return '';
  }

  calculateScriptDuration(script) {
    // Estimate duration based on word count (average 150 words per minute)
    let totalWords = 0;
    
    if (script.hook) totalWords += script.hook.text.split(' ').length;
    if (script.introduction) {
      totalWords += (script.introduction.greeting || '').split(' ').length;
      totalWords += (script.introduction.topicIntro || '').split(' ').length;
    }
    
    if (script.mainContent && script.mainContent.sections) {
      script.mainContent.sections.forEach(section => {
        if (typeof section.content === 'string') {
          totalWords += section.content.split(' ').length;
        }
        if (section.items) {
          section.items.forEach(item => {
            totalWords += (item.title + ' ' + item.description).split(' ').length;
          });
        }
        if (section.steps) {
          section.steps.forEach(step => {
            totalWords += (step.title + ' ' + step.description).split(' ').length;
          });
        }
      });
    }
    
    if (script.conclusion) {
      totalWords += script.conclusion.finalThought.split(' ').length;
    }
    
    // Convert to duration (150 words per minute)
    return Math.max(30, Math.ceil((totalWords / 150) * 60));
  }

  async resolveBgmTrack(options = {}, studioSettings = null) {
    const candidate = options.bgmPath || process.env.BGM_TRACK_PATH || studioSettings?.bgmPath || null;
    if (candidate && await this.isUsableAudioFile(candidate)) {
      return candidate;
    }
    return null;
  }

  async addAudioToVideo(videoPath, audioPath, outputPath, options = {}) {
    const hasRealAudio = await this.isUsableAudioFile(audioPath);

    if (!hasRealAudio) {
      if (options.allowSilent === true) {
        this.logger.warn('Creating an intentionally silent video from an operator-confirmed override.');
        if (videoPath !== outputPath) await fs.copyFile(videoPath, outputPath);
        return outputPath;
      }
      const error = new Error('Narration audio is required. Regenerate narration or explicitly confirm an intentional silent video.');
      error.code = 'NARRATION_REQUIRED';
      throw error;
    }

    // FFmpeg cannot write to its own input, so mux to a temp file when paths collide
    const muxPath = outputPath === videoPath
      ? outputPath.replace(/\.mp4$/i, '_muxed.mp4')
      : outputPath;

    const studioSettings = await this.getStudioMediaSettings();
    const videoInput = options.loopVideo ? ['-stream_loop', '-1', '-i', videoPath] : ['-i', videoPath];
    const bgmPath = options.disableBgm ? null : await this.resolveBgmTrack(options, studioSettings);
    const captionsPath = options.burnCaptions && options.captionsPath ? options.captionsPath : null;
    const bgmVolume = Math.min(0.6, Math.max(0.02, Number(options.bgmVolume ?? studioSettings.bgmVolume ?? 0.16)));
    const useLoudnorm = isLoudnormEnabled(studioSettings.stored, options);
    const loudnormFilter = buildLoudnormFilter(options);

    if (bgmPath || captionsPath || useLoudnorm) {
      const args = ['-y', ...videoInput, '-i', audioPath];
      const filterParts = [];
      let videoMap = '0:v:0';
      let audioMap = '1:a:0';

      if (bgmPath) {
        args.push('-stream_loop', '-1', '-i', bgmPath);
        // Sidechain-duck background music cleanly under narration, then master to -14 LUFS
        const postMix = useLoudnorm ? loudnormFilter : 'alimiter=limit=0.95';
        filterParts.push(
          `[1:a]asplit=2[voice][sc]`,
          `[2:a]volume=${bgmVolume.toFixed(2)}[music]`,
          `[music][sc]sidechaincompress=threshold=0.03:ratio=6:attack=25:release=350[ducked]`,
          `[voice][ducked]amix=inputs=2:duration=first:dropout_transition=2,${postMix}[aout]`
        );
        audioMap = '[aout]';
      } else if (useLoudnorm) {
        filterParts.push(`[1:a]${loudnormFilter}[aout]`);
        audioMap = '[aout]';
      }

      if (captionsPath) {
        const burnFilter = buildBurnFilter(captionsPath, options.captionStyle || studioSettings.captionStyle || 'clean-bottom');
        filterParts.push(`[0:v]${burnFilter},format=yuv420p[vout]`);
        videoMap = '[vout]';
      }

      args.push('-filter_complex', filterParts.join(';'), '-map', videoMap, '-map', audioMap);
      if (captionsPath) {
        args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21');
      } else {
        args.push('-c:v', 'copy');
      }
      args.push('-c:a', 'aac', '-b:a', '192k', '-shortest', muxPath);
      await runFFmpeg(args);
    } else {
      await runFFmpeg(['-y', ...videoInput, '-i', audioPath, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-shortest', muxPath]);
    }

    if (muxPath !== outputPath) {
      await fs.rename(muxPath, outputPath);
    }

    this.logger.info(bgmPath ? 'Audio + auto-ducked background music added to video successfully' : 'Audio added to video successfully');
    return outputPath;
  }

  async isUsableAudioFile(audioPath) {
    if (typeof audioPath !== 'string' || audioPath.endsWith('.info')) {
      return false;
    }

    try {
      const stats = await fs.stat(audioPath);
      return stats.isFile() && stats.size > 0;
    } catch (error) {
      return false;
    }
  }

  async downloadVideo(url, outputPath) {
    const response = await axios({
      method: 'GET',
      url: url,
      responseType: 'stream'
    });

    const writer = require('fs').createWriteStream(outputPath);
    response.data.pipe(writer);

    return new Promise((resolve, reject) => {
      writer.on('finish', resolve);
      writer.on('error', reject);
    });
  }

  async cleanupDirectory(dirPath) {
    try {
      const files = await fs.readdir(dirPath);
      for (const file of files) {
        await fs.unlink(path.join(dirPath, file));
      }
      await fs.rmdir(dirPath);
    } catch (error) {
      this.logger.warn('Cleanup failed:', error.message);
    }
  }

  async generateThumbnail(script, style = "ethereal") {
    this.logger.info('Generating custom thumbnail...');

    try {
      if (!this.openai && !this.gemini) {
        return await this.simulateThumbnailGeneration(script, style);
      }

      const prompt = `YouTube thumbnail for "${script.title}", ${style} style, eye-catching, high contrast text, professional design, clickable, engaging`;
      const thumbnailPath = path.join(__dirname, '..', 'uploads', 'thumbnails', `thumbnail_${Date.now()}.png`);

      await this.generateImage(prompt, thumbnailPath);
      const metadata = await sharp(thumbnailPath).metadata();

      return {
        path: thumbnailPath,
        dimensions: { width: metadata.width, height: metadata.height },
        fileSize: await this.getFileSize(thumbnailPath)
      };
    } catch (error) {
      this.logger.error('Thumbnail generation failed:', error);
      return await this.simulateThumbnailGeneration(script, style);
    }
  }

  async getFileSize(filePath) {
    const stats = await fs.stat(filePath);
    return stats.size;
  }

  // Simulation methods for when APIs are not available
  async simulateTTSGeneration(text, outputPath) {
    this.logger.info('Simulating TTS generation...');
    
    const infoPath = outputPath + '.info';
    await fs.writeFile(infoPath, JSON.stringify({
      message: 'AI TTS audio would be generated here',
      text: text.substring(0, 100) + '...',
      timestamp: new Date().toISOString()
    }, null, 2));
    
    return infoPath;
  }

  async simulateVisualAssets(prompt, style, count) {
    this.logger.info(`Simulating ${count} visual assets...`);
    
    const paths = [];
    for (let i = 0; i < count; i++) {
      const assetPath = path.join(__dirname, '..', 'data', 'assets', `visual_sim_${Date.now()}_${i}.info`);
      
      await fs.writeFile(assetPath, JSON.stringify({
        message: 'AI visual asset would be generated here',
        prompt: prompt,
        style: style,
        timestamp: new Date().toISOString()
      }, null, 2));
      
      paths.push(assetPath);
    }
    
    return paths;
  }

  async simulateVideoGeneration(script, visualAssets, audioPath, outputPath) {
    this.logger.info('Simulating video generation...');
    
    const infoPath = outputPath + '.info';
    await fs.writeFile(infoPath, JSON.stringify({
      message: 'AI video would be generated here',
      script: script.title,
      visualAssets: visualAssets.length,
      audioPath: audioPath,
      timestamp: new Date().toISOString()
    }, null, 2));
    
    return infoPath;
  }

  async simulateThumbnailGeneration(script, style) {
    this.logger.info('Simulating thumbnail generation...');
    
    const thumbnailPath = path.join(__dirname, '..', 'uploads', 'thumbnails', `thumbnail_sim_${Date.now()}.info`);
    await fs.mkdir(path.dirname(thumbnailPath), { recursive: true });
    
    await fs.writeFile(thumbnailPath, JSON.stringify({
      message: 'AI thumbnail would be generated here',
      title: script.title,
      style: style,
      timestamp: new Date().toISOString()
    }, null, 2));
    
    return {
      path: thumbnailPath,
      dimensions: { width: 1792, height: 1024 },
      fileSize: 1024,
      simulated: true
    };
  }
}

module.exports = { AIVideoGenerator, describeImageProviderError };
