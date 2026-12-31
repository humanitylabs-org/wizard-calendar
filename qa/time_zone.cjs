// Settings > Time zone (issue 139) in a real browser, on a phone and in a wide and a narrow desktop window.
//   PORT=28140 SWITCHES_ON=time-zone WIZARD_CORE_DIR=<wizard-ux>/web/core python3 qa/live_fake.py
//   CALENDAR_LIVE_URL=http://127.0.0.1:28140 [CALENDAR_OFF_URL=<one without the switch>] [SHOTS_DIR=<dir>] node qa/time_zone.cjs
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const ON = process.env.CALENDAR_LIVE_URL, OFF = process.env.CALENDAR_OFF_URL, SHOTS = process.env.SHOTS_DIR;
const BKK = 'Asia/Bangkok', NYC = 'America/New_York';
const dayIn = (zone) => new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date());

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH || undefined });
  const open = async (url, width, height) => {
    const page = await browser.newPage({ viewport: { width, height }, timezoneId: 'Europe/London', isMobile: width < 500, hasTouch: width < 500 });
    page.errors = []; page.on('pageerror', (e) => page.errors.push(String(e)));
    await page.goto(url);
    await page.waitForFunction(() => /event/.test(document.querySelector('[data-status]').textContent) || document.querySelector('[data-foot]').textContent.includes('Settings'));
    return page;
  };
  const settings = async (page) => { await page.locator('.bar [data-cals]').click(); await page.locator('[data-rem-minutes]').waitFor(); };
  try {
    for (const [name, w, h] of [['phone', 412, 860], ['desktop', 1440, 900], ['narrow', 900, 800]]) {
      const page = await open(ON, w, h), pick = page.locator('[data-time-zone]'), note = page.locator('[data-time-zone-note]');
      await settings(page);
      assert.equal(await pick.inputValue(), BKK, `${name}: starts on the box's zone`);
      assert.equal(await pick.locator('option[value="UTC"]').count(), 1);
      assert.ok(await pick.evaluate((el) => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.width > 150; }), `${name}: the picker fits`);
      await pick.scrollIntoViewIfNeeded();
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-settings.png` });
      const zoneOnGrid = () => page.evaluate(async () => (await (await fetch('api/events')).json()).timezone);
      const answered = page.waitForResponse((r) => r.url().includes('/api/events'));
      await pick.selectOption(NYC);
      await answered;
      const clock = new Intl.DateTimeFormat('en-GB', { timeZone: NYC, hour: '2-digit' }).format(new Date());
      await page.waitForFunction((c) => document.querySelector('[data-time-zone-note]').textContent.startsWith(`It is ${c}:`), clock);
      assert.equal(await zoneOnGrid(), NYC);
      assert.equal(await page.locator('[data-today-num]').textContent(), String(+dayIn(NYC).slice(8)), `${name}: today is today there`);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-picked.png` });
      await page.route('**/api/time-zone', (r) => r.fulfill({ status: 502, contentType: 'application/json', body: '{"error":"Not saved."}' }));
      await pick.selectOption(BKK);
      await page.waitForFunction(() => document.querySelector('[data-time-zone-note]').textContent === 'Not saved.');
      assert.equal(await pick.inputValue(), NYC, `${name}: a refusal puts the zone back`);
      await page.unroute('**/api/time-zone');
      await page.locator('[data-sheet] [data-close]').click();
      await page.reload(); await settings(page);
      assert.equal(await pick.inputValue(), NYC, `${name}: kept after a reload`);
      await pick.selectOption(BKK);
      await page.waitForFunction(() => !document.querySelector('[data-time-zone]').disabled);
      assert.match(await note.textContent(), /^It is /);
      assert.deepEqual(page.errors, []);
      await page.close();
    }
    if (OFF) {
      const page = await open(OFF, 412, 860);
      await settings(page);
      assert.equal(await page.locator('[data-time-zone]').count(), 0, 'switch off: no picker');
      if (SHOTS) { await page.waitForTimeout(600); await page.screenshot({ path: `${SHOTS}/before.png` }); }
    }
    console.log('time zone picker ok');
  } finally { await browser.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
