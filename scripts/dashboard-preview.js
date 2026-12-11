'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { chromium } = require('playwright');
const { YouTubeAutomationAgent } = require('../index');

// Both the browser tests and the README use the actual dashboard and sandbox seed.
async function withDashboard(run, { live = false, channel } = {}) {
  const agent = new YouTubeAutomationAgent({ demoMode: !live });
  let browser, server;
  try {
    if (!await agent.initialize()) throw new Error('Dashboard initialization failed');
    server = agent.app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    browser = await chromium.launch({ channel });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForFunction(() => document.querySelector('#stat-review').textContent !== '—');
    await page.evaluate(() => document.fonts.ready.then(() => true));
    await run(page);
    if (errors.length) throw new Error(errors.join('\n'));
  } finally {
    await browser?.close();
    if (server) {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
    await agent.shutdown();
    if (agent.demoAssetsDir) {
      const root = path.dirname(agent.demoAssetsDir);
      if (path.dirname(root) === os.tmpdir() && path.basename(root).startsWith(`yaa-demo-${process.pid}-`)) {
        await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}

module.exports = { withDashboard };
