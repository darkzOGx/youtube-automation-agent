'use strict';

const sharp = require('sharp');
const path = require('node:path');
const { runFFmpeg } = require('./ffmpeg');

// Pango does the shaping and line breaking. Only the surrounding layout is SVG.
async function typeset(value, color, size, maxWidth, maxHeight, bold = false, align = 'left') {
  const plain = String(value).replace(/\p{Cc}/gu, ' ').trim();
  if (!plain) return null;
  const text = plain.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  for (let px = Math.round(size); px >= 12; px -= 2) {
    // Let the font shrink a little before splitting a word. Very long tokens
    // like URLs always wrap so the intermediate image stays bounded.
    const wrap = px > size * 0.65 && !/\S{24}/u.test(plain) ? 'word' : 'word-char';
    const { data, info } = await sharp({ text: {
      text: '<span foreground="' + color + '">' + text + '</span>',
      font: (bold ? 'Arial Bold ' : 'Arial ') + px,
      width: maxWidth, align, wrap, spacing: Math.round(px * 0.14), rgba: true
    } }).png().toBuffer({ resolveWithObject: true });
    if (info.height <= maxHeight && info.width <= maxWidth) return { input: data, width: info.width, height: info.height };
  }
  throw new Error('Slide text does not fit. Split it into shorter paragraphs.');
}

function backdrop(width, height, index, photo) {
  const palette = ['#007c88', '#254c9b', '#804534', '#514899'];
  const accent = palette[index % palette.length];
  const contours = Array.from({ length: 30 }, (_, i) =>
    '<ellipse cx="86%" cy="34%" rx="' + (80 + i * 20) + '" ry="' + (120 + i * 29) + '"/>'
  ).join('');
  const illustration = '<rect width="100%" height="100%" fill="url(#field)"/>' +
    '<g stroke="#b9ffe3" stroke-opacity=".26" stroke-width="2" fill="none" transform="rotate(32 ' +
    width * 0.86 + ' ' + height * 0.34 + ')">' + contours + '</g>';
  return Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '">' +
    '<defs><radialGradient id="field" cx="90%" cy="24%" r="90%">' +
    '<stop stop-color="' + accent + '"/><stop offset="1" stop-color="#081424"/></radialGradient>' +
    '<linearGradient id="shade" x2="' + (width > height ? '100%' : '0%') + '" y2="' + (width > height ? '0%' : '100%') + '">' +
    '<stop stop-color="#050e19" stop-opacity=".95"/><stop offset=".50" stop-color="#050e19" stop-opacity=".76"/>' +
    '<stop offset="1" stop-color="#050e19" stop-opacity=".08"/></linearGradient></defs>' +
    (photo ? '' : illustration) +
    '<rect width="100%" height="100%" fill="url(#shade)"/></svg>');
}

async function drawSlide(card, index, count, file, { width, height } = { width: 1920, height: 1080 }) {
  const vertical = height > width;
  const unit = Math.min(width, height);
  const left = Math.round(unit * 0.105);
  const maxWidth = Math.floor(width * (vertical ? 0.77 : 0.61));
  const heading = await typeset(card.title, '#ffffff', unit * 0.093, maxWidth, Math.floor(height * 0.33), true);
  const body = await typeset(card.body || '', '#e3edf7', unit * (vertical ? 0.05 : 0.043), maxWidth, Math.floor(height * 0.29));
  const marker = await typeset([index + 1, count].map(n => String(n).padStart(2, '0')).join('   /   '),
    '#a4f7db', unit * 0.032, maxWidth, Math.floor(height * 0.06), true);
  const gap = Math.round(unit * 0.043);
  let top = Math.round(height * (vertical ? 0.46 : 0.51) - ((heading?.height || 0) + (body ? body.height + gap : 0)) / 2);
  const base = card.image
    ? sharp(card.image).rotate().resize(width, height, { fit: 'cover' })
    : sharp({ create: { width, height, channels: 3, background: '#081424' } });
  const layers = [
    { input: backdrop(width, height, index, !!card.image) },
    { input: marker.input, left, top: top - gap - marker.height }
  ];
  for (const line of [heading, body].filter(Boolean)) {
    layers.push({ input: line.input, left, top });
    top += line.height + gap;
  }
  const bar = Math.round(width * (vertical ? 0.76 : 0.4));
  for (let i = 0; i < count; i++) {
    layers.push({
      input: { create: { width: Math.max(1, Math.floor(bar / count) - 6), height: 5, channels: 3, background: i <= index ? '#83f2cc' : '#465468' } },
      left: left + Math.floor(i * bar / count), top: Math.round(height * (vertical ? 0.78 : 0.9))
    });
  }
  await base.composite(layers).flatten().png().toFile(file);
}

async function drawSlides(cards, dir, dimensions) {
  const stills = [];
  for (const [i, card] of cards.entries()) {
    const file = path.join(dir, 'slide-' + i + '.png');
    await drawSlide(card, i, cards.length, file, dimensions);
    stills.push(file);
  }
  return stills;
}

function motionFilter(i, frames, size) {
  const position = 'on/' + frames;
  const zoom = ['1+0.08*' + position, '1.08-0.08*' + position, '1.06'][i % 3];
  const x = i % 3 === 2 ? '(iw-iw/zoom)*' + position : '(iw-iw/zoom)/2';
  return "zoompan=z='" + zoom + "':x='" + x + "':y='(ih-ih/zoom)/2':d=" + frames + ':s=' + size + ':fps=30';
}

// Round cumulative boundaries, not individual slide durations. Dissolves overlap
// the tail of the outgoing card and never subtract time from the narration.
async function renderSlidesToVideo(stills, totalDuration, videoPath, options = {}) {
  if (!stills.length || !Number.isFinite(totalDuration) || totalDuration <= 0) throw new Error('No slides or invalid duration');
  const { width, height } = await sharp(stills[0]).metadata();
  const size = (width & ~1) + 'x' + (height & ~1);
  const motion = (options.motionEffect || process.env.VIDEO_MOTION_EFFECT) !== 'static';
  const weights = options.weights || stills.map(() => 1);
  if (weights.length !== stills.length || weights.some(n => !Number.isFinite(n) || n <= 0)) throw new Error('Invalid slide weights');
  const sum = weights.reduce((a, b) => a + b, 0);
  const totalFrames = Math.round(totalDuration * 30);
  const args = ['-y', '-filter_complex_threads', '2'];
  const filters = [];
  let cursor = 0;
  let elapsed = 0;
  let prev;
  const fade = Math.min(12, Math.floor(totalFrames * Math.min(...weights) / sum / 2));
  if (fade < 1) throw new Error('Audio is too short for this many slides.');
  for (const [i, file] of stills.entries()) {
    elapsed += weights[i];
    const end = Math.round(totalFrames * elapsed / sum);
    const frames = end - cursor + (i < stills.length - 1 ? fade : 0);
    args.push('-i', file);
    const animate = motion ? motionFilter(i, frames, size)
      : 'fps=30,tpad=stop_mode=clone:stop=' + frames + ',trim=end_frame=' + frames;
    // FFmpeg 7 can drop the frame rate after zoompan and setpts. xfade requires a declared constant rate.
    filters.push('[' + i + ':v]scale=' + size + ',setsar=1,' + animate + ',format=yuv444p,settb=1/30,setpts=N,fps=30[s' + i + ']');
    if (i) {
      filters.push(prev + '[s' + i + ']xfade=transition=fade:duration=' + (fade / 30) + ':offset=' + (cursor / 30) + '[mix' + i + ']');
    }
    prev = i ? '[mix' + i + ']' : '[s0]';
    cursor = end;
  }
  filters.push(prev + 'format=yuv420p[out]');
  if (options.audio) args.push('-i', options.audio, '-map', stills.length + ':a:0', '-c:a', 'aac', '-b:a', '192k');
  await runFFmpeg([...args, '-filter_complex', filters.join(';'), '-map', '[out]', '-frames:v', String(totalFrames),
    '-c:v', 'libx264', '-preset', 'veryfast', '-movflags', '+faststart', videoPath], { signal: options.signal });
  return videoPath;
}

module.exports = { typeset, drawSlide, drawSlides, renderSlidesToVideo };
