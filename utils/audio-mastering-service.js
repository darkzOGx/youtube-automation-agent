'use strict';

const DEFAULT_LOUDNORM = Object.freeze({
  integratedLufs: -14,
  truePeakDb: -1.5,
  lra: 11
});

const MAX_LEXICON_ENTRIES = 200;

function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function isLoudnormEnabled(settings = {}, options = {}) {
  if (options.loudnorm !== undefined) {
    return options.loudnorm !== false && String(options.loudnorm).toLowerCase() !== 'false';
  }
  if (process.env.AUDIO_LOUDNORM !== undefined) {
    return String(process.env.AUDIO_LOUDNORM).toLowerCase() !== 'false' && process.env.AUDIO_LOUDNORM !== '0';
  }
  if (settings.audio_loudnorm !== undefined) {
    return String(settings.audio_loudnorm).toLowerCase() !== 'false' && settings.audio_loudnorm !== '0';
  }
  return true;
}

function buildLoudnormFilter(options = {}) {
  const integrated = clampNumber(options.integratedLufs ?? process.env.AUDIO_TARGET_LUFS, -30, -9, DEFAULT_LOUDNORM.integratedLufs);
  const truePeak = clampNumber(options.truePeakDb ?? process.env.AUDIO_TRUE_PEAK_DB, -6, -0.5, DEFAULT_LOUDNORM.truePeakDb);
  const lra = clampNumber(options.lra ?? process.env.AUDIO_LRA, 3, 20, DEFAULT_LOUDNORM.lra);
  return `loudnorm=I=${integrated}:TP=${truePeak}:LRA=${lra}`;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parsePronunciationLexicon(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw
      .map(entry => ({
        term: String(entry?.term || '').trim().slice(0, 80),
        spoken: String(entry?.spoken || '').trim().slice(0, 160),
        caseSensitive: Boolean(entry?.caseSensitive)
      }))
      .filter(entry => entry.term && entry.spoken && entry.term !== entry.spoken)
      .slice(0, MAX_LEXICON_ENTRIES);
  }

  const text = String(raw).trim();
  if (!text) return [];

  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsePronunciationLexicon(parsed);
    } catch (_error) {
      // Fall through to line-based parsing
    }
  }

  const entries = [];
  const seen = new Set();
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const match = line.match(/^(.+?)\s*(?:=>|->|=|:)\s*(.+)$/);
    if (!match) continue;
    const term = match[1].trim().slice(0, 80);
    const spoken = match[2].trim().slice(0, 160);
    if (!term || !spoken || term === spoken) continue;
    const dedupeKey = term.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    entries.push({ term, spoken, caseSensitive: /[A-Z]/.test(term) && term === term.toUpperCase() && term.length <= 6 });
    if (entries.length >= MAX_LEXICON_ENTRIES) break;
  }
  return entries;
}

function formatPronunciationLexicon(raw) {
  const entries = parsePronunciationLexicon(raw);
  return entries.map(entry => `${entry.term} = ${entry.spoken}`).join('\n');
}

function applyPronunciationLexicon(text, rawLexicon) {
  const input = String(text ?? '');
  if (!input) return input;
  const entries = parsePronunciationLexicon(rawLexicon);
  if (!entries.length) return input;

  // Match longer phrases before shorter substrings so multi-word names win cleanly.
  const ordered = [...entries].sort((a, b) => b.term.length - a.term.length);
  let output = input;
  for (const entry of ordered) {
    const escaped = escapeRegExp(entry.term);
    const flags = entry.caseSensitive ? 'g' : 'gi';
    const pattern = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, flags);
    output = output.replace(pattern, () => entry.spoken);
  }
  return output;
}

function extractProtectedTerms(rawLexicon) {
  const entries = parsePronunciationLexicon(rawLexicon);
  return entries.map(entry => entry.term);
}

module.exports = {
  DEFAULT_LOUDNORM,
  MAX_LEXICON_ENTRIES,
  isLoudnormEnabled,
  buildLoudnormFilter,
  parsePronunciationLexicon,
  formatPronunciationLexicon,
  applyPronunciationLexicon,
  extractProtectedTerms
};
