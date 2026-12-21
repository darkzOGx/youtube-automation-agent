const { Logger } = require('./logger');

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const BLOCKED_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^0\.0\.0\.0$/,
  /^169\.254\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^\[?::1\]?$/,
  /^\[?fe80:/i,
  /^\[?fc00:/i,
  /^\[?fd/i,
  /\.local$/i,
  /\.internal$/i
];

function assertSafePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch (_error) {
    throw new Error('Please provide a valid http:// or https:// URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Only http:// and https:// URLs are supported');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || BLOCKED_HOST_PATTERNS.some(pattern => pattern.test(hostname))) {
    throw new Error('Private, loopback, and local network URLs cannot be ingested');
  }
  return parsed;
}

function decodeHtmlEntities(input = '') {
  return String(input)
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

function stripHtmlToStructuredText(html = '') {
  const source = String(html || '');
  const titleMatch =
    source.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
    source.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const descMatch =
    source.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i) ||
    source.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i);

  const cleaned = source
    .replace(/<(script|style|noscript|svg|nav|footer|header|aside)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');

  const headings = [];
  const headingRegex = /<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/gi;
  let match;
  while ((match = headingRegex.exec(cleaned)) !== null && headings.length < 10) {
    const text = decodeHtmlEntities(match[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (text.length >= 4 && text.length <= 160) headings.push(text);
  }

  const paragraphs = [];
  const pRegex = /<(?:p|li)[^>]*>([\s\S]*?)<\/(?:p|li)>/gi;
  while ((match = pRegex.exec(cleaned)) !== null && paragraphs.length < 24) {
    const text = decodeHtmlEntities(match[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (text.length >= 30) paragraphs.push(text);
  }

  const plainText = decodeHtmlEntities(cleaned.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();

  return {
    title: decodeHtmlEntities(titleMatch?.[1] || headings[0] || '').replace(/\s+/g, ' ').trim(),
    description: decodeHtmlEntities(descMatch?.[1] || '').replace(/\s+/g, ' ').trim(),
    headings: [...new Set(headings)],
    paragraphs,
    plainText: plainText.slice(0, 12000)
  };
}

function extractMarkdownPoints(markdown = '') {
  const lines = String(markdown || '').split(/\r?\n/);
  const headings = [];
  const bullets = [];
  const paragraphs = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('```') || line.startsWith('![') || line.startsWith('[![')) continue;
    const hMatch = line.match(/^#{1,3}\s+(.+)/);
    if (hMatch) {
      const clean = hMatch[1].replace(/[*_`[\]()]/g, '').trim();
      if (clean.length >= 3 && clean.length <= 140) headings.push(clean);
      continue;
    }
    const bMatch = line.match(/^[-*+]\s+(.+)/);
    if (bMatch) {
      const clean = bMatch[1].replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*_`]/g, '').trim();
      if (clean.length >= 16) bullets.push(clean.slice(0, 220));
      continue;
    }
    if (!line.startsWith('|') && !line.startsWith('>') && line.length >= 40) {
      const clean = line.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*_`]/g, '').trim();
      if (clean.length >= 40) paragraphs.push(clean.slice(0, 320));
    }
  }

  return {
    headings: [...new Set(headings)].slice(0, 10),
    bullets: [...new Set(bullets)].slice(0, 10),
    paragraphs: paragraphs.slice(0, 8)
  };
}

// Keep only evidence fields. Approval, source IDs and review status always
// originate in the Evidence desk, never in an imported brief.
function briefSources(context) {
  const { sourceUrl, sourceTitle, sourceSummary, sourceKeyPoints = [], researchSources = [] } = context;
  if (!Array.isArray(researchSources) || researchSources.length > 30) throw new Error('Supply up to 30 research sources.');
  if (!Array.isArray(sourceKeyPoints) || sourceKeyPoints.length > 10 ||
      sourceKeyPoints.some(point => typeof point !== 'string' || point.length > 300)) {
    throw new Error('Supply up to 10 source points of 300 characters each.');
  }
  const sources = new Map();
  function add(source) {
    if (typeof source?.url !== 'string' || source.url.length > 2048) throw new Error('Each research source needs a public URL.');
    const url = assertSafePublicUrl(source.url);
    if (url.username || url.password) throw new Error('Remove credentials from the source URL.');
    sources.set(url.href, {
      url: url.href,
      title: String(source.title || url.hostname).slice(0, 300),
      publisher: String(source.publisher || url.hostname).slice(0, 200),
      sourceType: ['article', 'video', 'dataset', 'official', 'asset'].includes(source.sourceType) ? source.sourceType : 'other',
      notes: String(source.notes || '').slice(0, 1000)
    });
  }
  for (const source of researchSources) add(source);
  if (sourceUrl) {
    const url = assertSafePublicUrl(sourceUrl);
    add({ url: url.href, title: sourceTitle, notes: sourceSummary,
      sourceType: url.hostname === 'github.com' ? 'official' : 'article' });
  }
  return [...sources.values()];
}

class SourceIngestService {
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.logger = options.logger || new Logger('SourceIngest');
    this.timeoutMs = Number(options.timeoutMs || 15000);
  }

  async fetchText(url, headers = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        headers: {
          'User-Agent': 'youtube-automation-agent/source-ingest',
          ...headers
        },
        signal: controller.signal
      });
      if (!response.ok) {
        throw new Error(`Request to ${url} failed with HTTP ${response.status}`);
      }
      const text = await response.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
        return text.slice(0, MAX_RESPONSE_BYTES);
      }
      return text;
    } finally {
      clearTimeout(timer);
    }
  }

  parseGitHubRepoUrl(parsedUrl) {
    if (!/^(www\.)?github\.com$/i.test(parsedUrl.hostname)) return null;
    const segments = parsedUrl.pathname.split('/').filter(Boolean);
    if (segments.length < 2) return null;
    const owner = segments[0];
    const repo = segments[1].replace(/\.git$/i, '');
    if (['topics', 'explore', 'search', 'settings', 'orgs', 'features'].includes(owner.toLowerCase())) {
      return null;
    }
    return { owner, repo, extraPath: segments.slice(2).join('/') };
  }

  async ingestGitHubRepo(parsedUrl, ghInfo) {
    const { owner, repo } = ghInfo;
    const headers = { Accept: 'application/vnd.github+json' };
    if (process.env.GITHUB_TOKEN) {
      headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    }

    let meta = {};
    try {
      meta = JSON.parse(await this.fetchText(`https://api.github.com/repos/${owner}/${repo}`, headers));
    } catch (error) {
      this.logger.warn(`GitHub metadata lookup fell back to README only: ${error.message}`);
    }

    let readmeText = '';
    const defaultBranch = meta.default_branch || 'main';
    for (const candidate of [
      `https://raw.githubusercontent.com/${owner}/${repo}/${defaultBranch}/README.md`,
      `https://raw.githubusercontent.com/${owner}/${repo}/master/README.md`
    ]) {
      try {
        readmeText = await this.fetchText(candidate);
        if (readmeText.trim()) break;
      } catch (_error) { /* try fallback branch */ }
    }

    const md = extractMarkdownPoints(readmeText);
    const title = meta.full_name || `${owner}/${repo}`;
    const description = meta.description || md.paragraphs[0] || `Open-source repository ${title}`;
    const keyPoints = [
      ...(meta.description ? [meta.description] : []),
      ...(meta.language ? [`Primary language: ${meta.language}`] : []),
      ...(meta.stargazers_count !== undefined ? [`GitHub stars at ingest: ${Number(meta.stargazers_count).toLocaleString()}`] : []),
      ...(Array.isArray(meta.topics) && meta.topics.length ? [`Topics: ${meta.topics.slice(0, 6).join(', ')}`] : []),
      ...md.bullets.slice(0, 6),
      ...md.headings.slice(0, 4)
    ].slice(0, 10);

    const suggestedTopic = `${repo}: ${description}`.slice(0, 180);
    return {
      kind: 'github_repo',
      url: parsedUrl.toString(),
      title,
      suggestedTopic,
      recommendedStyle: 'tutorial',
      recommendedRecipe: 'github-repo-explainer',
      summary: [description, ...md.paragraphs.slice(0, 2)].filter(Boolean).join(' ').slice(0, 900),
      keyPoints,
      headings: md.headings,
      excerpt: readmeText.slice(0, 4000),
      metadata: {
        owner,
        repo,
        stars: meta.stargazers_count ?? null,
        forks: meta.forks_count ?? null,
        language: meta.language || null,
        license: meta.license?.spdx_id || null,
        topics: meta.topics || []
      },
      provenanceSource: {
        title: `GitHub Repository: ${title}`,
        url: parsedUrl.toString(),
        sourceType: 'official',
        publisher: 'GitHub',
        notes: `Ingested from repository metadata and README at ${new Date().toISOString()}.`
      }
    };
  }

  async ingestUrl(rawUrl) {
    const parsedUrl = assertSafePublicUrl(rawUrl);
    const ghInfo = this.parseGitHubRepoUrl(parsedUrl);
    if (ghInfo && (!ghInfo.extraPath || /^tree\//i.test(ghInfo.extraPath))) {
      return this.ingestGitHubRepo(parsedUrl, ghInfo);
    }

    const body = await this.fetchText(parsedUrl.toString(), { Accept: 'text/html, text/markdown, text/plain;q=0.9' });
    const looksLikeHtml = /<(html|head|body|article|main|p|h1)\b/i.test(body);

    if (!looksLikeHtml) {
      const md = extractMarkdownPoints(body);
      const title = md.headings[0] || parsedUrl.hostname;
      const summary = md.paragraphs.slice(0, 2).join(' ').slice(0, 900) || body.slice(0, 500);
      return {
        kind: 'markdown',
        url: parsedUrl.toString(),
        title,
        suggestedTopic: title.slice(0, 180),
        recommendedStyle: 'explainer',
        recommendedRecipe: 'ai-tech-digest',
        summary,
        keyPoints: [...md.bullets, ...md.headings].slice(0, 10),
        headings: md.headings,
        excerpt: body.slice(0, 4000),
        metadata: { host: parsedUrl.hostname },
        provenanceSource: {
          title,
          url: parsedUrl.toString(),
          sourceType: 'article',
          publisher: parsedUrl.hostname,
          notes: `Ingested markdown/text source at ${new Date().toISOString()}.`
        }
      };
    }

    const parsed = stripHtmlToStructuredText(body);
    const title = parsed.title || parsedUrl.hostname;
    const summary = [parsed.description, ...parsed.paragraphs.slice(0, 2)].filter(Boolean).join(' ').slice(0, 900);
    const keyPoints = [...parsed.headings.slice(0, 5), ...parsed.paragraphs.slice(0, 5)].slice(0, 10);

    return {
      kind: 'webpage',
      url: parsedUrl.toString(),
      title,
      suggestedTopic: title.slice(0, 180),
      recommendedStyle: 'explainer',
      recommendedRecipe: 'ai-tech-digest',
      summary: summary || parsed.plainText.slice(0, 600),
      keyPoints,
      headings: parsed.headings,
      excerpt: parsed.plainText.slice(0, 4000),
      metadata: { host: parsedUrl.hostname },
      provenanceSource: {
        title,
        url: parsedUrl.toString(),
        sourceType: 'article',
        publisher: parsedUrl.hostname,
        notes: `Ingested web article at ${new Date().toISOString()}.`
      }
    };
  }

  ingestText({ title, text, sourceUrl = null } = {}) {
    const cleanText = String(text || '').trim();
    if (!cleanText || cleanText.length < 40) {
      throw new Error('Provide at least 40 characters of source text or markdown');
    }
    const md = extractMarkdownPoints(cleanText);
    const resolvedTitle = String(title || md.headings[0] || cleanText.split(/[.!?\n]/)[0] || 'Custom Source Brief').trim().slice(0, 180);
    const keyPoints = [...md.bullets, ...md.headings, ...md.paragraphs].slice(0, 10);
    const safeUrl = sourceUrl ? assertSafePublicUrl(sourceUrl).toString() : null;

    return {
      kind: 'text',
      url: safeUrl,
      title: resolvedTitle,
      suggestedTopic: resolvedTitle,
      recommendedStyle: 'explainer',
      recommendedRecipe: 'ai-tech-digest',
      summary: (md.paragraphs.slice(0, 2).join(' ') || cleanText).slice(0, 900),
      keyPoints,
      headings: md.headings,
      excerpt: cleanText.slice(0, 4000),
      metadata: { characterCount: cleanText.length },
      provenanceSource: safeUrl
        ? {
            title: resolvedTitle,
            url: safeUrl,
            sourceType: 'article',
            publisher: new URL(safeUrl).hostname,
            notes: 'User-provided source brief.'
          }
        : null
    };
  }
}

module.exports = {
  SourceIngestService,
  briefSources,
  assertSafePublicUrl,
  stripHtmlToStructuredText,
  extractMarkdownPoints
};
