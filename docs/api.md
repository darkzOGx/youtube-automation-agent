# HTTP API

The dashboard server exposes an HTTP API on the same port, `http://localhost:3456` by default. It listens on `127.0.0.1` unless you set `HOST`. Non-loopback mutating requests require `API_KEY` in `.env` (sent in the `x-api-key` header). Scope any route to a specific channel workspace by sending `x-workspace-id: <workspaceId>` (or `?workspace=<workspaceId>` on media/SSE GET routes); unknown workspace IDs fail closed with `404`.

## Render a local storyboard

`POST /api/storyboard` returns a silent MP4 as an attachment. This also works in demo and setup modes. Send JSON with `text`, optional `format` (`landscape` or `vertical`) and optional `backdrop` (`abstract`, `bridge`, `concorde`, `ocean` or `subway`). The server accepts one storyboard render at a time and returns `429` while busy. Only the [CLI](features.md#local-storyboards) accepts local image and audio paths.

```bash
curl --fail-with-body http://localhost:3456/api/storyboard \
  -H "Content-Type: application/json" \
  -H "x-api-key: $API_KEY" \
  -d '{"text":"Start wide\nShow the skyline.\n\nMove closer\nFollow the cable.","format":"vertical","backdrop":"bridge"}' \
  --output storyboard.mp4
```

## Review before rendering

1. Send `POST /generate` with `{"topic":"How to film a bridge","reviewScript":true,"captionStyle":"none"}`. The response is `202` with the job in `result`. Omit `captionStyle` to use the current default.
2. Read `GET /api/jobs/:jobId` until `status` is `awaiting_script` or the job fails. Use `details.reviewId` and the `artifact` from the `script` entry in `checkpoints`. Each script has its own section count.
3. Send the revised copy to `POST /api/jobs/:jobId/approve-script`. Use the example below for a one-section script. Include one section for each original section in order. Use empty strings for optional spoken parts you want to remove.

```json
{
  "reviewId": "replace-with-details.reviewId",
  "title": "How to film a bridge",
  "hook": "Can you tell the story in three shots?",
  "introduction": "",
  "sections": [
    { "title": "The wide shot", "content": "Frame the bridge between the hills." }
  ],
  "conclusion": "Play the three shots together.",
  "cta": ""
}
```

Approval returns `202` and resumes the same job. Incomplete input returns `400`. Stale approvals and attempts to resume a waiting script via `/resume` return `409`. Use `POST /api/jobs/:jobId/cancel` to abandon it. Approval can incur media costs. Sources and claims are preserved, and approval for publication is separate.

For imported material, pass `strategyContext` with `sourceUrl`, `sourceTitle`, `sourceSummary` and `sourceKeyPoints` (up to ten strings of 300 characters each). The job treats these as unverified background. Use `POST /api/ingest-url` to extract a public URL first.

## Download the review files

Use the finished job’s `production_id`. A real MP4 is required. A missing or simulated video, or a cut awaiting a rebuild, returns `409`. The [archive](features.md#review-zip) uses relative filenames and streams to the client.

```bash
curl --fail -X POST "http://localhost:3456/api/content/$PRODUCTION_ID/review.zip" \
  -H "x-api-key: $API_KEY" --output review.zip
```

## Common requests

```bash
# health check
curl http://localhost:3456/health

# queue a video-generation job
curl -X POST http://localhost:3456/generate \
  -H "Content-Type: application/json" \
  -H "x-api-key: $API_KEY" \
  -d '{"topic": "Top 10 Life Hacks", "style": "list"}'

# inspect the returned background job
curl http://localhost:3456/api/jobs/:jobId

# resume a failed/interrupted job from its first incomplete checkpoint
curl -X POST http://localhost:3456/api/jobs/:jobId/resume \
  -H "Content-Type: application/json" \
  -H "x-api-key: $API_KEY" \
  -d '{}'

# intentionally regenerate a selected stage and everything after it
curl -X POST http://localhost:3456/api/jobs/:jobId/resume \
  -H "Content-Type: application/json" \
  -H "x-api-key: $API_KEY" \
  -d '{"stage":"thumbnail"}'

# inspect the latest production-readiness evidence
curl http://localhost:3456/api/readiness

# run live checks, including potentially billable text and voice requests
curl -X POST http://localhost:3456/api/readiness/run \
  -H "Content-Type: application/json" \
  -H "x-api-key: $API_KEY" \
  -d '{"includePaidMedia":false}'

# save a channel strategy
curl -X PUT http://localhost:3456/api/operator/strategy \
  -H "Content-Type: application/json" \
  -H "x-api-key: $API_KEY" \
  -d '{"objective":"Own practical AI automation for small teams","audience":"Small business operators","contentPillars":["AI workflows","Automation playbooks"],"cadencePerWeek":2,"videosPerRun":2,"defaultFormat":"tutorial","defaultLength":"medium","primaryKpi":"subscribers","targetValue":100,"targetWindowDays":28,"monthlyBudget":250,"outcomeCurrency":"USD","status":"draft"}'

# activate the saved strategy and start a background operator run
curl -X POST http://localhost:3456/api/operator/start \
  -H "Content-Type: application/json" \
  -H "x-api-key: $API_KEY" \
  -d '{}'

# resume an interrupted operator run from its saved plan
curl -X POST http://localhost:3456/api/operator/runs/:runId/resume \
  -H "x-api-key: $API_KEY"

# view schedule
curl http://localhost:3456/schedule

# get analytics
curl http://localhost:3456/analytics

# get the goal-aligned Outcome & ROI Studio summary
curl http://localhost:3456/api/outcomes

# approve an evidence-backed learning for future autonomous plans
curl -X POST http://localhost:3456/api/learning/recommendations/:recommendationId/approve \
  -H "x-api-key: $API_KEY"

# inspect controlled experiments and eligible published videos
curl http://localhost:3456/api/experiments

# create and approve a packaging test plan (start/adopt are separate confirmed actions)
curl -X POST http://localhost:3456/api/experiments \
  -H "Content-Type: application/json" -H "x-api-key: $API_KEY" \
  -d '{"productionId":"production-id","armDurationHours":48,"minImpressions":1000}'
curl -X POST http://localhost:3456/api/experiments/:experimentId/approve \
  -H "Content-Type: application/json" -H "x-api-key: $API_KEY" \
  -d '{"confirmed":true}'

# inspect, edit, and approve content before scheduling
curl http://localhost:3456/api/content/:contentId
curl -X POST http://localhost:3456/api/content/:contentId/approve \
  -H "Content-Type: application/json" \
  -H "x-api-key: $API_KEY" \
  -d '{"privacyStatus":"private","factChecked":true,"rightsConfirmed":true}'
```

## Route reference

### Status and dashboard

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/health` | Health check and active workspace count |
| GET | `/api/events` | Server-Sent Events stream (`job_updated`, `notification`, `refresh`, `portfolio_updated`) |
| GET | `/api/dashboard` | Data behind the dashboard (scoped to `x-workspace-id` or active workspace) |
| GET, POST | `/api/workspaces` | List channel workspaces, or create a new isolated workspace |
| GET | `/api/workspaces/portfolio` | Cross-channel portfolio health, gates, budgets, and comparison metrics |
| POST | `/api/workspaces/:workspaceId/select` | Set the default active workspace |
| PATCH | `/api/workspaces/:workspaceId` | Rename a workspace or toggle strict credential isolation |
| PUT | `/api/workspaces/:workspaceId/credentials` | Save dedicated credentials for a workspace (returns redacted status only) |
| POST | `/api/workspaces/:workspaceId/automation/:action` | `pause` or `resume` scheduled automation for one workspace |
| POST | `/api/workspaces/:workspaceId/archive` | Safely archive a non-default workspace while preserving its DB on disk |
| GET | `/schedule` | Publishing schedule |
| GET | `/analytics` | Analytics summary |
| GET | `/api/analytics/channel` | Whole-channel YouTube snapshot |
| GET | `/api/readiness` | Latest production-readiness result |
| POST | `/api/readiness/run` | Run the readiness check |
| PUT | `/api/settings` | Update settings |
| PUT | `/api/profile` | Update the channel profile |
| POST | `/api/automation/:action` | `pause` or `resume` scheduled automation |
| POST | `/api/notifications/:notificationId/read` | Mark a notification as read |

### Generation jobs and ideas

| Method | Route | Purpose |
| --- | --- | --- |
| POST | `/api/storyboard` | [Render plain text to MP4](#render-a-local-storyboard) |
| POST | `/generate` | Queue a video-generation job |
| GET | `/api/jobs/:jobId` | Job status and progress |
| POST | `/api/jobs/:jobId/approve-script` | [Approve an edited script](#review-before-rendering) and begin production |
| POST | `/api/jobs/:jobId/resume` | Resume from the first incomplete stage, or from `stage` |
| POST | `/api/jobs/:jobId/cancel` | Cancel a job |
| POST | `/api/ideas` | Add a content idea |
| PATCH | `/api/ideas/:ideaId` | Edit an idea |
| POST | `/api/ideas/:ideaId/generate` | Generate a video from an idea |

### Content review and publishing

| Method | Route | Purpose |
| --- | --- | --- |
| GET, PATCH | `/api/content/:productionId` | Read or edit a production |
| POST | `/api/content/:productionId/review.zip` | [Stream a portable review copy](#download-the-review-files) |
| POST | `/api/content/:productionId/approve` | Approve for scheduling |
| POST | `/api/content/:productionId/reject` | Reject a production |
| POST | `/api/content/:productionId/retry` | Start a new generation job for this production |
| POST | `/api/content/:productionId/publish-now` | Publish immediately |
| PATCH, DELETE | `/api/content/:productionId/schedule` | Reschedule, or remove the schedule without deleting content |
| POST | `/publish/:contentId` | Publish a production or a Short |
| PUT | `/api/content/:productionId/provenance` | Update the evidence desk |
| POST | `/api/content/:productionId/discoverability/run` | Run the discoverability preflight |
| PATCH | `/api/discoverability/findings/:findingId` | Keep or dismiss a finding |
| GET | `/api/content/:productionId/asset/:kind` | Download `video`, `thumbnail`, `captions`, or `script` |

### Scenes and narration

| Method | Route | Purpose |
| --- | --- | --- |
| PATCH | `/api/content/:productionId/scenes/:sceneId` | Edit a scene |
| GET | `/api/content/:productionId/scenes/:sceneId/asset` | Scene asset |
| GET | `/api/content/:productionId/scenes/:sceneId/estimate` | Estimate for regenerating a scene |
| POST | `/api/content/:productionId/scenes/:sceneId/regenerate` | Regenerate one scene |
| POST | `/api/content/:productionId/scenes/:sceneId/narration` | Regenerate one scene's narration |
| POST | `/api/content/:productionId/scenes/reorder` | Reorder scenes |
| POST | `/api/content/:productionId/scenes/rebuild` | Rebuild the final video |
| POST | `/api/content/:productionId/narration/silence` | Set or clear an intentional-silence override |

### Shorts

| Method | Route | Purpose |
| --- | --- | --- |
| POST | `/api/content/:productionId/shorts/propose` | Create Short drafts |
| PATCH | `/api/content/:productionId/shorts/:clipId` | Edit a Short draft |
| POST | `/api/content/:productionId/shorts/:clipId/render` | Render a Short |
| POST | `/api/content/:productionId/shorts/:clipId/approve` | Approve and schedule a Short |
| GET | `/api/content/:productionId/shorts/:clipId/asset/:kind` | Download a Short's `video` or `captions` |

### Operator, learning, and experiments

| Method | Route | Purpose |
| --- | --- | --- |
| PUT | `/api/operator/strategy` | Save the channel strategy |
| POST | `/api/operator/start` | Activate the strategy and start a run |
| POST | `/api/operator/pause` | Pause the operator |
| POST | `/api/operator/runs/:runId/resume` | Resume a run from its saved plan |
| POST | `/api/operator/runs/:runId/cancel` | Cancel a run |
| POST | `/api/learning/recommendations/:recommendationId/:action` | `approve` or `reject` a recommendation |
| GET, POST | `/api/experiments` | List experiments, or create a test plan |
| POST | `/api/experiments/:experimentId/:action` | `approve`, `start`, `refresh`, `adopt`, or `cancel` |
| GET | `/api/outcomes` | Outcome & ROI summary |
| GET | `/api/retention/:videoId` | Stored scene-aware retention |
| POST | `/api/retention/:videoId/refresh` | Refresh the retention curve from YouTube |

### Engagement

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/api/engagement/:videoId` | Comment insights for a video |
| POST | `/api/engagement/:videoId/sync` | Sync comments now |
| POST | `/api/engagement/:videoId/draft-replies` | Draft suggested replies |
| PATCH | `/api/engagement/replies/:draftId` | Edit a draft reply |
| POST | `/api/engagement/replies/:draftId/approve` | Approve and post a reply |

### Recipes, URL ingest, Outlier Radar, Export Packs, Receipts & Localization

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/api/recipes` | List built-in viral channel recipes, caption styles, and supported dubbing languages |
| POST | `/api/ingest-url` | Ingest a public GitHub repo, article URL, or pasted text into a structured brief |
| GET | `/api/opportunities` | List Content Opportunity Radar items (competitor outliers & audience demand) |
| POST | `/api/opportunities/scan` | Run a quota-budgeted outlier, audience-demand, and search scan |
| POST | `/api/opportunities/:id/approve` | Approve an opportunity (`confirmed: true`) to promote into backlog & Operator planning |
| POST | `/api/opportunities/:id/dismiss` | Dismiss an opportunity |
| GET | `/api/content/:productionId/feed-preview` | YouTube Home/Mobile Feed Simulator comparison payload |
| GET | `/api/content/:productionId/receipt` | Truthful Run Receipt JSON (`svg`, `xPost`, `markdown`, stats) |
| GET | `/api/content/:productionId/receipt.svg` | Downloadable 1200×630 SVG Run Receipt card |
| GET, POST | `/api/content/:productionId/export-pack` | Preview or write multi-platform TikTok/Reels/Shorts/X/LinkedIn export pack |
| GET, POST | `/api/content/:productionId/localizations` | List or create a translated + dubbed language package |
| PATCH | `/api/content/:productionId/localizations/:locId` | Edit localized title, description, tags, or scene script |
| POST | `/api/content/:productionId/localizations/:locId/approve` | Separately approve a language package (`confirmed: true`) |
| POST | `/api/content/:productionId/localizations/:locId/publish` | Publish approved localized metadata & `.srt` captions via YouTube API |
