# Project context
- Two repos: youtube-automation-agent (my fork; the "brain": research, script,
  review, publish, analytics) and history-video-engine (a Remotion project that
  renders the videos). They sit side by side in the same parent folder.
- Development happens on Windows 11 (x64). Production runs on an Oracle Cloud
  Ubuntu 22.04 ARM64 (aarch64) server: 4 CPU cores, 24 GB RAM, NO GPU.
  Code is moved via GitHub: push from Windows, pull on the server.
- Ollama runs locally on both machines at http://127.0.0.1:11434 with
  qwen2.5:7b. This fork already has an "ollama" text provider.
- Zero paid APIs. No API keys required for the core pipeline.
- Channel: 2D animated historical explainer videos in four categories:
  historical disasters, political history, history of science, and
  archaeological findings and their impact.

# Cross-platform rules (mandatory)
- All code must run unchanged on Windows x64 AND Linux ARM64.
- Never hard-code paths. Use path.join / path.resolve, and env vars for
  locations (for example HISTORY_ENGINE_PATH, default ../history-video-engine).
- Prefer Node.js scripts for setup and tooling instead of .sh or .ps1.
  If a shell script is unavoidable, provide both setup.sh and setup.ps1.
- Add a .gitattributes that forces LF line endings for *.sh and source files.
- Before choosing any dependency with native binaries (TTS, lip sync,
  headless Chrome, ffmpeg), confirm it supports both win32-x64 and
  linux-arm64. If it doesn't, propose an alternative and ask me.
- Never commit: node_modules, .env, rendered videos, downloaded voice models,
  map files or other large assets. Setup scripts must download them instead.
- Never commit secrets. Keep .env.example updated instead.
- Render concurrency and timeouts must be configurable via env vars, because
  the server (4 ARM cores, CPU only) is slower than my laptop.

# Editorial rules for scripts
- Only established historical facts; every claim must have a source.
- No predictions about the future.
- Label theories and debated interpretations clearly.
- Political history: neutral, factual, multiple viewpoints, no opinions;
  extra care with modern and Indian politics.
- Disasters: no graphic depictions of death or injury; focus on causes,
  science, response and impact.
- Archaeology: separate confirmed findings from interpretation; avoid
  pseudo-history.
