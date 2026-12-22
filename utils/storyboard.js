'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { drawSlides, renderSlidesToVideo } = require('./slide-renderer');
const { checkFFmpeg, ffmpegInstallHint, getMediaDuration } = require('./ffmpeg');

function invalid(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function parseStoryboard(text) {
  if (typeof text !== 'string' || !text.trim()) throw invalid('Enter a heading for the first slide.');
  if (text.length > 3000 || /\p{Cc}/u.test(text.replace(/[\t\r\n]/g, ''))) throw invalid('Use up to 3,000 characters of plain text.');
  const blocks = text.trim().replace(/\r\n?/g, '\n').split(/\n\s*\n/);
  if (blocks.length > 10) throw invalid('Use up to 10 slides per storyboard.');
  return blocks.map((block, i) => {
    const [title, ...lines] = block.trim().split('\n').map(line => line.trim());
    const body = lines.join(' ');
    if (!title || title.length > 80 || body.length > 200) {
      throw invalid('Slide ' + (i + 1) + ' needs a heading of up to 80 characters and up to 200 characters below it.');
    }
    return { title, body };
  });
}

// Only the CLI supplies local files. HTTP input can select bundled artwork by name.
async function withStoryboard({ text, format = 'landscape', backdrop = 'abstract' }, consume, { audio, image, signal } = {}) {
  const cards = parseStoryboard(text);
  if (!['vertical', 'landscape'].includes(format)) throw invalid('Choose vertical or landscape.');
  if (!['abstract', 'bridge', 'concorde', 'subway', 'ocean'].includes(backdrop)) throw invalid('Unknown backdrop.');
  if (!await checkFFmpeg()) throw Object.assign(new Error(ffmpegInstallHint()), { status: 503 });
  const background = image || (backdrop !== 'abstract' && path.join(__dirname, '..', 'assets', 'demo', 'artwork', backdrop + '.jpg'));
  const dimensions = format === 'vertical' ? { width: 720, height: 1280 } : { width: 1280, height: 720 };
  const weights = cards.map(card => Math.max(3, Math.ceil((card.title.length + card.body.length) / 16)));
  const duration = audio ? await getMediaDuration(audio) : weights.reduce((a, b) => a + b, 0);
  if (audio && (duration < cards.length || duration > 1800)) throw invalid('Choose audio between one second per slide and 30 minutes.');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yaa-storyboard-'));
  try {
    signal?.throwIfAborted();
    const stills = await drawSlides(cards.map(card => ({ ...card, image: background })), dir, dimensions);
    const file = path.join(dir, 'storyboard.mp4');
    await renderSlidesToVideo(stills, duration, file, { weights, audio, signal, motionEffect: 'kenburns' });
    return await consume(file);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

module.exports = { parseStoryboard, withStoryboard };
