'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const sharp = require('sharp');
const { Database } = require('../database/db');
const { ProductionManagementAgent } = require('../agents/production-management-agent');
const { ThumbnailDesignerAgent } = require('../agents/thumbnail-designer-agent');
const { ExportPackService } = require('../utils/export-pack-service');
const { prepareReviewArchive } = require('../utils/review-archive');
const { YouTubeAutomationAgent } = require('../index');
const { parseArgs, main } = require('../bin/cli');
const { parseStoryboard, withStoryboard } = require('../utils/storyboard');
const { runFFmpeg, getMediaDuration } = require('../utils/ffmpeg');
const { workspaceMedia } = require('../utils/workspace-media');
const { briefSources } = require('../utils/source-ingest-service');
const { suggestChapters, normalizeYouTubeMetadata, validateYouTubeMetadata, normalizeTags } = require('../utils/youtube-metadata-validator');
const { writeCaptionArtifacts } = require('../utils/kinetic-captions-service');
const { buildInitialSceneManifest } = require('../utils/scene-repair-service');
const { AIVideoGenerator } = require('../utils/ai-video-generator');

test('Creator input preserves URLs and editorial boundaries', () => {
  const link = 'https://example.org/story?lang=en&v=1';
  const { flags, args } = parseArgs(['create', '--review-script', '--short', 'A bridge', '--from-url=' + link]);
  assert.deepEqual(args, ['A bridge']);
  assert.equal(flags['from-url'], link);
  const sources = briefSources({ sourceUrl: link, sourceSummary: 'Evidence', researchSources: [
    { url: link, status: 'verified' }, { url: 'https://example.org/source', status: 'verified' }
  ] });
  assert.equal(sources.length, 2);
  assert.equal(sources[0].notes, 'Evidence');
  assert.equal(sources[1].status, undefined);
  assert.throws(() => briefSources({ sourceUrl: 'file:///not-public' }));
  assert.throws(() => briefSources({ sourceKeyPoints: ['x'.repeat(301)] }));
  assert.deepEqual(parseStoryboard('A & B\r\nOne line\r\n  \r\nTwo'), [{ title: 'A & B', body: 'One line' }, { title: 'Two', body: '' }]);
  for (const invalid of ['', 'x'.repeat(81), 'Title\n' + 'x'.repeat(201), 'Slide\n\n'.repeat(11)]) {
    assert.throws(() => parseStoryboard(invalid), { status: 400 });
  }
});

test('CLI rejects typos before production and existing outputs before reading the input', async t => {
  for (const args of [
    ['create', 'Intro', '--review-scrit'], ['create', '--review-script=true'],
    ['create', 'Intro', '--vertical'], ['create', '--from-url='], ['create', '--length'],
    ['storyboard', '--image'], ['storyboard', '--output='], ['export-pack', 'clip', '--zip']
  ]) assert.throws(() => parseArgs(args), /--/);
  assert.equal(parseArgs(['-h']).flags.help, true);
  assert.equal(parseArgs(['--review-script', 'create', 'Intro']).flags['review-script'], true);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yaa-dest-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [command, flag, name] of [['storyboard', '--output', 'cut.mp4'], ['export-pack', '--zip', 'review.zip']]) {
    const output = path.join(root, name);
    await fs.writeFile(output, 'keep this');
    await assert.rejects(main([command, 'missing', flag, output]), /Output already exists/);
    assert.equal(await fs.readFile(output, 'utf8'), 'keep this');
  }
});

test('Metadata keeps paragraphs, deduplicates tags and only suggests usable chapter times', () => {
  const fields = normalizeYouTubeMetadata({
    title: 'A\nbridge', description: 'First\r\n\r\nNext\tline.\u0001\n\n00:00 Opening', tags: ['#Bridge', 'bridge', '橋']
  });
  assert.equal(fields.title, 'A bridge');
  assert.equal(fields.description, 'First\n\nNext line.\n\n00:00 Opening');
  assert.deepEqual(fields.tags, ['Bridge', '橋']);
  assert.equal(validateYouTubeMetadata({ title: 'A < B' }).valid, false);
  assert.equal(validateYouTubeMetadata({ title: 'Clip', description: 'x'.repeat(5001) }).valid, false);
  const long = Array.from({ length: 5 }, (_, i) => i + ' ' + 'a'.repeat(97));
  assert.deepEqual(normalizeTags([...long, 'Z', 'extra', '橋']), [...long.slice(0, 4), 'extra', '橋']);
  const scenes = [
    { label: 'Hook', duration: 5 }, { label: 'Introduction', duration: 6.8 },
    { label: 'Towers', duration: 53.2 }, { label: 'Cables', duration: 10 }, { label: 'Call to action', duration: 2 }
  ];
  assert.deepEqual(suggestChapters(scenes).map(item => item.time + ' ' + item.title),
    ['00:00 Introduction', '00:12 Towers', '01:05 Cables']);
  assert.deepEqual(suggestChapters(scenes.slice(0, 3)), []);
  assert.deepEqual(suggestChapters([{ label: 'A', duration: 10 }, { label: 'B', duration: 10 }, { label: 'C', duration: 9.9 }]), []);
  assert.deepEqual(suggestChapters([...scenes, { duration: NaN }]), []);
  const [missing] = buildInitialSceneManifest({ assets: { video: { visualAssets: ['placeholder.info'] } } });
  assert.equal(missing.status, 'missing_asset');
});

test('Local covers keep the real title and render distinct JPEG variants with no temporary files', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yaa-covers-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const designer = new ThumbnailDesignerAgent({ saveThumbnail: async () => {} }, {}, { dataRoot: root });
  await designer.initialize();
  const title = 'Gardens & greenhouses < 30 m²';
  const cover = await designer.generateThumbnail({ title, metadata: { strategy: { contentType: 'Tutorial' } } });
  const variants = await designer.generateABVariants(cover.concept);
  assert.equal(variants.length, 3);
  const images = [];
  for (const { path: file, concept } of [cover, ...variants]) {
    assert.equal(concept.primaryText, title);
    const jpeg = await fs.readFile(file);
    const { width, height, format } = await sharp(jpeg).metadata();
    assert.deepEqual([width, height, format], [1280, 720, 'jpeg']);
    assert.ok(!images.some(image => image.equals(jpeg)));
    images.push(jpeg);
  }
  assert.equal((await fs.readdir(designer.outputDir)).length, 4);
});

test('Disabling captions creates neither subtitles nor a burn-in filter', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yaa-captions-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const captions = await writeCaptionArtifacts([{ scriptText: 'Hello' }], 3, path.join(root, 'clip'), { styleId: 'none' });
  assert.equal(captions.srtPath, null);
  assert.equal(captions.burnFilter, null);
  assert.deepEqual(await fs.readdir(root), []);
});

test('An isolated channel ignores account-wide provider keys', t => {
  const original = process.env;
  process.env = { ...original, OPENAI_API_KEY: 'unused', PEXELS_API_KEY: 'unused',
    EDGE_TTS_VOICE: 'unused', MINIMAX_API_KEY: 'unused', LOCAL_TTS_API_KEY: 'unused' };
  t.after(() => { process.env = original; });
  const generator = new AIVideoGenerator({ credentials: {}, allowEnvFallback: false }, { db: {} });
  assert.equal(generator.openai, undefined);
  assert.equal(generator.stockBRoll.isAvailable(), false);
  assert.equal(generator.localTtsKey, undefined);
  assert.equal(generator.buildTTSCandidates('auto').length, 0);
  assert.equal(generator.mediaGeneration.registry.get('minimax_h3').isAvailable(), false);
});

test('The README storyboard keeps all 330 frames across its crossfades', async () => {
  const text = await fs.readFile(path.join(__dirname, '../assets/demo/storyboard.txt'), 'utf8');
  await withStoryboard({ text, backdrop: 'bridge' }, async file => {
    const { stdout } = await runFFmpeg(['-v', 'error', '-i', file, '-map', '0:v:0', '-progress', 'pipe:1', '-f', 'null', '-']);
    assert.equal([...stdout.matchAll(/^frame=(\d+)/gm)].at(-1)[1], '330');
    assert.ok(Math.abs(await getMediaDuration(file) - 11) < 0.02);
  });
});

test('Storyboard voiceover controls the duration and temporary files are removed', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yaa-cut-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const audio = path.join(root, 'track.wav');
  await runFFmpeg(['-f', 'lavfi', '-i', 'sine=duration=3.25', audio]);
  let temporary;
  await withStoryboard({ text: 'One & two\nA < B\n\nThe end', format: 'vertical' }, async file => {
    temporary = file;
    assert.ok(Math.abs(await getMediaDuration(file) - 3.25) < 0.15);
    await runFFmpeg(['-v', 'error', '-i', file, '-map', '0:v', '-map', '0:a', '-f', 'null', '-']);
  }, { audio });
  await assert.rejects(fs.access(temporary), { code: 'ENOENT' });
  await assert.rejects(withStoryboard({ text: 'Title', backdrop: '../private' }, () => {}), { status: 400 });
  const other = path.join(root, 'workspaces', 'other');
  await fs.mkdir(other, { recursive: true });
  await assert.rejects(workspaceMedia(other, root), { status: 403 });
  await assert.rejects(workspaceMedia(audio, other), { status: 403 });
});

test('Reordering updates slide numbers while preserving backdrops, audio and pending visual edits', async t => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yaa-order-'));
  const db = new Database({ dbPath: ':memory:' });
  t.after(async () => {
    await db.close();
    await fs.rm(dataRoot, { recursive: true, force: true });
  });
  await db.initialize();
  const producer = new ProductionManagementAgent(db, { allowEnvFallback: false }, { dataRoot });
  const repair = producer.sceneRepair;
  const generator = producer.aiVideoGenerator;
  const id = 'bridge-order';
  const visualAssets = [path.join(dataRoot, 'red.png'), path.join(dataRoot, 'blue.png')];
  for (const [i, file] of visualAssets.entries()) {
    await sharp({ create: { width: 16, height: 9, channels: 3, background: i ? 'blue' : 'red' } }).png().toFile(file);
  }
  await db.saveProductionData({ id, status: 'ready', timeline: {}, assets: {
    video: { visualAssets }, sceneManifest: { originalOrder: ['wide', 'detail'] }
  } });
  const before = await db.replaceProductionScenes(id, [
    { id: 'wide', label: 'Wide', duration: 5, provider: 'slideshow', audioPath: 'wide.mp3', assetPath: 'old-wide.png' },
    { id: 'detail', label: 'Detail', duration: 5, provider: 'slideshow', audioPath: 'detail.mp3',
      assetPath: 'old-detail.png', status: 'visual_stale' }
  ]);
  const order = ['detail', 'wide'];
  await assert.rejects(repair.reorder(id, ['detail', 'detail']), { status: 400 });
  const render = generator.renderSceneSlide.bind(generator);
  generator.renderSceneSlide = async (bundle, scene, count) => {
    if (scene.id === 'detail') throw new Error('Render failed');
    return render(bundle, scene, count);
  };
  await assert.rejects(repair.reorder(id, order), /Render failed/);
  assert.deepEqual(await db.listProductionScenes(id), before);
  assert.deepEqual(await fs.readdir(path.join(dataRoot, 'assets', 'scenes')), []);
  generator.renderSceneSlide = render;
  await db.updateProductionScene(id, 'detail', { revision: 2 });
  await assert.rejects(db.reorderProductionScenes(id, order, before, new Map()), { status: 409 });
  assert.deepEqual((await db.listProductionScenes(id)).map(s => s.position), [0, 1]);
  const [detail, wide] = await repair.reorder(id, order);
  assert.deepEqual([detail.id, detail.audioPath, detail.status], ['detail', 'detail.mp3', 'visual_stale']);
  assert.deepEqual([wide.id, wide.audioPath, wide.status], ['wide', 'wide.mp3', 'needs_rebuild']);
  const pixel = await sharp(detail.assetPath).extract({ left: 1850, top: 200, width: 1, height: 1 }).raw().toBuffer();
  assert.ok(pixel[2] > pixel[0], 'the blue detail backdrop moved with the scene');
  const restored = await repair.reorder(id, ['wide', 'detail']);
  const prior = await fs.readFile(detail.assetPath);
  assert.ok(!prior.equals(await fs.readFile(restored[1].assetPath)), 'the position marker changed');
});

test('A blocked voice can be repaired locally without old slide text or captions leaking into the cut', async t => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yaa-repair-'));
  const db = new Database({ dbPath: ':memory:' });
  t.after(async () => {
    await db.close();
    await fs.rm(dataRoot, { recursive: true, force: true, maxRetries: 3 });
  });
  await db.initialize();
  const producer = new ProductionManagementAgent(db, { allowEnvFallback: false }, { dataRoot });
  await producer.initialize();
  const generator = producer.aiVideoGenerator;
  generator.generateTTSAudio = async () => { throw new Error('Voice service not available'); };
  const draft = await producer.processContent({
    strategy: { topic: 'Bridge' }, thumbnail: {}, seo: { title: 'Bridge' }, captionStyle: 'none',
    script: { title: 'Bridge', hook: { text: 'First voiceover.' }, mainContent: { sections: [] }, duration: '0:05' }
  });
  await db.saveProductionSnapshot(draft);
  const service = new ExportPackService(db, { outputRoot: path.join(dataRoot, 'exports') });
  await assert.rejects(prepareReviewArchive(service, draft.id), { status: 409 });
  const [scene] = await db.listProductionScenes(draft.id);
  assert.equal(scene.status, 'ready');
  assert.equal(scene.provider, 'slideshow');
  assert.equal(scene.narrationStatus, 'unavailable');
  const revised = 'Start wide and frame the bridge.';
  const repair = producer.sceneRepair;
  const edit = await repair.updateScene(draft.id, scene.id, { scriptText: revised, factualChange: false });
  assert.notDeepEqual(await fs.readFile(scene.assetPath), await fs.readFile(edit.assetPath));
  generator.generateTTSAudio = async (text, file) => {
    assert.equal(text, revised);
    await runFFmpeg(['-f', 'lavfi', '-i', 'sine=duration=2', '-c:a', 'libmp3lame', file]);
    return file;
  };
  await repair.regenerateNarration(draft.id, scene.id, { confirmCost: true });
  const result = await repair.rebuild(draft.id);
  assert.equal(result.captions, null);
  await runFFmpeg(['-v', 'error', '-i', result.finalVideo, '-map', '0:v', '-map', '0:a', '-f', 'null', '-']);
  const bundle = await db.getProductionBundle(draft.id);
  assert.equal(bundle.assets.captions.disabled, true);
  assert.equal(bundle.assets.finalVideo.simulated, false);
  assert.equal(bundle.assets.finalVideo.blockedReason, null);
  assert.equal(bundle.schedule, null);
  assert.match(JSON.stringify(service.buildPlatforms(bundle)), /Start wide and frame/);
  assert.equal(typeof await prepareReviewArchive(service, draft.id), 'function');
  await repair.updateScene(draft.id, scene.id, { duration: 1.4 });
  await assert.rejects(prepareReviewArchive(service, draft.id), /Rebuild edited scenes/);
});

test('Script review survives restart, renders only the approved edit, and exports a private draft', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yaa-editor-'));
  const options = { oneShot: true, dataRoot: path.join(root, 'data'), configRoot: path.join(root, 'config') };
  const env = process.env;
  // Never let a developer's .env select real providers or notification endpoints.
  process.env = Object.fromEntries(Object.entries(env).filter(([key]) =>
    /^(path|systemroot|temp|tmp|home|userprofile|ffmpeg_path|ffprobe_path|windir|lang)$/i.test(key)));
  process.env.API_KEY = 'review-test';
  process.env.LOCAL_LLM_BASE_URL = 'http://127.0.0.1:1/v1';
  let agent, server;
  t.after(async () => {
    server?.closeAllConnections();
    server?.close();
    await agent?.shutdown();
    process.env = env;
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  agent = new YouTubeAutomationAgent(options);
  assert.ok(await agent.initialize());
  assert.equal(agent.scheduler, null);
  await agent.db.setSetting('approval_required', 'false');
  const url = 'https://example.org/bridge';
  const title = 'The bridge in the fog';
  const script = {
    title, hook: 'Where does the cable go?', introduction: 'Look closely at the tower.',
    sections: [{ title: 'The detail', content: ['The first draft.'] }],
    conclusion: 'Return to the wide shot.', cta: 'Try filming this sequence.',
    claims: [{ text: 'The bridge is red.', sourceUrls: [url] }]
  };
  agent.agents.strategy.aiTextService.generateText = async () => JSON.stringify({ topic: title, contentType: 'Story', keywords: ['bridge'] });
  let prompt;
  agent.agents.scriptWriter.aiTextService.generateText = async value => { prompt = value; return JSON.stringify(script); };
  agent.agents.thumbnailDesigner.generateThumbnail = () => assert.fail('media requested before review');
  const job = await agent.startGenerationJob({
    topic: title, reviewScript: true, motionEffect: 'static', captionStyle: 'classic-srt',
    strategyContext: { sourceUrl: url, sourceSummary: 'Imported article notes', sourceKeyPoints: ['Red cable'] }
  });
  const waiting = await agent.waitForGenerationJob(job.id);
  assert.equal(waiting.status, 'awaiting_script', waiting.error);
  assert.match(prompt, /Imported article notes/);
  assert.match(prompt, /Red cable/);
  assert.equal((await agent.db.listGenerationCheckpoints(job.id)).length, 2);
  await agent.db.setSetting('ai_text_model', 'chosen-model');
  await agent.shutdown();

  agent = new YouTubeAutomationAgent(options);
  assert.ok(await agent.initialize());
  for (const service of [agent.agents.strategy, agent.agents.scriptWriter, agent.agents.seoOptimizer, agent.engagement, agent.localization]) {
    assert.equal(service.aiTextService.model, 'chosen-model');
  }
  assert.equal((await agent.db.getGenerationJob(job.id)).status, 'awaiting_script');
  agent.setupAPI();
  server = agent.app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (route, body, key = 'review-test') => fetch(base + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': key }, body: JSON.stringify(body)
  });
  const approval = '/api/jobs/' + job.id + '/approve-script';
  const edited = { ...script, sections: [{ title: 'Follow the cable', content: 'The revised cut follows the cable into the mist.' }],
    reviewId: waiting.details.reviewId, claims: [] };
  assert.equal((await post(approval, edited, 'wrong')).status, 401);
  assert.equal((await post(approval, { ...edited, sections: [] })).status, 400);
  assert.equal((await post(approval, { ...edited, reviewId: 'stale' })).status, 409);
  assert.equal((await post('/api/jobs/' + job.id + '/resume', { stage: 'production' })).status, 409);

  agent.agents.seoOptimizer.aiTextService.generateText = async () => JSON.stringify({
    title, description: 'An example cut that takes the viewer across the bridge.\n\nA second line.', tags: ['fog', 'bridge', 'film']
  });
  let spoken;
  agent.agents.production.aiVideoGenerator.generateTTSAudio = async (text, file) => {
    spoken = text;
    await runFFmpeg(['-f', 'lavfi', '-i', 'sine=duration=6', '-c:a', 'libmp3lame', file]);
    return file;
  };
  const responses = await Promise.all([post(approval, edited), post(approval, edited)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [202, 409]);
  const finished = await agent.waitForGenerationJob(job.id);
  assert.equal(finished.status, 'completed', finished.error);
  assert.match(spoken, /revised cut/);
  assert.doesNotMatch(spoken, /first draft|undefined|hundreds of people|months researching/);
  const bundle = await agent.db.getProductionBundle(finished.production_id);
  assert.equal(bundle.schedule, null);
  assert.equal(bundle.provenance.claims.length, 1);
  assert.equal(bundle.provenance.sources[0].status, 'pending');
  assert.deepEqual(bundle.provenance.claims[0].sourceIds, [bundle.provenance.sources[0].id]);
  assert.equal(bundle.assets.finalVideo.provider.motionEffect, 'static');
  assert.ok(await agent.activation.validRealVideo(bundle));
  const srt = await fs.readFile(bundle.assets.captions.path, 'utf8');
  assert.match(srt, /revised cut/);
  assert.doesNotMatch(srt, /undefined/);
  assert.ok(bundle.scenes.length > 2);
  for (const scene of bundle.scenes) await fs.access(scene.assetPath);
  const seconds = await getMediaDuration(bundle.assets.finalVideo.path);
  assert.ok(Math.abs(seconds - 6) < 0.25, 'duration ' + seconds);
  assert.ok(Math.abs(bundle.scenes.reduce((sum, scene) => sum + scene.duration, 0) - seconds) < 0.25);
  const route = '/api/content/' + bundle.id + '/review.zip';
  assert.equal((await post(route, {}, 'wrong')).status, 401);
  const response = await post(route, {});
  assert.equal(response.status, 200);
  const archive = Buffer.from(await response.arrayBuffer());
  assert.equal(archive.readUInt32LE(0), 0x04034b50);
  for (const asset of ['video.mp4', 'thumbnail.', 'captions.srt', 'youtube.txt', 'distribution.md', 'manifest.json']) {
    assert.ok(archive.includes(asset), asset);
  }
  assert.ok(archive.includes(await fs.readFile(bundle.assets.finalVideo.path)));
  assert.equal((await agent.db.getProductionBundle(bundle.id)).review_status, bundle.review_status);

  // Retrying from the finished production must keep the original editorial boundary.
  agent.agents.strategy.aiTextService.generateText = async () => JSON.stringify({ topic: title, contentType: 'Story', keywords: ['bridge'] });
  agent.agents.scriptWriter.aiTextService.generateText = async () => JSON.stringify(script);
  agent.agents.thumbnailDesigner.generateThumbnail = () => assert.fail('retry skipped review');
  const retry = await post('/api/content/' + bundle.id + '/retry', {});
  assert.equal(retry.status, 202);
  const retryJob = await agent.waitForGenerationJob((await retry.json()).result.id);
  assert.equal(retryJob.status, 'awaiting_script');
  assert.equal(retryJob.details.captionStyle, 'classic-srt');
  assert.equal(retryJob.details.strategyContext.researchSources[0].url, url);
  assert.equal((await post('/api/jobs/' + retryJob.id + '/cancel', {})).status, 200);
  const cancelled = await agent.db.getGenerationJob(retryJob.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal((await post('/api/jobs/' + retryJob.id + '/approve-script', { ...edited, reviewId: retryJob.details.reviewId })).status, 409);
});
