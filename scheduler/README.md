# Scheduler Fork Workspace

This directory is the working area for a fork of the YouTube Automation Agent
focused on one problem: **the AI-video budget is scheduled badly, so the visual
story stops matching the narration.**

It is documentation only. Nothing here changes runtime behavior. It exists so the
scheduling rewrite has a shared, precise specification before code is touched.

## The problem in one paragraph

A production is given a hard budget of AI-generated video, measured in seconds
(`VIDEO_MAX_GENERATED_SECONDS`, default `60`). The generator is allowed to spend
that budget across the scenes of the script. Today it does not allocate the
budget at all: it gives **every** scene the **same fixed clip length**
(`VIDEO_CLIP_DURATION`, default `8s`), caps the number of scenes at
`floor(budget / clipLength)`, and then stretches a tiny pool of still images
across all the narration time that no generated clip covers. The result you see:
the first one or two scenes get real motion, later scenes freeze on a shared
background for tens of seconds, and the picture no longer follows the words.

## Root cause in one sentence

The budget is treated as a **scene-count cap** (`budget / fixedClipLength`)
instead of a **seconds allocator** across scenes, and the render timeline is built
against a *planned* duration rather than the *measured* narration audio.

## What is in this directory

| File | Purpose |
| --- | --- |
| `README.md` | This overview and index. |
| `analysis.md` | Thorough source inspection: data flow, every defect, why it produces the symptoms you described, and what is already reusable. |
| `fix-plan.md` | The redesign: the scheduling model, allocation algorithm, per-scene shots, failure isolation, config, data model, tests, rollout. |
| `implementation-blueprint.md` | Design scaffold: proposed module/function signatures, JSON schemas, SQL changes, pseudocode, and acceptance tests. |

Read them in that order.

## TL;DR of the fix

1. **One source of truth for time.** Generate the narration first, measure its
   real duration, and split it into per-scene durations by word count (the scene
   manifest already does this). Feed those durations to the planner, the caption
   builder, and the renderer.
2. **Allocate the budget, do not cap scene count.** Distribute the `60s` (or any
   budget) across scenes with a proportional water-filling algorithm that has
   per-scene minimums, provider-aware maximums, and an anti-starvation cap, so no
   early scene can eat the whole budget.
3. **Plan shots, not scenes.** For every scene, emit an ordered list of shots:
   generated video where the budget allows, and short stills (each capped at
   `VIDEO_MAX_STILL_SECONDS`, default `6s`) for the rest. A long scene gets
   *several* stills or a video clip, never one frozen frame held for 20 seconds.
4. **Isolate failures per shot.** A provider failure on one shot degrades that
   shot to a still; it must never abort the whole video or silently drop the tail.
5. **Assert the invariants.** `sum(scene durations) == narration duration`,
   `sum(generated seconds) <= budget`, `every still shot <= maxStillSeconds`,
   `every scene has at least one visual`.

## The relevant files today

| File | Role |
| --- | --- |
| `utils/media-generation-service.js` | Chooses provider, builds the scene plan, drives clip generation. **The main defect lives in `buildScenePlan` and `generateClips`.** |
| `utils/video-providers.js` | Provider adapters and capabilities (`minDuration`, `maxDuration`), registry/routing. |
| `utils/ai-video-generator.js` | `generateVideo` orchestration, `generateHybridVideo` still-padding, `renderMediaTimeline`, TTS/image generation, final mux. |
| `agents/production-management-agent.js` | Runs the production: visual assets, narration, captions, assembly, then the scene manifest. |
| `agents/script-writer-agent.js` | Produces `script` with sections that default to `duration: 60`. |
| `utils/scene-repair-service.js` | Already splits narration per scene and uses word-weighted durations. Reusable model. |
| `utils/scene-retention-engine.js` | Maps YouTube retention back to scenes. This is the metric that will show whether the fix worked. |
| `database/db.js` | `media_generation_tasks` and `production_scenes` tables. |
| `test.js` (`testVideoProviderLayer`, `testSceneRepairStudio`) | Existing tests to extend. |
| `.env.example` | `VIDEO_*` knobs. |

## Key configuration today

| Setting | Default | Where | Why it matters |
| --- | --- | --- | --- |
| `VIDEO_MAX_GENERATED_SECONDS` | `60` | `media-generation-service.js:29` | The "AI video budget" in seconds. |
| `VIDEO_CLIP_DURATION` | `8` | `media-generation-service.js:28` | Fixed per-scene clip length. **Raising it silently reduces the number of AI scenes.** |
| `VIDEO_GENERATION_MODE` | `hybrid` | `media-generation-service.js:27` | Selects generated clips vs local slideshow. |
| `VIDEO_PROVIDER` / `VIDEO_PROVIDER_ORDER` | `slideshow` / `seedance,minimax_h3,google_omni,kling,wan,slideshow` | `media-generation-service.js:21-23` | Provider choice and routing. |

## One-line diagnostic table

Number of AI-rendered scenes at a `60s` budget, per clip length:

| `VIDEO_CLIP_DURATION` | `floor(60 / clip)` | Observed result |
| --- | --- | --- |
| `8s` (default) | `7` | First ~7 prompts get motion; everything else is stills. |
| `15s` | `4` | |
| `20s` | `3` | |
| `30s` | `2` | **Exactly your "spends the budget on the first two".** |

If you raised `VIDEO_CLIP_DURATION` toward the provider maximums to get longer,
more cinematic shots, the scheduler quietly shrank the number of scenes it would
ever animate to two.
