'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { withDashboard } = require('../scripts/dashboard-preview');

test('Creator dashboard in an isolated workspace', async t => {
  await withDashboard(async page => {
    page.setDefaultTimeout(7000);
    const writes = [];
    page.on('request', request => {
      if (request.method() !== 'GET') writes.push(request.url());
    });

    await t.test('Review and filter the videos shown on Overview', async () => {
      const count = Number(await page.textContent('#stat-review'));
      assert.ok(count >= 3);
      assert.equal(await page.locator('.review-card').count(), 3);
      await page.locator('.review-card img').first().evaluate(img => img.decode());
      await page.click('#stat-review');
      assert.equal(await page.locator('.pipeline-item').count(), count);
      await page.fill('#pipeline-search', 'bridge');
      assert.equal(await page.locator('.pipeline-item').count(), 1);
      await page.selectOption('#pipeline-filter', 'needs_review');
      assert.equal(await page.locator('.pipeline-item').count(), 0);
      await page.goBack();
      await page.waitForSelector('#overview-view.active');
    });

    await t.test('Search opens a video and keyboard navigation preserves its draft', async () => {
      await page.keyboard.press('Control+k');
      await page.fill('.cmdk input', 'Concorde');
      await page.keyboard.press('Enter');
      await page.waitForSelector('#review-details');
      const title = page.locator('#review-details [name=title]');
      await title.fill('Unsaved edits');
      const tabs = page.locator('.review-tabs [role=tab]');
      assert.equal(await tabs.count(), 6);
      await tabs.first().focus();
      for (const key of ['scenes', 'evidence', 'shorts', 'packaging', 'distribution', 'details']) {
        await page.keyboard.press('ArrowRight');
        assert.ok(await page.isVisible(`#review-${key}`));
      }
      assert.equal(await title.inputValue(), 'Unsaved edits');
      assert.ok(await page.isDisabled('[data-approve-content]'));
      await page.keyboard.press('Escape');
    });

    await t.test('Demo supports recipe previews without starting a generation', async () => {
      await page.click('#generate-button');
      await page.locator('[data-select-recipe]').first().click();
      assert.ok(await page.inputValue('#generate-form [name=topic]'));
      assert.ok(await page.isDisabled('#generate-form [type=submit]'));
      assert.ok(await page.isVisible('#generate-dialog #toast'));
      await page.keyboard.press('Escape');
      assert.deepEqual(writes, []);
    });

    await t.test('A dashboard refresh keeps edited fields after focus moves', async () => {
      await page.click('[data-view=settings]');
      await page.fill('#profile-form [name=channelName]', 'New channel name');
      await page.focus('#profile-form [name=goal]');
      await page.click('#approval-required');
      const checked = await page.isChecked('#approval-required');
      const data = page.waitForResponse(r => r.url().endsWith('/api/dashboard'));
      await page.click('#refresh-button');
      await data;
      await page.waitForSelector('#loading:not(.active)', { state: 'attached' });
      assert.equal(await page.inputValue('#profile-form [name=channelName]'), 'New channel name');
      assert.equal(await page.isChecked('#approval-required'), checked);
    });

    await t.test('All views fit the phone viewport with accessible menu controls', async () => {
      await page.setViewportSize({ width: 360, height: 800 });
      const views = await page.locator('.nav-item').evaluateAll(items => items.map(el => el.dataset.view));
      for (const view of views) {
        await page.click('#open-menu');
        await page.click(`[data-view="${view}"]`);
        assert.ok(await page.isVisible(`#${view}-view`));
        assert.equal(await page.getAttribute('#open-menu', 'aria-expanded'), 'false');
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), view);
      }
    });

    await t.test('Calendar uses channel dates across midnight and daylight saving changes', async () => {
      await page.clock.setFixedTime(new Date('2026-03-08T06:01:00Z'));
      await page.click('#open-menu');
      await page.click('[data-view=calendar]');
      await page.evaluate(() => {
        /* global renderCalendar, ui */
        ui.state.schedule = ['2026-03-09T04:30:00Z', '2026-03-09T06:30:00Z'].map((time, i) => ({
          publish_time: time, title: `Release ${i}`, status: 'scheduled', production_id: 'example'
        }));
        renderCalendar(ui.state.schedule);
      });
      const days = page.locator('#calendar-days button:enabled');
      assert.deepEqual(await days.allTextContents(), ['8', '9']);
      await days.first().click();
      assert.equal(await page.locator('#calendar-list .timeline-item').count(), 1);
      assert.match(await page.innerText('#calendar-list'), /Release 0/);
      await page.click('#calendar-all');
      assert.equal(await page.locator('#calendar-list .timeline-item').count(), 2);
    });

    await t.test('Switching channels clears content, selections and edits from the previous workspace', async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.click('[data-view=overview]');
      // Only the isolated demo handles this request. Stub selection so a local
      // API_KEY cannot trigger an interactive prompt during a test.
      await page.route('**/api/workspaces/ai-workflow-lab/select', route => route.fulfill({ json: { success: true } }));
      page.once('dialog', dialog => dialog.dismiss());
      await page.selectOption('#workspace-switcher', 'ai-workflow-lab');
      assert.equal(await page.inputValue('#workspace-switcher'), 'default');
      page.once('dialog', dialog => dialog.accept());
      const reload = page.waitForEvent('domcontentloaded');
      await page.selectOption('#workspace-switcher', 'ai-workflow-lab');
      await reload;
      await page.waitForSelector('.welcome');
      assert.equal(await page.inputValue('#workspace-switcher'), 'ai-workflow-lab');
      assert.equal(await page.locator('.review-card').count(), 0);
      assert.equal(await page.inputValue('#generate-form [name=topic]'), '');
      assert.equal(await page.inputValue('#profile-form [name=channelName]'), 'AI Workflow Lab');
    });
  });
});
