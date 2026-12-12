# AI providers

Choose one text provider for planning and scripts. Add a working narration provider for a voiced MP4. The default renderer uses local Chromium and FFmpeg. You can add generated images, stock footage and generated clips independently.

[Text](#text) · [Local generation](#local-generation) · [Narration](#narration) · [Images](#images-and-stock-footage) · [Video](#video) · [Environment](#environment-variables)

## Text

Use `npm run walkthrough` to save a preset. For a custom model on a fresh installation, set one provider key in `.env` and its model ID, then restart. Use `OPENAI_MODEL=gpt-6.3-astra` with OpenAI, `AI_MODEL=glm-5.4` with Z.ai or `AI_MODEL=MiniMax-M4` with MiniMax. Changing an ID leaves the provider and key unchanged.

**Catalog checked December 11, 2026.** Each row shows the credential or setting, the [app default](../utils/ai-text-service.js) and selected alternatives from provider catalogs. Some IDs are outside the walkthrough. Availability depends on your account and request format. The review did not include live generation tests.

| Provider | Configuration and model IDs |
| --- | --- |
| [Google Gemini](https://aistudio.google.com/apikey) | `GEMINI_API_KEY` · Default `gemini-4-hydrogen`<br>[`gemini-4-carbon`, `gemini-4-neon`, `gemini-3.8-flash`, `gemini-3.5-flash-lite`](https://ai.google.dev/gemini-api/docs/models) |
| [OpenAI](https://platform.openai.com/api-keys) | `OPENAI_API_KEY` · Default `gpt-6.2-sol`<br>[`gpt-6.3-astra`](https://developers.openai.com/api/docs/models/gpt-6.3-astra), [`gpt-6-luna`](https://developers.openai.com/api/docs/models) |
| [Anthropic](https://platform.claude.com/settings/keys) | `ANTHROPIC_API_KEY` with `AI_PROVIDER=anthropic` · Default `claude-opus-5-5`<br>`claude-sonnet-5-5`, `claude-haiku-5-5`; set `ANTHROPIC_MODEL` to change |
| [OpenRouter](https://openrouter.ai/keys) | `OPENROUTER_API_KEY` · Default [`openai/gpt-6.2-sol`](https://openrouter.ai/openai/gpt-6.2-sol)<br>[Claude models](#claude-via-openrouter), [`z-ai/glm-5.4`](https://openrouter.ai/z-ai/glm-5.4), [`minimax/minimax-m4`](https://openrouter.ai/minimax/minimax-m4) |
| [Moonshot Kimi](https://platform.kimi.ai/) | `MOONSHOT_API_KEY` · Default `kimi-k3.1-pro`<br>[`kimi-k3.1-pro-highspeed`, `kimi-k3`](https://platform.kimi.ai/docs/models.md) |
| [Xiaomi MiMo](https://mimo.mi.com/) | `MIMO_API_KEY` · Default `mimo-v2.6-pro`<br>[`mimo-v2.6-flash`, `mimo-v2.6-pro-ultraspeed`](https://mimo.mi.com/docs/en-US/updates/model) |
| [Z.ai GLM](https://z.ai/) | `GLM_API_KEY` · Default `glm-5.3`<br>[`glm-5.4`](https://docs.z.ai/guides/llm/glm-5.4), [`glm-5.3-flash`, `glm-5.3-flashx`](https://docs.z.ai/guides/vlm/glm-5.3-flash) |
| [DeepSeek](https://platform.deepseek.com/api_keys) | `DEEPSEEK_API_KEY` · Default `deepseek-flash`<br>[`deepseek-v4-pro`](https://api-docs.deepseek.com/). The Flash alias currently serves V4.1-Flash-1017. |
| [MiniMax](https://platform.minimax.io/) | `MINIMAX_TEXT_API_KEY` · Default `MiniMax-M3.1-Flash`<br>[`MiniMax-M4`](https://platform.minimax.io/docs/api-reference/text-openai-api). The separate `MINIMAX_API_KEY` configures H3 video. |
| [Ollama](https://ollama.com/) | `OLLAMA_MODEL` · Default `llama3.3`<br>[`gemma4:e4b`](https://ollama.com/library/gemma4), [`qwen4:35b-a3b`](https://ollama.com/library/qwen4), [`llama4:scout`](https://ollama.com/library/llama4) |
| Local server | `LOCAL_LLM_BASE_URL` · Default `local-model`<br>For LM Studio, vLLM or llama.cpp, set `LOCAL_LLM_MODEL` to your served ID. |

### Claude via OpenRouter

Use the provider prefix with [Anthropic’s current family](https://platform.claude.com/docs/en/models/overview). The walkthrough includes [`anthropic/claude-fable-5.2`](https://openrouter.ai/anthropic/claude-fable-5.2) and [`anthropic/claude-sonnet-5.5`](https://openrouter.ai/anthropic/claude-sonnet-5.5). For environment-only OpenRouter setup, `AI_MODEL` also accepts [`anthropic/claude-opus-5.5`](https://openrouter.ai/anthropic/claude-opus-5.5) or [`anthropic/claude-haiku-5.5`](https://openrouter.ai/anthropic/claude-haiku-5.5).

## Local generation

For a fresh installation, install the [README prerequisites](../README.md#quick-start), start Ollama and pull a model that fits your hardware. For example, run `ollama pull gemma4:e4b`. Start a separate [Kokoro-compatible speech server](https://github.com/remsky/Kokoro-FastAPI) with an MP3-capable `/v1/audio/speech` endpoint.

Add these lines to `.env`, adjusting the URLs for your servers. Start the app with `npm start`.

```dotenv
OLLAMA_BASE_URL=http://127.0.0.1:11434/v1
OLLAMA_MODEL=gemma4:e4b
KOKORO_TTS_URL=http://127.0.0.1:8880/v1
TTS_PROVIDER=local
VIDEO_PROVIDER=slideshow
STOCK_BROLL_ENABLED=false
```

For local text and media, leave hosted credentials and `EDGE_TTS_VOICE` unset in both the environment and saved configuration. `TTS_PROVIDER=local` changes the order of attempts and still permits cloud fallback. Slideshow mode can still request images from configured cloud providers. URL imports, YouTube features and online research require network access.

**Docker Compose.** The `local` profile adds only Ollama. Set `OLLAMA_BASE_URL=http://ollama:11434/v1` and `OLLAMA_MODEL=gemma4:e4b`, and use a speech URL reachable from the app container. Start Ollama first, then pull the model and start the app.

```bash
docker compose --profile local up -d ollama
docker compose --profile local exec ollama ollama pull gemma4:e4b
docker compose --profile local up -d --build youtube-agent
```

[Compose](../docker-compose.yml) passes a subset of variables to the container. Add any missing overrides to the service’s `environment` list.

## Narration

**Channel setup → Narration (TTS) provider** selects the first provider to try. Automatic mode tries configured providers in the order below. Set the preferred voice for the selected service and use the pronunciation lexicon for spoken-only substitutions.

| Service | Configuration |
| --- | --- |
| [ElevenLabs](https://elevenlabs.io/docs/overview/models/) | Set `ELEVENLABS_API_KEY` and `ELEVENLABS_VOICE_ID`. The app requests `eleven_v4`. Verify voice and model support on the [HTTP speech endpoint](https://elevenlabs.io/docs/api-reference/text-to-speech/convert), which defaults to `eleven_multilingual_v2`. Select it with `ELEVENLABS_TTS_MODEL`. [`eleven_v4_turbo`](https://elevenlabs.io/docs/eleven-api/guides/how-to/websockets/tts-vs-ttd-websockets) uses a separate dialogue streaming workflow. |
| [Google Gemini](https://ai.google.dev/gemini-api/docs/speech-generation) | `GEMINI_API_KEY` uses `gemini-3.8-flash-tts` and voice `Kore` by default. Options include `GEMINI_TTS_MODEL=gemini-3.8-flash-lite-tts` and `GEMINI_TTS_VOICE`. |
| [OpenAI](https://developers.openai.com/api/docs/guides/text-to-speech) | `OPENAI_API_KEY` uses `gpt-4o-mini-tts` and voice `coral` by default. The current adapter uses `/v1/audio/speech`. See the retirement note below. |
| [Kokoro](https://github.com/remsky/Kokoro-FastAPI) or compatible speech server | Set `KOKORO_TTS_URL` or `LOCAL_TTS_URL`. The defaults are `LOCAL_TTS_MODEL=kokoro` and `LOCAL_TTS_VOICE=af_heart`. Set `LOCAL_TTS_API_KEY` if the server expects one. |
| [Edge-TTS](https://github.com/rany2/edge-tts) | Install the `edge-tts` CLI and set `EDGE_TTS_VOICE=en-US-AndrewNeural`. Synthesis uses an online service. |
| [Piper](https://github.com/OHF-Voice/piper1-gpl) | Install the `piper` CLI and set `PIPER_MODEL_PATH` to a downloaded voice model. Synthesis runs locally. |

**OpenAI retirement.** [OpenAI schedules the speech model shutdown for January 6, 2027](https://developers.openai.com/api/docs/guides/text-to-speech). The recommended `gpt-realtime-2.1-mini` uses the Realtime API. Changing `OPENAI_TTS_MODEL` alone cannot migrate the HTTP adapter. Configure another voice provider before that date. `OPENAI_TTS_VOICE` controls the existing voice.

If narration fails, use **Review studio → Scenes → Regenerate narration only** and rebuild the video. [Intentional silence](features.md#scene-repair-studio-and-narration) requires a separate confirmation. For a music bed, set `BGM_TRACK_PATH` to a licensed audio file and optionally set `BGM_VOLUME` (default `0.16`). The mixer lowers it under narration. Loudness normalization targets −14 LUFS by default.

## Images and stock footage

The [media generator](../utils/ai-video-generator.js) tries configured OpenAI and Gemini image providers in that order. Without an image, the local renderer can use a gradient background and the built-in thumbnail designer.

| Provider | Default and model override |
| --- | --- |
| [OpenAI GPT Image 2.6](https://developers.openai.com/api/docs/guides/image-generation) | Default `gpt-image-2.6-flare`<br>`OPENAI_IMAGE_MODEL=gpt-image-2.6-sunburst` |
| [Google Gemini](https://ai.google.dev/gemini-api/docs/image-generation) | Default `gemini-3.1-flash-image` (Nano Banana 2)<br>Set `GEMINI_IMAGE_MODEL` to `gemini-nano-banana-3` or `gemini-nano-banana-2.1`. |

Set `PEXELS_API_KEY` or `PIXABAY_API_KEY` to search and cache stock footage and photos. Check the source and license for each asset before confirming rights. `VIDEO_MOTION_EFFECT=kenburns` applies zoom and pan. Choose `static` for fixed slides with crossfades.

## Video

Local slideshow rendering is the default. To add generated clips, choose a provider in **Channel setup**, select hybrid mode and set a planned duration and paid-seconds cap. The app uses these settings to decide how many scenes to request. Provider defaults and billing rules can change the actual cost.

The first line shows the [app’s default model and planned duration](../utils/video-providers.js). The second lists the `VIDEO_PROVIDER` value, credential variables and model override, in that order.

| Provider | Model, planned length and settings |
| --- | --- |
| [ByteDance on Replicate](https://replicate.com/bytedance/seedance-2.5) | `bytedance/seedance-2.5` · 4–30 s<br>`seedance` · `REPLICATE_API_TOKEN` · `SEEDANCE_MODEL` |
| [MiniMax](https://platform.minimax.io/docs/api-reference/video-generation-v2-create) | `MiniMax-H3` · 4–15 s<br>`minimax_h3` · `MINIMAX_API_KEY` · `MINIMAX_VIDEO_MODEL` |
| [Google](https://ai.google.dev/gemini-api/docs/omni) | `gemini-omni-1.2-flash` · 3–15 s<br>`google_omni` · `GEMINI_API_KEY` · `GEMINI_VIDEO_MODEL` |
| [Alibaba Cloud](https://www.alibabacloud.com/help/en/model-studio/wan3-video-generation-guide) | `wan3.0-video` · 2–30 s<br>`wan` · `DASHSCOPE_API_KEY` · `WAN_VIDEO_MODEL` |
| [Kuaishou](https://kling.ai/document-api/api/video/4-0/text-to-video) | `kling-v4-0` · 3–30 s (legacy adapter)<br>`kling` · `KLING_ACCESS_KEY`, `KLING_SECRET_KEY` · `KLING_VIDEO_MODEL` |

### Before requesting a paid clip

- **MiniMax H3** accepts [`480P`, `768P` or `2K`](https://platform.minimax.io/docs/api-reference/video-generation-v2-create). Set `VIDEO_RESOLUTION=768P` for H3 because the app otherwise passes `720p`.
- **Gemini Omni** uses [Google’s 10-second default](https://ai.google.dev/gemini-api/docs/omni) because the current adapter omits duration from the request. Plan for 10 seconds per clip.
- **Wan 3.0** also offers [`wan3.0-video-prime`](https://www.alibabacloud.com/help/en/model-studio/wan3-video-generation-guide). Confirm your region and workspace endpoints. Use `DASHSCOPE_VIDEO_ENDPOINT` and `DASHSCOPE_TASK_ENDPOINT` if needed.
- **Kling 4.0** and [4.0 Flash](https://kling.ai/document-api/api/video/4-0-flash/text-to-video) have dedicated routes. The current adapter sends a model name to older routes. Using the [documented 4.0 request format](https://kling.ai/document-api/api/video/4-0/text-to-video) requires a code change. Choose a different provider for now.

Readiness has separate opt-ins for paid image and video probes. The [hybrid workflow](features.md#ai-video-generation) keeps task IDs for resuming generation and can fall back to local assembly.

## Environment variables

The walkthrough saves channel credentials and preferences. For manual configuration, start with [`.env.example`](../.env.example) and uncomment only the settings you intend to use. Restart after editing `.env`.

- With environment-only text setup, `OPENAI_MODEL`, `GEMINI_MODEL`, `OLLAMA_MODEL` and `LOCAL_LLM_MODEL` take precedence over `AI_MODEL` for their respective services. A saved provider and model can take precedence over the environment.
- If you used the walkthrough, the saved text ID lives in the provider’s `model` field under `openai`, `gemini` or `aiProvider` in the workspace’s private credentials file. To change it outside the preset list, update just that field locally and restart. The default workspace uses `config/credentials.json`. Keep this file private.
- **Channel setup → AI text model override** currently reaches localization only. Planning, scripts, SEO, engagement and the [readiness check](../utils/production-readiness-service.js) use the configured provider model. See the [dashboard model handling](../index.js) and [script writer](../agents/script-writer-agent.js).
- `TTS_PROVIDER`, `VIDEO_PROVIDER`, `VIDEO_CLIP_DURATION`, `VIDEO_MAX_GENERATED_SECONDS` and `VIDEO_MOTION_EFFECT` take priority over the corresponding dashboard settings. Leave them unset to manage those choices in **Channel setup**.
- The default address is `127.0.0.1:3456`. Set `PORT` to change it. For network access, configure `HOST` and `API_KEY` and send the key as `x-api-key` on protected requests. See the [HTTP API](api.md).

## Adding a provider

See [Extending](../CONTRIBUTING.md#extending) for text and video adapters.

## Acknowledgments

Thanks to the model providers and open-source projects linked above, [OpenRouter](https://openrouter.ai/), [YouTube Data API](https://developers.google.com/youtube/v3), [YouTube Analytics](https://developers.google.com/youtube/analytics), [FFmpeg](https://ffmpeg.org/), [Playwright](https://playwright.dev/), [Pexels](https://www.pexels.com/) and [Pixabay](https://pixabay.com/).
