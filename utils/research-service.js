const axios = require('axios');
const { Logger } = require('./logger');
const { version } = require('../package.json');

const WIKIPEDIA_API = 'https://en.wikipedia.org/w/api.php';
const COMMONS_API = 'https://commons.wikimedia.org/w/api.php';
// Wikimedia asks automated clients for a descriptive User-Agent; this one names the tool only.
const USER_AGENT = `YouTubeAutomationAgent/${version} (open-source research step; MediaWiki API)`;

// Commercial reuse with modification: public domain, CC0, CC BY and CC BY-SA. NC and ND are excluded.
const ALLOWED_LICENSE = /^(pd\b|pd-|cc0|cc-zero|cc-by-\d|cc-by-sa-\d)/i;
const BLOCKED_LICENSE = /\b(nc|nd)\b|non-?commercial|no-?deriv/i;
// Prompts get only the lead (a 7B model has a 4k-token context); the claim check searches the whole article.
const MAX_ARTICLE_CHARS = 60000;

// The story an article tells, in its own words and order, for the script prompt: section headings and the
// first sentence of each paragraph, every k-th paragraph when it would not fit. A 7B script writer that
// only saw the lead wrote the rest from memory, which no claim check can verify.
const END_SECTIONS = /^==+\s*(See also|References|Notes|Citations|Sources|Further reading|External links|Bibliography)\s*==+$/i;
function storyPassages(text, budget = 9000) {
  const { sentencesOf } = require('./claim-check-service');
  const lines = [];
  for (const raw of String(text || '').split(/\n+/)) {
    const line = raw.trim();
    if (END_SECTIONS.test(line)) break;
    if (/^==/.test(line)) lines.push({ heading: true, text: `## ${line.replace(/=/g, '').trim()}` });
    else if (line) lines.push({ heading: false, text: sentencesOf(line)[0] });
  }
  const size = lines.reduce((sum, item) => sum + item.text.length + 1, 0);
  const step = Math.max(1, Math.ceil(size / budget));
  let paragraph = 0;
  const kept = lines.filter(item => item.heading || paragraph++ % step === 0).map(item => item.text);
  return kept.join('\n').slice(0, budget);
}

// A search for "Great Fire of London in 1666" also returns "Second Great Fire of London" (1940). When the
// topic names a year, every hit after the first must name that year in its first sentence.
function onTopic(topic, extract) {
  const years = String(topic).match(/\b\d{3,4}\b/g);
  if (!years) return true;
  const firstSentence = String(extract).split(/(?<=[.!?])\s+/)[0];
  return years.some(year => new RegExp(`\\b${year}\\b`).test(firstSentence));
}

function stripHtml(value) {
  return String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function commercialLicense(meta = {}) {
  const code = String(meta.License?.value || '').trim();
  const name = stripHtml(meta.LicenseShortName?.value);
  if (BLOCKED_LICENSE.test(`${code} ${name}`)) return null;
  if (ALLOWED_LICENSE.test(code) || /^(public domain|cc0)/i.test(name)) return { code, name: name || code };
  return null;
}

function attributionFor(image) {
  const title = image.title.replace(/^File:/, '').replace(/\.[a-z0-9]+$/i, '');
  if (/^pd|public domain/i.test(`${image.licenseCode} ${image.license}`)) {
    return `"${title}", public domain, via Wikimedia Commons: ${image.pageUrl}`;
  }
  const by = image.artist ? ` by ${image.artist}` : '';
  const licence = image.licenseUrl ? `${image.license} (${image.licenseUrl})` : image.license;
  return `"${title}"${by}, ${licence}, via Wikimedia Commons: ${image.pageUrl}`;
}

class ResearchService {
  constructor(options = {}) {
    this.http = options.http || axios;
    this.logger = options.logger || new Logger('Research');
    this.maxArticles = options.maxArticles || 3;
    this.maxImages = options.maxImages || 8;
  }

  async get(url, params) {
    const response = await this.http.get(url, {
      params: { format: 'json', formatversion: 2, ...params },
      headers: { 'User-Agent': USER_AGENT, 'Api-User-Agent': USER_AGENT },
      timeout: 20000
    });
    return response.data || {};
  }

  // Wikipedia: the best-matching articles, each with its intro as plain text and its URL.
  async wikipediaSources(topic) {
    const data = await this.get(WIKIPEDIA_API, {
      action: 'query', generator: 'search', gsrsearch: topic, gsrlimit: this.maxArticles,
      prop: 'extracts|info', exintro: 1, explaintext: 1, exsentences: 10, inprop: 'url'
    });
    const accessedAt = new Date().toISOString();
    const sources = (data.query?.pages || [])
      .filter(page => page.fullurl && page.extract)
      .sort((a, b) => (a.index || 0) - (b.index || 0))
      .filter((page, position) => position === 0 || onTopic(topic, page.extract))
      .map(page => ({
        url: page.fullurl,
        title: page.title,
        publisher: 'Wikipedia',
        sourceType: 'article',
        accessedAt,
        excerpt: String(page.extract).slice(0, 2000)
      }));
    for (const source of sources) source.text = await this.articleText(source.title).catch(() => '') || source.excerpt;
    // The main article's story for the script writer; the others keep their lead (8k-token context).
    if (sources[0] && sources[0].text !== sources[0].excerpt) sources[0].passages = storyPassages(sources[0].text);
    return sources;
  }

  async articleText(title) {
    const data = await this.get(WIKIPEDIA_API, { action: 'query', prop: 'extracts', explaintext: 1, titles: title });
    return String(data.query?.pages?.[0]?.extract || '').slice(0, MAX_ARTICLE_CHARS);
  }

  // Commons: file candidates whose licence allows commercial reuse, with licence and attribution.
  async commonsImages(topic) {
    const data = await this.get(COMMONS_API, {
      action: 'query', generator: 'search', gsrsearch: `${topic} filetype:bitmap`, gsrnamespace: 6, gsrlimit: 20,
      prop: 'imageinfo', iiprop: 'url|extmetadata|mime', iiurlwidth: 1920
    });
    const images = [];
    for (const page of data.query?.pages || []) {
      const info = page.imageinfo?.[0];
      if (!info || !/^image\/(jpeg|png|webp)$/.test(info.mime || '')) continue;
      const meta = info.extmetadata || {};
      const license = commercialLicense(meta);
      if (!license) continue;
      const image = {
        title: page.title,
        pageUrl: info.descriptionurl,
        fileUrl: info.thumburl || info.url,
        license: license.name,
        licenseCode: license.code,
        licenseUrl: meta.LicenseUrl?.value || null,
        artist: stripHtml(meta.Artist?.value).slice(0, 200) || null,
        credit: stripHtml(meta.Credit?.value).slice(0, 300) || null,
        attributionRequired: meta.AttributionRequired?.value !== 'false'
      };
      image.attribution = attributionFor(image);
      images.push(image);
      if (images.length >= this.maxImages) break;
    }
    return images;
  }

  // Network failures never stop generation: the claim check blocks approval when facts lack sources.
  async gather(topic) {
    const text = String(topic || '').trim();
    if (!text) return { sources: [], images: [], errors: [] };
    const errors = [];
    const settle = async (label, task) => {
      try {
        return await task();
      } catch (error) {
        errors.push(`${label}: ${error.message}`);
        this.logger.warn(`${label} research failed for "${text}": ${error.message}`);
        return [];
      }
    };
    const [sources, images] = await Promise.all([
      settle('Wikipedia', () => this.wikipediaSources(text)),
      settle('Wikimedia Commons', () => this.commonsImages(text))
    ]);
    this.logger.info(`Research for "${text}": ${sources.length} Wikipedia sources, ${images.length} reusable Commons images`);
    return { sources, images, errors };
  }
}

// One credits block for the YouTube description; empty when there are no images.
function imageCredits(images = []) {
  const lines = images.filter(image => image?.attribution).map(image => `• ${image.attribution}`);
  return lines.length ? `IMAGE CREDITS:\n${lines.join('\n')}` : '';
}

module.exports = { ResearchService, commercialLicense, attributionFor, imageCredits, stripHtml, onTopic, storyPassages };
