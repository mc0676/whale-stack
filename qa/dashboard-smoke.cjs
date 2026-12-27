// Run with Node and a locally installed playwright-core. No live server or external requests.
const { chromium } = require(process.env.WHALE_PLAYWRIGHT_CORE || 'playwright-core');
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');

async function check(page, name) {
  const errors = [];
  page.on('pageerror', error => errors.push(error.name));
  const dir = path.resolve(__dirname, '..', 'modules', name);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const file = path.resolve(dir, '.' + url.pathname);
    if (url.origin !== 'http://offline.test' || !file.startsWith(dir + path.sep) ||
        !/\.(mjs|html)$/.test(file) || !fs.existsSync(file)) return route.abort();
    return route.fulfill({ path: file, contentType: file.endsWith('.mjs')
      ? 'text/javascript' : 'text/html; charset=utf-8' });
  });
  page.setDefaultTimeout(5000);
  await page.goto('http://offline.test/demo.html');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 860 });
    if (name === 'health-dashboard') {
      const root = page.locator('.whd-root');
      for (const label of ['费用统计', '工具统计', '运行健康']) {
        await root.locator('button').filter({ hasText: label }).first().click();
        assert.ok((await root.locator('[aria-selected=true]').first().innerText()).includes(label));
      }
    } else {
      const root = page.locator('.wmg-root');
      const click = label => root.getByText(label, { exact: true }).first().click();
      if (width < 500) await click('节点列表');
      const search = root.locator('input[aria-label="搜索记忆节点"]');
      await search.fill('ZZZ_FAKE_NO_NODE');
      await click('重置');
      assert.equal(await search.inputValue(), '');
      if (width < 500) await click('星图');
      await root.locator('button[aria-label="放大星图"]').click();
      assert.ok(await root.locator('canvas').first().isVisible());
    }
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    assert.deepEqual(errors, []);
    console.log(name, width, 'passed');
  }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.WHALE_BROWSER_EXE || undefined });
  try {
    for (const name of ['memory-galaxy', 'health-dashboard']) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 860 }, serviceWorkers: 'block' });
      await check(page, name);
      await page.close();
    }
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
