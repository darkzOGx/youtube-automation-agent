'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { ZipFile } = require('yazl');
const { normalizeTags, suggestChapters } = require('./youtube-metadata-validator');
const { workspaceMedia } = require('./workspace-media');
const { hasRealMp4Signature } = require('./run-receipt-service');

function unavailable() {
  return Object.assign(new Error('Render a real MP4 before downloading a review ZIP.'), { status: 409 });
}

// Validate all assets before committing HTTP headers. Names in the archive
// are fixed here, never supplied by a title, a provider or a filesystem path.
async function prepareReviewArchive(service, productionId) {
  const bundle = await service.db.getProductionBundle(productionId);
  if (!bundle) throw Object.assign(new Error('Production not found'), { status: 404 });
  const { assets, editorData = {}, seo = {} } = bundle;
  const root = path.dirname(service.outputRoot);
  const files = [];
  const omitted = [];

  async function media(file, name, allowed, required = false) {
    if (file) {
      try {
        const resolved = await workspaceMedia(file, root, { legacyThumbnail: name === 'thumbnail' });
        const ext = path.extname(resolved).toLowerCase();
        const stat = await fs.promises.stat(resolved);
        if (allowed.includes(ext) && stat.isFile() && stat.size > 0 &&
            (ext !== '.mp4' || await hasRealMp4Signature(resolved))) {
          files.push({ resolved, name: name + ext, size: stat.size });
          return name + ext;
        }
      } catch (error) {
        if (error.status === 403) throw error;
        if (error.code !== 'ENOENT') throw Object.assign(new Error('Cannot read ' + name), { status: 409 });
      }
    }
    if (required) throw unavailable();
    omitted.push(name);
    return null;
  }

  if (assets.finalVideo?.simulated) throw unavailable();
  if (bundle.scenes?.some(scene => ['needs_rebuild', 'visual_stale', 'generating', 'failed'].includes(scene.status) ||
      ['stale', 'generating'].includes(scene.narrationStatus))) {
    throw Object.assign(new Error('Rebuild edited scenes before downloading a review ZIP.'), { status: 409 });
  }
  const finalVideo = await media(assets.finalVideo?.path, 'video', ['.mp4'], true);
  const variant = editorData.packagingExperiment?.thumbnailVariants?.[editorData.selectedThumbnailVariant];
  const thumbnail = await media(variant?.path || (!assets.thumbnail?.simulated && assets.thumbnail?.path),
    'thumbnail', ['.jpg', '.jpeg', '.png', '.webp']);
  const captions = await media(assets.captions?.path, 'captions', ['.srt']);
  const shorts = [];
  for (const [index, clip] of (bundle.shorts || []).entries()) {
    if (!clip.outputPath || !['rendered', 'approved', 'scheduled', 'published'].includes(clip.status)) continue;
    const base = 'shorts/clip-' + (index + 1);
    const outputPath = await media(clip.outputPath, base, ['.mp4']);
    if (!outputPath) continue;
    const captionsPath = await media(clip.captionsPath, base + '-captions', ['.srt']);
    shorts.push({ ...clip, outputPath, captionsPath });
  }
  const title = editorData.title || seo.title || bundle.script?.title || 'Untitled';
  const description = editorData.description ?? seo.description ?? '';
  const tags = normalizeTags(editorData.tags ?? seo.tags);
  const chapters = bundle.scenes?.every(scene => scene.status === 'ready') &&
      (assets.audio?.measuredSeconds || assets.finalVideo?.provider?.actualProvider === 'scene-repair')
    ? suggestChapters(bundle.scenes) : [];
  const pack = {
    productionId, title, generatedAt: new Date().toISOString(),
    assets: { finalVideo, thumbnail, captions, renderedShorts: shorts },
    platforms: service.buildPlatforms({ ...bundle, assets: { finalVideo: { path: finalVideo, provider: assets.finalVideo.provider } } }, shorts)
  };
  const manifest = {
    productionId, generatedAt: pack.generatedAt, reviewStatus: bundle.review_status || 'unreviewed',
    containsSyntheticMedia: bundle.provenance?.containsSyntheticMedia ?? null,
    youtube: { title, description, tags, suggestedChapters: chapters }, files: files.map(({ name, size }) => ({ name, size })), omitted,
    platforms: pack.platforms
  };
  const copy = [
    'Review copy · Check facts, rights and disclosures before publishing.',
    'Review status: ' + manifest.reviewStatus, '', title, '', description, '', 'Tags: ' + tags.join(', ')
  ].join('\n');

  return async destination => {
    const zip = new ZipFile();
    let active;
    zip.on('error', error => zip.outputStream.destroy(error));
    const done = pipeline(zip.outputStream, destination);
    try {
      zip.addBuffer(Buffer.from(copy), 'youtube.txt');
      if (chapters.length) {
        const lines = chapters.map(chapter => chapter.time + ' ' + chapter.title);
        zip.addBuffer(Buffer.from(lines.join('\n')), 'chapters.txt');
      }
      zip.addBuffer(Buffer.from(service.renderMarkdown(pack)), 'distribution.md');
      zip.addBuffer(Buffer.from(JSON.stringify(manifest, null, 2)), 'manifest.json');
      for (const file of files) {
        zip.addReadStreamLazy(file.name, { size: file.size, compress: false }, callback => {
          active = fs.createReadStream(file.resolved);
          active.on('error', error => zip.outputStream.destroy(error));
          callback(null, active);
        });
      }
      zip.end();
      await done;
    } finally {
      active?.destroy();
      zip.outputStream.destroy();
    }
  };
}

module.exports = { prepareReviewArchive };
