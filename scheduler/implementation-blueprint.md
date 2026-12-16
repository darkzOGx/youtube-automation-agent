# Implementation Blueprint

Design scaffold for the scheduler rewrite. These are proposed interfaces and
schemas, not applied code changes. They are meant to be lifted into
`utils/scene-budget-planner.js` and the existing services with minimal rework.

---

## 1. Module layout

```
utils/
  scene-budget-planner.js      # NEW: pure allocation + shot planning
  media-generation-service.js  # consume planner, shot-level generation
  ai-video-generator.js        # measure narration, render from shots
  video-providers.js           # duration snapping, cost metadata
agents/
  production-management-agent.js  # ordering, measured timing, captions
  script-writer-agent.js          # unchanged (plan durations are metadata only)
  scene-repair-service.js         # shared scene blueprint
```

---

## 2. Core types

```js
/**
 * @typedef {Object} SceneBlueprint
 * @property {number} index
 * @property {string} label
 * @property {string} scriptText
 * @property {string} visualPrompt
 * @property {number} durationSeconds   // measured, authoritative
 * @property {number} [importance]      // default 1
 */

/**
 * @typedef {Object} Shot
 * @property {'video'|'still'} kind
 * @property {number} durationSeconds
 * @property {string} prompt
 * @property {number} sceneIndex
 * @property {number} shotIndex
 * @property {'auto'|string} [providerSlot]
 * @property {'kenburns'|'static'} [motion]
 * @property {string} [continuityFrom]  // previous shot id for lastFrame reuse
 */

/**
 * @typedef {Object} PlanResult
 * @property {number} totalDurationSeconds
 * @property {number} budgetSeconds
 * @property {{ plannedGeneratedSeconds:number, unusedSeconds:number,
 *              perScene:Array<{index:number,durationSeconds:number,
 *                              generatedSeconds:number,stillSeconds:number}> }} ledger
 * @property {Array<{index:number,durationSeconds:number,shots:Shot[]}>} scenes
 */
```

---

## 3. Planner signatures

```js
// utils/scene-budget-planner.js
const EPS = 1e-6;

function allowedDurations(limits = {}) { /* integer seconds in [min,max] */ }
function snapDown(value, allowed) { /* largest allowed <= value, or min */ }
function weightOf(scene, policy) { /* duration | 1 | duration*importance */ }

function allocateBudget({ scenes, budgetSeconds, clipLimits, policy, antiStarve }) {
  // returns { allocation: number[], ledger }
}

function splitIntoShots(scene, generatedSeconds, { clipLimits, still, providerId }) {
  // returns Shot[]
}

function planSceneBudget(input) {
  // validate -> allocateBudget -> splitIntoShots per scene -> assert invariants
  return { totalDurationSeconds, budgetSeconds, ledger, scenes };
}

module.exports = { planSceneBudget, allocateBudget, splitIntoShots,
                   allowedDurations, snapDown };
```

### 3.1 `allocateBudget` reference implementation

```js
function allocateBudget({ scenes, budgetSeconds, clipLimits, policy = 'proportional', antiStarve = 1.5 }) {
  const B = Math.max(0, Number(budgetSeconds) || 0);
  const n = scenes.length;
  const clipMin = Math.max(1, Number(clipLimits?.min) || 4);
  const clipMax = Math.max(clipMin, Number(clipLimits?.max) || clipMin);

  const need = scenes.map(s => Math.max(EPS, weightOf(s, policy)));
  const cap = scenes.map((s, i) => Math.min(Number(s.durationSeconds) || 0, clipMax));
  const floor = cap.map(c => Math.min(clipMin, c));
  const a = new Array(n).fill(0);

  // 1) Floor pass
  const floorSum = floor.reduce((x, y) => x + y, 0);
  if (floorSum <= B) {
    for (let i = 0; i < n; i++) a[i] = floor[i];
  } else {
    let remaining = B;
    const order = [...scenes.keys()].sort((i, j) => need[j] - need[i] || i - j);
    for (const i of order) {
      a[i] = Math.min(floor[i], remaining);
      remaining -= a[i];
      if (remaining <= EPS) break;
    }
  }

  // 2) Proportional water-filling with diminishing need
  let remaining = B - a.reduce((x, y) => x + y, 0);
  let guard = 0;
  while (remaining > EPS && guard++ < 1000) {
    const active = [...scenes.keys()].filter(i => a[i] < cap[i] - EPS);
    if (!active.length) break;
    const left = active.map(i => need[i] * (1 - a[i] / cap[i]));
    const totalLeft = left.reduce((x, y) => x + y, 0);
    if (totalLeft <= EPS) break;
    let progressed = 0;
    active.forEach((i, k) => {
      const grant = Math.min(remaining * (left[k] / totalLeft), cap[i] - a[i]);
      a[i] += grant; progressed += grant;
    });
    remaining -= progressed;
    if (progressed <= EPS) break;
  }

  // 3) Anti-starvation cap
  const fair = Math.max(clipMin, (B / n) * antiStarve);
  let excess = 0;
  for (let i = 0; i < n; i++) {
    if (a[i] > fair) { excess += a[i] - fair; a[i] = fair; }
  }
  if (excess > EPS) {
    const spread = [...scenes.keys()].filter(i => a[i] < Math.min(cap[i], fair) - EPS);
    const totalNeed = spread.reduce((x, i) => x + need[i], 0) || 1;
    for (const i of spread) {
      a[i] = Math.min(Math.min(cap[i], fair), a[i] + excess * (need[i] / totalNeed));
    }
  }

  // 4) Quantize + redistribute dregs
  const allowed = allowedDurations(clipLimits);
  for (let i = 0; i < n; i++) a[i] = snapDown(a[i], allowed);
  let dregs = B - a.reduce((x, y) => x + y, 0);
  let pass = 0;
  while (dregs >= clipMin && pass++ < n) {
    const idx = [...scenes.keys()]
      .filter(i => a[i] + clipMin <= cap[i])
      .sort((i, j) => need[j] - need[i] || i - j)[0];
    if (idx === undefined) break;
    a[idx] += clipMin; dregs -= clipMin;
  }

  const planned = a.reduce((x, y) => x + y, 0);
  return {
    allocation: a,
    ledger: {
      plannedGeneratedSeconds: Number(planned.toFixed(2)),
      unusedSeconds: Number((B - planned).toFixed(2)),
      perScene: scenes.map((s, i) => ({
        index: s.index ?? i,
        durationSeconds: Number(s.durationSeconds.toFixed(2)),
        generatedSeconds: Number(a[i].toFixed(2)),
        stillSeconds: Number(Math.max(0, s.durationSeconds - a[i]).toFixed(2))
      }))
    }
  };
}
```

### 3.2 `splitIntoShots` reference implementation

```js
function splitIntoShots(scene, generatedSeconds, { clipLimits, still, providerId = 'auto' }) {
  const clipMin = Math.max(1, Number(clipLimits?.min) || 4);
  const clipMax = Math.max(clipMin, Number(clipLimits?.max) || clipMin);
  const stillMax = Math.max(1, Number(still?.maxSeconds) || 6);
  const shots = [];
  let idx = 0;
  let videoLeft = Math.max(0, generatedSeconds);
  let prevVideoId = null;

  while (videoLeft >= clipMin - EPS) {
    const d = Math.min(clipMax, videoLeft);
    const shot = {
      kind: 'video', sceneIndex: scene.index, shotIndex: idx++,
      durationSeconds: Number(d.toFixed(2)), prompt: scene.visualPrompt,
      providerSlot: providerId
    };
    if (prevVideoId) shot.continuityFrom = prevVideoId;
    prevVideoId = `v_${scene.index}_${shot.shotIndex}`;
    shots.push(shot);
    videoLeft -= d;
  }

  // Any sub-clipMin leftover or the uncovered narration becomes stills.
  let stillLeft = Math.max(0, scene.durationSeconds - generatedSeconds) + Math.max(0, videoLeft);
  while (stillLeft > EPS) {
    const d = Math.min(stillMax, stillLeft);
    shots.push({
      kind: 'still', sceneIndex: scene.index, shotIndex: idx++,
      durationSeconds: Number(d.toFixed(2)), prompt: scene.visualPrompt,
      motion: 'kenburns'
    });
    stillLeft -= d;
  }

  if (!shots.length) {
    shots.push({ kind: 'still', sceneIndex: scene.index, shotIndex: 0,
                 durationSeconds: Number(Math.max(0.5, scene.durationSeconds).toFixed(2)),
                 prompt: scene.visualPrompt, motion: 'kenburns' });
  }
  return shots;
}
```

---

## 4. Config module sketch

```js
// inside MediaGenerationService.settings()
function schedulerSettings(env = process.env, stored = {}) {
  const legacyClip = Number(env.VIDEO_CLIP_DURATION || stored.video_clip_duration || 8);
  return {
    maxGeneratedSeconds: Math.max(0, Number(env.VIDEO_MAX_GENERATED_SECONDS ?? stored.video_max_generated_seconds ?? 60)),
    maxShotSeconds: Math.max(3, legacyClip),                 // reinterpreted
    maxStillSeconds: Math.max(1, Number(env.VIDEO_MAX_STILL_SECONDS ?? stored.video_max_still_seconds ?? 6)),
    minShotSeconds: Math.max(1, Number(env.VIDEO_MIN_SHOT_SECONDS ?? stored.video_min_shot_seconds ?? 2)),
    policy: String(env.VIDEO_SCENE_POLICY || stored.video_scene_policy || 'proportional'),
    antiStarve: Number(env.VIDEO_ANTI_STARVE_FACTOR ?? stored.video_anti_starve_factor ?? 1.5),
    maxConcurrentShots: Math.max(1, Number(env.VIDEO_MAX_CONCURRENT_SHOTS ?? stored.video_max_concurrent_shots ?? 2)),
    schedulerV2: String(env.VIDEO_SCHEDULER_V2 ?? stored.video_scheduler_v2 ?? 'true').toLowerCase() === 'true'
  };
}
```

---

## 5. Database changes (SQLite)

```sql
-- media_generation_tasks: make tasks shot-addressable
ALTER TABLE media_generation_tasks ADD COLUMN shot_index INTEGER NOT NULL DEFAULT 0;
ALTER TABLE media_generation_tasks ADD COLUMN planned_seconds REAL;
ALTER TABLE media_generation_tasks ADD COLUMN actual_seconds REAL;
ALTER TABLE media_generation_tasks ADD COLUMN cost_json TEXT NOT NULL DEFAULT '{}';

-- Note: SQLite cannot change an existing UNIQUE constraint in place. Introduce a
-- new index for lookups and migrate the uniqueness in a table rebuild if strict.
CREATE UNIQUE INDEX IF NOT EXISTS idx_media_tasks_shot
  ON media_generation_tasks(job_id, scene_index, shot_index, provider);

-- Optional per-job ledger for auditability
CREATE TABLE IF NOT EXISTS media_generation_budget (
  job_id TEXT PRIMARY KEY,
  production_id TEXT,
  policy TEXT NOT NULL,
  budget_seconds REAL NOT NULL,
  planned_seconds REAL NOT NULL,
  actual_seconds REAL NOT NULL DEFAULT 0,
  plan_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (job_id) REFERENCES generation_jobs(id)
);
```

Existing `production_scenes` (`database/db.js:458-492`) already has
`estimated_cost`/`actual_cost`; populate them from `ledger.perScene`.

---

## 6. Integration points (exact signatures)

### `MediaGenerationService`

```js
// NEW input to generateClips
async generateClips({
  jobId, productionId, script, visualAssets = [], outputDir,
  narration = { durationSeconds: null, scenes: null }   // measured timing
}) -> {
  clips: ShotResult[],            // { sceneIndex, shotIndex, kind, path, duration, provider, model, taskId }
  planned: PlanResult,
  ledger: PlanResult['ledger'],
  requestedProvider, actualProvider, model, settings
}
```

### `AIVideoGenerator.generateVideo`

```js
async generateVideo(script, visualAssets, audioPath, outputPath, options) {
  const narrationSeconds =
    await this.getMediaDuration(audioPath).catch(() => this.calculateScriptDuration(script));
  // pass narrationSeconds + per-scene durations into mediaGeneration.generateClips
  // pass the same numbers into generateHybridVideo
}
```

### `generateHybridVideo` (new shape)

```js
async generateHybridVideo(plan, audioPath, outputPath, options = {}) {
  // plan.scenes[].shots -> ShotResult[] with real paths
  // build segments = [{type: shot.kind==='video'?'video':'image', path, duration}]
  // assert invariants
  // renderMediaTimeline -> addAudioToVideo
}
```

---

## 7. Sample plan (what the ledger should look like)

Six scenes, measured narration total `191.0s`, budget `60s`, provider `min 4 / max 15`:

```json
{
  "totalDurationSeconds": 191.0,
  "budgetSeconds": 60,
  "ledger": {
    "plannedGeneratedSeconds": 60,
    "unusedSeconds": 0,
    "perScene": [
      { "index": 0, "durationSeconds": 6.0,  "generatedSeconds": 4,  "stillSeconds": 2.0 },
      { "index": 1, "durationSeconds": 40.0, "generatedSeconds": 10, "stillSeconds": 30.0 },
      { "index": 2, "durationSeconds": 55.0, "generatedSeconds": 14, "stillSeconds": 41.0 },
      { "index": 3, "durationSeconds": 48.0, "generatedSeconds": 13, "stillSeconds": 35.0 },
      { "index": 4, "durationSeconds": 30.0, "generatedSeconds": 12, "stillSeconds": 18.0 },
      { "index": 5, "durationSeconds": 12.0, "generatedSeconds": 7,  "stillSeconds": 5.0 }
    ]
  },
  "scenes": [
    { "index": 0, "durationSeconds": 6.0, "shots": [
      { "kind": "video", "durationSeconds": 4.0, "prompt": "Hook" },
      { "kind": "still", "durationSeconds": 2.0, "motion": "kenburns", "prompt": "Hook" }
    ]},
    { "index": 2, "durationSeconds": 55.0, "shots": [
      { "kind": "video", "durationSeconds": 14.0, "prompt": "Section 2" },
      { "kind": "still", "durationSeconds": 6.0, "prompt": "Section 2" },
      { "kind": "still", "durationSeconds": 6.0, "prompt": "Section 2" },
      { "kind": "still", "durationSeconds": 6.0, "prompt": "Section 2" },
      { "kind": "still", "durationSeconds": 6.0, "prompt": "Section 2" },
      { "kind": "still", "durationSeconds": 6.0, "prompt": "Section 2" },
      { "kind": "still", "durationSeconds": 6.0, "prompt": "Section 2" },
      { "kind": "still", "durationSeconds": 6.0, "prompt": "Section 2" },
      { "kind": "still", "durationSeconds": 5.0, "prompt": "Section 2" }
    ]}
  ]
}
```

The long scene now cycles through short stills of `<= 6s` instead of one 41-second
freeze, and the conclusion (scene 5) keeps `7s` of generated motion.

---

## 8. Acceptance tests (drop-in list)

Planner unit tests (`tests/scene-budget-planner.test.js` or inside `test.js`):

1. `budget never exceeded` for `[0, 1, 4, 17, 60, 600]`.
2. `every still <= maxStillSeconds`.
3. `every scene has >= 1 shot`.
4. `anti-starvation` holds when one scene's duration is huge.
5. `deterministic` across repeated calls.
6. `provider-legal` shot lengths only.
7. `long scene splits` into multiple `<= clipMax` video shots.
8. `sum(scene durations) == narration` when inputs sum to narration.

Integration (extend `testVideoProviderLayer`, `test.js:1049`):

9. Final visual timeline duration equals narration within `0.25s`.
10. One forced shot failure -> still fallback for that shot only.
11. Task rows are `(scene, shot, provider)` and reused on rerun.
12. `lastVideoPlan.ledger.plannedGeneratedSeconds <= budget`.

End-to-end (manual/demo):

13. Six-scene ~190s job at `60s` budget: no still longer than `6s`; conclusion
    animated; inspect `scheduling` ledger in the production manifest.

---

## 9. Migration checklist

1. Land `scene-budget-planner.js` + unit tests.
2. Add DB columns/index; keep old unique constraint working during migration.
3. Rewire `generateClips` to the planner, on by default; keep the legacy
   `buildScenePlan` path as `VIDEO_SCHEDULER_V2=false` opt-out for one release.
4. Enable for demo productions; compare `lastVideoPlan` against rendered
   `renderMediaTimeline` segments.
5. Remove the legacy `buildScenePlan` path once telemetry is clean.
