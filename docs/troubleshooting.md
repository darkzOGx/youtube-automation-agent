# Troubleshooting

Start with `npm run sample`. If it produces a playable MP4, local rendering works. Check the startup capability summary and the failing job’s stage before changing provider settings.

| Problem | Fix |
| --- | --- |
| `npm ci` fails, or SQLite reports a missing native binding | Use Node.js 22.13+ and reinstall with `npm ci`. Allow the pinned SQLite install script. If a prebuilt binary is unavailable, see the [SQLite build instructions](https://github.com/TryGhost/node-sqlite3#source-install). |
| Linux reports `GLIBC_2.38` missing when loading `node_sqlite3.node` | The prebuilt Linux x64 binding needs glibc 2.38 or later. Use the [Docker image](../README.md#docker) based on Debian Trixie or [build SQLite from source](https://github.com/TryGhost/node-sqlite3#source-install) on your host. |
| `npm run sample` cannot find FFmpeg | Install a build with libx264 and the xfade filter. Put `ffmpeg` on PATH or set `FFMPEG_PATH` to the executable. |
| `Missing credentials for: an AI provider` | Configure any one text provider with `npm run walkthrough` or `npm run credentials:setup`. OpenAI isn't required. |
| Google sign-in shows `Error 403: access_denied` | Add your Google account as a test user under **Google Auth Platform → Audience**. While the app is in Testing mode, Google expires the sign-in after 7 days. |
| The pipeline reports simulated video | Check the narration provider and FFmpeg. A text model alone can write the script. It needs a working voice for automatic assembly. A placeholder cannot be approved or exported as a video. |
| There are no generated images | Check image model access and billing. Slides can use abstract backgrounds, and you can replace individual scenes. |
| Narration failed (for example, ElevenLabs HTTP 400) | Check the key, its credits, and that `ELEVENLABS_VOICE_ID` is a voice in your account, then use **Regenerate narration only**. |
| A job is waiting at 25% | Choose **Overview → Review script** and approve the narration or cancel the job. The pause is intentional. |
| The ZIP lacks changes or Shorts | Save edits in Details and render the Short drafts before downloading again. Check `manifest.json` for missing optional files. |
| The MP4 downloads but the browser cannot preview it | Use an H.264-capable player. Chromium is only needed for development tests and screenshot capture. |
| The publishing queue runs but nothing publishes | Approved videos publish at their scheduled time (default: the next day at 2 PM). |
| YouTube API quota exceeded | Check quotas in Google Cloud Console and reduce posting frequency. |
| Content generation failed | Check your keys and credits, the job's error in the dashboard, and `logs/`. |
| The dashboard is unreachable from another device | The default listener is loopback. Keep channel data private and use access controls for remote use. See [environment variables](providers.md#environment-variables). |

## Debug logging

```bash
LOG_LEVEL=debug NODE_ENV=development npm start
```

Logs are written to `logs/`.

## Getting help

Questions and setup help go in [Discussions](https://github.com/darkzOGx/youtube-automation-agent/discussions). Issues are for bugs; the bug report template asks for the capability check block, which diagnoses most problems instantly.
