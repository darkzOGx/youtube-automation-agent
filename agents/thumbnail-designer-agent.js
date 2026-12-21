const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const { typeset } = require('../utils/slide-renderer');

const PALETTES = {
  tutorial: ['#061529', '#1950a8', '#ff905c'],
  explainer: ['#0e1029', '#5441bd', '#7af5db'],
  list: ['#251322', '#b72652', '#ffdb70'],
  review: ['#071f25', '#047880', '#ffbc71'],
  story: ['#1c1029', '#894398', '#ffc78c'],
  news: ['#131b2f', '#2748ac', '#8be9ff']
};

function colorsFor(type) {
  const [primary, secondary, accent] = Object.hasOwn(PALETTES, type) ? PALETTES[type] : PALETTES.explainer;
  return { primary, secondary, accent };
}

class ThumbnailDesignerAgent {
  constructor(db, credentials, { dataRoot = path.join(__dirname, '..', 'data') } = {}) {
    this.db = db;
    this.outputDir = path.join(dataRoot, 'thumbnails');
  }

  async initialize() {
    await fs.mkdir(this.outputDir, { recursive: true });
    return true;
  }

  async generateThumbnail(script) {
    const concept = this.generateConcept(script);
    const file = await this.render(concept);
    const thumbnail = {
      path: file, concept,
      prompt: 'Editorial cover for ' + concept.title,
      dimensions: { width: 1280, height: 720 },
      fileSize: (await fs.stat(file)).size,
      createdAt: new Date().toISOString()
    };
    await this.db.saveThumbnail(thumbnail);
    return thumbnail;
  }

  generateConcept(script) {
    const type = String(script.metadata?.strategy?.contentType || '').toLowerCase();
    const title = String(script.title || '').replace(/\s+/g, ' ').trim();
    if (!title) throw new Error('A thumbnail needs a title.');
    return {
      title, primaryText: title,
      secondaryText: Object.hasOwn(PALETTES, type) ? type.toUpperCase() : '',
      colors: colorsFor(type), composition: 'split', style: 'editorial'
    };
  }

  // Keep the subject visible at feed size. The lettering goes through the
  // same escaped, measured text renderer as the video, never into SVG markup.
  async createThumbnail(concept) {
    const { primary, secondary, accent } = concept.colors;
    const centered = concept.composition === 'centered';
    const rings = Array.from({ length: 10 }, (_, i) =>
      `<circle r="${172 + 44 * i}" stroke="${accent}" stroke-width="${i ? 2 : 8}" opacity="${0.55 - 0.05 * i}" fill="none"/>`
    ).join('');
    const play = `<circle r="142" fill="url(#glow)"/>
      <path d="M-32 -65 Q-55 -77 -55 -51 V51 Q-55 77 -32 65 L74 10 Q91 0 74 -10 Z" fill="${primary}"/>`;
    return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720">
      <defs>
        <radialGradient id="sky" cx="86%" cy="36%" r="74%">
          <stop stop-color="${secondary}"/><stop offset="1" stop-color="${primary}"/>
        </radialGradient>
        <linearGradient id="glow" x1="0" x2=".7" y1="0" y2="1">
          <stop stop-color="#fff7e8"/><stop offset=".8" stop-color="${accent}"/>
        </linearGradient>
        <linearGradient id="fade">
          <stop offset=".23" stop-color="${primary}"/><stop offset=".74" stop-color="${primary}" stop-opacity="0"/>
        </linearGradient>
      </defs>
      <rect width="1280" height="720" fill="url(#sky)"/>
      <g transform="translate(${centered ? '1210 70' : '1040 360'})">${rings}${centered ? '' : play}</g>
      <rect width="1280" height="720" fill="${centered ? primary : 'url(#fade)'}" opacity="${centered ? 0.48 : 1}"/>
    </svg>`);
  }

  async addTextOverlay(background, concept) {
    const centered = concept.composition === 'centered';
    const headline = await typeset(concept.primaryText, '#ffffff', 130, centered ? 1060 : 740,
      475, true, centered ? 'center' : 'left');
    const label = await typeset(concept.secondaryText || '', concept.colors.accent, 36, 580, 54, true);
    const offset = label ? label.height + 38 : 0;
    const top = Math.round((720 - headline.height - offset) / 2);
    const layers = [{
      input: headline.input, left: centered ? Math.round((1280 - headline.width) / 2) : 78, top: top + offset
    }];
    if (label) {
      const left = centered ? Math.round((1280 - label.width) / 2) : 78;
      layers.push({ input: label.input, left, top });
    }
    return sharp(background).composite(layers).png().toBuffer();
  }

  async optimizeForYouTube(image, suffix = '') {
    const file = path.join(this.outputDir, 'thumbnail' + suffix + '_' + randomUUID() + '.jpg');
    await sharp(image).jpeg({ quality: 91, progressive: true, chromaSubsampling: '4:4:4' }).toFile(file);
    return file;
  }

  async render(concept, suffix = '') {
    const background = await this.createThumbnail(concept, suffix);
    const overlay = await this.addTextOverlay(background, concept, suffix);
    return this.optimizeForYouTube(overlay, suffix);
  }

  async generateABVariants(concept) {
    // Compare layouts without changing the promise or adding fabricated copy.
    const base = {
      ...concept, primaryText: concept.title || concept.primaryText,
      colors: colorsFor(concept.secondaryText?.toLowerCase()), composition: 'split'
    };
    const variants = [
      ['Color contrast', { ...base, colors: colorsFor(base.colors.primary === PALETTES.list[0] ? 'review' : 'list') }],
      base.secondaryText
        ? ['Headline only', { ...base, secondaryText: '' }]
        : ['Warm palette', { ...base, colors: colorsFor('story') }],
      ['Centered title', { ...base, composition: 'centered' }]
    ];
    const results = [];
    for (const [label, variant] of variants) {
      results.push({ label, path: await this.render(variant, '_experiment_' + (results.length + 1)), concept: variant });
    }
    return results;
  }
}

module.exports = { ThumbnailDesignerAgent };
