const crypto = require('crypto');
const { Logger } = require('./logger');

const DEFAULT_CACHE_TTL_MS = 180 * 60 * 1000; // 3 hours to budget YouTube quota
const OUTLIER_THRESHOLD = 2.5;

function median(values = []) {
  const sorted = values
    .map(Number)
    .filter(n => Number.isFinite(n) && n >= 0)
    .sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function clamp(value, min = 0, max = 100) {
  return Math.min(max, Math.max(min, Number(value) || 0));
}

function tokenize(value = '') {
  return new Set(
    String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(word => word.length >= 3)
  );
}

function overlapScore(textA, textB) {
  const a = tokenize(textA);
  const b = tokenize(textB);
  if (!a.size || !b.size) return null;
  let hits = 0;
  for (const token of a) {
    if (b.has(token)) hits++;
  }
  return Math.round(clamp((hits / Math.min(a.size, b.size)) * 100));
}

function makeFingerprint(sourceType, key) {
  return crypto
    .createHash('sha1')
    .update(`${sourceType}:${String(key || '').trim().toLowerCase()}`)
    .digest('hex')
    .slice(0, 20);
}

class OpportunityRadarService {
  constructor(db, credentials = null, options = {}) {
    this.db = db;
    this.credentials = credentials;
    this.logger = options.logger || new Logger('OpportunityRadar');
    this.cacheTtlMs = Number(options.cacheTtlMs || DEFAULT_CACHE_TTL_MS);
    this.maxCompetitorChannels = Number(options.maxCompetitorChannels || 5);
    this.youtubeClientOverride = options.youtubeClient || null;
    this.lastScanAt = null;
    this.lastScanSummary = null;
  }

  getYouTubeClient() {
    if (this.youtubeClientOverride) return this.youtubeClientOverride;
    try {
      return this.credentials?.getYouTubeClient ? this.credentials.getYouTubeClient() : null;
    } catch (_error) {
      return null;
    }
  }

  scoreCandidate(candidate, context = {}) {
    const missingSignals = [];
    const signals = { ...(candidate.signals || {}) };

    // 1. Demand score (from real outlier multiplier, views velocity, or audience request count)
    let demand = null;
    if (candidate.outlierMultiplier !== null && candidate.outlierMultiplier !== undefined) {
      // 2.5x -> ~65, 5x -> ~85, 10x+ -> 100
      demand = Math.round(clamp(40 + Math.log2(Math.max(1, candidate.outlierMultiplier)) * 18));
      signals.outlierMultiplier = Number(candidate.outlierMultiplier.toFixed(2));
    } else if (Number.isFinite(candidate.requestCount) && candidate.requestCount > 0) {
      demand = Math.round(clamp(45 + candidate.requestCount * 12));
      signals.audienceRequestCount = candidate.requestCount;
    } else if (Number.isFinite(candidate.views) && candidate.views > 0) {
      demand = Math.round(clamp(30 + Math.log10(Math.max(10, candidate.views)) * 12));
    } else {
      missingSignals.push('demand_evidence');
    }

    // 2. Channel fit score (comparison against active strategy pillars & channel profile)
    const pillarText = [
      context.strategy?.objective || '',
      context.strategy?.audience || '',
      ...(Array.isArray(context.strategy?.contentPillars) ? context.strategy.contentPillars : []),
      context.profile?.goal || '',
      context.profile?.target_audience || ''
    ].join(' ').trim();
    let channelFit = pillarText ? overlapScore(candidate.topic, pillarText) : null;
    if (channelFit === null) {
      missingSignals.push('channel_strategy_fit');
    } else {
      // Boost mildly when topic is a direct audience request from this channel
      if (candidate.sourceType === 'audience_request') channelFit = Math.max(channelFit, 82);
      // Penalize if the channel already covered a nearly identical topic recently
      const alreadyCovered = (context.recentTopics || []).some(recent => (overlapScore(candidate.topic, recent) || 0) >= 75);
      if (alreadyCovered) {
        channelFit = Math.max(15, channelFit - 35);
        signals.recentlyCoveredOverlap = true;
      }
    }

    // 3. Freshness score (age of signal in days)
    let freshness = null;
    if (candidate.publishedAt) {
      const ageDays = Math.max(0.1, (Date.now() - new Date(candidate.publishedAt).getTime()) / 86400000);
      freshness = Math.round(clamp(100 - Math.log2(ageDays + 1) * 14));
      signals.ageDays = Number(ageDays.toFixed(1));
    } else {
      missingSignals.push('freshness_timestamp');
    }

    // 4. Competition score (higher = easier gap / less saturated; only computed from real competition counts)
    let competition = null;
    if (Number.isFinite(candidate.competitorMatches)) {
      competition = Math.round(clamp(92 - candidate.competitorMatches * 12));
      signals.competitorMatches = candidate.competitorMatches;
    } else {
      missingSignals.push('competition_density');
    }

    // 5. Expected outcome score (weighted from available real signals; never invents missing ones)
    const presentParts = [
      demand !== null ? { v: demand, w: 0.45 } : null,
      channelFit !== null ? { v: channelFit, w: 0.25 } : null,
      freshness !== null ? { v: freshness, w: 0.15 } : null,
      competition !== null ? { v: competition, w: 0.15 } : null
    ].filter(Boolean);

    const totalWeight = presentParts.reduce((sum, item) => sum + item.w, 0);
    const overall = totalWeight > 0
      ? Math.round(presentParts.reduce((sum, item) => sum + item.v * item.w, 0) / totalWeight)
      : 0;
    const expectedOutcome = presentParts.length >= 2 ? overall : null;
    if (expectedOutcome === null) missingSignals.push('expected_outcome_model');

    const signalCount = presentParts.length;
    const evidenceConfidence = signalCount >= 3 && (candidate.outlierMultiplier >= 3 || candidate.requestCount >= 3)
      ? 'high'
      : signalCount >= 2
        ? 'medium'
        : 'low';

    return {
      scores: {
        demand,
        channelFit,
        freshness,
        competition,
        expectedOutcome,
        overall
      },
      evidenceConfidence,
      signals,
      missingSignals
    };
  }

  async scanCompetitorOutliers(channelIds = [], context = {}) {
    const youtube = this.getYouTubeClient();
    if (!youtube) {
      return { opportunities: [], skippedReason: 'YouTube Data API credentials not connected' };
    }

    const targets = channelIds.filter(Boolean).slice(0, this.maxCompetitorChannels);
    if (!targets.length) {
      return { opportunities: [], skippedReason: 'No competitor channels configured (set COMPETITOR_CHANNELS)' };
    }

    const found = [];
    for (const channelId of targets) {
      try {
        const searchRes = await youtube.search.list({
          part: 'snippet',
          channelId,
          order: 'date',
          type: 'video',
          maxResults: 15
        });
        const items = searchRes?.data?.items || [];
        const videoIds = items.map(item => item.id?.videoId).filter(Boolean);
        if (!videoIds.length) continue;

        const statsRes = await youtube.videos.list({
          part: 'snippet,statistics',
          id: videoIds.join(',')
        });
        const videos = (statsRes?.data?.items || []).map(video => ({
          videoId: video.id,
          title: video.snippet?.title || '',
          channelTitle: video.snippet?.channelTitle || channelId,
          publishedAt: video.snippet?.publishedAt || null,
          views: Number(video.statistics?.viewCount || 0),
          likes: Number(video.statistics?.likeCount || 0),
          comments: Number(video.statistics?.commentCount || 0)
        })).filter(video => video.title && video.views > 0);

        if (videos.length < 3) continue;
        const channelMedian = median(videos.map(v => v.views));
        if (!channelMedian || channelMedian <= 0) continue;

        for (const video of videos) {
          const multiplier = video.views / channelMedian;
          if (multiplier < OUTLIER_THRESHOLD) continue;
          const ageDays = video.publishedAt
            ? Math.max(1, (Date.now() - new Date(video.publishedAt).getTime()) / 86400000)
            : null;
          const velocity = ageDays ? Number((video.views / ageDays).toFixed(1)) : null;
          const url = `https://www.youtube.com/watch?v=${video.videoId}`;
          const scored = this.scoreCandidate({
            topic: video.title,
            sourceType: 'competitor_outlier',
            outlierMultiplier: multiplier,
            views: video.views,
            publishedAt: video.publishedAt,
            signals: {
              videoId: video.videoId,
              likes: video.likes,
              comments: video.comments
            }
          }, context);

          found.push({
            fingerprint: makeFingerprint('competitor_outlier', video.videoId),
            topic: video.title,
            angle: `Outlier performing ${multiplier.toFixed(1)}x above ${video.channelTitle}'s median (${Math.round(channelMedian).toLocaleString()} views).`,
            sourceType: 'competitor_outlier',
            sourceUrl: url,
            sourceTitle: video.title,
            channelName: video.channelTitle,
            outlierMultiplier: Number(multiplier.toFixed(2)),
            views: video.views,
            channelMedianViews: Math.round(channelMedian),
            velocityViewsPerDay: velocity,
            ...scored,
            provenance: [{
              title: `${video.channelTitle}: ${video.title}`,
              url,
              sourceType: 'video',
              publisher: video.channelTitle,
              notes: `Verified competitor outlier: ${video.views.toLocaleString()} views vs ${Math.round(channelMedian).toLocaleString()} channel median (${multiplier.toFixed(2)}x).`
            }]
          });
        }
      } catch (error) {
        this.logger.warn(`Competitor outlier scan failed for ${channelId}: ${error.message}`);
      }
    }

    return { opportunities: found, skippedReason: null };
  }

  async scanAudienceRequests(context = {}) {
    if (!this.db?.getAllRows) return [];
    const insights = await this.db.getAllRows(
      'SELECT * FROM engagement_insights ORDER BY analyzed_at DESC LIMIT 20'
    ).catch(() => []);

    const requests = [];
    for (const row of insights) {
      let themes = [];
      try { themes = JSON.parse(row.themes || '[]'); } catch (_error) { themes = []; }
      for (const theme of themes) {
        const count = Number(theme.count || theme.mentions || 0);
        const label = String(theme.label || theme.topic || theme.theme || '').trim();
        if (!label || count < 2) continue;
        const scored = this.scoreCandidate({
          topic: label,
          sourceType: 'audience_request',
          requestCount: count,
          publishedAt: row.analyzed_at || row.updated_at,
          signals: {
            sourceVideoId: row.video_id,
            sourceVideoTitle: row.title || null,
            requestCount: count
          }
        }, context);

        requests.push({
          fingerprint: makeFingerprint('audience_request', `${row.video_id}:${label}`),
          topic: label,
          angle: `Requested ${count} times by commenters on "${row.title || row.video_id}".`,
          sourceType: 'audience_request',
          sourceUrl: row.video_id ? `https://www.youtube.com/watch?v=${row.video_id}` : null,
          sourceTitle: row.title || row.video_id || null,
          channelName: context.profile?.channel_name || 'Your audience',
          outlierMultiplier: null,
          views: null,
          channelMedianViews: null,
          velocityViewsPerDay: null,
          ...scored,
          provenance: [{
            title: `Audience comment requests on ${row.title || row.video_id}`,
            url: row.video_id ? `https://www.youtube.com/watch?v=${row.video_id}` : null,
            sourceType: 'other',
            publisher: 'YouTube Comments',
            notes: `${count} real audience comments requested this topic.`
          }]
        });
      }
    }
    return requests;
  }

  async scanSearchDemand(query, context = {}) {
    const cleanQuery = String(query || '').trim();
    if (!cleanQuery) return { opportunities: [], skippedReason: null };
    const youtube = this.getYouTubeClient();
    if (!youtube) {
      return { opportunities: [], skippedReason: 'YouTube Data API credentials not connected' };
    }

    const searchRes = await youtube.search.list({
      part: 'snippet',
      q: cleanQuery,
      order: 'viewCount',
      type: 'video',
      publishedAfter: new Date(Date.now() - 90 * 86400000).toISOString(),
      maxResults: 10
    });
    const videoIds = (searchRes?.data?.items || []).map(item => item.id?.videoId).filter(Boolean);
    if (!videoIds.length) return { opportunities: [], skippedReason: null };

    const statsRes = await youtube.videos.list({
      part: 'snippet,statistics',
      id: videoIds.join(',')
    });
    const videos = (statsRes?.data?.items || []).map(video => ({
      videoId: video.id,
      title: video.snippet?.title || '',
      channelTitle: video.snippet?.channelTitle || 'YouTube creator',
      publishedAt: video.snippet?.publishedAt || null,
      views: Number(video.statistics?.viewCount || 0)
    })).filter(video => video.title && video.views > 0);

    const peerMedian = median(videos.map(v => v.views)) || 1;
    const found = videos.slice(0, 6).map(video => {
      const multiplier = video.views / peerMedian;
      const url = `https://www.youtube.com/watch?v=${video.videoId}`;
      const ageDays = video.publishedAt
        ? Math.max(1, (Date.now() - new Date(video.publishedAt).getTime()) / 86400000)
        : null;
      const scored = this.scoreCandidate({
        topic: video.title,
        sourceType: 'search_trend',
        outlierMultiplier: multiplier >= 1.5 ? multiplier : null,
        views: video.views,
        publishedAt: video.publishedAt,
        competitorMatches: videos.length,
        signals: { searchQuery: cleanQuery, videoId: video.videoId }
      }, context);

      return {
        fingerprint: makeFingerprint('search_trend', `${cleanQuery}:${video.videoId}`),
        topic: video.title,
        angle: `High-performing recent video for "${cleanQuery}" (${video.views.toLocaleString()} views).`,
        sourceType: 'search_trend',
        sourceUrl: url,
        sourceTitle: video.title,
        channelName: video.channelTitle,
        outlierMultiplier: multiplier >= 1.5 ? Number(multiplier.toFixed(2)) : null,
        views: video.views,
        channelMedianViews: Math.round(peerMedian),
        velocityViewsPerDay: ageDays ? Number((video.views / ageDays).toFixed(1)) : null,
        ...scored,
        provenance: [{
          title: `YouTube search signal "${cleanQuery}": ${video.title}`,
          url,
          sourceType: 'video',
          publisher: video.channelTitle,
          notes: `Returned for real YouTube search "${cleanQuery}" with ${video.views.toLocaleString()} views.`
        }]
      };
    });

    return { opportunities: found, skippedReason: null };
  }

  async scan(options = {}) {
    if (!options.force && this.lastScanAt && (Date.now() - this.lastScanAt) < this.cacheTtlMs && !options.query) {
      const cached = await this.listOpportunities({ limit: options.limit || 50 });
      return {
        cached: true,
        scannedAt: new Date(this.lastScanAt).toISOString(),
        opportunities: cached,
        skippedSources: this.lastScanSummary?.skippedSources || []
      };
    }

    const [profile, strategy, historyRows] = await Promise.all([
      this.db.getChannelProfile ? this.db.getChannelProfile() : null,
      this.db.getActiveChannelStrategy ? this.db.getActiveChannelStrategy() : null,
      this.db.getAllRows ? this.db.getAllRows('SELECT topic, title FROM content_history ORDER BY created_at DESC LIMIT 30').catch(() => []) : []
    ]);

    const context = {
      profile,
      strategy,
      recentTopics: historyRows.map(row => `${row.topic || ''} ${row.title || ''}`.trim()).filter(Boolean)
    };

    const competitorChannelIds = Array.isArray(options.competitorChannelIds) && options.competitorChannelIds.length
      ? options.competitorChannelIds
      : String(process.env.COMPETITOR_CHANNELS || '').split(',').map(s => s.trim()).filter(Boolean);

    const skippedSources = [];
    const discovered = [];

    // 1. Competitor outliers
    const compResult = await this.scanCompetitorOutliers(competitorChannelIds, context);
    if (compResult.skippedReason) skippedSources.push({ source: 'competitor_outliers', reason: compResult.skippedReason });
    discovered.push(...compResult.opportunities);

    // 2. Audience comment demand
    const audienceRequests = await this.scanAudienceRequests(context);
    discovered.push(...audienceRequests);

    // 3. Explicit search-term demand (when requested)
    if (options.query) {
      const searchResult = await this.scanSearchDemand(options.query, context);
      if (searchResult.skippedReason) skippedSources.push({ source: 'search_trend', reason: searchResult.skippedReason });
      discovered.push(...searchResult.opportunities);
    }

    // Never persist simulated evidence
    const persisted = [];
    for (const candidate of discovered) {
      if (candidate.simulated === true) continue;
      persisted.push(await this.db.upsertContentOpportunity(candidate));
    }

    this.lastScanAt = Date.now();
    this.lastScanSummary = { skippedSources, discoveredCount: persisted.length };

    const all = await this.listOpportunities({ limit: options.limit || 50 });
    return {
      cached: false,
      scannedAt: new Date(this.lastScanAt).toISOString(),
      discoveredCount: persisted.length,
      opportunities: all,
      skippedSources
    };
  }

  async listOpportunities(options = {}) {
    return this.db.listContentOpportunities(options);
  }

  async approveOpportunity(id, input = {}) {
    if (input.confirmed !== true) {
      const error = new Error('Explicit operator confirmation (confirmed: true) is required before approving an opportunity');
      error.status = 409;
      throw error;
    }
    const existing = await this.db.getContentOpportunity(id);
    if (!existing) {
      const error = new Error('Opportunity not found');
      error.status = 404;
      throw error;
    }

    let promotedIdeaId = existing.promotedIdeaId;
    if (input.promoteToBacklog !== false && !promotedIdeaId && this.db.createContentIdea) {
      const sourceNote = existing.sourceUrl ? ` Source: ${existing.sourceUrl}` : '';
      const outlierNote = existing.outlierMultiplier ? ` (${existing.outlierMultiplier}x competitor outlier)` : '';
      const idea = await this.db.createContentIdea({
        topic: String(input.topic || existing.topic).slice(0, 200),
        angle: input.angle || existing.angle || `Approved from Opportunity Radar${outlierNote}`,
        rationale: `${existing.angle || 'Validated opportunity'}${sourceNote}`.trim(),
        style: input.style || 'explainer',
        status: 'backlog'
      });
      promotedIdeaId = idea.id;
    }

    return this.db.updateContentOpportunity(id, {
      status: 'approved',
      promotedIdeaId,
      reviewerNotes: input.reviewerNotes || 'Approved for editorial planning',
      reviewedAt: new Date().toISOString()
    });
  }

  async dismissOpportunity(id, input = {}) {
    const existing = await this.db.getContentOpportunity(id);
    if (!existing) {
      const error = new Error('Opportunity not found');
      error.status = 404;
      throw error;
    }
    return this.db.updateContentOpportunity(id, {
      status: 'dismissed',
      reviewerNotes: input.reason || input.reviewerNotes || 'Dismissed by operator',
      reviewedAt: new Date().toISOString()
    });
  }

  async getApprovedOpportunitiesForPlanning(limit = 5) {
    return this.db.listContentOpportunities({ status: 'approved', limit });
  }
}

module.exports = {
  OpportunityRadarService,
  median,
  OUTLIER_THRESHOLD
};
