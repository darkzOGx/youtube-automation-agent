# Source Analysis: Why the Visual Story Stops Matching the Narration

This document traces the video pipeline end to end, pins every place where time
and budget are decided, and explains exactly how the current code produces the
symptoms:

- a fixed budget of AI video seconds,
- the budget concentrated in the first couple of scenes,
- later scenes frozen on a shared background for ~20 seconds,
- narration and picture drifting apart.

All references are `path:line` against the checked-out tree.

---

## 1. End-to-end data flow

```mermaid
flowchart TD
    A["ScriptWriterAgent<br/>sections default duration 60s"] --> B["ProductionManagementAgent.processContent"]
    B --> C["generateVideoContent<br/>createVisualPromptsFromScript + generateVisualAssets"]
    C --> D["generateAudioNarration<br/>TTS to one narration file"]
    D --> E["generateCaptions<br/>fixed SRT timing"]
    E --> F["assembleVideo<br/>passes estimatedDuration = script.duration"]
    F --> G["AIVideoGenerator.generateVideo"]
    G --> H["MediaGenerationService.generateClips"]
    H --> I["buildScenePlan<br/>fixed clipDuration per scene"]
    I --> J["generateClip loop<br/>sequential, no per-scene fallback"]
    J --> K["generateHybridVideo<br/>pad leftover time with stills"]
    K --> L["renderMediaTimeline<br/>concat segments"]
    L --> M["addAudioToVideo<br/>loop video, -shortest cuts to audio"]
    G --> N["SceneRepairService.initializeProduction<br/>word-weighted scene manifest"]
```

The important thing to notice: **two different timing systems** run in this
pipeline. The scene manifest (`N`) computes per-scene durations from word counts,
but the renderer (`I`, `K`) uses a completely separate fixed-length model. They
never reconcile.

---

## 2. Where time and budget are actually decided

| Decision | Code | Current behavior |
| --- | --- | --- |
| Video length | `agents/production-management-agent.js:82` (`estimatedDuration: script.duration`) | Uses the script's *planned* duration. |
| Planned duration | `agents/script-writer-agent.js:761-770` | Sum of section `duration` (default `60` from `script-writer-agent.js:115`) + `5 + 15 + 30 + 15`. Six sections ≈ `425s` (`7:05`). |
| Per-scene clip length | `utils/media-generation-service.js:59-64` | Every scene forced to `clipDuration` (default `8`). |
| Number of generated scenes | `utils/media-generation-service.js:60-61` | `floor(maxGeneratedSeconds / clipDuration)`, then `prompts.slice(0, maxScenes)`. |
| Leftover time fill | `utils/ai-video-generator.js:778-783` | `remaining = totalDuration - generatedDuration`, split equally across *all* images. |
| Final cropping | `utils/ai-video-generator.js:1329,1370` | Loops the visual and cuts with `-shortest` against the narration audio. |
| Image pool size | `agents/production-management-agent.js:695` | `prompts.slice(0, 5)` — at most **5** stills for the entire video. |
| Scene→image mapping | `agents/production-management-agent.js:316-324`, `utils/media-generation-service.js:65` | Positional only: `visualAssets[index % length]`. |

---

## 3. Root causes

### 3.1 The budget is a scene-count cap, not a seconds allocator

`buildScenePlan` (`utils/media-generation-service.js:38-68`) builds a list of
prompts (hook, main sections, conclusion) and then does:

```js
const clipDuration = Number(settings.clipDuration || 8);                   // line 59
const maxScenes = Math.floor(Number(settings.maxGeneratedSeconds) / clipDuration); // line 60
return prompts.slice(0, maxScenes).map((scene, index) => ({
  ...scene,
  duration: clipDuration,          // line 64: every scene gets the SAME length
  ...
}));
```

There is no proportional distribution of the `60` seconds. The budget only
decides *how many* scenes exist; each existing scene always costs exactly
`clipDuration` seconds. Consequences:

- Raising `VIDEO_CLIP_DURATION` to get longer cinematic clips **reduces the number
  of animated scenes**: `60/8 = 7`, but `60/30 = 2`.
- Lowering it produces many short, choppy clips.
- The remainder (`60 - maxScenes * clipDuration`) is simply wasted; it is never
  redistributed.
- There are no per-scene minimums, maximums, or anti-starvation rules, so whatever
  ordering the prompt list has determines who wins.

This is the direct explanation of "spends its budget on the first two": at a
provider-max clip length such as `30s`, `floor(60/30) = 2`, so only the first two
scenes can ever be animated.

### 3.2 The tail is discarded by the slice, so late narration becomes static

`prompts.slice(0, maxScenes)` keeps the **first** `maxScenes` prompts and throws
away the rest. The prompt order is hook → sections → conclusion
(`media-generation-service.js:39-57`). Whenever `prompts.length > maxScenes`, the
*conclusion* (and with it the payoff of the video) is the first thing to lose its
motion. The end of the video — where retention is already weakest — is exactly the
part that gets a frozen image.

### 3.3 Leftover narration is back-filled by stretching a tiny image pool

After generated clips are produced, `generateHybridVideo`
(`utils/ai-video-generator.js:774-791`) does:

```js
const generatedDuration = segments.reduce((sum, item) => sum + item.duration, 0); // 778
const remaining = Math.max(0, this.parseDurationSeconds(totalDuration) - generatedDuration); // 779
if (remaining && validImages.length) {
  const perImage = Math.max(2, remaining / validImages.length);   // 781
  for (const imagePath of validImages) segments.push({ type: 'image', path: imagePath, duration: perImage }); // 782
}
```

`remaining` is the *entire* ungenerated narration time, and it is divided by the
number of still images. There is no cap on `perImage`. With a handful of images
and several minutes of narration, a single still can be scheduled for tens of
seconds. This is the "same background picture for 20 seconds" behavior.

The image pool is capped at five in `createVisualPromptsFromScript`
(`agents/production-management-agent.js:695`), and scene→image mapping wraps with
`visualAssets[index % Math.max(1, visualAssets.length)]`
(`media-generation-service.js:65`, and again in
`scene-repair-service.js:89`). So with six or more scenes, images repeat even
before the stretching begins.

### 3.4 The render timeline uses a planned duration, not the real narration

The assembler passes `estimatedDuration: productionData.estimatedDuration`
(`production-management-agent.js:601`), which is `script.duration` — a *plan*
derived from `section.duration` defaults of 60 seconds
(`script-writer-agent.js:115,761-770`). The real narration audio is generated
separately by TTS (`production-management-agent.js:433-470`) but its measured
length is never used to build the visual timeline.

Then `addAudioToVideo` loops the visual (`-stream_loop -1`, line `1329`) and cuts
with `-shortest` (lines `1370,1373`). So the final length equals the *audio*
length, but the *content* that survives is an arbitrary prefix of a timeline sized
for a different (usually much longer) planned duration. Which scenes make it into
the final cut is accidental rather than designed.

### 3.5 No per-shot failure isolation

`generateClips` loops scenes sequentially and does not wrap each `generateClip` in
a try/catch (`media-generation-service.js:87-106`). `generateClip` rethrows on any
provider error (`media-generation-service.js:179-185`). The throw unwinds to
`generateVideo`'s catch (`ai-video-generator.js:748-771`), which drops **all**
successfully generated clips and falls back to a full local slideshow.

So there are two bad regimes depending on provider behavior:

- If a provider call fails, the whole video silently becomes a slideshow.
- If provider calls succeed but the budget only affords a few scenes, the tail is
  static.

Neither regime degrades gracefully to "most scenes animated, the weak one is a
still."

### 3.6 Two divergent scene models

- `MediaGenerationService.buildScenePlan`: hook + `mainContent.sections` +
  conclusion, **fixed** `clipDuration`, no introduction, no CTA, positional
  images (`media-generation-service.js:38-68`).
- `SceneRepairService.scriptScenes`: hook + introduction + sections + conclusion +
  CTA, **word-weighted** durations (`scene-repair-service.js:19-65,97`).

The same production therefore has two different notions of what its scenes are and
how long each lasts. Captions are a *third* model
(`production-management-agent.js:530-576`, using fixed `5/15/60/30` seconds). None
of the three agree with the measured audio.

### 3.7 Provider capabilities are ignored when sizing shots

`normalizeRequest` clamps duration to `[minDuration, maxDuration]`
(`video-providers.js:73-87`), and capabilities differ by provider
(`seedance` 4–30s, `minimax_h3` 4–15s, `google_omni` 3–15s, `kling` 3–30s,
`wan` 2–30s). The scheduler picks one provider once
(`media-generation-service.js:72-78`) and then submits one clip per scene at the
same length. It never:

- splits a long scene into multiple shots across a provider's max length,
- carries a `lastFrame` into the next shot for continuity,
- re-routes a single shot to a different provider by duration,
- runs shots with bounded concurrency.

### 3.8 The visual mapping is positional, not semantic

`buildScenePlan` sets `firstFrame: visualAssets[index % len]`
(`media-generation-service.js:65`) and the manifest does
`visualAssets[position % len]` (`scene-repair-service.js:89`). Because durations
are also wrong, this is how you end up with a still that was generated from
section 2 sitting under narration from section 5. The story stops depicting the
words because the picture was never mapped to the sentence in the first place.

---

## 4. Why this hurts on YouTube

- **Retention.** Long frozen frames are the classic retention sink. The fork's own
  `SceneRetentionEngine` (`utils/scene-retention-engine.js`) maps YouTube's
  elapsed-time curve back onto scenes and labels "drop" scenes; a still held for
  20 seconds will show up there as a sharp drop, and the engine will (correctly)
  recommend fixing exactly the scenes the scheduler starved.
- **Coherence.** Viewers judge "does the video match the words." A mismatched
  still reads as a mistake even when narration and audio are fine.
- **Captions/timing drift.** Because captions use yet another timing model, burned
  captions can drift from the audio, compounding the mismatch.

---

## 5. What is already good and reusable

The fix should reuse these rather than replace them:

1. **Word-weighted scene durations.** `buildInitialSceneManifest`
   (`scene-repair-service.js:75-122`) already computes
   `(wordCount / totalWords) * totalDuration` per scene. That is the right idea;
   it just needs the *measured* audio as `totalDuration` and needs to be the
   single source of truth.
2. **Per-scene narration splitting.** `initializeAudioSegments`
   (`scene-repair-service.js:149-183`) already slices the full narration into
   per-scene MP3s. Those exact lengths can drive the planner.
3. **Scene-addressable rendering.** `renderMediaTimeline`
   (`ai-video-generator.js:793-809`) concatenates typed video/image segments with
   per-segment durations. A planner can feed it a correct shot list directly.
4. **The rebuild path.** `SceneRepairService.rebuild`
   (`scene-repair-service.js:530-610`) already renders a per-scene timeline and
   muxes a scene-aware narration mix. It is the template for the new initial
   render.
5. **Durable provider tasks.** `media_generation_tasks`
   (`database/db.js:372-390`) plus the reuse logic in `generateClip`
   (`media-generation-service.js:115-122`) mean shots can be cached/reused by
   `(job, scene, provider)`.
6. **Provider capability metadata and routing.** `video-providers.js:440-450`
   already models min/max durations; the planner can consume it.

---

## 6. Summary of defects, ranked by impact

| # | Defect | Impact |
| --- | --- | --- |
| 1 | Budget is `floor(budget / fixedClip)` scene cap, not a seconds allocator | Budget concentrated in first scenes; raising clip length collapses to 2 scenes |
| 2 | Leftover narration divided across a 5-image pool with no cap | 20s+ frozen backgrounds |
| 3 | `slice(0, maxScenes)` drops the tail prompts | Conclusion/CTA always become stills |
| 4 | Render timeline sized from planned `script.duration`, not measured audio; `-shortest` crops | Content that survives is accidental |
| 5 | No per-shot failure isolation | One failure → whole slideshow, or a static tail |
| 6 | Two (three) divergent scene/timing models | Captions, manifest, and render disagree |
| 7 | Positional scene→image mapping | Picture does not match the sentence |
| 8 | Provider durations not quantized; no shot splitting/continuity/concurrency | Long scenes handled badly; slow generation |

The fix plan in `fix-plan.md` addresses them in this order.
