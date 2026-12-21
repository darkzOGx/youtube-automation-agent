const fs = require('fs').promises;
const path = require('path');
const { Logger } = require('./logger');

function cleanText(value = '') {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function truncate(value, limit) {
  const normalized = cleanText(value);
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, Math.max(0, limit - 1)).trim()}…`;
}

function toHashtags(tags = [], extra = [], limit = 7) {
  const merged = [...tags, ...extra]
    .map(tag => String(tag || '').replace(/[^\p{L}\p{N}]+/gu, '').trim())
    .filter(tag => tag.length >= 2);
  const unique = [];
  const seen = new Set();
  for (const tag of merged) {
    const lower = tag.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    unique.push(`#${tag}`);
    if (unique.length >= limit) break;
  }
  return unique;
}

function extractSections(bundle = {}) {
  const sections = [];
  if (bundle.assets?.finalVideo?.provider?.actualProvider === 'scene-repair' && bundle.scenes?.length) {
    return bundle.scenes.filter(scene => scene.scriptText)
      .map(scene => ({ label: scene.label || 'Scene', text: cleanText(scene.scriptText) }));
  }
  const script = bundle.script || {};
  if (script.hook?.text) {
    sections.push({ label: 'Hook', text: cleanText(script.hook.text) });
  }
  for (const section of script.mainContent?.sections || []) {
    const body = typeof section.content === 'string'
      ? section.content
      : Array.isArray(section.content)
        ? section.content.join(' ')
        : (section.items || section.steps || []).map(item => `${item.title || ''}: ${item.description || ''}`).join(' ');
    const combined = cleanText(`${section.title ? `${section.title} — ` : ''}${body}`);
    if (combined) sections.push({ label: section.title || 'Point', text: combined });
  }
  if (script.conclusion?.finalThought) {
    sections.push({ label: 'Takeaway', text: cleanText(script.conclusion.finalThought) });
  }
  if (!sections.length && Array.isArray(bundle.scenes) && bundle.scenes.length) {
    for (const scene of bundle.scenes) {
      if (scene.scriptText) sections.push({ label: scene.label || 'Scene', text: cleanText(scene.scriptText) });
    }
  }
  if (!sections.length && script.fullScript) {
    const sentences = cleanText(script.fullScript).split(/(?<=[.!?])\s+/).filter(Boolean);
    for (let i = 0; i < Math.min(4, sentences.length); i++) {
      sections.push({ label: `Beat ${i + 1}`, text: sentences[i] });
    }
  }
  return sections;
}

class ExportPackService {
  constructor(db, options = {}) {
    this.db = db;
    this.outputRoot = options.outputRoot || path.join(__dirname, '..', 'data', 'exports');
    this.logger = options.logger || new Logger('ExportPack');
  }

  buildPlatforms(bundle, shorts = []) {
    const title = cleanText(bundle.editorData?.title || bundle.seo?.title || bundle.script?.title || bundle.strategy?.topic || 'Untitled video');
    const description = cleanText(bundle.editorData?.description || bundle.seo?.description || '');
    const tags = Array.isArray(bundle.editorData?.tags) && bundle.editorData.tags.length
      ? bundle.editorData.tags
      : (Array.isArray(bundle.seo?.tags) ? bundle.seo.tags : []);
    const sections = extractSections(bundle);
    const hook = sections[0]?.text || title;
    const takeaways = sections.slice(1, 4).map(item => truncate(item.text, 160));
    const youtubeUrl = bundle.schedule?.youtube_url || null;
    const linkLine = youtubeUrl ? `\nFull video: ${youtubeUrl}` : '';

    const shortsHashtags = toHashtags(tags, ['Shorts', 'YouTubeShorts'], 6).join(' ');
    const tiktokHashtags = toHashtags(tags, ['learnontiktok', 'creator'], 6).join(' ');
    const reelsHashtags = toHashtags(tags, ['reels', 'explore'], 8).join(' ');

    // X Thread: strictly <= 280 chars per post
    const xPosts = [];
    xPosts.push(truncate(`${title}\n\n${hook}\n\n🧵👇`, 280));
    sections.slice(1, 5).forEach((section, index) => {
      xPosts.push(truncate(`${index + 2}/ ${section.text}`, 280));
    });
    xPosts.push(truncate(
      `${xPosts.length + 1}/ Key takeaway: ${takeaways[0] || title}${youtubeUrl ? `\n\nWatch the full breakdown: ${youtubeUrl}` : '\n\nBookmark this thread & reply with your take.'}`,
      280
    ));

    const linkedinLines = [
      title,
      '',
      truncate(hook, 240),
      '',
      ...(takeaways.length ? ['Key takeaways:', ...takeaways.map(item => `• ${item}`), ''] : []),
      ...(description ? [truncate(description, 400)] : []),
      ...(youtubeUrl ? ['', `Watch the full video here: ${youtubeUrl}`] : []),
      '',
      'What part surprised you most? Let me know in the comments.',
      '',
      toHashtags(tags, ['YouTube', 'ContentStrategy'], 5).join(' ')
    ];

    return {
      youtubeShorts: {
        platform: 'YouTube Shorts',
        title: truncate(title, 95),
        caption: truncate(`${hook}\n\n${shortsHashtags}${linkLine}`, 4800),
        hashtags: shortsHashtags.split(' ').filter(Boolean),
        clips: shorts.map(clip => ({
          id: clip.id,
          title: clip.title,
          layout: clip.layout,
          captionStyle: clip.captionStyle || 'kinetic-pop',
          status: clip.status,
          outputPath: clip.outputPath || null,
          captionsPath: clip.captionsPath || null,
          duration: clip.duration
        }))
      },
      tiktok: {
        platform: 'TikTok',
        coverText: truncate(title, 48),
        caption: truncate(`${truncate(hook, 140)} ${tiktokHashtags}`, 2200),
        hashtags: tiktokHashtags.split(' ').filter(Boolean),
        recommendedAspectRatio: '9:16',
        recommendedVideoPath: shorts.find(c => c.outputPath)?.outputPath || bundle.assets?.finalVideo?.path || null
      },
      instagramReels: {
        platform: 'Instagram Reels',
        caption: [
          truncate(hook, 180),
          '',
          ...(takeaways.length ? takeaways.map(item => `→ ${truncate(item, 120)}`) : []),
          '',
          'Save this for later & drop your thoughts below.',
          '',
          reelsHashtags
        ].join('\n').trim(),
        hashtags: reelsHashtags.split(' ').filter(Boolean),
        recommendedAspectRatio: '9:16',
        recommendedVideoPath: shorts.find(c => c.outputPath)?.outputPath || bundle.assets?.finalVideo?.path || null
      },
      xThread: {
        platform: 'X (Twitter) Thread',
        postCount: xPosts.length,
        posts: xPosts
      },
      linkedin: {
        platform: 'LinkedIn',
        post: linkedinLines.join('\n').trim()
      }
    };
  }

  renderMarkdown(pack) {
    const lines = [
      `# Multi-Platform Distribution Pack — ${pack.title}`,
      '',
      `- **Production ID:** \`${pack.productionId}\``,
      `- **Generated at:** ${pack.generatedAt}`,
      `- **Primary video:** \`${pack.assets.finalVideo || 'Not yet assembled'}\``,
      `- **Thumbnail:** \`${pack.assets.thumbnail || 'Not available'}\``,
      `- **Captions:** \`${pack.assets.captions || 'Not available'}\``,
      `- **Rendered 9:16 Shorts:** ${pack.assets.renderedShorts.length}`,
      '',
      '---',
      '',
      '## 1. YouTube Shorts',
      '',
      `**Title:** ${pack.platforms.youtubeShorts.title}`,
      '',
      pack.platforms.youtubeShorts.caption,
      '',
      '---',
      '',
      '## 2. TikTok',
      '',
      `**Cover text:** ${pack.platforms.tiktok.coverText}`,
      '',
      pack.platforms.tiktok.caption,
      '',
      '---',
      '',
      '## 3. Instagram Reels',
      '',
      pack.platforms.instagramReels.caption,
      '',
      '---',
      '',
      `## 4. X (Twitter) Thread (${pack.platforms.xThread.postCount} posts)`,
      '',
      ...pack.platforms.xThread.posts.flatMap((post, idx) => [`### Post ${idx + 1}`, '', post, '']),
      '---',
      '',
      '## 5. LinkedIn Post',
      '',
      pack.platforms.linkedin.post,
      ''
    ];
    return lines.join('\n');
  }

  async buildExportPack(productionId, options = {}) {
    const bundle = await this.db.getProductionBundle(productionId);
    if (!bundle) {
      const error = new Error('Production not found');
      error.status = 404;
      throw error;
    }

    const shorts = bundle.shorts || (this.db.listShortClips ? await this.db.listShortClips(productionId) : []);
    const title = cleanText(bundle.editorData?.title || bundle.seo?.title || bundle.script?.title || 'Untitled video');
    const platforms = this.buildPlatforms(bundle, shorts);
    const outputDir = path.join(this.outputRoot, productionId);
    const manifestPath = path.join(outputDir, 'distribution-pack.json');
    const markdownPath = path.join(outputDir, 'DISTRIBUTION_PACK.md');

    const pack = {
      schemaVersion: 1,
      productionId,
      title,
      generatedAt: new Date().toISOString(),
      assets: {
        finalVideo: bundle.assets?.finalVideo?.path || null,
        thumbnail: bundle.assets?.thumbnail?.path || null,
        captions: bundle.assets?.captions?.path || null,
        audio: bundle.assets?.audio?.path || null,
        renderedShorts: shorts.filter(clip => clip.outputPath).map(clip => ({
          id: clip.id,
          title: clip.title,
          layout: clip.layout,
          captionStyle: clip.captionStyle || 'kinetic-pop',
          videoPath: clip.outputPath,
          captionsPath: clip.captionsPath || null
        }))
      },
      platforms,
      outputDir,
      manifestPath,
      markdownPath
    };

    const markdown = this.renderMarkdown(pack);
    if (options.writeFiles !== false) {
      await fs.mkdir(outputDir, { recursive: true });
      await fs.writeFile(manifestPath, `${JSON.stringify(pack, null, 2)}\n`, 'utf8');
      await fs.writeFile(markdownPath, markdown, 'utf8');
      this.logger.info(`Wrote multi-platform export pack to ${outputDir}`);
    }

    return { ...pack, markdown };
  }
}

module.exports = { ExportPackService };
