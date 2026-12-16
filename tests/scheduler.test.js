'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');

const {
  planSceneBudget,
  allocateBudget,
  validatePlan
} = require('../utils/scene-budget-planner');
const { MediaGenerationService } = require('../utils/media-generation-service');

function sampleScenes() {
  return [
    { index: 0, label: 'Hook', durationSeconds: 6 },
    { index: 1, label: 'S1', durationSeconds: 40 },
    { index: 2, label: 'S2', durationSeconds: 55 },
    { index: 3, label: 'S3', durationSeconds: 48 },
    { index: 4, label: 'S4', durationSeconds: 30 },
    { index: 5, label: 'Conclusion', durationSeconds: 12 }
  ];
}

function plan(budget, clipMax = 15) {
  return planSceneBudget({
    scenes: sampleScenes(),
    budgetSeconds: budget,
    clipLimits: { min: 4, max: clipMax },
    still: { maxSeconds: 6, minSeconds: 2 },
    policy: 'proportional',
    antiStarve: 1.5
  });
}

test('generated seconds never exceed the budget', () => {
  for (const budget of [0, 1, 4, 17, 60, 600]) {
    const result = plan(budget);
    const generated = result.ledger.plannedGeneratedSeconds;
    assert.ok(generated <= budget + 1e-6, `budget ${budget} overspent: ${generated}`);
  }
});

test('no still is held longer than the max still seconds', () => {
  for (const budget of [0, 20, 60, 300]) {
    const result = plan(budget);
    const stills = result.scenes.flatMap(scene => scene.shots.filter(shot => shot.kind === 'still'));
    for (const still of stills) {
      assert.ok(still.durationSeconds <= 6 + 1e-6, `still too long: ${still.durationSeconds}`);
    }
  }
});

test('every scene keeps at least one shot', () => {
  for (const budget of [0, 12, 60, 240]) {
    const result = plan(budget);
    for (const scene of result.scenes) {
      assert.ok(scene.shots.length >= 1, `scene ${scene.index} has no shots`);
    }
  }
});

test('a 60s budget animates more than two scenes (regression for the reported bug)', () => {
  for (const clipMax of [8, 15, 30]) {
    const result = plan(60, clipMax);
    const animated = result.scenes.filter(scene =>
      scene.shots.some(shot => shot.kind === 'video')
    ).length;
    assert.ok(animated > 2, `clipMax ${clipMax} only animated ${animated} scenes`);
  }
});

test('anti-starvation caps a single scene share', () => {
  const scenes = [
    { index: 0, label: 'Huge', durationSeconds: 600 },
    { index: 1, label: 'A', durationSeconds: 10 },
    { index: 2, label: 'B', durationSeconds: 10 }
  ];
  const { allocation } = allocateBudget({
    scenes,
    budgetSeconds: 60,
    clipLimits: { min: 4, max: 30 },
    policy: 'proportional',
    antiStarve: 1.5
  });
  const fair = 1.5 * (60 / scenes.length);
  assert.ok(allocation[0] <= fair + 1e-6, `huge scene took ${allocation[0]}s, fair ${fair}s`);
});

test('planner is deterministic', () => {
  const a = JSON.stringify(plan(60));
  const b = JSON.stringify(plan(60));
  assert.equal(a, b);
});

test('plan passes internal validation', () => {
  for (const budget of [0, 17, 60, 600]) {
    const result = validatePlan(plan(budget));
    assert.ok(result.valid, result.problems.join('; '));
  }
});

test('generateClips allocates the budget across scenes and isolates per-scene failures', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'yaa-scheduler-'));
  let calls = 0;
  let failScene = null;

  const provider = {
    id: 'seedance',
    model: 'seedance-test',
    capabilities: { minDuration: 4, maxDuration: 15 },
    describe() {
      return { id: this.id, model: this.model, capabilities: this.capabilities };
    },
    async createTask(request) {
      calls++;
      const scene = Number(request.prompt.match(/scene-(\d+)/)?.[1] ?? -1);
      if (scene === failScene) throw new Error('simulated provider outage');
      return { externalTaskId: `task-${calls}`, status: 'succeeded', outputUrl: 'file://clip', model: this.model };
    },
    async getTask(id) {
      return { externalTaskId: id, status: 'succeeded', outputUrl: 'file://clip', model: this.model };
    },
    async downloadResult(_task, outputPath) {
      await fs.mkdir(path.dirname(outputPath), { recursive: true });
      await fs.writeFile(outputPath, Buffer.from('clip'));
      return outputPath;
    }
  };

  const registry = { select: () => provider, list: () => [provider], get: () => provider };
  const service = new MediaGenerationService(null, {}, { registry });
  service.settings = async () => ({
    provider: 'seedance', order: ['seedance'], mode: 'hybrid',
    clipDuration: 8, maxGeneratedSeconds: 60, maxShotSeconds: null,
    maxStillSeconds: 6, minShotSeconds: 2, policy: 'proportional', antiStarve: 1.5,
    generateAudio: false, resolution: '720p', aspectRatio: '16:9'
  });
  service.isValidVideo = async () => true;

  const script = {
    title: 'Scheduling budget test',
    hook: { text: 'A hook that opens the story.' },
    mainContent: {
      sections: Array.from({ length: 6 }, (_, index) => ({
        title: `Section ${index + 1}`,
        content: `scene-${index + 1} narration text that is long enough to matter for the word weighting.`
      }))
    }
  };

  try {
    failScene = 3;
    const generated = await service.generateClips({
      jobId: null,
      productionId: 'prod-scheduler',
      script,
      visualAssets: [],
      outputDir: directory,
      narration: { durationSeconds: 191 }
    });

    assert.ok(generated.plan, 'expected a scene plan');
    assert.ok(generated.ledger.plannedGeneratedSeconds <= 60 + 1e-6, 'budget overspent');
    assert.ok(generated.plan.scenes.length >= 6, 'expected all scenes planned');
    assert.ok(
      generated.plan.scenes.every(scene => scene.shots.length >= 1),
      'every scene should have at least one shot'
    );
    assert.ok(generated.clips.length >= 5, `expected most scenes animated, got ${generated.clips.length}`);
    assert.ok(!generated.clips.some(clip => clip.index === 3), 'failed scene should not produce a clip');
    assert.ok(generated.failures.some(failure => failure.index === 3), 'failed scene should be recorded');
    const stills = generated.plan.scenes.flatMap(scene => scene.shots.filter(shot => shot.kind === 'still'));
    assert.ok(stills.every(shot => shot.durationSeconds <= 6 + 1e-6), 'still exceeds cap');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('schedulerV2 defaults on and can be disabled via env', async () => {
  const previous = process.env.VIDEO_SCHEDULER_V2;
  try {
    delete process.env.VIDEO_SCHEDULER_V2;
    const service = new MediaGenerationService(null, {}, { registry: { select: () => ({}), list: () => [], get: () => ({}) } });
    assert.equal((await service.settings()).schedulerV2, true);

    process.env.VIDEO_SCHEDULER_V2 = 'false';
    assert.equal((await service.settings()).schedulerV2, false);
  } finally {
    if (previous === undefined) delete process.env.VIDEO_SCHEDULER_V2;
    else process.env.VIDEO_SCHEDULER_V2 = previous;
  }
});

test('legacy path uses the scene-count cap and a fixed clip length when disabled', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'yaa-legacy-'));
  let calls = 0;
  const provider = {
    id: 'seedance',
    model: 'seedance-test',
    capabilities: { minDuration: 4, maxDuration: 15 },
    describe() {
      return { id: this.id, model: this.model, capabilities: this.capabilities };
    },
    normalizeRequest(request) {
      return { ...request, duration: Math.min(15, Math.max(4, Math.floor(Number(request.duration) || 8))) };
    },
    async createTask() {
      calls++;
      return { externalTaskId: `task-${calls}`, status: 'succeeded', outputUrl: 'file://clip', model: this.model };
    },
    async getTask(id) {
      return { externalTaskId: id, status: 'succeeded', outputUrl: 'file://clip', model: this.model };
    },
    async downloadResult(_task, outputPath) {
      await fs.mkdir(path.dirname(outputPath), { recursive: true });
      await fs.writeFile(outputPath, Buffer.from('clip'));
      return outputPath;
    }
  };

  const service = new MediaGenerationService(null, {}, { registry: { select: () => provider, list: () => [provider], get: () => provider } });
  service.settings = async () => ({
    provider: 'seedance', order: ['seedance'], mode: 'hybrid', schedulerV2: false,
    clipDuration: 8, maxGeneratedSeconds: 60, maxShotSeconds: null,
    maxStillSeconds: 6, minShotSeconds: 2, policy: 'proportional', antiStarve: 1.5,
    generateAudio: false, resolution: '720p', aspectRatio: '16:9'
  });
  service.isValidVideo = async () => true;

  const script = {
    title: 'Legacy scheduling test',
    hook: { text: 'A hook that opens the story.' },
    mainContent: {
      sections: Array.from({ length: 6 }, (_, index) => ({
        title: `Section ${index + 1}`,
        content: `Section ${index + 1} narration text long enough to matter.`
      }))
    }
  };

  try {
    const generated = await service.generateClips({
      jobId: null,
      productionId: 'prod-legacy',
      script,
      visualAssets: [],
      outputDir: directory,
      narration: { durationSeconds: 191 }
    });

    assert.equal(generated.plan, null, 'legacy path should not emit a shot plan');
    assert.equal(generated.clips.length, Math.floor(60 / 8), 'legacy should cap scenes by budget/clipDuration');
    assert.ok(generated.clips.every(clip => clip.duration === 8), 'legacy clips should all be the fixed length');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
