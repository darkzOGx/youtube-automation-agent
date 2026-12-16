'use strict';

// Pure, dependency-free planning logic for turning a limited AI-video budget into
// a per-scene shot plan. No providers, FFmpeg, or database access here so the
// allocation rules can be unit-tested in isolation.
//
// Core idea: the budget is a number of *seconds to allocate* across scenes, not a
// cap on the number of scenes. Each scene becomes an ordered list of shots —
// at most one generated video shot (<= the provider's per-clip maximum) plus as
// many short stills as it takes to cover the rest of that scene's narration, with
// every still capped at `still.maxSeconds`.

const EPS = 1e-6;
const DEFAULT_MIN_SHOT = 2;
const DEFAULT_MAX_STILL = 6;
const DEFAULT_ANTI_STARVE = 1.5;

function toNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function durationToSeconds(value, fallback = 0) {
  if (Number.isFinite(Number(value))) return Math.max(0, Number(value));
  const parts = String(value || '').split(':').map(Number);
  if (parts.length === 2 && parts.every(Number.isFinite)) return Math.max(0, parts[0] * 60 + parts[1]);
  if (parts.length === 3 && parts.every(Number.isFinite)) return Math.max(0, parts[0] * 3600 + parts[1] * 60 + parts[2]);
  return Math.max(0, toNumber(fallback, 0));
}

function round(value) {
  return Number(Number(value).toFixed(2));
}

// Integer seconds a provider will accept, bounded to something sane even when a
// provider advertises Infinity (e.g. the local slideshow).
function allowedDurations(limits = {}) {
  const min = Math.max(1, Math.floor(toNumber(limits.min, 4)));
  const rawMax = toNumber(limits.max, 15);
  const max = Math.min(Math.max(min, Math.floor(Number.isFinite(rawMax) ? rawMax : 60)), 600);
  const values = [];
  for (let value = min; value <= max; value++) values.push(value);
  return values;
}

function snapDown(value, allowed) {
  const list = Array.isArray(allowed) && allowed.length ? allowed : [Math.max(1, Math.floor(toNumber(value, 1)))];
  let best = 0;
  for (const candidate of list) if (candidate <= value + EPS && candidate > best) best = candidate;
  return best;
}

function weightFor(scene, policy) {
  const base = Math.max(EPS, toNumber(scene.durationSeconds, 0));
  if (policy === 'equal') return 1;
  if (policy === 'importance') {
    return base * Math.max(0.1, toNumber(scene.importance, 1));
  }
  return base;
}

// Split `stillSeconds` into a list of still shot durations, each <= maxSeconds.
function splitStillTime(stillSeconds, maxSeconds, minSeconds) {
  const total = Math.max(0, stillSeconds);
  if (total <= EPS) return [];
  const max = Math.max(0.5, toNumber(maxSeconds, DEFAULT_MAX_STILL));
  const min = Math.max(0.25, Math.min(max, toNumber(minSeconds, 1)));
  if (total <= max) return [total];
  const gaps = Math.ceil(total / max);
  let piece = total / gaps;
  if (piece < min) piece = min;
  const result = [];
  let remaining = total;
  for (let i = 0; i < gaps && remaining > EPS; i++) {
    const last = i === gaps - 1;
    const duration = last ? remaining : Math.min(piece, remaining);
    if (duration < min && result.length) {
      result[result.length - 1] += duration;
    } else {
      result.push(duration);
    }
    remaining -= duration;
  }
  return result;
}

function allocateBudget({ scenes = [], budgetSeconds = 0, clipLimits = {}, policy = 'proportional', antiStarve = DEFAULT_ANTI_STARVE } = {}) {
  const n = scenes.length;
  if (!n) return { allocation: [], ledger: { plannedGeneratedSeconds: 0, unusedSeconds: Math.max(0, budgetSeconds), perScene: [] } };

  const budget = Math.max(0, toNumber(budgetSeconds, 0));
  const clipMin = Math.max(1, Math.floor(toNumber(clipLimits.min, DEFAULT_MIN_SHOT)));
  const clipMax = Math.max(clipMin, Math.floor(toNumber(clipLimits.max, clipMin)));
  const allowed = allowedDurations({ min: clipMin, max: clipMax });

  const need = scenes.map(scene => weightFor(scene, policy));
  const cap = scenes.map(scene => Math.min(Math.max(0, toNumber(scene.durationSeconds, 0)), clipMax));
  const floor = cap.map(capValue => Math.min(clipMin, capValue));
  const allocation = new Array(n).fill(0);

  if (budget > 0) {
    // 1) Floor pass: every scene gets a minimum if the budget allows; otherwise
    //    fund the highest-need scenes first.
    const floorSum = floor.reduce((sum, value) => sum + value, 0);
    if (floorSum <= budget + EPS) {
      for (let i = 0; i < n; i++) allocation[i] = floor[i];
    } else {
      let remaining = budget;
      const order = scenes.map((_, i) => i).sort((a, b) => need[b] - need[a] || a - b);
      for (const i of order) {
        allocation[i] = Math.min(floor[i], remaining);
        remaining -= allocation[i];
        if (remaining <= EPS) break;
      }
    }

    // 2) Proportional water-filling with diminishing need, bounded by per-scene caps.
    let remaining = budget - allocation.reduce((sum, value) => sum + value, 0);
    let guard = 0;
    while (remaining > EPS && guard++ < 500) {
      const active = scenes.map((_, i) => i).filter(i => allocation[i] < cap[i] - EPS);
      if (!active.length) break;
      const left = active.map(i => need[i] * (1 - allocation[i] / Math.max(cap[i], EPS)));
      const totalLeft = left.reduce((sum, value) => sum + value, 0);
      if (totalLeft <= EPS) break;
      let progressed = 0;
      active.forEach((i, k) => {
        const grant = Math.min(remaining * (left[k] / totalLeft), cap[i] - allocation[i]);
        allocation[i] += grant;
        progressed += grant;
      });
      remaining -= progressed;
      if (progressed <= EPS) break;
    }

    // 3) Anti-starvation: no single scene may hold more than a fair share, so early
    //    scenes cannot consume the whole budget.
    const fair = Math.max(clipMin, (budget / n) * Math.max(1, toNumber(antiStarve, DEFAULT_ANTI_STARVE)));
    let excess = 0;
    for (let i = 0; i < n; i++) {
      if (allocation[i] > fair + EPS) {
        excess += allocation[i] - fair;
        allocation[i] = fair;
      }
    }
    if (excess > EPS) {
      const spread = scenes.map((_, i) => i).filter(i => allocation[i] < Math.min(cap[i], fair) - EPS);
      const totalNeed = spread.reduce((sum, i) => sum + need[i], 0) || 1;
      for (const i of spread) {
        const room = Math.min(cap[i], fair) - allocation[i];
        allocation[i] += Math.min(room, excess * (need[i] / totalNeed));
      }
    }

    // 4) Quantize to the provider's legal integer durations.
    for (let i = 0; i < n; i++) {
      if (allocation[i] < clipMin - EPS) allocation[i] = 0;
      else allocation[i] = snapDown(allocation[i], allowed);
    }

    // 5) Redistribute the seconds lost to quantization, highest need first.
    let dregs = budget - allocation.reduce((sum, value) => sum + value, 0);
    let pass = 0;
    while (dregs >= 1 - EPS && pass++ < n * 4) {
      const candidate = scenes
        .map((_, i) => i)
        .filter(i => allocation[i] + 1 <= cap[i] + EPS)
        .sort((a, b) => need[b] - need[a] || a - b)[0];
      if (candidate === undefined) break;
      allocation[candidate] += 1;
      dregs -= 1;
    }
  }

  const planned = allocation.reduce((sum, value) => sum + value, 0);
  const ledger = {
    plannedGeneratedSeconds: round(planned),
    unusedSeconds: round(Math.max(0, budget - planned)),
    perScene: scenes.map((scene, i) => ({
      index: scene.index ?? i,
      label: scene.label || `Scene ${i + 1}`,
      durationSeconds: round(scene.durationSeconds),
      generatedSeconds: round(allocation[i]),
      stillSeconds: round(Math.max(0, toNumber(scene.durationSeconds, 0) - allocation[i]))
    }))
  };
  return { allocation, ledger };
}

// Build the ordered shot list for one scene. At most one generated video shot is
// produced per scene (its length is already clamped to the provider maximum by
// the allocator); the remainder becomes capped still shots.
function splitIntoShots(scene = {}, generatedSeconds = 0, options = {}) {
  const clipMin = Math.max(1, Math.floor(toNumber(options.clipLimits?.min, DEFAULT_MIN_SHOT)));
  const clipMax = Math.max(clipMin, Math.floor(toNumber(options.clipLimits?.max, clipMin)));
  const stillMax = Math.max(0.5, toNumber(options.still?.maxSeconds, DEFAULT_MAX_STILL));
  const stillMin = Math.max(0.25, Math.min(stillMax, toNumber(options.still?.minSeconds, 1)));
  const motion = options.motion || 'kenburns';

  const sceneIndex = scene.index ?? 0;
  const duration = Math.max(0, toNumber(scene.durationSeconds, 0));
  const shots = [];
  let shotIndex = 0;

  let videoSeconds = Math.min(Math.max(0, toNumber(generatedSeconds, 0)), clipMax, duration);
  if (videoSeconds < clipMin - EPS) videoSeconds = 0;
  if (videoSeconds > 0) {
    videoSeconds = snapDown(videoSeconds, allowedDurations({ min: clipMin, max: clipMax })) || Math.floor(videoSeconds);
    if (videoSeconds >= clipMin - EPS) {
      shots.push({
        kind: 'video',
        sceneIndex,
        shotIndex: shotIndex++,
        durationSeconds: round(videoSeconds),
        prompt: scene.prompt || scene.visualPrompt || scene.label || '',
        providerSlot: options.providerSlot || 'auto'
      });
    } else {
      videoSeconds = 0;
    }
  }

  const stillSeconds = Math.max(0, duration - videoSeconds);
  const pieces = splitStillTime(stillSeconds, stillMax, stillMin);
  for (const piece of pieces) {
    shots.push({
      kind: 'still',
      sceneIndex,
      shotIndex: shotIndex++,
      durationSeconds: round(piece),
      prompt: scene.prompt || scene.visualPrompt || scene.label || '',
      motion
    });
  }

  if (!shots.length) {
    shots.push({
      kind: 'still',
      sceneIndex,
      shotIndex: shotIndex++,
      durationSeconds: round(Math.max(0.5, duration)),
      prompt: scene.prompt || scene.visualPrompt || scene.label || '',
      motion
    });
  }
  return shots;
}

function planSceneBudget(input = {}) {
  const scenes = (input.scenes || []).map((scene, index) => ({
    ...scene,
    index: scene.index ?? index,
    durationSeconds: Math.max(0, toNumber(scene.durationSeconds, 0))
  }));
  const { allocation, ledger } = allocateBudget({
    scenes,
    budgetSeconds: input.budgetSeconds,
    clipLimits: input.clipLimits,
    policy: input.policy,
    antiStarve: input.antiStarve
  });

  const plannedScenes = scenes.map((scene, i) => ({
    index: scene.index,
    label: scene.label,
    prompt: scene.prompt || scene.visualPrompt || '',
    durationSeconds: round(scene.durationSeconds),
    generatedSeconds: round(allocation[i]),
    shots: splitIntoShots(scene, allocation[i], {
      clipLimits: input.clipLimits,
      still: input.still,
      motion: input.motion,
      providerSlot: input.providerSlot
    })
  }));

  const totalDurationSeconds = round(plannedScenes.reduce((sum, scene) => sum + scene.durationSeconds, 0));
  return {
    totalDurationSeconds,
    budgetSeconds: round(Math.max(0, toNumber(input.budgetSeconds, 0))),
    ledger,
    scenes: plannedScenes
  };
}

function validatePlan(plan = {}, { tolerance = 0.25 } = {}) {
  const problems = [];
  const scenes = plan.scenes || [];
  if (!scenes.length) problems.push('plan has no scenes');
  const total = scenes.reduce((sum, scene) => sum + toNumber(scene.durationSeconds, 0), 0);
  const video = scenes.reduce((sum, scene) => sum + (scene.shots || [])
    .filter(shot => shot.kind === 'video')
    .reduce((shotSum, shot) => shotSum + toNumber(shot.durationSeconds, 0), 0), 0);
  const budget = toNumber(plan.budgetSeconds, 0);
  if (video > budget + tolerance) problems.push(`generated ${video.toFixed(2)}s exceeds budget ${budget}s`);
  if (Math.abs(total - toNumber(plan.totalDurationSeconds, total)) > tolerance) problems.push('scene durations do not sum to totalDurationSeconds');
  for (const scene of scenes) {
    const shots = scene.shots || [];
    if (!shots.length) problems.push(`scene ${scene.index} has no shots`);
    const shotTotal = shots.reduce((sum, shot) => sum + toNumber(shot.durationSeconds, 0), 0);
    if (shotTotal > toNumber(scene.durationSeconds, 0) + tolerance) problems.push(`scene ${scene.index} shots exceed scene duration`);
  }
  return { valid: problems.length === 0, problems, totalDurationSeconds: total, generatedSeconds: video };
}

module.exports = {
  EPS,
  durationToSeconds,
  allowedDurations,
  snapDown,
  allocateBudget,
  splitIntoShots,
  planSceneBudget,
  validatePlan
};
