# Feature guide

Detailed walkthroughs of each part of YouTube Automation Agent. For installation and configuration, start with the [README](../README.md).

- [Local storyboards](#local-storyboards)
- [Review a script before production](#review-a-script-before-production)
- [Review ZIP](#review-zip)
- [Finding and reviewing a video](#finding-and-reviewing-a-video)
- [Multi-Channel Command Center](#multi-channel-command-center)
- [Production readiness](#production-readiness)
- [Autonomous Channel Operator](#autonomous-channel-operator)
- [Resumable generation](#resumable-generation)
- [AI video generation](#ai-video-generation)
- [Scene Repair Studio and narration](#scene-repair-studio-and-narration)
- [Shorts Repurposing Studio](#shorts-repurposing-studio)
- [Evidence desk](#evidence-desk)
- [Discoverability preflight](#discoverability-preflight)
- [Learning loop](#learning-loop)
- [Controlled growth experiments](#controlled-growth-experiments)
- [Outcome & ROI Studio](#outcome--roi-studio)
- [Scene-aware retention](#scene-aware-retention)
- [Audience Engagement Studio](#audience-engagement-studio)
- [Outlier radar](#content-opportunity-radar-outlier-finder)
- [Localization and dubbing](#localization--dubbing-studio)
- [Captions, B-roll, motion and music](#kinetic-captions-stock-b-roll-motion--auto-ducked-music)
- [Recipes and URL import](#viral-channel-recipes--url--github-repo-ingest)
- [Feed simulator, receipts and export packs](#youtube-feed-simulator-run-receipts--export-packs)
- [MCP server and demo](#mcp-server--interactive-demo-sandbox)
- [Automation schedule](#automation-schedule)
- [Activation measurement and privacy](#activation-measurement-and-privacy)

## Local storyboards

Choose **Create video → Local storyboard** on the dashboard. You can also run `npm run sample` to render the bundled [bridge storyboard](../assets/demo/storyboard.txt). The MP4 is silent, with a landscape or vertical frame and crossfades. Storyboards bypass the production queue, database and publishing workflow.

Each blank line separates slides. Use up to ten slides and 3,000 characters in total. Put a heading of up to 80 characters on the first line of each slide. Following lines become a single paragraph of up to 200 characters.

For local files, run the CLI from the checkout.

```bash
node bin/cli.js storyboard shots.txt --image photo.jpg --audio voice.wav --vertical --output draft.mp4
```

All flags are optional. The default frame is 1280 × 720. `--vertical` switches to 720 × 1280. A custom text file uses an abstract background unless you supply a photo. An audio track sets the duration, with one second per slide as the minimum and 30 minutes as the maximum. Longer slides receive more time. The CLI prints the output path and refuses to replace an existing file.

## Review a script before production

Enable **Pause for script review before generating media** in **Create video → AI production**, or pass `--review-script` to `node bin/cli.js create`. Planning and writing can make text requests. The job then waits without holding a rendering slot. It survives a restart.

In **Overview → Review script**, check the title, hook and spoken sections. The word count estimates speaking time at 140 words per minute. **Approve script & render** saves the current edit and starts the thumbnail, SEO and media stages. Closing the dialog discards unsaved edits. To abandon the job, choose **Cancel** on Overview.

Reviewing the script leaves imported sources pending and preserves linked claims for the Evidence tab. The finished video requires a separate review even if automatic scheduling is enabled. A failed script request stops before media production. Fix the text provider and resume the job from the script stage.

## Review ZIP

Save metadata edits and rebuild any changed scenes, then choose **Review studio → Distribution → Download review ZIP**. Or run `node bin/cli.js export-pack <productionId> --zip review.zip` in the default workspace. A review copy can be shared before approval. Downloading it leaves publishing and the review status unchanged.

- `video.mp4` is required. Placeholder output is rejected.
- The selected thumbnail, `captions.srt` and rendered Shorts with their available captions travel alongside the video.
- `youtube.txt` contains the saved title, description and tags. `distribution.md` has platform copy. `manifest.json` lists the media, missing optional files and review status.
- `chapters.txt` appears when the scene timeline supports [YouTube’s chapter format](https://support.google.com/youtube/answer/9884579?hl=en). It starts at 00:00, requires at least three chapters and leaves at least ten seconds in each one. Check the times against playback before copying them into the description. Suggestions never overwrite saved copy.

The first cut estimates scene and subtitle boundaries from word counts across the measured narration. These are editing aids. Check speech timing, facts and rights before release.

## Finding and reviewing a video

**Overview** shows up to three videos awaiting a decision. Choose **Awaiting review** to see the review queue, including videos that need fixes. The queue and search cover the latest 50 productions in the selected channel. **Calendar & ideas** shows the next 30 days in the channel time zone. Select a highlighted date to filter releases.

Press **Ctrl K** or **⌘ K** to find a recent video, switch views or run a command. **N** opens video creation. On phones, open the menu to switch channels.

Open a video to enter **Review studio**. Check the preview, quality issues, metadata and approval controls under **Details**. The other tabs cover scenes, evidence, Shorts, packaging and distribution. Changing tabs keeps your edits in the open form. Save changes before closing the dialog. When the browser cannot play the MP4, use **Download MP4**.

## Multi-Channel Command Center

Open **Channels** to compare workspaces. Use the channel selector at the top of the sidebar to switch. Existing single-channel installations are automatically adopted in-place as the `default` workspace with all productions, checkpoints, schedules, and credentials intact.

Each additional channel workspace gets its own database (`data/workspaces/<id>/youtube_automation.db`), credentials and OAuth tokens (`config/workspaces/<id>/`), media directories, review settings and learning history. The strategy’s monthly budget is a planning target. Keep shared provider keys out of the process environment if you need different credentials per channel. Requests and background jobs use the selected workspace. The browser keeps the selection per tab and sends `x-workspace-id`. Unknown workspace IDs return `404`.

## Production readiness

Before activating autonomous production, open **Readiness** in the dashboard and choose **Run verified check**. The gate makes small live text and narration requests, verifies access to the connected YouTube channel, creates and decodes a temporary MP4 containing audio and video, and validates every queued upload's metadata. It never creates or uploads a YouTube video, and temporary probe assets are deleted after the run.

AI image generation can incur a larger provider charge, so its live probe is a separate opt-in checkbox. Without that checkbox, image configuration is reported as verified, skipped, or using the built-in gradient fallback without making a paid image request.

AI video verification has its own **Include paid video probe** checkbox. When enabled, the agent requests a short test clip, downloads and decodes the MP4, then removes the temporary asset. Check the [provider-specific limits](providers.md#before-requesting-a-paid-clip) first. The probe uses a single provider.

Results persist locally in SQLite with exact remediation steps. A recorded blocking failure stops autonomous generation and publishing until a later run passes; manual work remains available when readiness has never been checked or the last result is older than 24 hours.

## Autonomous Channel Operator

Open **AI operator** in the dashboard and describe the outcome you want for the channel. Set the objective, audience, content pillars, publishing cadence, success metric, and boundaries, then choose **Activate & run now**.

The operator refreshes YouTube trend and configured-competitor signals, checks recent channel topics, creates an evidence-labeled editorial plan, and sends each planned video through strategy, script, thumbnail, SEO, production, and workflow management. Active strategies also guide scheduled generation at the requested weekly cadence. Operator runs, decisions, progress, and failures persist in SQLite and remain visible in the dashboard.

By default, finished videos wait for factual review, media-rights confirmation, and approval. Once approved, the publishing agent schedules and uploads them. Turning on autonomy does not bypass those gates, and simulated videos still cannot publish.

## Resumable generation

Every generation stage writes a local SQLite checkpoint. If a provider times out or the application restarts, the dashboard shows the saved-stage count and the first incomplete stage. Choose **Resume** to continue from there, or select an earlier stage when you intentionally want to regenerate that stage and everything after it. Saved files are validated before reuse; missing artifacts are regenerated automatically.

Autonomous Operator runs preserve their research and editorial plan, so **Resume run** continues unfinished plan items instead of researching and generating completed videos again. Publishing remains fail-closed: if an upload may have reached YouTube but no video ID was returned, the agent requires channel reconciliation before another upload attempt.

## AI video generation

Sharp renders the slides locally and FFmpeg assembles the MP4. Slides can use generated images, stock photos or abstract backgrounds. The renderer needs no browser. Cloud image requests can still incur charges when keys are configured.

For generated clips, choose a provider in **Channel setup** and set the paid-seconds cap. Review the [provider guide](providers.md#video) before opting into a paid readiness probe.

Long-form productions use hybrid assembly: the agent generates bounded provider clips for the hook and important sections, fills the remaining timeline locally, mixes the existing narration, and keeps the generated caption file alongside the production. As soon as a provider returns its task ID, the agent persists it before polling, so interrupted jobs can resume that known task instead of submitting it again. If a provider fails, the production falls back to the local slideshow.

## Scene Repair Studio and narration

If voice synthesis fails without an image provider, the studio keeps a real local slide for each scene. Correcting the label or narration refreshes the text on generated slides. Regenerate missing voice tracks, then rebuild the video. Replacing an asset with your own image or video preserves that upload when the narration changes.

Every production keeps a durable scene manifest with its narration, visual prompt, timing, provider/task identity, asset origin, rights state, evidence links, and revision history. Open **Scenes** inside Review Studio to edit a scene, change its order, lock a scene that already works, upload a licensed replacement asset, or regenerate only that scene.

Paid video regeneration always shows the provider and generated seconds and requires a separate confirmation. Uploaded assets require an explicit rights confirmation. Narration edits invalidate that scene's audio and factual review; live narration must be regenerated and any new factual claim must be reviewed against verified evidence before approval.

Narration is fail-closed. The agent records the TTS provider, model, external task when available, generation time, cost evidence, and failure reason for every scene. If narration is missing, simulated, stale, or failed, the production cannot be approved, scheduled, or published. Use **Regenerate narration only** to repair the audio without spending video-generation credits or replacing a visual.

An intentionally silent production requires a separate operator confirmation and a stored reason of at least 10 characters. The override remains visible in Review Studio, can be reversed, and is included in the narration revision history. Silence is never inferred from a failed provider call.

When the timeline is ready, **Rebuild final video** creates a new MP4 and scene-aware captions while preserving the previous final video path in the production record. Approval stays blocked while any scene is missing, generating, stale, failed, or waiting for rebuild. Approved or scheduled productions are locked against scene repair.

## Shorts Repurposing Studio

Open **Shorts** inside Review Studio and choose **Create 3 Short drafts**. The agent selects self-contained windows from the durable scene timeline and preserves the exact source-scene IDs, start time, duration, rationale, title, description, tags, layout, and inherited review evidence for each candidate. Draft selection is local and does not call an AI provider.

Choose a blurred-canvas, center-crop, or stacked-focus layout, then render a real 9:16 MP4 with mobile-safe burned captions and a separate SRT file. The source video and narration are reused, so the default workflow does not spend new image, video, or TTS credits. Changing the layout invalidates the prior render and requires a fresh local render.

Every Short has its own approval and schedule. Scheduling remains blocked until the source production is approved, provenance is resolved, uploaded media rights are confirmed, every source scene is current, and the operator explicitly confirms the Short's privacy and publish time. Published Shorts retain their parent-production identity while their analytics use a separate Shorts baseline.

## Evidence desk

Open **Evidence** inside Review Studio to check the sources for a production. Autonomous research carries exact YouTube source metadata into the production, while AI-generated scripts list the factual claims that need review. Add any official articles, datasets, asset licenses, or other evidence the script needs, verify each source, and connect it to the claims it supports.

A claim can be approved only when it links to a verified source. Unsupported claims remain blocking, and an intentional waiver requires a reviewer note. Productions with no externally verifiable factual claims are marked as not requiring provenance review. The separate factual-review and media-rights attestations remain required before scheduling.

Use the altered or synthetic media control only when the video contains realistic content that requires YouTube disclosure. The selected value is preserved in the publishing queue and included in the YouTube upload request.

## Discoverability preflight

Find the optional **DarkzSEO Discoverability Preflight** under **Packaging** in Review Studio after metadata and provenance are assembled. The bundled content auditor reviews a canonical content package (not the private dashboard) with versioned GEO, AIO, AEO, and web-search checks, and stores the engine version, schema version, severity summary, stable rule IDs, and individual findings in SQLite.

Findings are advisory. Keep a useful recommendation as actionable, or dismiss a false positive with a reviewer reason that carries forward to matching findings on later audits. The bundled audit requires no Python package and never silently changes scripts or metadata. Python is only needed to test an external DarkzSEO checkout, described next.

To test a separate DarkzSEO 1.4+ checkout (requires Python 3.9+) instead of the bundled auditor:

```bash
DARKZSEO_PATH=../darkzseo/darkzseo.py npm start
```

The optional external adapter uses a shell-free Python child process, sends content JSON over stdin, and reads JSON-only stdout. If that runtime is missing or broken, the agent falls back to the bundled audit. The public PyPI `darkzseo` 1.3.3 package has a different site-audit CLI and is not used.

## Learning loop

After publication, the agent captures comparable 24-hour and 7-day performance snapshots. It evaluates CTR, retention, engagement, watch time, format, length, hook style, and title style against the channel's own history, not a universal view-count target.

Open **Analytics → What the agent learned** to review the evidence and confidence behind each recommendation. Pending or rejected recommendations never influence generation. Once you approve one, the next Autonomous Channel Operator run includes it as an explicit planning constraint. Simulated analytics fallbacks are stored as unverified and are never eligible for baselines or recommendations.

When an approved learning calls for better packaging, the agent prepares a control plus title and thumbnail variants for new videos. Review Studio shows those options before approval; the selected combination is the only one handed to the publishing queue. The agent does not silently swap live YouTube metadata.

## Controlled growth experiments

Open **Analytics → Controlled Growth Experiments** after a video with approved-learning packaging variants is published. Create a draft plan with a 24–168 hour window per arm and a minimum-impressions threshold, review the exact title and thumbnail combinations, then separately approve and start the live test.

The agent records a cumulative analytics sample before and after each arm and evaluates only the interval delta. Every arm must reach the configured impression and click floor. The leading CTR must clear a 95% evidence threshold without a material retention regression or traffic-source shift; otherwise the result is explicitly **inconclusive**. Simulated analytics never advance an experiment.

Arm rotations are limited to the plan you approved. After the final arm, the agent restores the control title and thumbnail before presenting the result. Applying the winner is a separate confirmation; only then does the validated packaging pattern become an approved learning for future Autonomous Operator runs. Experiment state and evidence are stored in SQLite so restarts do not erase progress.

## Outcome & ROI Studio

The Autonomous Operator strategy can define a measurable primary outcome (views, watch hours, net subscribers, engagement rate, or estimated revenue) plus a numeric target, evidence window, monthly production budget, and currency. The free-text outcome context remains available for goals that need human nuance.

At each real analytics window, the agent stores subscriber gains and losses, watch hours, monetization evidence when the channel exposes it, and known production costs from durable scene records. **Analytics → Outcome & ROI Studio** shows target progress, evidence coverage, net subscribers, estimated revenue, known cost, ROI, and comparisons by content pillar, format, and production provider.

Missing evidence is explicit. A channel without monetization access shows revenue as unavailable rather than zero, and ROI stays unavailable until both revenue and complete cost evidence exist. When at least two comparable videos exist in each group, the learning engine can propose reallocating future content toward the pillar or format that best advances the configured outcome. That proposal remains pending until you approve it; the agent never changes the strategy or budget silently.

## Scene-aware retention

At each real analytics window, the agent also requests YouTube's audience-retention curve and maps its 100 elapsed-time points onto the stored scene durations. Open **Analytics → Scene-aware retention** to see the curve divided by scene, compare absolute and relative retention, and inspect drop-off, rewatch, strong-hold, or steady signals for each beat.

Retention snapshots are stored separately for long-form videos and Shorts. Missing, sparse, or simulated curves never enter this evidence layer. A scene finding creates a pending learning recommendation; it cannot guide future scripts, pacing, or scene structure until the operator approves it, and the agent never rewrites a published video. Use **Refresh curve** for a read-only update from YouTube Analytics, or `GET /api/retention/:videoId` to inspect stored evidence.

## Audience Engagement Studio

Open **Engagement** in the dashboard. The agent syncs comments for recently published videos every four hours (more often for fresh videos) and classifies them into themes, sentiment, and questions. Likely spam, scams, and toxic comments are quarantined into a separate needs-attention list. The agent never deletes or hides a comment; acting on flagged comments stays in YouTube Studio.

Choose **Draft replies** to generate suggested answers in your channel's voice. Nothing posts automatically: every reply waits in the queue where you can edit, discard, or approve it, and approval requires an explicit confirmation. Posting requires re-authorizing YouTube once to grant the comment permission (`youtube.force-ssl`); until then the studio works in read-and-draft mode. A daily posting cap (default 50, `ENGAGEMENT_DAILY_REPLY_CAP`) keeps approval sessions bounded.

When three or more commenters ask for the same thing, the analysis mines an **audience-requested idea** with comment permalinks as evidence. Like every other learning, it stays pending until you approve it; only then can the Autonomous Channel Operator plan a video that answers it. If no AI text provider is configured, comment sync still works, but the studio records only mechanical facts and never invents themes, drafts, or ideas.

## Content Opportunity Radar (Outlier Finder)

Open **Outlier radar** (or call `POST /api/opportunities/scan`). The radar fetches up to 15 recent uploads per configured competitor, requires at least three videos with positive views and flags those at 2.5× the channel median or higher. A keyword search samples up to ten popular videos from the last 90 days. Views on these videos are an indirect signal of interest. The scan also considers requests from comments and checks for topics your channel has covered.

Every opportunity shows transparent component scores (`Demand`, `Channel Fit`, `Freshness`, `Competition Gap`, and `Confidence`) alongside any unavailable signals—missing data is explicitly listed rather than invented, and simulated evidence is never persisted. Approving an opportunity requires explicit operator confirmation (`confirmed: true`), promotes it to the idea backlog with source provenance intact, and unlocks it for Autonomous Channel Operator planning.

## Localization & Dubbing Studio

In **Review studio → Distribution**, choose **Translate & dub**. Available languages are Spanish, Hindi, Portuguese, French, German, Arabic, Japanese, Korean, Indonesian and Italian. Each edition leaves the original production intact.

Each language package preserves proper nouns, factual claims, scene timing, synthetic-media disclosures, and intentional-silence decisions. It writes localized `.srt` and `.ass` captions, reuses your TTS provider to generate dubbed narration, and muxes a standalone dubbed MP4 reusing the original visuals with zero extra video-generation spend. Every language requires separate human approval before publishing localized titles, descriptions, and captions through supported YouTube APIs, and generates an explicit YouTube Studio checklist for multi-audio track upload.

## Kinetic Captions, Stock B-Roll, Motion & Auto-Ducked Music

- **Captions.** Long-form videos use a separate SRT. Shorts inherit the production’s caption style, with `kinetic-pop`, `karaoke-bold`, `clean-bottom` and `classic-srt` available. Choose **No captions** (`none`) to skip subtitle files and burn-in on the source video and new Shorts. The choice survives a scene rebuild. Localization creates its own translated captions.
- **Ken Burns motion & transitions:** Local slideshow assembly applies smooth FFmpeg `zoompan` Ken Burns motion and varied `xfade` transitions (`VIDEO_MOTION_EFFECT=kenburns`, or `static` for fixed crossfades).
- **Stock B-roll.** Set `PEXELS_API_KEY` or `PIXABAY_API_KEY` to fetch and cache clips and photos. Check source licenses and add supporting records to **Evidence** before confirming rights.
- **Auto-ducked music bed & `-14 LUFS` broadcast mastering:** Set `BGM_TRACK_PATH` (or configure it in **Channel setup**) to loop royalty-free background music mixed under narration with FFmpeg `sidechaincompress` ducking, mastered to `-14 LUFS` (`loudnorm=I=-14:TP=-1.5:LRA=11`) across long-form videos, Shorts, and dubbed MP4s.
- **Spoken-only pronunciation lexicon & ordered TTS fallback:** Define `term = spoken pronunciation` rules in **Channel setup** so TTS pronounces technical/brand terms accurately while visible `.ass`/`.srt` captions and translated proper nouns stay untouched. If a primary TTS provider fails, synthesis falls back automatically across remaining configured real TTS providers.

## Viral Channel Recipes & URL / GitHub Repo Ingest

- **Channel recipes.** Choose `faceless-history`, `ai-tech-digest`, `storytime-shorts`, `github-repo-explainer` or `quiz-did-you-know`. Review the suggested topic, format, length, captions and motion before starting. Run `node bin/cli.js recipes` to list the presets.
- **URL import.** In **Create video**, paste a public GitHub repository, release note, article or blog post into **Source URL** and select **Import**. Check the suggested topic before generating. The imported summary and key points inform the script. Check the pending source and any linked claims in **Evidence**. After generation, use **Shorts** to propose vertical clips.

## YouTube Feed Simulator, Run Receipts & Export Packs

- **Packaging.** Preview a title and thumbnail in the YouTube Feed Simulator. Switch between desktop and mobile, light and dark, and check the 60-character mobile title preview. When live peers are unavailable the simulator uses labeled layout examples.
- **Distribution → Generate receipt card** creates a 1200 × 630 SVG with runtime, Shorts count, known costs, models and claim counts. Copy the X or Markdown summary or open `/api/content/:productionId/receipt.svg`.
- **Distribution → Build & save export pack** writes a Markdown guide and JSON manifest to `data/exports/<productionId>/` in the default workspace. It includes copy for YouTube Shorts, TikTok, Instagram Reels, X and LinkedIn, plus paths to existing assets. The media files stay in place.

## MCP Server & Interactive Demo Sandbox

- **MCP server.** Run `npm run mcp` or use the [client configuration](../README.md#mcp-server). The server works with the default workspace. It can list recipes, read a URL, create an idea, prepare a brief, check opportunities and retention, propose Shorts, and build export packs and receipts. Use `get_pipeline_status` and `get_content_calendar` for summaries. Use the dashboard for full details, generation and publishing.
- **Interactive demo.** Run `npm run demo` for an isolated dashboard with temporary SQLite data, [AI-generated artwork](../assets/demo/artwork/README.md) and publishing disabled.

## Automation schedule

The scheduler starts with `npm start` and uses the server's local time.

| When | Job |
| --- | --- |
| Daily at 06:00 | Generate content. With an active channel strategy, this follows its cadence and launches an autonomous research-and-production run when the content buffer needs work; otherwise the original topic-selection flow runs. |
| Every 15 minutes | Process the publishing queue |
| Daily at 09:00 | Collect analytics and backfill each real publication's 24-hour and 7-day evidence windows |
| Daily at 22:00 | Run optimizations |
| Every 4 hours | Sync audience comments (on the hour) and refresh growth experiments (at half past) |
| Sundays at 08:00 | Weekly strategy review |
| Saturdays at 03:00 | Database maintenance |

Recommendations require at least two real measurements, and format or style comparisons require at least two videos in each compared group.

## Activation measurement and privacy

The dashboard calculates setup, first-real-MP4, approval, publication, and repeat-generation milestones locally from SQLite and files on disk. A video counts only when a non-simulated `.mp4` with an MP4 container signature still exists.

Anonymous milestone reporting is disabled by default and has no built-in collector. It activates only when you explicitly set both `ANONYMOUS_TELEMETRY_ENABLED` and `ANONYMOUS_TELEMETRY_ENDPOINT`. The allowlisted payload contains the milestone name and time, YouTube Automation Agent version, OS family, Node major version, and a random installation ID. It never includes credentials, channel data, prompts, topics, titles, filenames, or video contents.
