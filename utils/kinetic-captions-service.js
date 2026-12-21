const fs = require('fs').promises;
const path = require('path');

const CAPTION_STYLES = {
  none: { id: 'none', name: 'No captions', description: 'Skip subtitle files and burn-in.', format: 'none' },
  'kinetic-pop': {
    id: 'kinetic-pop',
    name: 'Kinetic Pop (Shorts)',
    description: 'Bold 3-word bursts with gold active-word pop-in animation for Shorts and hooks.',
    format: 'ass',
    wordsPerChunk: 3,
    uppercase: true,
    fontName: 'Arial',
    fontSize9x16: 82,
    fontSize16x9: 64,
    primaryColour: '&H00FFFFFF',
    highlightColour: '&H004DE1FF', // BGR for #FFE14D warm gold
    outlineColour: '&H00000000',
    backColour: '&H64000000',
    borderStyle: 1,
    outline: 6,
    shadow: 2,
    alignment: 2,
    marginV9x16: 340,
    marginV16x9: 95,
    popAnimation: true
  },
  'karaoke-bold': {
    id: 'karaoke-bold',
    name: 'Karaoke Bold',
    description: 'High-contrast cyan active-word highlighting with dark pill backing.',
    format: 'ass',
    wordsPerChunk: 4,
    uppercase: true,
    fontName: 'Arial',
    fontSize9x16: 74,
    fontSize16x9: 58,
    primaryColour: '&H00F2F5F8',
    highlightColour: '&H00E8FF52', // BGR for #52FFE8 mint-cyan
    outlineColour: '&H00000000',
    backColour: '&H9610131A',
    borderStyle: 3,
    outline: 8,
    shadow: 0,
    alignment: 2,
    marginV9x16: 320,
    marginV16x9: 90,
    popAnimation: false
  },
  'clean-bottom': {
    id: 'clean-bottom',
    name: 'Clean Editorial',
    description: 'Readable documentary lower-third captions suited for long-form explainers.',
    format: 'ass',
    wordsPerChunk: 7,
    uppercase: false,
    fontName: 'Arial',
    fontSize9x16: 54,
    fontSize16x9: 48,
    primaryColour: '&H00FFFFFF',
    highlightColour: '&H00FFFFFF',
    outlineColour: '&H00000000',
    backColour: '&H80000000',
    borderStyle: 1,
    outline: 3,
    shadow: 1,
    alignment: 2,
    marginV9x16: 220,
    marginV16x9: 64,
    popAnimation: false
  },
  'classic-srt': {
    id: 'classic-srt',
    name: 'Classic SRT',
    description: 'Standard subtitle track with clean bold outline.',
    format: 'srt',
    wordsPerChunk: 7,
    uppercase: false
  }
};

function listCaptionStyles() {
  return Object.values(CAPTION_STYLES).map(({ id, name, description, format }) => ({
    id,
    name,
    description,
    format
  }));
}

function getCaptionStyle(styleId = 'kinetic-pop') {
  return CAPTION_STYLES[styleId] || CAPTION_STYLES['kinetic-pop'];
}

function isValidCaptionStyle(styleId) {
  return Boolean(styleId && Object.prototype.hasOwnProperty.call(CAPTION_STYLES, styleId));
}

function srtTimestamp(seconds) {
  const ms = Math.max(0, Math.round(Number(seconds || 0) * 1000));
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor((ms % 3600000) / 60000);
  const secs = Math.floor((ms % 60000) / 1000);
  const millis = ms % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
}

function assTimestamp(seconds) {
  const centis = Math.max(0, Math.round(Number(seconds || 0) * 100));
  const hours = Math.floor(centis / 360000);
  const minutes = Math.floor((centis % 360000) / 6000);
  const secs = Math.floor((centis % 6000) / 100);
  const cs = centis % 100;
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAssText(value) {
  return String(value || '')
    .replaceAll('\\', '\\\\')
    .replaceAll('{', '\\{')
    .replaceAll('}', '\\}')
    .replace(/\r?\n/g, ' ')
    .trim();
}

function buildTimedWords(scenes = [], totalDuration = 0) {
  const normalizedScenes = Array.isArray(scenes) ? scenes : [];
  const timedWords = [];

  const totalSceneDuration = normalizedScenes.reduce((sum, scene) => sum + Math.max(0.5, Number(scene?.duration || 0)), 0);
  const targetDuration = Number(totalDuration) > 0 ? Number(totalDuration) : Math.max(1, totalSceneDuration);
  const scale = totalSceneDuration > 0 ? targetDuration / totalSceneDuration : 1;

  let cursor = 0;
  for (const scene of normalizedScenes) {
    const rawText = String(scene?.scriptText || scene?.text || scene?.label || '').trim();
    const sceneDuration = Math.max(0.5, Number(scene?.duration || (targetDuration / Math.max(1, normalizedScenes.length))) * scale);
    const words = rawText.split(/\s+/).filter(Boolean);
    if (!words.length) {
      cursor += sceneDuration;
      continue;
    }

    // Weight word duration mildly by character length so longer words stay readable
    const weights = words.map(word => Math.max(2, word.replace(/[^A-Za-z0-9]/g, '').length + 1));
    const totalWeight = weights.reduce((sum, w) => sum + w, 0);

    let localCursor = cursor;
    for (let index = 0; index < words.length; index++) {
      const slice = sceneDuration * (weights[index] / totalWeight);
      const start = localCursor;
      const end = Math.min(targetDuration, localCursor + slice);
      timedWords.push({ word: words[index], start, end: Math.max(start + 0.08, end) });
      localCursor = end;
    }
    cursor += sceneDuration;
  }

  if (!timedWords.length) {
    const fallback = 'Watch the full video for more.'.split(' ');
    const step = targetDuration / fallback.length;
    fallback.forEach((word, index) => {
      timedWords.push({ word, start: index * step, end: (index + 1) * step });
    });
  }

  return timedWords;
}

function chunkTimedWords(timedWords, wordsPerChunk = 3) {
  const chunks = [];
  const size = Math.max(1, Number(wordsPerChunk) || 3);
  for (let index = 0; index < timedWords.length; index += size) {
    const group = timedWords.slice(index, index + size);
    if (!group.length) continue;
    chunks.push({
      words: group,
      start: group[0].start,
      end: group[group.length - 1].end
    });
  }
  return chunks;
}

function buildSRT(scenes, totalDuration, options = {}) {
  const style = getCaptionStyle(options.styleId || 'classic-srt');
  const timedWords = buildTimedWords(scenes, totalDuration);
  const chunks = chunkTimedWords(timedWords, options.wordsPerChunk || style.wordsPerChunk || 7);

  return chunks.map((chunk, index) => {
    const text = chunk.words.map(item => item.word).join(' ');
    const end = Math.min(chunks[index + 1]?.start ?? (totalDuration || chunk.end), chunk.end);
    return `${index + 1}\n${srtTimestamp(chunk.start)} --> ${srtTimestamp(end)}\n${text}\n`;
  }).join('\n');
}

function buildKineticASS(scenes, totalDuration, options = {}) {
  const style = getCaptionStyle(options.styleId || 'kinetic-pop');
  const width = Number(options.width || 1080);
  const height = Number(options.height || 1920);
  const vertical = height >= width;
  const fontSize = vertical ? (style.fontSize9x16 || 76) : (style.fontSize16x9 || 56);
  const marginV = vertical ? (style.marginV9x16 || 320) : (style.marginV16x9 || 80);
  const marginH = vertical ? 64 : 110;

  const timedWords = buildTimedWords(scenes, totalDuration);
  const chunks = chunkTimedWords(timedWords, style.wordsPerChunk || 3);

  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${style.fontName || 'Arial'},${fontSize},${style.primaryColour || '&H00FFFFFF'},${style.highlightColour || '&H004DE1FF'},${style.outlineColour || '&H00000000'},${style.backColour || '&H64000000'},-1,0,0,0,100,100,0,0,${style.borderStyle || 1},${style.outline ?? 5},${style.shadow ?? 2},${style.alignment || 2},${marginH},${marginH},${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ];

  const events = [];
  const hasWordHighlight = style.highlightColour && style.highlightColour !== style.primaryColour;

  for (const chunk of chunks) {
    if (!hasWordHighlight) {
      const lineText = chunk.words
        .map(item => escapeAssText(style.uppercase ? item.word.toUpperCase() : item.word))
        .join(' ');
      events.push(`Dialogue: 0,${assTimestamp(chunk.start)},${assTimestamp(chunk.end)},Default,,0,0,0,,${lineText}`);
      continue;
    }

    // Emit one tightly synced event per spoken word in the chunk so the active
    // word pops in size and shifts to the accent color cleanly across FFmpeg builds.
    for (let activeIndex = 0; activeIndex < chunk.words.length; activeIndex++) {
      const current = chunk.words[activeIndex];
      const next = chunk.words[activeIndex + 1];
      const eventStart = current.start;
      const eventEnd = next ? next.start : Math.max(current.start + 0.12, chunk.end);
      const popTag = style.popAnimation
        ? '{\\fscx96\\fscy96\\t(0,85,\\fscx104\\fscy104)\\t(85,150,\\fscx100\\fscy100)}'
        : '';

      const renderedWords = chunk.words.map((item, wordIndex) => {
        const token = escapeAssText(style.uppercase ? item.word.toUpperCase() : item.word);
        if (wordIndex === activeIndex) {
          const activePop = style.popAnimation ? '\\fscx112\\fscy112' : '';
          return `{\\c${style.highlightColour}${activePop}}${token}{\\r}`;
        }
        return token;
      }).join(' ');

      events.push(
        `Dialogue: 0,${assTimestamp(eventStart)},${assTimestamp(eventEnd)},Default,,0,0,0,,${popTag}${renderedWords}`
      );
    }
  }

  return `${header.join('\n')}\n${events.join('\n')}\n`;
}

function escapeFFmpegFilterPath(filePath) {
  return path.resolve(filePath)
    .replaceAll('\\', '/')
    .replace(/^([A-Za-z]):/, '$1\\:')
    .replaceAll("'", "\\'");
}

function buildBurnFilter(captionsPath, styleId = 'kinetic-pop') {
  const escaped = escapeFFmpegFilterPath(captionsPath);
  const ext = path.extname(captionsPath).toLowerCase();
  if (ext === '.ass' || (isValidCaptionStyle(styleId) && getCaptionStyle(styleId).format === 'ass' && ext !== '.srt')) {
    return `ass='${escaped}'`;
  }
  return `subtitles='${escaped}':force_style='FontName=Arial,FontSize=18,Bold=1,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=3,Shadow=1,Alignment=2,MarginV=170'`;
}

async function writeCaptionArtifacts(scenes, totalDuration, basePathWithoutExt, options = {}) {
  const style = getCaptionStyle(options.styleId || 'kinetic-pop');
  if (style.id === 'none') return { styleId: 'none', srtPath: null, assPath: null, burnPath: null, burnFilter: null };
  await fs.mkdir(path.dirname(basePathWithoutExt), { recursive: true });

  const srtPath = `${basePathWithoutExt}.srt`;
  const srtContent = buildSRT(scenes, totalDuration, { styleId: style.id });
  await fs.writeFile(srtPath, srtContent, 'utf8');

  let assPath = null;
  if (style.format === 'ass') {
    assPath = `${basePathWithoutExt}.ass`;
    const assContent = buildKineticASS(scenes, totalDuration, {
      styleId: style.id,
      width: options.width,
      height: options.height
    });
    await fs.writeFile(assPath, assContent, 'utf8');
  }

  return {
    styleId: style.id,
    srtPath,
    assPath,
    burnPath: assPath || srtPath,
    burnFilter: buildBurnFilter(assPath || srtPath, style.id)
  };
}

module.exports = {
  CAPTION_STYLES,
  listCaptionStyles,
  getCaptionStyle,
  isValidCaptionStyle,
  buildTimedWords,
  buildSRT,
  buildKineticASS,
  buildBurnFilter,
  escapeFFmpegFilterPath,
  writeCaptionArtifacts
};
