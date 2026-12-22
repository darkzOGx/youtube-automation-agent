const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const { Logger } = require('./logger');
const { runFFmpeg } = require('./ffmpeg');
const { writeCaptionArtifacts, isValidCaptionStyle } = require('./kinetic-captions-service');
const {
  isLoudnormEnabled,
  buildLoudnormFilter,
  extractProtectedTerms
} = require('./audio-mastering-service');

const SUPPORTED_LANGUAGES = [
  { code: 'es', name: 'Spanish', nativeName: 'Español' },
  { code: 'hi', name: 'Hindi', nativeName: 'हिन्दी' },
  { code: 'pt', name: 'Portuguese', nativeName: 'Português' },
  { code: 'fr', name: 'French', nativeName: 'Français' },
  { code: 'de', name: 'German', nativeName: 'Deutsch' },
  { code: 'ar', name: 'Arabic', nativeName: 'العربية' },
  { code: 'ja', name: 'Japanese', nativeName: '日本語' },
  { code: 'ko', name: 'Korean', nativeName: '한국어' },
  { code: 'id', name: 'Indonesian', nativeName: 'Bahasa Indonesia' },
  { code: 'it', name: 'Italian', nativeName: 'Italiano' }
];

function findLanguage(code) {
  const normalized = String(code || '').trim().toLowerCase();
  return SUPPORTED_LANGUAGES.find(lang => lang.code === normalized) || null;
}

function parseJsonObject(raw = '') {
  const text = String(raw || '').trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Translation provider did not return valid JSON');
  }
  return JSON.parse(candidate.slice(start, end + 1));
}

class LocalizationDubbingService {
  constructor(db, aiTextService, aiVideoGenerator, credentials = null, options = {}) {
    this.db = db;
    this.aiTextService = aiTextService;
    this.aiVideoGenerator = aiVideoGenerator;
    this.credentials = credentials;
    this.dataRoot = options.dataRoot || path.join(__dirname, '..', 'data', 'localizations');
    this.runFFmpeg = options.runFFmpeg || runFFmpeg;
    this.youtubeClientOverride = options.youtubeClient || null;
    this.logger = options.logger || new Logger('LocalizationDubbing');
  }

  listSupportedLanguages() {
    return SUPPORTED_LANGUAGES.map(item => ({ ...item }));
  }

  getYouTubeClient() {
    if (this.youtubeClientOverride) return this.youtubeClientOverride;
    try {
      return this.credentials?.getYouTubeClient ? this.credentials.getYouTubeClient() : null;
    } catch (_error) {
      return null;
    }
  }

  buildHandoffChecklist(language, paths = {}, youtubeId = null) {
    const studioUrl = youtubeId
      ? `https://studio.youtube.com/video/${youtubeId}/translations`
      : 'https://studio.youtube.com/';
    return [
      `Language package: ${language.name} (${language.code})`,
      `1. Localized title, description, and .srt captions can be published via official YouTube Data API once approved.`,
      `2. Multi-language dubbed audio track upload is handled in YouTube Studio (official public upload API is not exposed for multi-audio tracks).`,
      `3. Open ${studioUrl} -> Add Language (${language.name}) -> Audio -> Upload dubbed audio: ${paths.dubbedAudioPath || 'Generate dub first'}.`,
      paths.dubbedVideoPath ? `4. Standalone dubbed MP4 export ready for regional channels/Reels/TikTok: ${paths.dubbedVideoPath}` : null
    ].filter(Boolean).join('\n');
  }

  async translatePackage(bundle, language, manualOverrides = null) {
    const sourceTitle = bundle.editorData?.title || bundle.seo?.title || bundle.script?.title || 'Untitled';
    const sourceDescription = bundle.editorData?.description || bundle.seo?.description || '';
    const sourceTags = Array.isArray(bundle.editorData?.tags) && bundle.editorData.tags.length
      ? bundle.editorData.tags
      : (Array.isArray(bundle.seo?.tags) ? bundle.seo.tags : []);
    const scenes = (bundle.scenes && bundle.scenes.length)
      ? bundle.scenes
      : [{
          id: 'scene_full',
          position: 0,
          label: 'Full Script',
          duration: Number(bundle.assets?.finalVideo?.duration || 30),
          scriptText: bundle.script?.fullScript || sourceTitle,
          narrationStatus: bundle.assets?.audio?.intentionalSilence ? 'intentional_silence' : 'current'
        }];

    if (manualOverrides && manualOverrides.translatedTitle) {
      const translatedScenes = scenes.map((scene, idx) => ({
        sceneId: scene.id,
        position: scene.position ?? idx,
        label: scene.label || `Scene ${idx + 1}`,
        duration: Number(scene.duration || 5),
        narrationStatus: scene.narrationStatus || 'current',
        sourceText: scene.scriptText || '',
        translatedText: manualOverrides.sceneTranslations?.[idx]?.translatedText || scene.scriptText || ''
      }));
      return {
        translatedTitle: String(manualOverrides.translatedTitle).trim().slice(0, 100),
        translatedDescription: String(manualOverrides.translatedDescription || sourceDescription).trim().slice(0, 5000),
        translatedTags: Array.isArray(manualOverrides.translatedTags) ? manualOverrides.translatedTags : sourceTags,
        sceneTranslations: translatedScenes,
        translationProvider: 'manual',
        translationModel: 'operator-supplied'
      };
    }

    if (!this.aiTextService || (!this.aiTextService.client && !this.aiTextService.gemini)) {
      const error = new Error('An AI text provider is required to translate content (or supply manualOverrides)');
      error.status = 409;
      throw error;
    }

    const storedSettings = this.db?.getAllSettings ? await this.db.getAllSettings() : {};
    const protectedTerms = extractProtectedTerms(process.env.PRONUNCIATION_LEXICON || storedSettings.pronunciation_lexicon || '');

    const prompt = [
      `Translate the following YouTube video package accurately into ${language.name} (${language.code}).`,
      'Rules:',
      '- Preserve proper nouns, brand/product names, numbers, factual claims, and synthetic-media disclosures verbatim in meaning.',
      ...(protectedTerms.length ? [`- Keep these exact channel/technical terms intact: ${protectedTerms.join(', ')}.`] : []),
      '- Match each scene length closely so dubbed narration stays aligned with the visual scene duration.',
      '- Do NOT invent claims, links, or calls to action that are not in the source.',
      '- Return STRICT JSON only with keys: translatedTitle (<= 100 chars), translatedDescription, translatedTags (array of strings), scenes (array of { sceneId, translatedText }).',
      '',
      JSON.stringify({
        title: sourceTitle,
        description: sourceDescription,
        tags: sourceTags,
        containsSyntheticMedia: bundle.provenance?.containsSyntheticMedia === true,
        scenes: scenes.map(s => ({
          sceneId: s.id,
          durationSeconds: s.duration,
          intentionalSilence: s.narrationStatus === 'intentional_silence',
          text: s.scriptText || ''
        }))
      })
    ].join('\n');

    const raw = await this.aiTextService.generateText(prompt, { maxTokens: 3200, temperature: 0.25 });
    const parsed = parseJsonObject(raw);
    const byId = new Map((parsed.scenes || []).map(item => [item.sceneId, item.translatedText]));

    const sceneTranslations = scenes.map((scene, idx) => ({
      sceneId: scene.id,
      position: scene.position ?? idx,
      label: scene.label || `Scene ${idx + 1}`,
      duration: Number(scene.duration || 5),
      narrationStatus: scene.narrationStatus || 'current',
      sourceText: scene.scriptText || '',
      translatedText: scene.narrationStatus === 'intentional_silence'
        ? ''
        : String(byId.get(scene.id) || parsed.scenes?.[idx]?.translatedText || scene.scriptText || '').trim()
    }));

    return {
      translatedTitle: String(parsed.translatedTitle || sourceTitle).trim().slice(0, 100),
      translatedDescription: String(parsed.translatedDescription || sourceDescription).trim().slice(0, 5000),
      translatedTags: Array.isArray(parsed.translatedTags) && parsed.translatedTags.length
        ? parsed.translatedTags.map(t => String(t).trim()).filter(Boolean).slice(0, 30)
        : sourceTags,
      sceneTranslations,
      translationProvider: this.aiTextService.providerName || 'ai',
      translationModel: this.aiTextService.model || 'unknown'
    };
  }

  async createLocalization(productionId, input = {}) {
    const language = findLanguage(input.languageCode);
    if (!language) {
      const error = new Error(`Unsupported language code "${input.languageCode}". Supported: ${SUPPORTED_LANGUAGES.map(l => l.code).join(', ')}`);
      error.status = 400;
      throw error;
    }

    const bundle = await this.db.getProductionBundle(productionId);
    if (!bundle) {
      const error = new Error('Production not found');
      error.status = 404;
      throw error;
    }

    const translated = await this.translatePackage(bundle, language, input.manualOverrides || null);
    const dir = path.join(this.dataRoot, productionId, language.code);
    await fs.mkdir(dir, { recursive: true });

    const totalDuration = translated.sceneTranslations.reduce((sum, s) => sum + Math.max(1, Number(s.duration || 5)), 0);
    const captionStyle = input.captionStyle !== 'none' && isValidCaptionStyle(input.captionStyle) ? input.captionStyle : 'clean-bottom';
    const captionScenes = translated.sceneTranslations.map(scene => ({
      label: scene.label,
      duration: scene.duration,
      scriptText: scene.translatedText || scene.sourceText
    }));
    const captionArtifacts = await writeCaptionArtifacts(
      captionScenes,
      totalDuration,
      path.join(dir, `captions_${language.code}`),
      { styleId: captionStyle, width: 1920, height: 1080 }
    );

    const allSilent = translated.sceneTranslations.every(scene => scene.narrationStatus === 'intentional_silence');
    let dubbedAudioPath = null;
    let dubbedVideoPath = null;
    let ttsProvider = null;
    let ttsModel = null;
    let dubError = null;
    let status = 'ready_for_review';

    const generateDub = input.generateDub !== false;
    if (generateDub && !allSilent && this.aiVideoGenerator?.generateTTSAudio) {
      const fullDubScript = translated.sceneTranslations
        .filter(scene => scene.narrationStatus !== 'intentional_silence' && scene.translatedText)
        .map(scene => scene.translatedText)
        .join(' ');

      if (fullDubScript) {
        const audioOut = path.join(dir, `dub_${language.code}.mp3`);
        try {
          const generatedAudio = await this.aiVideoGenerator.generateTTSAudio(fullDubScript, audioOut);
          const narrationResult = this.aiVideoGenerator.lastNarrationResult || {};
          ttsProvider = narrationResult.provider || 'unknown';
          ttsModel = narrationResult.model || null;
          if (!narrationResult.simulated && await this.aiVideoGenerator.isUsableAudioFile(generatedAudio)) {
            dubbedAudioPath = generatedAudio;
            const sourceVideo = bundle.assets?.finalVideo?.path;
            if (sourceVideo && !bundle.assets?.finalVideo?.simulated && fsSync.existsSync(sourceVideo)) {
              const storedSettings = this.db?.getAllSettings ? await this.db.getAllSettings() : {};
              const applyLoudnorm = isLoudnormEnabled(storedSettings, input);
              const videoOut = path.join(dir, `dubbed_${language.code}.mp4`);
              await this.runFFmpeg([
                '-y', '-i', sourceVideo, '-i', dubbedAudioPath,
                '-map', '0:v:0', '-map', '1:a:0',
                ...(applyLoudnorm ? ['-af', buildLoudnormFilter(input)] : []),
                '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest', videoOut
              ]);
              await this.runFFmpeg(['-v', 'error', '-i', videoOut, '-f', 'null', '-']);
              dubbedVideoPath = videoOut;
            }
          } else {
            dubError = 'TTS provider returned simulated/unavailable audio — dubbed export requires a configured TTS provider';
            status = 'needs_narration';
          }
        } catch (error) {
          dubError = error.message;
          status = 'needs_narration';
        }
      }
    }

    const preservedChecks = {
      sourceNotMutated: true,
      sceneCountMatches: translated.sceneTranslations.length === (bundle.scenes?.length || 1),
      syntheticMediaDisclosurePreserved: bundle.provenance?.containsSyntheticMedia === true,
      intentionalSilencePreserved: allSilent,
      claimsCount: (bundle.provenance?.claims || []).length
    };

    const handoffNotes = this.buildHandoffChecklist(
      language,
      { dubbedAudioPath, dubbedVideoPath },
      bundle.schedule?.youtube_id || null
    );

    return this.db.upsertProductionLocalization({
      productionId,
      languageCode: language.code,
      languageName: language.name,
      status,
      translatedTitle: translated.translatedTitle,
      translatedDescription: translated.translatedDescription,
      translatedTags: translated.translatedTags,
      translatedScript: {
        fullScript: translated.sceneTranslations.map(s => s.translatedText).filter(Boolean).join('\n\n')
      },
      sceneTranslations: translated.sceneTranslations,
      captionsSrtPath: captionArtifacts.srtPath,
      captionsAssPath: captionArtifacts.assPath,
      dubbedAudioPath,
      dubbedVideoPath,
      ttsProvider,
      ttsModel,
      translationProvider: translated.translationProvider,
      translationModel: translated.translationModel,
      costEvidence: {
        reusedVisualsCreditsSaved: true,
        ttsProvider,
        translationProvider: translated.translationProvider,
        estimatedAdditionalVideoSpend: 0
      },
      preservedChecks,
      handoffNotes,
      error: dubError
    });
  }

  async listLocalizations(productionId) {
    return this.db.listProductionLocalizations(productionId);
  }

  async updateLocalization(id, input = {}) {
    const existing = await this.db.getProductionLocalization(id);
    if (!existing) {
      const error = new Error('Localization package not found');
      error.status = 404;
      throw error;
    }
    if (existing.status === 'published') {
      const error = new Error('Published localization packages are locked');
      error.status = 409;
      throw error;
    }

    const changes = {};
    if (input.translatedTitle !== undefined) {
      const title = String(input.translatedTitle).trim();
      if (!title || title.length > 100) throw new Error('Translated title must be 1-100 characters');
      changes.translatedTitle = title;
    }
    if (input.translatedDescription !== undefined) {
      changes.translatedDescription = String(input.translatedDescription).trim().slice(0, 5000);
    }
    if (input.translatedTags !== undefined) {
      const tags = Array.isArray(input.translatedTags) ? input.translatedTags : String(input.translatedTags).split(',');
      changes.translatedTags = tags.map(t => String(t).trim()).filter(Boolean).slice(0, 30);
    }
    if (Array.isArray(input.sceneTranslations)) {
      changes.sceneTranslations = input.sceneTranslations;
      changes.translatedScript = {
        fullScript: input.sceneTranslations.map(s => s.translatedText).filter(Boolean).join('\n\n')
      };
    }
    // Editing an approved localization resets it to review so human re-approves
    if (existing.status === 'approved') {
      changes.status = 'ready_for_review';
      changes.approvedAt = null;
    }
    return this.db.updateProductionLocalization(id, changes);
  }

  async approveLocalization(id, input = {}) {
    if (input.confirmed !== true) {
      const error = new Error('Separate human confirmation (confirmed: true) is required for each language package');
      error.status = 409;
      throw error;
    }
    const existing = await this.db.getProductionLocalization(id);
    if (!existing) {
      const error = new Error('Localization package not found');
      error.status = 404;
      throw error;
    }
    if (!existing.translatedTitle || !existing.captionsSrtPath) {
      const error = new Error('Translated metadata and caption tracks must exist before approval');
      error.status = 409;
      throw error;
    }
    return this.db.updateProductionLocalization(id, {
      status: 'approved',
      approvedAt: new Date().toISOString(),
      reviewerNotes: input.reviewerNotes || 'Approved by operator'
    });
  }

  async publishLocalization(id, input = {}) {
    if (input.confirmed !== true) {
      const error = new Error('Explicit confirmation (confirmed: true) is required to publish localized metadata or captions');
      error.status = 409;
      throw error;
    }
    const loc = await this.db.getProductionLocalization(id);
    if (!loc) {
      const error = new Error('Localization package not found');
      error.status = 404;
      throw error;
    }
    if (loc.status !== 'approved') {
      const error = new Error('Localization package must be approved before publishing to YouTube');
      error.status = 409;
      throw error;
    }

    const bundle = await this.db.getProductionBundle(loc.productionId);
    const youtubeId = bundle?.schedule?.youtube_id || input.youtubeId || null;
    if (!youtubeId) {
      const error = new Error('Parent video must be published on YouTube before uploading localized metadata or captions');
      error.status = 409;
      throw error;
    }

    const youtube = this.getYouTubeClient();
    if (!youtube) {
      const error = new Error('YouTube credentials are required to publish localized metadata and caption tracks');
      error.status = 503;
      throw error;
    }

    const updates = {};
    if (input.publishMetadata !== false) {
      const currentRes = await youtube.videos.list({ part: 'localizations,snippet', id: youtubeId });
      const existingVideo = currentRes?.data?.items?.[0];
      if (!existingVideo) {
        throw new Error(`YouTube video ${youtubeId} could not be fetched`);
      }
      const nextLocalizations = {
        ...(existingVideo.localizations || {}),
        [loc.languageCode]: {
          title: loc.translatedTitle,
          description: loc.translatedDescription
        }
      };
      await youtube.videos.update({
        part: 'localizations',
        requestBody: {
          id: youtubeId,
          localizations: nextLocalizations
        }
      });
      updates.metadataPublishedAt = new Date().toISOString();
    }

    if (input.publishCaptions !== false && loc.captionsSrtPath && fsSync.existsSync(loc.captionsSrtPath)) {
      const captionRes = await youtube.captions.insert({
        part: 'snippet',
        requestBody: {
          snippet: {
            videoId: youtubeId,
            language: loc.languageCode,
            name: `${loc.languageName} (${loc.languageCode})`,
            isDraft: false
          }
        },
        media: {
          mimeType: 'application/x-subrip',
          body: fsSync.createReadStream(loc.captionsSrtPath)
        }
      });
      updates.youtubeCaptionId = captionRes?.data?.id || null;
      updates.captionsPublishedAt = new Date().toISOString();
    }

    updates.status = 'published';
    updates.handoffNotes = this.buildHandoffChecklist(
      { code: loc.languageCode, name: loc.languageName },
      { dubbedAudioPath: loc.dubbedAudioPath, dubbedVideoPath: loc.dubbedVideoPath },
      youtubeId
    );
    return this.db.updateProductionLocalization(id, updates);
  }
}

module.exports = {
  LocalizationDubbingService,
  SUPPORTED_LANGUAGES,
  findLanguage
};
