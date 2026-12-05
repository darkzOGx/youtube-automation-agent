'use strict';

const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const http = require('http');
const { Database } = require('../database/db');
const { AIVideoGenerator } = require('../utils/ai-video-generator');
const { checkFFmpeg, runFFmpeg } = require('../utils/ffmpeg');
const {
  parsePronunciationLexicon,
  formatPronunciationLexicon,
  applyPronunciationLexicon,
  extractProtectedTerms,
  buildLoudnormFilter
} = require('../utils/audio-mastering-service');

async function testAudioMasteringAndLexicon() {
  const raw = [
    '# Channel pronunciation rules',
    'SQLite = sequel lite',
    'Node.js => node dot J S',
    'MCP: M C P',
    'Gemini 4 Carbon = Gemini Four Carbon'
  ].join('\n');

  const parsed = parsePronunciationLexicon(raw);
  if (parsed.length !== 4) {
    throw new Error(`Expected 4 lexicon rules, got ${parsed.length}`);
  }
  const normalized = formatPronunciationLexicon(raw);
  if (!normalized.includes('SQLite = sequel lite') || !normalized.includes('Node.js = node dot J S')) {
    throw new Error('Lexicon normalization lost entries');
  }

  const sourceScript = 'We pair SQLite with Node.js, MCP servers, Gemini 4 Carbon, and SQLite3.';
  const spoken = applyPronunciationLexicon(sourceScript, raw);
  if (!spoken.includes('sequel lite') || !spoken.includes('node dot J S') || !spoken.includes('M C P') || !spoken.includes('Gemini Four Carbon')) {
    throw new Error(`Lexicon did not apply expected phonetic replacements: ${spoken}`);
  }
  if (!spoken.includes('SQLite3')) {
    throw new Error('Word-boundary guard failed: SQLite rule corrupted SQLite3');
  }
  const terms = extractProtectedTerms(raw);
  if (!terms.includes('SQLite') || !terms.includes('Node.js')) {
    throw new Error('Protected terms extraction missed entries');
  }

  const filter = buildLoudnormFilter({ integratedLufs: -14, truePeakDb: -1.5, lra: 11 });
  if (filter !== 'loudnorm=I=-14:TP=-1.5:LRA=11') {
    throw new Error(`Unexpected loudnorm filter: ${filter}`);
  }

  if (await checkFFmpeg()) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yaa-loudnorm-'));
    try {
      const visual = path.join(dir, 'visual.mp4');
      const narration = path.join(dir, 'narration.mp3');
      const mastered = path.join(dir, 'mastered.mp4');
      await runFFmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=#101827:s=320x180:r=24:d=1.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', visual]);
      await runFFmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5', '-c:a', 'libmp3lame', narration]);
      const generator = new AIVideoGenerator({});
      await generator.addAudioToVideo(visual, narration, mastered, { loudnorm: true });
      await runFFmpeg(['-v', 'error', '-i', mastered, '-f', 'null', '-']);
      const stats = await fs.stat(mastered);
      if (!stats.isFile() || stats.size < 1000) {
        throw new Error('Loudnorm mastered MP4 output is missing or invalid');
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
}

async function testTTSOrderedFallbackAndRetirementHint() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yaa-tts-fallback-'));
  const db = new Database({ dbPath: path.join(dir, 'tts.db') });
  await db.initialize();

  try {
    await db.setSetting('tts_provider', 'openai');
    await db.setSetting('pronunciation_lexicon', 'SQLite = sequel lite');

    const generator = new AIVideoGenerator(
      {
        openai: { apiKey: 'sk-test-retired' },
        localTts: { baseURL: 'http://127.0.0.1:19999/v1', voice: 'af_heart', model: 'kokoro' }
      },
      { db }
    );

    let capturedSpokenInput = null;
    generator.generateOpenAITTS = async () => {
      throw new Error('404 model_not_found: legacy HTTP TTS model retired');
    };
    generator.generateLocalOpenAITTS = async (spokenText, outputPath) => {
      capturedSpokenInput = spokenText;
      await fs.writeFile(outputPath, Buffer.alloc(512, 7));
      return outputPath;
    };

    const audioOut = path.join(dir, 'fallback.mp3');
    const resultPath = await generator.generateTTSAudio('Store checkpoints in SQLite.', audioOut);
    const evidence = generator.lastNarrationResult;

    if (resultPath !== audioOut || evidence?.status !== 'ready') {
      throw new Error('TTS fallback did not recover to usable audio');
    }
    if (evidence.provider !== 'local_tts' || evidence.fallbackFrom !== 'openai') {
      throw new Error(`Expected fallback from openai to local_tts, got ${JSON.stringify(evidence)}`);
    }
    if (!evidence.lexiconApplied || !capturedSpokenInput?.includes('sequel lite')) {
      throw new Error('Pronunciation lexicon was not applied to synthesized TTS input');
    }
    if (!evidence.providerFailures?.[0]?.includes('January 2027')) {
      throw new Error('OpenAI TTS failure did not surface January 2027 retirement guidance');
    }
  } finally {
    await db.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function testSecurityStudioSettingsAndSSE() {
  const { YouTubeAutomationAgent } = require('../index');

  // 1. Verify dead AZURE_SPEECH_KEY does NOT falsely pass TTS capability check
  const savedAzure = process.env.AZURE_SPEECH_KEY;
  const savedOpenAI = process.env.OPENAI_API_KEY;
  const savedGemini = process.env.GEMINI_API_KEY;
  const savedEleven = process.env.ELEVENLABS_API_KEY;
  try {
    process.env.AZURE_SPEECH_KEY = 'dead-azure-key';
    delete process.env.OPENAI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.ELEVENLABS_API_KEY;

    const bareAgent = new YouTubeAutomationAgent();
    bareAgent.credentials = {
      credentials: {},
      tokens: {},
      hasAITextProvider: () => false,
      hasLocalTTSProvider: () => false
    };
    const caps = await bareAgent.logCapabilitySummary();
    if (caps.hasTTS) {
      throw new Error('AZURE_SPEECH_KEY must not falsely mark TTS capability as available');
    }
  } finally {
    if (savedAzure === undefined) delete process.env.AZURE_SPEECH_KEY; else process.env.AZURE_SPEECH_KEY = savedAzure;
    if (savedOpenAI !== undefined) process.env.OPENAI_API_KEY = savedOpenAI;
    if (savedGemini !== undefined) process.env.GEMINI_API_KEY = savedGemini;
    if (savedEleven !== undefined) process.env.ELEVENLABS_API_KEY = savedEleven;
  }

  // 2. Verify non-loopback requireAPIKey fail-closed guard
  const guardAgent = new YouTubeAutomationAgent();
  guardAgent.listenHost = '0.0.0.0';
  const middleware = guardAgent.requireAPIKey();
  let blockedStatus = null;
  const savedApiKey = process.env.API_KEY;
  const savedAllowNet = process.env.ALLOW_UNAUTHENTICATED_NETWORK;
  try {
    delete process.env.API_KEY;
    delete process.env.ALLOW_UNAUTHENTICATED_NETWORK;
    middleware(
      { get: () => '', socket: { remoteAddress: '203.0.113.42' }, ip: '203.0.113.42' },
      { status(code) { blockedStatus = code; return { json: () => {} }; } },
      () => { blockedStatus = 200; }
    );
    if (blockedStatus !== 401) {
      throw new Error(`Expected 401 on unauthenticated non-loopback mutation, got ${blockedStatus}`);
    }
  } finally {
    if (savedApiKey !== undefined) process.env.API_KEY = savedApiKey;
    if (savedAllowNet !== undefined) process.env.ALLOW_UNAUTHENTICATED_NETWORK = savedAllowNet;
  }

  // 3. Verify Studio settings persistence + live SSE event broadcast
  const demoAgent = new YouTubeAutomationAgent({ demoMode: true });
  await demoAgent.initialize();
  const server = await new Promise(resolve => {
    const s = demoAgent.app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;

    const sseEvents = [];
    const sseReq = http.get(`${base}/api/events`, res => {
      res.setEncoding('utf8');
      res.on('data', chunk => sseEvents.push(chunk));
    });

    await new Promise(resolve => setTimeout(resolve, 120));
    if (!sseEvents.join('').includes('event: connected')) {
      sseReq.destroy();
      throw new Error('SSE /api/events did not send initial connected event');
    }

    const putRes = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tts_provider: 'gemini',
        tts_voice: 'Kore',
        ai_text_model: 'gemini-4-carbon',
        default_caption_style: 'kinetic-pop',
        video_motion_effect: 'static',
        stock_broll_enabled: false,
        audio_loudnorm: true,
        bgm_volume: 0.22,
        pronunciation_lexicon: 'CLI => C L I'
      })
    }).then(r => r.json());

    if (
      !putRes.success ||
      putRes.result.tts_provider !== 'gemini' ||
      putRes.result.default_caption_style !== 'kinetic-pop' ||
      putRes.result.pronunciation_lexicon !== 'CLI = C L I'
    ) {
      sseReq.destroy();
      throw new Error('Studio media settings did not persist properly');
    }

    await new Promise(resolve => setTimeout(resolve, 100));
    sseReq.destroy();
    if (!sseEvents.join('').includes('event: refresh')) {
      throw new Error('SSE /api/events did not broadcast refresh event after settings update');
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    await demoAgent.shutdown();
    if (demoAgent.demoAssetsDir) {
      await fs.rm(path.dirname(demoAgent.demoAssetsDir), { recursive: true, force: true }).catch(() => {});
    }
  }
}

function getPolishAndAudioSuites() {
  return [
    { name: 'Broadcast Loudnorm (-14 LUFS) & Pronunciation Lexicon', test: testAudioMasteringAndLexicon },
    { name: 'Ordered Multi-Provider TTS Fallback & Jan 2027 Guard', test: testTTSOrderedFallbackAndRetirementHint },
    { name: 'Network Auth Guard, Studio Media Settings & Live SSE', test: testSecurityStudioSettingsAndSSE }
  ];
}

module.exports = { getPolishAndAudioSuites };
