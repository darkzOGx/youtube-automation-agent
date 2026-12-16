const fs = require('fs').promises;
const path = require('path');
const { VideoProviderRegistry, DEFAULT_PROVIDER_ORDER, safeModelError } = require('./video-providers');
const { Logger } = require('./logger');
const { runFFmpeg } = require('./ffmpeg');
const { planSceneBudget } = require('./scene-budget-planner');
const { scriptScenes } = require('./scene-repair-service');

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

function optionalNumber(value, fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function wordCount(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

function parseBoolean(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

class MediaGenerationService {
  constructor(db, credentials = {}, options = {}) {
    this.db = db;
    this.registry = options.registry || new VideoProviderRegistry(credentials, options.providerOptions);
    this.logger = options.logger || new Logger('MediaGeneration');
    this.pollIntervalMs = Math.max(10, Number(options.pollIntervalMs ?? process.env.VIDEO_PROVIDER_POLL_MS ?? 5000));
    this.maxPollMs = Math.max(1000, Number(options.maxPollMs ?? process.env.VIDEO_PROVIDER_TIMEOUT_MS ?? 60 * 60 * 1000));
    this.sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  }

  async settings() {
    const stored = this.db?.getAllSettings ? await this.db.getAllSettings() : {};
    const provider = process.env.VIDEO_PROVIDER || stored.video_provider || 'slideshow';
    const order = String(process.env.VIDEO_PROVIDER_ORDER || stored.video_provider_order || DEFAULT_PROVIDER_ORDER.join(','))
      .split(',').map(value => value.trim()).filter(Boolean);
    return {
      provider,
      order,
      mode: process.env.VIDEO_GENERATION_MODE || stored.video_generation_mode || 'hybrid',
      // The shot planner is on by default. Set VIDEO_SCHEDULER_V2=false to restore
      // the legacy scene-count cap behavior.
      schedulerV2: parseBoolean(process.env.VIDEO_SCHEDULER_V2 ?? stored.video_scheduler_v2, true),
      // `clipDuration` is now only a representative length for provider routing and
      // a legacy fallback. It no longer forces every scene to the same size.
      clipDuration: Math.max(3, Number(process.env.VIDEO_CLIP_DURATION || stored.video_clip_duration || 8)),
      maxGeneratedSeconds: Math.max(0, Number(process.env.VIDEO_MAX_GENERATED_SECONDS || stored.video_max_generated_seconds || 60)),
      maxShotSeconds: optionalNumber(process.env.VIDEO_MAX_SHOT_SECONDS ?? stored.video_max_shot_seconds, null),
      maxStillSeconds: Math.max(1, Number(process.env.VIDEO_MAX_STILL_SECONDS ?? stored.video_max_still_seconds ?? 6)),
      minShotSeconds: Math.max(1, Number(process.env.VIDEO_MIN_SHOT_SECONDS ?? stored.video_min_shot_seconds ?? 2)),
      policy: String(process.env.VIDEO_SCENE_POLICY || stored.video_scene_policy || 'proportional').trim().toLowerCase(),
      antiStarve: Math.max(1, Number(process.env.VIDEO_ANTI_STARVE_FACTOR ?? stored.video_anti_starve_factor ?? 1.5)),
      generateAudio: false,
      resolution: process.env.VIDEO_RESOLUTION || stored.video_resolution || '720p',
      aspectRatio: process.env.VIDEO_ASPECT_RATIO || stored.video_aspect_ratio || '16:9'
    };
  }

  listProviders() { return this.registry.list(); }

  // One shared scene model with the Scene Repair Studio: hook + introduction +
  // sections + conclusion + call to action.
  buildSceneBlueprints(script = {}) {
    return scriptScenes(script).map((scene, index) => ({
      index,
      label: scene.label || `Scene ${index + 1}`,
      scriptText: scene.scriptText || '',
      prompt: scene.prompt || scene.label || ''
    }));
  }

  estimateNarrationSeconds(blueprints = []) {
    const words = blueprints.reduce((sum, scene) => sum + wordCount(scene.scriptText), 0);
    return Math.max(30, Math.ceil((words / 150) * 60));
  }

  // Distribute the measured narration across scenes by word count so the sum
  // matches the real audio length exactly.
  distributeNarration(blueprints = [], narrationSeconds = 0) {
    const total = Math.max(1, Number(narrationSeconds) || 0);
    if (!blueprints.length) return [];
    const weights = blueprints.map(scene => Math.max(1, wordCount(scene.scriptText)));
    const totalWords = weights.reduce((sum, value) => sum + value, 0) || 1;
    let durations = weights.map(weight => Math.max(1, (weight / totalWords) * total));
    const sum = durations.reduce((acc, value) => acc + value, 0);
    durations = durations.map(value => value * (total / sum));
    const drift = total - durations.reduce((acc, value) => acc + value, 0);
    durations[durations.length - 1] = Math.max(1, durations[durations.length - 1] + drift);
    return durations;
  }

  resolveClipLimits(providerInfo = {}, settings = {}) {
    const capabilities = providerInfo.capabilities || {};
    const providerMin = Number(capabilities.minDuration);
    const min = Math.max(1, Math.floor(
      (Number.isFinite(providerMin) ? providerMin : null) || settings.minShotSeconds || 4
    ));
    const rawProviderMax = Number(capabilities.maxDuration);
    const providerMax = Number.isFinite(rawProviderMax)
      ? rawProviderMax
      : (settings.maxShotSeconds || settings.clipDuration || 8);
    const configuredMax = settings.maxShotSeconds ? Number(settings.maxShotSeconds) : providerMax;
    const max = Math.max(min, Math.floor(Math.min(providerMax, configuredMax)));
    return { min, max };
  }

  async generateClips({ jobId, productionId, script, visualAssets = [], outputDir, narration = {} }) {
    const settings = await this.settings();
    const routingRequest = {
      duration: settings.clipDuration,
      firstFrame: visualAssets[0] || null,
      generateAudio: settings.generateAudio
    };
    const provider = this.registry.select(settings.provider, settings.order, routingRequest);
    const providerInfo = provider.describe();
    if (settings.schedulerV2 === false) {
      return this.generateClipsLegacy({ jobId, productionId, script, visualAssets, outputDir, settings, provider, providerInfo });
    }
    if (provider.id === 'slideshow' || settings.mode === 'slideshow' || settings.maxGeneratedSeconds === 0) {
      return { clips: [], failures: [], plan: null, ledger: null, requestedProvider: settings.provider, actualProvider: 'slideshow', model: 'local-ffmpeg', settings };
    }

    const blueprints = this.buildSceneBlueprints(script);
    if (!blueprints.length) {
      return { clips: [], failures: [], plan: null, ledger: null, requestedProvider: settings.provider, actualProvider: provider.id, model: providerInfo.model, settings };
    }

    const clipLimits = this.resolveClipLimits(providerInfo, settings);
    const narrationSeconds = Number(narration.durationSeconds) > 0
      ? Number(narration.durationSeconds)
      : this.estimateNarrationSeconds(blueprints);
    const sceneDurations = Array.isArray(narration.sceneDurations) && narration.sceneDurations.length === blueprints.length
      ? narration.sceneDurations
      : this.distributeNarration(blueprints, narrationSeconds);

    const plannedScenes = blueprints.map((blueprint, index) => ({
      ...blueprint,
      durationSeconds: sceneDurations[index]
    }));

    const plan = planSceneBudget({
      scenes: plannedScenes,
      budgetSeconds: settings.maxGeneratedSeconds,
      clipLimits,
      still: { maxSeconds: settings.maxStillSeconds, minSeconds: settings.minShotSeconds },
      policy: settings.policy,
      antiStarve: settings.antiStarve
    });

    const effectiveSettings = { ...settings, clipDuration: settings.clipDuration, clipLimits, narrationSeconds };
    const clips = [];
    const failures = [];
    for (const scene of plan.scenes) {
      const videoShots = scene.shots.filter(shot => shot.kind === 'video');
      for (const shot of videoShots) {
        const outputPath = path.join(outputDir, `${productionId}_${provider.id}_${String(scene.index).padStart(2, '0')}.mp4`);
        try {
          const result = await this.generateClip({
            jobId,
            productionId,
            scene: { index: scene.index, prompt: shot.prompt, duration: shot.durationSeconds, label: scene.label },
            provider,
            outputPath,
            request: {
              prompt: shot.prompt,
              duration: shot.durationSeconds,
              firstFrame: visualAssets[scene.index % Math.max(1, visualAssets.length)] || null,
              referenceImages: [],
              resolution: settings.resolution,
              aspectRatio: settings.aspectRatio,
              generateAudio: settings.generateAudio
            }
          });
          clips.push({
            index: scene.index,
            label: scene.label,
            prompt: shot.prompt,
            duration: shot.durationSeconds,
            path: result.outputPath,
            provider: provider.id,
            model: result.task.model,
            taskId: result.task.external_task_id
          });
        } catch (error) {
          // Isolate failure to this scene: the renderer degrades a video shot with
          // no clip to stills, so the rest of the video keeps its generated clips.
          failures.push({ index: scene.index, label: scene.label, message: safeModelError(error) });
          this.logger.warn(`Scene ${scene.index} video shot failed; using stills for this scene: ${safeModelError(error)}`);
        }
      }
    }

    const models = [...new Set(clips.map(clip => clip.model).filter(Boolean))];
    this.logger.info(`Planned ${plan.scenes.length} scenes: ${plan.ledger.plannedGeneratedSeconds}s of ${settings.maxGeneratedSeconds}s generated across ${clips.length} clips`);
    return {
      clips,
      failures,
      plan,
      ledger: plan.ledger,
      requestedProvider: settings.provider,
      actualProvider: provider.id,
      model: models.join(', ') || providerInfo.model,
      settings: effectiveSettings
    };
  }

  // Legacy path: budget is a scene-count cap (`budget / clipDuration`) and every
  // selected scene gets a fixed-length clip. Kept only for VIDEO_SCHEDULER_V2=false.
  buildScenePlanLegacy(script = {}, visualAssets = [], settings = {}) {
    const prompts = [];
    if (script.hook?.text || script.title) {
      prompts.push({
        label: 'Hook',
        prompt: `${script.hook?.text || script.title}. Cinematic opening shot, clear subject, intentional camera movement, no captions or on-screen text.`
      });
    }
    for (const section of script.mainContent?.sections || []) {
      const detail = typeof section.content === 'string'
        ? section.content
        : (section.items || section.steps || []).map(item => `${item.title || ''} ${item.description || ''}`).join(' ');
      prompts.push({
        label: section.title || 'Scene',
        prompt: `${section.title || ''}. ${detail}`.trim() + '. Cinematic explanatory B-roll, natural motion, coherent lighting, no captions or on-screen text.'
      });
    }
    if (script.conclusion?.finalThought) {
      prompts.push({ label: 'Conclusion', prompt: `${script.conclusion.finalThought}. Memorable cinematic closing shot, no captions or on-screen text.` });
    }

    const clipDuration = Number(settings.clipDuration || 8);
    const maxScenes = Math.max(0, Math.floor(Number(settings.maxGeneratedSeconds || 0) / clipDuration));
    return prompts.slice(0, maxScenes).map((scene, index) => ({
      ...scene,
      index,
      duration: clipDuration,
      firstFrame: visualAssets[index % Math.max(1, visualAssets.length)] || null,
      referenceImages: []
    }));
  }

  async generateClipsLegacy({ jobId, productionId, script, visualAssets = [], outputDir, settings, provider, providerInfo }) {
    if (provider.id === 'slideshow' || settings.mode === 'slideshow' || settings.maxGeneratedSeconds === 0) {
      return { clips: [], failures: [], plan: null, ledger: null, requestedProvider: settings.provider, actualProvider: 'slideshow', model: 'local-ffmpeg', settings };
    }

    const routingRequest = {
      duration: settings.clipDuration,
      firstFrame: visualAssets[0] || null,
      generateAudio: settings.generateAudio
    };
    const normalized = provider.normalizeRequest(routingRequest);
    const effectiveSettings = { ...settings, clipDuration: normalized.duration };
    const scenes = this.buildScenePlanLegacy(script, visualAssets, effectiveSettings);
    const clips = [];
    for (const scene of scenes) {
      const outputPath = path.join(outputDir, `${productionId}_${provider.id}_${String(scene.index).padStart(2, '0')}.mp4`);
      const result = await this.generateClip({
        jobId,
        productionId,
        scene,
        provider,
        outputPath,
        request: {
          prompt: scene.prompt,
          duration: scene.duration,
          firstFrame: scene.firstFrame,
          referenceImages: scene.referenceImages,
          resolution: settings.resolution,
          aspectRatio: settings.aspectRatio,
          generateAudio: settings.generateAudio
        }
      });
      clips.push({ ...scene, path: result.outputPath, provider: provider.id, model: result.task.model, taskId: result.task.external_task_id });
    }
    const models = [...new Set(clips.map(clip => clip.model).filter(Boolean))];
    return {
      clips,
      failures: [],
      plan: null,
      ledger: null,
      requestedProvider: settings.provider,
      actualProvider: provider.id,
      model: models.join(', ') || providerInfo.model,
      settings: effectiveSettings
    };
  }

  async generateClip({ jobId, productionId, scene, provider, outputPath, request }) {
    let task = this.db?.findMediaGenerationTask
      ? await this.db.findMediaGenerationTask(jobId, scene.index, provider.id)
      : null;

    if (task?.status === 'succeeded' && task.output_path && await this.isValidVideo(task.output_path)) {
      this.logger.info(`Reusing ${provider.id} scene ${scene.index} from ${task.external_task_id}`);
      return { task, outputPath: task.output_path, reused: true };
    }

    if (!task) {
      task = this.db?.createMediaGenerationTask
        ? await this.db.createMediaGenerationTask({
          jobId, productionId, sceneIndex: scene.index, provider: provider.id, model: provider.model,
          status: 'submitting', request: this.safeRequest(request)
        })
        : { id: `media_${Date.now()}_${scene.index}`, status: 'submitting' };
    }

    let remote;
    try {
      if (task.external_task_id && ['queued', 'running', 'submitting'].includes(task.status)) {
        remote = await provider.getTask(task.external_task_id, task.providerData || {});
      } else {
        await this.assertNotCancelled(jobId, provider, task);
        remote = await provider.createTask(request);
      }
      task = await this.updateTask(task, {
        status: remote.status,
        model: remote.model || task.model,
        externalTaskId: remote.externalTaskId,
        providerData: this.providerData(remote),
        error: remote.error || null
      });

      const started = Date.now();
      while (!TERMINAL.has(remote.status)) {
        if (Date.now() - started > this.maxPollMs) {
          const error = new Error(`${provider.id} did not finish within the configured timeout`);
          error.code = 'MEDIA_PROVIDER_TIMEOUT';
          throw error;
        }
        await this.assertNotCancelled(jobId, provider, task);
        await this.sleep(this.pollIntervalMs);
        remote = await provider.getTask(remote.externalTaskId, task.providerData || {});
        task = await this.updateTask(task, {
          status: remote.status,
          providerData: this.providerData(remote),
          error: remote.error || null
        });
      }

      if (remote.status !== 'succeeded') {
        const error = new Error(remote.error || `${provider.id} video generation ${remote.status}`);
        error.code = remote.status === 'cancelled' ? 'JOB_CANCELLED' : 'MEDIA_PROVIDER_FAILED';
        throw error;
      }

      await provider.downloadResult(remote, outputPath);
      if (!await this.isValidVideo(outputPath)) throw new Error(`${provider.id} returned an invalid MP4 asset`);
      task = await this.updateTask(task, {
        status: 'succeeded', outputPath, completedAt: new Date().toISOString(),
        providerData: this.providerData(remote), error: null
      });
      return { task, outputPath, reused: false };
    } catch (error) {
      await this.updateTask(task, {
        status: error.code === 'JOB_CANCELLED' ? 'cancelled' : 'failed',
        error: safeModelError(error), completedAt: new Date().toISOString()
      });
      throw error;
    }
  }

  safeRequest(request) {
    const reference = value => value ? path.basename(String(value)) : null;
    return {
      prompt: String(request.prompt || '').slice(0, 2000),
      duration: request.duration,
      resolution: request.resolution,
      aspectRatio: request.aspectRatio,
      generateAudio: request.generateAudio,
      firstFrame: reference(request.firstFrame),
      lastFrame: reference(request.lastFrame),
      referenceImages: (request.referenceImages || []).map(reference),
      referenceVideos: (request.referenceVideos || []).map(reference),
      referenceAudios: (request.referenceAudios || []).map(reference)
    };
  }

  providerData(remote = {}) {
    return {
      outputUrl: remote.outputUrl || null,
      taskType: remote.taskType || null,
      model: remote.model || null
    };
  }

  async updateTask(task, changes) {
    if (!this.db?.updateMediaGenerationTask) return { ...task, ...changes, external_task_id: changes.externalTaskId || task.external_task_id, providerData: changes.providerData || task.providerData };
    return this.db.updateMediaGenerationTask(task.id, changes);
  }

  async assertNotCancelled(jobId, provider, task) {
    if (!jobId || !this.db?.getGenerationJob) return;
    const job = await this.db.getGenerationJob(jobId);
    if (!job?.cancelRequested) return;
    if (task?.external_task_id && provider.capabilities.cancellation) {
      await provider.cancelTask(task.external_task_id).catch(() => {});
    }
    const error = new Error(job.details?.cancelReason || 'Generation cancelled by operator');
    error.code = 'JOB_CANCELLED';
    throw error;
  }

  async isValidVideo(filePath) {
    try {
      const buffer = await fs.readFile(filePath);
      if (buffer.length < 1000 || !buffer.subarray(4, 32).toString('ascii').includes('ftyp')) return false;
      await runFFmpeg(['-v', 'error', '-i', filePath, '-f', 'null', '-']);
      return true;
    } catch (_error) {
      return false;
    }
  }
}

module.exports = { MediaGenerationService };
