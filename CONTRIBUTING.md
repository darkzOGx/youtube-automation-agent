https://www.youtube.com/@FilmsHunting # Contributing

Thanks for contributing! This project moves fast and PRs are reviewed regularly — a few ground rules keep that possible.

## Ground rules

1. **One concern per PR.** A focused 50-line PR merges in days; a 6,000-line PR mixing features can't be responsibly reviewed. If your change has independent parts, stack them as separate PRs.
2. **Don't regenerate `package-lock.json`** unless your PR is specifically about dependencies. Lockfile churn hides real changes and is a supply-chain review burden.
3. **Lint and tests must pass** — CI checks Node 22 and 24, the dashboard and a sample render in the production Docker image. Add a regression test in `test.js` or `tests/` with each bug fix.
4. **Rebase on `master`** before opening or updating a PR.
5. **Describe how you tested it.** "Ran `npm start`, generated a video with Gemini-only credentials, verified a real .mp4 appeared in `data/videos/`" beats any amount of code description.

## Getting started

Use Node.js 22.13+ and npm. Run the checks in a development checkout without personal keys or channel data. The application can render a video without a browser. Playwright is only for the dashboard tests and screenshots.

```bash
git clone <your-fork>
cd youtube-automation-agent
npm ci
npm run sample
npm test           # full system test suite, no credentials needed
npm run lint
npx playwright install chromium
npm run test:dashboard
```

You don't need API keys to work on most of the codebase — the test suite and the simulation fallbacks run without them. For end-to-end runs, `npm run setup` walks you through credentials (any one AI provider is enough).

## Project structure

```
youtube-automation-agent/
├── agents/          # one file per pipeline agent (strategy, script, thumbnail, SEO, production, publishing, analytics)
├── dashboard/       # web dashboard served by index.js
├── database/        # SQLite schema and access layer
├── schedules/       # cron-based automation
├── scripts/         # maintenance scripts (growth snapshot, README screenshots)
├── utils/           # AI text, media, and video providers; operator, readiness, engagement, and other services
├── config/          # credential files (examples are committed)
├── data/            # generated content and the local database
├── docs/            # feature guide, API reference, providers, troubleshooting, design notes
├── examples/        # verified real output from the community
├── index.js         # Express server and agent startup
├── walkthrough.js   # guided setup (npm run walkthrough)
├── setup.js         # classic setup (npm run setup)
└── test.js          # system test suite (npm test)
```

## Extending

### Add a text provider

Any provider with an OpenAI-compatible chat completions API can be added as a preset in `utils/ai-text-service.js`:

```javascript
deepseek: {
  name: 'DeepSeek',
  baseURL: 'https://api.deepseek.com',
  defaultModel: 'deepseek-flash',
  models: ['deepseek-flash', 'deepseek-v4-pro'],
  envKey: 'DEEPSEEK_API_KEY',
},
```

Then add a matching entry to `AI_PROVIDER_GUIDE` in `walkthrough.js` and a setup option in `utils/credential-manager.js`, add the provider to [`docs/providers.md`](docs/providers.md), and run `npm test`. The walkthrough test fails if any provider is missing a complete guide.

### Add a video provider

Video providers live in `utils/video-providers.js`. Each one extends `VideoProvider`, implements `isAvailable`, `createTask`, `getTask`, and `downloadResult`, and is registered in `VideoProviderRegistry`.

## README screenshots

Run `npm run docs:screenshots` after a visible dashboard change. This captures the [isolated demo](assets/demo/README.md) in `assets/screenshots/`. Check that all images loaded and that Review studio shows a playable preview. For H.264 playback, use an installed browser with codec support by setting `PLAYWRIGHT_CHANNEL` to `msedge` or `chrome`. Keep demo screenshots labeled and reserve [examples](examples/README.md) for verified productions.

## Where help is most wanted

Check the [open issues](https://github.com/darkzOGx/youtube-automation-agent/issues) and the roadmap in the latest [release notes](https://github.com/darkzOGx/youtube-automation-agent/releases). Current priorities: slideshow rendering performance, template-content quality, and verified community examples.

## Reporting bugs

Use the bug report template — it asks for the startup capability check (`🔎 Capability check:` block), which diagnoses most issues instantly.
