const { Logger } = require('./logger');

function formatCompactViews(views) {
  const n = Number(views);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M views`;
  if (n >= 1000) return `${Math.round(n / 1000)}K views`;
  return `${n} views`;
}

function formatDurationBadge(seconds) {
  const s = Math.max(0, Math.round(Number(seconds || 0)));
  if (!s) return '8:14';
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function buildNeutralLayoutPeers(keyword = '') {
  const label = keyword ? `Compelling ${keyword}` : 'Related niche video';
  return [
    {
      id: 'sample_peer_1',
      title: `${label} — Sample Competitor Layout Card`,
      channelName: 'Sample Feed Reference A',
      viewsLabel: 'Layout preview only',
      publishedLabel: 'No live YouTube API connected',
      durationLabel: '11:24',
      thumbnailUrl: null,
      accent: '#1d4ed8',
      isSampleLayoutCard: true
    },
    {
      id: 'sample_peer_2',
      title: 'How Top Creators Frame High-Contrast Hooks in Feed',
      channelName: 'Sample Feed Reference B',
      viewsLabel: 'Layout preview only',
      publishedLabel: 'Connect YouTube API for live peers',
      durationLabel: '9:08',
      thumbnailUrl: null,
      accent: '#0f766e',
      isSampleLayoutCard: true
    },
    {
      id: 'sample_peer_3',
      title: 'Why Most Viewers Decide to Click in Under 1.2 Seconds',
      channelName: 'Sample Feed Reference C',
      viewsLabel: 'Layout preview only',
      publishedLabel: 'Visual contrast check',
      durationLabel: '14:32',
      thumbnailUrl: null,
      accent: '#7c2d12',
      isSampleLayoutCard: true
    },
    {
      id: 'sample_peer_4',
      title: 'Side-by-Side Title Truncation & Mobile Legibility Check',
      channelName: 'Sample Feed Reference D',
      viewsLabel: 'Layout preview only',
      publishedLabel: 'Mobile & dark mode test',
      durationLabel: '6:45',
      thumbnailUrl: null,
      accent: '#4c1d95',
      isSampleLayoutCard: true
    }
  ];
}

class FeedSimulatorService {
  constructor(db, credentials = null, options = {}) {
    this.db = db;
    this.credentials = credentials;
    this.youtubeClientOverride = options.youtubeClient || null;
    this.logger = options.logger || new Logger('FeedSimulator');
  }

  getYouTubeClient() {
    if (this.youtubeClientOverride) return this.youtubeClientOverride;
    try {
      return this.credentials?.getYouTubeClient ? this.credentials.getYouTubeClient() : null;
    } catch (_error) {
      return null;
    }
  }

  async fetchLivePeers(keyword, limit = 5) {
    const youtube = this.getYouTubeClient();
    if (!youtube || !keyword) return [];

    try {
      const searchRes = await youtube.search.list({
        part: 'snippet',
        q: keyword,
        type: 'video',
        maxResults: Math.min(8, Math.max(3, limit))
      });
      const items = searchRes?.data?.items || [];
      const ids = items.map(item => item.id?.videoId).filter(Boolean);
      if (!ids.length) return [];

      const statsRes = await youtube.videos.list({
        part: 'snippet,statistics',
        id: ids.join(',')
      });
      return (statsRes?.data?.items || []).map(video => ({
        id: video.id,
        title: video.snippet?.title || 'Untitled video',
        channelName: video.snippet?.channelTitle || 'YouTube channel',
        viewsLabel: formatCompactViews(video.statistics?.viewCount),
        publishedLabel: video.snippet?.publishedAt ? new Date(video.snippet.publishedAt).toISOString().slice(0, 10) : '',
        durationLabel: '',
        thumbnailUrl: video.snippet?.thumbnails?.medium?.url || video.snippet?.thumbnails?.high?.url || null,
        videoUrl: `https://www.youtube.com/watch?v=${video.id}`,
        isSampleLayoutCard: false
      }));
    } catch (error) {
      this.logger.warn(`Live YouTube feed peer lookup failed: ${error.message}`);
      return [];
    }
  }

  async simulateFeed(productionId, options = {}) {
    const bundle = await this.db.getProductionBundle(productionId);
    if (!bundle) {
      const error = new Error('Production not found');
      error.status = 404;
      throw error;
    }

    const profile = this.db.getChannelProfile ? (await this.db.getChannelProfile() || {}) : {};
    const title = bundle.editorData?.title || bundle.seo?.title || bundle.script?.title || bundle.strategy?.topic || 'Untitled video';
    const keyword = String(options.keyword || bundle.strategy?.topic || (bundle.seo?.tags || [])[0] || title).trim().slice(0, 80);
    const totalDuration = Number(bundle.assets?.finalVideo?.duration || 0) ||
      (bundle.scenes || []).reduce((sum, s) => sum + Number(s.duration || 0), 0);

    const livePeers = options.includeLive !== false ? await this.fetchLivePeers(keyword, options.limit || 5) : [];
    const competitors = livePeers.length ? livePeers : buildNeutralLayoutPeers(keyword);
    const packaging = bundle.editorData?.packagingExperiment || {};

    return {
      productionId,
      keyword,
      competitorSource: livePeers.length ? 'youtube_live' : 'layout_preview_only',
      targetVideo: {
        productionId,
        title,
        channelName: profile.channel_name || process.env.CHANNEL_NAME || 'Your Channel',
        durationLabel: formatDurationBadge(totalDuration),
        thumbnailUrl: `/api/content/${encodeURIComponent(productionId)}/asset/thumbnail`,
        titleLength: title.length,
        mobileTruncatesAt60: title.length > 60,
        titleVariants: (packaging.titleVariants || []).map((v, idx) => ({ index: idx, title: v.title })),
        thumbnailVariants: (packaging.thumbnailVariants || []).map((v, idx) => ({
          index: idx,
          label: v.label || `Variant ${idx + 1}`,
          url: `/api/content/${encodeURIComponent(productionId)}/asset/thumbnail?variant=${idx}`
        }))
      },
      competitors,
      checks: [
        {
          id: 'title_length',
          passed: title.length <= 60,
          message: title.length <= 60
            ? `Title (${title.length} chars) fits cleanly on mobile without ellipsis.`
            : `Title (${title.length} chars) truncates on mobile feeds after ~60 characters.`
        },
        {
          id: 'thumbnail_present',
          passed: Boolean(bundle.assets?.thumbnail?.path && !bundle.assets?.thumbnail?.simulated),
          message: bundle.assets?.thumbnail?.path && !bundle.assets?.thumbnail?.simulated
            ? 'Real thumbnail asset loaded for visual contrast check.'
            : 'No verified thumbnail image found yet.'
        }
      ]
    };
  }
}

module.exports = { FeedSimulatorService, formatCompactViews, formatDurationBadge };
