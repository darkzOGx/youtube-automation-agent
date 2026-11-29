# AI providers

YouTube Automation Agent runs on your own API keys. One text provider is enough to start. Narration, images, and AI video are optional layers on top. Pick providers in `npm run walkthrough`, or set their keys in `.env` ([`.env.example`](../.env.example) documents every setting).

## Text

Pick one in the walkthrough, or set its key in `.env`. The SDK base URL is configured for you. The first model listed for each provider is its default; override any text model with `AI_MODEL` (or `GEMINI_MODEL` / `OPENAI_MODEL`).

| Provider | Default & selectable models | Key | Env var |
| --- | --- | --- | --- |
| **Google Gemini** | `gemini-4-hydrogen` (default, free tier), `gemini-4-neon` (paid), `gemini-4-carbon` (paid), `gemini-3.8-flash`, `gemini-3.5-flash-lite` | [AI Studio](https://aistudio.google.com/apikey) | `GEMINI_API_KEY` |
| **OpenAI** | `gpt-6.2-sol` (default), `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6-luna` | [platform.openai.com](https://platform.openai.com/api-keys) | `OPENAI_API_KEY` |
| **OpenRouter** | `openai/gpt-6.2-sol` (default) plus 400+ models; curated defaults verified against OpenRouter's live catalog (`anthropic/claude-fable-5.2`, `anthropic/claude-sonnet-5.5`, `google/gemini-4-hydrogen`, `moonshotai/kimi-k3.1-pro`, `z-ai/glm-5.3`, `deepseek/deepseek-v4.1-flash`, `minimax/minimax-m3.1-flash`) | [openrouter.ai](https://openrouter.ai/keys) | `OPENROUTER_API_KEY` |
| **Kimi (Moonshot AI)** | `kimi-k3.1-pro` (default), `kimi-k3.1-pro-highspeed`, `kimi-k3` | [platform.kimi.ai](https://platform.kimi.ai) | `MOONSHOT_API_KEY` |
| **MiMo (Xiaomi)** | `mimo-v2.6-pro` (default), `mimo-v2.6-flash`, `mimo-v2.6-pro-ultraspeed` | [mimo.mi.com](https://mimo.mi.com) | `MIMO_API_KEY` |
| **GLM (Zhipu AI)** | `glm-5.3` (default), `glm-5.3-flash`, `glm-5.3-prime` | [z.ai](https://z.ai) | `GLM_API_KEY` |
| **DeepSeek** | `deepseek-flash` (default, DeepSeek-V4.1-Flash), `deepseek-v4-pro` | [platform.deepseek.com](https://platform.deepseek.com/api_keys) | `DEEPSEEK_API_KEY` |
| **MiniMax** | `MiniMax-M3.1-Flash` (default), `MiniMax-M3` | [platform.minimax.io](https://platform.minimax.io/user-center/basic-information/interface-key) | `MINIMAX_TEXT_API_KEY` |
| **Ollama (local)** | `qwen2.5:7b` (default); any model you have pulled | None, runs on your machine ([ollama.com](https://ollama.com/download)) | `OLLAMA_MODEL`, `OLLAMA_BASE_URL`, `OLLAMA_TIMEOUT_MS` |

Anthropic Claude is available through OpenRouter (`anthropic/claude-fable-5.2`, `anthropic/claude-sonnet-5.5`, `anthropic/claude-opus-5.5`). OpenRouter, Kimi, MiMo, GLM, DeepSeek, MiniMax, and Ollama cover scripts only. Add a Gemini or OpenAI key for images and narration, or ElevenLabs for narration.

### Ollama (local, no API key)

1. Run Ollama with an 8k context and pull a model: `ollama pull qwen2.5:7b`. The script writer receives article passages and needs `OLLAMA_CONTEXT_LENGTH=8192` set for the Ollama server (Windows: a user environment variable, then restart Ollama; Linux service: `Environment=` in its unit). Docker works too: `docker run -d -p 127.0.0.1:11434:11434 -v ollama:/root/.ollama -e OLLAMA_CONTEXT_LENGTH=8192 ollama/ollama`.
2. Pick **Ollama** in `npm run walkthrough` (or `npm run setup`), or set `OLLAMA_MODEL=qwen2.5:7b` in `.env`. `OLLAMA_BASE_URL` defaults to `http://127.0.0.1:11434/v1`.
3. Check it: the startup capability check and the dashboard's **Production readiness** count Ollama as configured when `GET /api/tags` answers and lists your model.

Notes:
- The agent uses Ollama's OpenAI-compatible API. Structured steps (strategy, script, SEO, comment analysis) ask Ollama for JSON output, check that the result parses, and retry once with a stricter prompt.
- CPU-only generation is slow. Each request may take up to `OLLAMA_TIMEOUT_MS` (default `600000`, 10 minutes) before it fails.
- Script prompts are long. If replies come back cut off or off-topic, give the server a larger context window, for example `OLLAMA_CONTEXT_LENGTH=8192` in the Ollama container's environment.
- When `OLLAMA_MODEL` is set, it wins over cloud text keys in `.env`, so you can keep a Gemini or OpenAI key for images and narration.

> **MiniMax keys:** Text generation uses `MINIMAX_TEXT_API_KEY`; video generation uses `MINIMAX_API_KEY`. They are separate on purpose so existing Gemini users with a MiniMax H3 video key aren't silently switched to MiniMax text.

## Narration and images

- **Narration** uses the first configured provider in this order:
  1. **ElevenLabs** — `eleven_v4` by default (override with `ELEVENLABS_TTS_MODEL`, e.g., `eleven_v4_turbo` or `eleven_v3`; requires `ELEVENLABS_API_KEY` and `ELEVENLABS_VOICE_ID`).
  2. **OpenAI** — `gpt-4o-mini-tts` (note: OpenAI has scheduled legacy HTTP TTS models for retirement in January 2027; prefer ElevenLabs or Gemini for new setups).
  3. **Gemini** — `gemini-3.8-flash-tts` by default (override with `GEMINI_TTS_MODEL`, e.g., `gemini-3.8-flash-lite-tts`, and `GEMINI_TTS_VOICE`).
  A video without working narration can't be approved.
- **Images** use OpenAI (`gpt-image-2.6-flare` by default; override with `OPENAI_IMAGE_MODEL=gpt-image-2.6-sunburst` for higher consistency) and Gemini (`gemini-3.1-flash-image` / Nano Banana 2, which needs billing enabled; override with `GEMINI_IMAGE_MODEL`, e.g., `gemini-3.1-pro-image` or `gemini-3.1-flash-lite-image`), each falling back to the other. With neither, slides use gradient backgrounds and thumbnails come from the built-in designer.

## Video

Local slideshow rendering is the default, so you never pay for video unless you choose a provider in **Channel setup** and set a paid-seconds cap. If a provider fails, the video falls back to the local slideshow.

| Provider | Default model | Best fit | Clip limits | Env var | Model override |
| --- | --- | --- | --- | --- | --- |
| ByteDance | `bytedance/seedance-2.5` through Replicate | Cinematic long scenes and large reference sets | 4–30 seconds | `REPLICATE_API_TOKEN` | `SEEDANCE_MODEL` |
| MiniMax | `MiniMax-H3` | Multimodal references, native stereo audio, optional 2K | 4–15 seconds | `MINIMAX_API_KEY` | `MINIMAX_VIDEO_MODEL` |
| Google | `gemini-omni-1.2-flash` | Fast generation, native audio, and conversational editing | 3–15 seconds | `GEMINI_API_KEY` | `GEMINI_VIDEO_MODEL` |
| Kuaishou | `kling-v4-0` | Long storyboards, multi-keyframe, and character/voice consistency | 3–30 seconds | `KLING_ACCESS_KEY`, `KLING_SECRET_KEY` | `KLING_VIDEO_MODEL` |
| Alibaba | `wan3.0-video` | Unified text, image, reference video, and continuation | 2–30 seconds | `DASHSCOPE_API_KEY` | `WAN_VIDEO_MODEL` |
| history-video-engine (local) | `remotion-local` | Free 2D history explainers with voice, subtitles, thumbnail and Shorts | Whole video | None (`VIDEO_PROVIDER=history-remotion`) | — |

Long videos use hybrid assembly: generated clips for the hook and key sections, with the rest of the timeline filled locally. See [AI video generation](features.md#ai-video-generation).

### history-remotion (local, free)

`history-remotion` hands the whole video to history-video-engine, a Remotion project that renders 2D animated history explainers (maps, timelines, photos, charts, simple characters) with its own Kokoro voice, subtitles, thumbnail and Shorts. It needs no API key and no TTS provider, but it does need Ollama, which turns the script into the engine's `episode.json`.

1. Put history-video-engine next to this repo (or set `HISTORY_ENGINE_PATH`) and run `npm run setup` inside it.
2. Start Ollama with `qwen2.5:7b` (see [Ollama](#ollama-local-no-api-key)).
3. Pick **History video engine** in `npm run walkthrough`, in **Channel setup** on the dashboard, or set `VIDEO_PROVIDER=history-remotion`.
4. The startup capability check and **Production readiness** report it ready when the engine files are present, its schema loads and Ollama lists the model. Nothing is rendered by the check.

How a video is made:
1. The agent splits the approved script into numbered narration blocks (a few sentences each, one chapter per script section). Ollama, with its JSON format option, only chooses each block's scene type, props, sources and date; the narration is copied from the script, so the model never retypes or changes it. Every source URL and Commons photo must come from the research step. Mistakes are repaired in code rather than by asking again, because each call takes minutes on a CPU: unknown sources are dropped, a factual scene left without a source gets the research sources that best match its narration, an unknown photo is swapped for a research photo, a scene that fails the engine's scene schema (or a skipped block) becomes a photo or title card, and an invalid category is inferred from the title. Every repair is logged. The assembled episode is validated with the engine's own zod schema; only unreadable JSON or a remaining schema error is sent back to the model, once.
2. The episode is written to `data/videos/history-remotion/<productionId>/episode.json`, and the engine CLI runs as a child process: `node scripts/render.mjs --episode <file> --out <dir>` (no shell, so it runs the same on Windows and Linux).
3. The agent reads `manifest.json` from the output folder and uses its video, thumbnail, subtitles and Shorts.
4. If any step fails, the agent logs why and falls back to the local slideshow. A slideshow without narration is never marked ready.

| Env var | Default | Purpose |
| --- | --- | --- |
| `VIDEO_PROVIDER` | `slideshow` | Set to `history-remotion` to select it |
| `HISTORY_ENGINE_PATH` | `../history-video-engine` | Engine folder, relative to this repo or absolute |
| `HISTORY_RENDER_TIMEOUT_MS` | `14400000` (4 hours) | Maximum time for one render. A CPU-only ARM server is much slower than a laptop. |
| `HISTORY_EPISODE_TIMEOUT_MS` | `1800000` (30 minutes) | Maximum time for the Ollama call that builds `episode.json`. Separate from `OLLAMA_TIMEOUT_MS`, which stays at 10 minutes for other text steps. |

**Engine contract.** The agent expects these files in the engine:

| Path | What it must provide |
| --- | --- |
| `scripts/render.mjs` | `node scripts/render.mjs --episode <file> --out <dir>`. Exit code 0 on success. |
| `src/episode/schema.mjs` | `export const episodeSchema` (zod), and optionally `export const episodeJsonSchema` (JSON Schema for the prompt) |
| `<out>/manifest.json` | `{ "video": "x.mp4", "thumbnail": "x.png", "subtitles": "x.srt", "shorts": ["s1.mp4"] }`. Paths are relative to `<out>`. Paths that point outside `<out>` are rejected. |

## Environment variables

`npm run walkthrough` writes your configuration for you. To edit it by hand, copy [`.env.example`](../.env.example) to `.env`. The essentials:

```env
# One text provider (see the table above)
GEMINI_API_KEY=...
# Optional text model override
# GEMINI_MODEL=gemini-4-hydrogen

# Optional: narration, images, and AI video
# ELEVENLABS_API_KEY=...
# ELEVENLABS_VOICE_ID=...
# ELEVENLABS_TTS_MODEL=eleven_v4
# OPENAI_API_KEY=sk-...
# OPENAI_IMAGE_MODEL=gpt-image-2.6-flare
# VIDEO_PROVIDER=slideshow   # auto, seedance, minimax_h3, google_omni, kling, wan, history-remotion
# VIDEO_MAX_GENERATED_SECONDS=60

# App
PORT=3456
# HOST=127.0.0.1             # default: this machine only
# API_KEY=some-long-random-string
CHANNEL_NAME=Your Channel Name
DEFAULT_PRIVACY_STATUS=private
```

The dashboard listens on `127.0.0.1` by default. If you set `HOST=0.0.0.0` to reach it from other devices, also set `API_KEY`, which every request that changes something must then send in the `x-api-key` header.

## Adding a provider

See [Extending](../CONTRIBUTING.md#extending) in the contributing guide for how to add a text or video provider.

## Acknowledgments

- [Google](https://ai.google.dev/): Gemini 4 Hydrogen, Gemini 4 Neon, Gemini 4 Carbon, Gemini 3.8 Flash, Gemini 3.1 Flash Image, Gemini 3.8 Flash TTS, Gemini Omni 1.2 Flash, and the YouTube Data and Analytics APIs
- [OpenAI](https://openai.com/): GPT-6.2 Sol, GPT-6.2 Astra, GPT Image 2.6, gpt-4o-mini-tts
- [Anthropic](https://www.anthropic.com/): Claude Fable 5.2, Claude Sonnet 5.5, and Claude Opus 5.5 (via OpenRouter)
- [OpenRouter](https://openrouter.ai/): unified multi-model API
- [Moonshot AI](https://www.moonshot.ai/): Kimi K3.1 Pro
- [Xiaomi](https://mimo.mi.com/): MiMo V2.6 Pro
- [Zhipu AI](https://z.ai/): GLM-5.3
- [DeepSeek](https://www.deepseek.com/): DeepSeek V4.1 Flash and V4 Pro
- [MiniMax](https://www.minimax.io/): MiniMax M3.1 Flash text and H3 video
- [ElevenLabs](https://elevenlabs.io/): Eleven v4 TTS
- [Replicate](https://replicate.com/): Seedance 2.5 hosting
- [Kuaishou Kling](https://kling.ai/): Kling 4.0
- [Alibaba Cloud Model Studio](https://modelstudio.console.alibabacloud.com/): Wan 3.0
