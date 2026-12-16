# Fixing the Schedule: A Budget-Aware Scene and Shot Planner

This is the design for the fork. It replaces the current "fixed clip per scene +
stretch stills over the leftovers" behavior with a planner that treats the AI-video
budget as a scarce resource allocated across scenes, and that builds the render
timeline from the **measured narration**.

The document is intentionally implementation-oriented: it names the data
structures, gives the allocation algorithm and pseudocode, and lists file-by-file
changes. `implementation-blueprint.md` contains the concrete signatures, schemas,
and acceptance tests.

---

## 1. Design principles

1. **Measured narration is the single source of truth for time.** Everything —
   scene durations, caption timing, shot durations, final length — derives from the
   real TTS audio duration and its per-scene split. The script's planned
   `duration` is metadata only, never a render input.
2. **The budget is seconds to allocate, not a count of scenes.** Distribute
   `VIDEO_MAX_GENERATED_SECONDS` across scenes proportionally, with floors, caps,
   and anti-starvation.
3. **Plan shots, not scenes.** Each scene expands into an ordered list of shots:
   generated video where the budget allows, short stills elsewhere. A still never
   exceeds `VIDEO_MAX_STILL_SECONDS`.
4. **Every scene depicts its own narration.** Each scene draws its stills/visuals
   from its own `scriptText`/`prompt`; the global image pool and modulo mapping go
   away.
5. **Failures degrade one shot, never the video.** Retry, then fall back to a
   still for that shot only.
6. **Deterministic and observable.** The same inputs produce the same plan; the
   plan and the budget ledger are persisted and surfaced for inspection.
7. **Provider-aware.** Respect each provider's `minDuration`/`maxDuration`; split
   long scenes into multiple shots; re-route a shot to a provider that can satisfy
   its duration.

---

## 2. New pipeline

```mermaid
flowchart TD
    A["Script"] --> B["Narration TTS<br/>measure duration D"]
    B --> C["Split narration per scene<br/>measured durations d_i, sum d_i = D"]
    A --> D["Scene blueprints<br/>hook + intro + sections + conclusion + CTA"]
    D --> C
    C --> E["SceneBudgetPlanner.plan<br/>inputs: d_i, budget, provider caps, policy"]
    E --> F["Budget ledger<br/>sum generated <= budget"]
    E --> G["Per-scene shot plan<br/>video shots + still shots, each capped"]
    G --> H["Shot generator<br/>per-shot retry + still fallback"]
    H --> I["Validate shot durations<br/>trim/loop to exact d_i"]
    I --> J["renderMediaTimeline<br/>concat shots per scene"]
    J --> K["Mux narration<br/>final length == D"]
```

---

## 3. The Scene Budget Planner

A new pure module, `utils/scene-budget-planner.js`. Pure and synchronous so it can
be unit-tested without providers, FFmpeg, or a database.

### 3.1 Inputs

```js
planSceneBudget({
  scenes: [
    {
      index: 0,
      label: 'Hook',
      scriptText: '...',
      durationSeconds: 6.4,      // measured, authoritative
      importance: 1.15,          // optional multiplier (hook/conclusion boost)
      visualPrompt: '...'
    },
    // ...
  ],
  budgetSeconds: 60,             // hard cap on generated seconds
  clipLimits: { min: 4, max: 15 }, // from the selected provider(s)
  still: { maxSeconds: 6, minSeconds: 2 },
  policy: 'proportional'         // proportional | equal | importance
})
```

### 3.2 Outputs

```js
{
  totalDurationSeconds: 312.5,
  budgetSeconds: 60,
  ledger: {
    plannedGeneratedSeconds: 60,   // <= budget
    unusedSeconds: 0,
    perScene: [{ index, durationSeconds, generatedSeconds, stillSeconds }]
  },
  scenes: [
    {
      index: 0,
      durationSeconds: 6.4,
      shots: [
        { kind: 'video', providerSlot: 'auto', durationSeconds: 4, prompt: '...' },
        { kind: 'still', durationSeconds: 2.4, prompt: '...', motion: 'kenburns' }
      ]
    },
    // ...
  ]
}
```

Invariants the planner guarantees (and the caller re-asserts):

- `sum(scene.durationSeconds) == totalDurationSeconds`
- `sum(video shot durations) <= budgetSeconds`
- every `still` shot `durationSeconds <= still.maxSeconds`
- every scene has at least one shot
- every shot duration `>= minShot` (merge into a neighbor if smaller)

### 3.3 Allocation algorithm (water-filling with floors, caps, anti-starvation)

Goal: assign each scene a `generatedSeconds` in `[0, min(duration_i, clipMax)]`
such that the sum is as close to `budgetSeconds` as possible, weighted by need,
without any early scene monopolizing the budget.

```
function allocate(scenes, B, clipMin, clipMax, policy):
    n = len(scenes)
    need_i = weight_i * duration_i          # weight = 1, or importance_i
    # A scene cannot use more than its own duration, nor more than clipMax,
    # and (unless it is shorter) should not use less than clipMin.
    cap_i  = min(duration_i, clipMax)
    floor_i = min(clipMin, cap_i)

    # 1) Coverage pass: give every scene its floor if the budget allows.
    a_i = 0
    if B >= sum(floor_i):
        a_i = floor_i for all i
    else:
        # Not enough for everyone: fund the highest-need scenes first.
        order = sort_indices_desc(need_i)
        remaining = B
        for i in order:
            a_i = min(floor_i, remaining); remaining -= a_i
            if remaining == 0: break

    # 2) Proportional pass over remaining need, iterative water-filling.
    remaining = B - sum(a_i)
    while remaining > epsilon:
        active = [i : a_i < cap_i]
        if not active: break
        need_left_i = need_i * (1 - a_i / cap_i)   # diminishing need
        total_left  = sum(need_left_i for i in active)
        if total_left == 0: break
        progressed = 0
        for i in active:
            grant = remaining * (need_left_i / total_left)
            grant = min(grant, cap_i - a_i)
            a_i += grant; progressed += grant
        remaining -= progressed
        if progressed < epsilon: break

    # 3) Anti-starvation: no scene may hold more than a fair share.
    fair = max(clipMin, (B / n) * ANTI_STARVE)   # ANTI_STARVE ~ 1.5
    excess = sum(max(0, a_i - fair))
    if excess > 0:
        for i where a_i > fair: a_i = fair
        redistribute(excess, scenes with a_i < min(cap_i, fair), by need)

    # 4) Quantize to provider-allowed durations; collect and redistribute dregs.
    for i: a_i = snap_down(a_i, allowedDurations(provider_i))
    leftover = B - sum(a_i)
    distribute_leftover_by_need(a_i, leftover, cap_i)
    return a_i
```

Notes:

- **`allowedDurations(provider)`** comes from the provider's capabilities. Many
  providers accept a continuous range but effectively round; define an
  `allowedDurations(min, max)` helper per provider (default integer seconds) and
  `snap_down` to the largest allowed value `<= grant`.
- **`ANTI_STARVE`** is the key knob that stops "the first two eat everything."
  A scene can be at most ~1.5x the even share. Late scenes always retain a
  chance at motion.
- **`floor` pass** guarantees every scene gets *some* motion when the budget can
  afford `n * clipMin`; otherwise the highest-need scenes are funded and the rest
  are pure stills.
- **Determinism:** sort ties by scene index.

### 3.4 Worked example

Six scenes, measured narration `[6, 40, 55, 48, 30, 12]` seconds (total `191s`),
budget `60s`, provider `min=4, max=15`, `ANTI_STARVE=1.5`.

1. Floors: `sum(min(4, d_i)) = 4*5 + 12 = meets?` scene 0 is 6s so floor 4; all
   six floors = `4+4+4+4+4+4 = 24 <= 60`, so every scene starts at `4s`.
2. Remaining `36s`, distributed by remaining need (long scenes get more), capped
   at `15s` each.
3. Anti-starvation fair share = `1.5 * (60/6) = 15`, equal to clipMax, so it does
   not bind here — but it would bind if one scene were very long and the budget
   small.
4. Result (illustrative): `[4, 10, 14, 13, 12, 7]` = `60s`. Scene 0's remaining
   `6 - 4 = 2s` becomes a still; scene 5's remaining `12 - 7 = 5s` becomes a still
   (under the `6s` cap); the long middle scenes are dominated by generated video.

Every scene keeps motion; no scene is starved; total generated is exactly the
budget.

### 3.5 Turning allocations into shots

For each scene, with allocated `a_i` generated seconds and `d_i` total:

```
events = []
cursor = 0
if a_i >= clipMin:
    split a_i into as many provider-legal shots as needed (respect max),
    emitting video shots, optionally with lastFrame continuity between them.
still_total = d_i - a_i
if still_total > 0:
    count = ceil(still_total / still.maxSeconds)
    split still_total into `count` still shots, each <= still.maxSeconds,
    each with its own prompt (see below) and a motion effect.
```

Still prompts: derive from the *scene's own* `scriptText`/`visualPrompt`. If the
image provider budget allows, generate distinct stills per shot; otherwise reuse
one scene image across that scene's stills but vary the motion (Ken Burns
in/out, slight pans) so consecutive stills are visually distinct. Crucially, a
still from scene 2 is never used under scene 5.

---

## 4. Measured narration as the timing source

Change the order of operations so time is measured, not planned.

1. Generate narration TTS first (already happens before assembly:
   `production-management-agent.js:98`).
2. Measure the full narration: `getMediaDuration(audioPath)` ->
   `narrationSeconds`. This is already used in `resolveSlideshowDuration`
   (`ai-video-generator.js:913-918`); promote it to the primary path.
3. Split into per-scene durations. Preferred: slice per-scene TTS (as
   `initializeAudioSegments` does) and measure each `d_i` precisely. Fallback when
   only one audio file exists: proportional to word counts
   (`buildInitialSceneManifest`, `scene-repair-service.js:97`), then rescale so
   `sum(d_i) == narrationSeconds`.
4. Pass `scenes[].durationSeconds` and `narrationSeconds` into the planner.
5. Build captions from the same `d_i`.
6. Assert `final duration == narrationSeconds` after mux.

This removes the `estimatedDuration`/`-shortest` accidental-crop behavior and makes
`scene-repair`, captions, and the initial render agree.

---

## 5. Per-shot generation and failure isolation

`MediaGenerationService.generateClips` is refactored to iterate **shots**, not
scenes:

- **Cache key:** `(jobId, productionId, sceneIndex, shotIndex, providerId)`.
  Extend `media_generation_tasks` with `shot_index` (see data model) so partial
  reruns reuse completed shots. Existing reuse logic
  (`media-generation-service.js:115-122`) is kept.
- **Per-shot try/catch:** on provider error, retry with bounded exponential
  backoff and, if still failing, convert that shot to a still (image provider) so
  the scene still plays. Only if the still also fails does the scene fall back as
  a whole.
- **Provider routing per shot:** call `registry.select(provider, order, { duration: shotDuration })` so a shot that needs `20s` can route to a provider that
  supports it even if the default provider caps at `15s`.
- **Shot splitting for long scenes:** if `a_i > provider.max`, emit multiple
  shots `<= max`, passing the previous shot's last frame as the next shot's
  `firstFrame` (providers expose `lastFrame`/`firstFrame` capabilities; see
  `video-providers.js:51-62`).
- **Bounded concurrency:** submit up to `VIDEO_MAX_CONCURRENT_SHOTS` (default `2`)
  shots in parallel to cut wall-clock time while respecting rate limits. Budget is
  in *seconds produced*, not wall time, so concurrency is safe for cost.
- **Budget guard:** accumulate `sum(generatedSeconds)`; if a late shot would
  exceed `budgetSeconds`, downgrade it to a still instead of overspending. The
  planner should already prevent this, but keep it as a hard runtime invariant.

---

## 6. Assembly and validation invariants

After generation, in `generateHybridVideo` (rewritten) and
`renderMediaTimeline`:

- Build segments directly from `scene.shots` (already ordered), not from
  `remaining / images`.
- For each shot, measure the real asset duration; `trim`/`loop` to the planned
  `durationSeconds` inside `renderMediaTimeline` (already supported: `-stream_loop`
  for video, `-loop 1 -t` for images, `ai-video-generator.js:793-809`).
- Assert before mux:
  - `sum(scene.durationSeconds) == narrationSeconds` within `±0.25s`
  - `sum(video shot durations) <= budgetSeconds`
  - `max(still shot duration) <= still.maxSeconds`
  - every scene has `>= 1` shot and every shot `> 0`
- Mux narration **without** relying on `-shortest` to fix a size mismatch; the
  visual timeline should already equal `narrationSeconds`. Keep `-shortest` only
  as a final safety net, and log if it actually trims (`addAudioToVideo`,
  `ai-video-generator.js:1309-1378`).

If any invariant fails, fail loudly with a structured error (`VIDEO_PLAN_INVALID`)
and a dump of the plan + ledger; do not silently produce a mismatched video.

---

## 7. File-by-file changes

### `utils/scene-budget-planner.js` (new)

Pure planner described above. Exports `planSceneBudget`, plus helpers
`allowedDurations`, `snapDown`, `splitIntoShots`. Fully unit-tested.

### `utils/media-generation-service.js`

- `settings()` (`:19-34`): keep `maxGeneratedSeconds`; add
  `maxStillSeconds`, `policy`, `minSceneSeconds`, `maxConcurrentShots`.
  Redefine `clipDuration` as `maxShotSeconds` (see config section).
- Replace `buildScenePlan` (`:38-68`) with `buildSceneBlueprints` that reuses the
  same scene list as `scene-repair` (hook + intro + sections + conclusion + CTA)
  and does **not** assign fixed durations. Durations come from measured narration.
- Replace `generateClips` (`:70-112`) with a shot-level loop that consumes the
  planner output, routes per shot, isolates failures, and enforces the budget
  guard. Accept `audioDurationSeconds` and `scenes[].durationSeconds` as inputs.
- Keep the durable task reuse; key on `(job, scene, shot, provider)`.

### `utils/ai-video-generator.js`

- `generateVideo` (`:643-772`): measure the narration audio (`getMediaDuration`)
  and pass the real duration plus per-scene durations into
  `mediaGeneration.generateClips`. Stop passing `estimatedDuration` as the render
  length.
- Rewrite `generateHybridVideo` (`:774-791`): consume the planner's per-scene
  shots; delete the global `remaining / validImages` stretch; cap stills.
- `parseDurationSeconds`/`resolveSlideshowDuration` (`:824-830,913-918`): reuse for
  measurement.
- Optionally add `buildShotPrompt(scene, shotIndex)` to make per-still prompts
  distinct.

### `agents/production-management-agent.js`

- `generateVideoContent` (`:309-343`): stop pre-generating a capped pool of five
  images (`createVisualPromptsFromScript` `:675-696`). Either generate per scene on
  demand inside the shot generator, or generate one image per scene (all scenes,
  not `slice(0,5)`).
- `assembleVideo` (`:581-636`): pass `productionData.assets.audio.path` so the
  generator can measure it; set `estimatedDuration` for metadata only.
- `createSRTCaptions` (`:495-579`): rebuild timing from measured per-scene
  durations instead of fixed `5/15/…/30`.

### `utils/scene-repair-service.js`

- Promote `scriptScenes` (`:19-65`) and the word-weighted split (`:75-122`) to the
  shared scene blueprint used by the initial pipeline, so there is one scene model.
- `initializeAudioSegments` (`:149-183`) already yields measured per-scene audio;
  feed those durations to the planner instead of word-proportional estimates when
  available.
- `rebuild` (`:530-610`) already renders per-scene; keep it as the target
  behavior and have the initial render converge on it.

### `utils/video-providers.js`

- Add `allowedDurations()`/`snapDuration()` per provider (or a shared helper keyed
  on `capabilities.minDuration`/`maxDuration`).
- Optionally add `costPerSecond` and `supportsFirstFrame` metadata for cost-aware
  allocation and shot continuity.
- Registry `select` (`:440-450`) already supports per-request `duration`; call it
  per shot.

### `database/db.js`

- Extend `media_generation_tasks` (`:372-390`) with `shot_index INTEGER DEFAULT 0`
  and update the unique key to `(job_id, scene_index, shot_index, provider)`.
- Optionally add `media_generation_budget` (per job: `budget_seconds`,
  `planned_seconds`, `actual_seconds`, `policy`, `plan_json`) for auditability.
- `production_scenes` already stores `estimated_cost`/`actual_cost`; populate them
  from the ledger.

---

## 8. Configuration additions

Add to `.env.example`, all optional with safe defaults:

| Setting | Default | Meaning |
| --- | --- | --- |
| `VIDEO_MAX_GENERATED_SECONDS` | `60` | Unchanged: hard cap on generated seconds. |
| `VIDEO_MAX_STILL_SECONDS` | `6` | Max duration of any single still shot. **Prevents 20s freezes.** |
| `VIDEO_MIN_SHOT_SECONDS` | `2` | Minimum shot; smaller shots are merged. |
| `VIDEO_SCENE_POLICY` | `proportional` | `proportional` \| `equal` \| `importance`. |
| `VIDEO_ANTI_STARVE_FACTOR` | `1.5` | Max share a scene can take vs even split. |
| `VIDEO_MAX_CONCURRENT_SHOTS` | `2` | Parallel provider submissions. |
| `VIDEO_CLIP_DURATION` | `8` | **Reinterpreted** as max shot length hint; no longer forces scene count. |

Backwards compatibility: if `VIDEO_CLIP_DURATION` is set and the new policy keys
are absent, treat it as `maxShotSeconds` and keep `proportional` allocation, so
existing deployments get the improved behavior without config changes.

---

## 9. Tests and acceptance criteria

Unit (planner, no I/O):

- Budget never exceeded for budgets `{0, 1, 4, 17, 60, 600}`.
- All scenes non-empty; every still `<= maxStillSeconds`.
- Anti-starvation: a single long scene cannot take more than
  `ANTI_STARVE * budget / n`.
- Determinism: same input -> identical output.
- Quantization: every generated shot length is provider-legal.
- Long scene splits into multiple shots, each `<= provider.max`.

Integration (extend `testVideoProviderLayer` in `test.js:1049`):

- Fake provider + fake image provider; assert final visual timeline duration equals
  narration duration within tolerance.
- Force one shot to fail; assert only that shot becomes a still and the rest stay
  video (no whole-video slideshow fallback).
- Assert DB has one task per `(scene, shot, provider)` and reuse works across
  reruns.

Regression (end to end):

- A 6-scene, ~190s narration with a `60s` budget produces: every scene has motion
  or multiple short stills; no still exceeds `maxStillSeconds`; total generated
  `<= 60s`; conclusion keeps a visual.
- Compare retention proxy: no scene has a single still longer than
  `VIDEO_MAX_STILL_SECONDS` in the render manifest.

---

## 10. Rollout and observability

- Ship the new planner **on by default**; `VIDEO_SCHEDULER_V2=false` opts back into
  the legacy scene-count cap for one release.
- Emit `lastVideoPlan` containing the blueprint, planner ledger, per-shot
  allocations, planned vs actual durations, and fallbacks used.
- Surface it in the production manifest / dashboard (the scene manifest already
  travels with the production).
- Roll out: enable on a demo production, inspect the ledger and the rendered
  manifest, compare retention on the next few uploads, then flip the default.

---

## 11. Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| More shots = more provider calls | Cache by `(scene, shot, provider)`; split only when `a_i > provider.max`; cap concurrency. |
| Still reuse looks repetitive | Vary motion per shot; generate per-scene images when image budget allows. |
| Per-scene TTS changes cost/time | Fallback to word-proportional split of the single narration file (already implemented pattern). |
| Quantization leaves budget unused | Redistribute snapped-down remainder by need; assert `unusedSeconds` is small and log it. |
| Provider min duration > allocation | Downgrade sub-minimum allocations to stills rather than overpaying; planner's floor pass handles this. |
| Behavior change surprises existing users | Feature flag plus backwards-compatible reinterpretation of `VIDEO_CLIP_DURATION`. |

---

## 12. What "fixed" looks like

- Set `VIDEO_MAX_GENERATED_SECONDS=60`, leave everything else default.
- A six-scene ~3-minute production now yields: proportional motion across **all**
  six scenes (roughly `8–14s` each, weighted to the long scenes), and any
  uncovered narration is filled with **distinct stills of `<= 6s`** that belong to
  the scene being narrated.
- No scene is a single 20-second frozen frame.
- The conclusion keeps its motion.
- The final video length equals the narration length by construction, and the
  scene manifest, captions, and render all agree.
