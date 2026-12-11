#!/usr/bin/env node
// npm run docs:screenshots captures the isolated demo. Pass --live only to capture your own data.
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const { withDashboard } = require('../dashboard-preview');

const output = path.join(__dirname, '../../assets/screenshots');

async function save(page, name) {
  await page.evaluate(() => Promise.all([...document.images]
    .filter(img => img.getClientRects().length)
    .map(img => img.decode().catch(() => {}))));
  const png = await page.screenshot({ animations: 'disabled' });
  const image = png.length > 400 * 1024
    ? await sharp(png).png({ compressionLevel: 9, palette: true, quality: 90 }).toBuffer()
    : png;
  await fs.writeFile(path.join(output, name), image);
  console.log(`${name} · ${Math.round(image.length / 1024)} KB`);
}

withDashboard(async page => {
  await fs.mkdir(output, { recursive: true });
  await save(page, 'studio-overview.png');
  await page.click('[data-view="operator"]');
  await save(page, 'studio-operator.png');
  await page.click('[data-view="pipeline"]');
  if (await page.locator('.pipeline-item').count()) {
    await page.locator('.pipeline-item').first().click();
    await page.waitForSelector('#content-dialog[open]');
    await page.waitForFunction(() => {
      const video = document.querySelector('.preview video');
      return !video || video.readyState >= 1 || Boolean(video.error);
    });
    await save(page, 'studio-review.png');
  } else {
    console.warn('Review screenshot skipped. This channel has no productions.');
  }
}, { live: process.argv.includes('--live'), channel: process.env.PLAYWRIGHT_CHANNEL }).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
