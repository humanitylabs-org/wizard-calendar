/* "This and following" (issue 111 part 3, contract 1.12 feature `following`, switch full-editing), at phone size and
 * on a wide and a narrow desktop window, on the Google fake's weekly Standup (google-1, Mon 2 Nov 09:00):
 * - On: deleting, editing or dragging a repeat asks This event / This and following / All events; the buttons fit the
 *   sheet. Delete This and following / All events send scope following / series; Edit with This and following sends
 *   this repeat's new times with scope following; Edit with All events sends the details with scope series and no
 *   times (All events is off when the times changed); a drag to Tuesday with This and following sends scope following.
 * - Off: deleting a Google repeat asks nothing and deletes only that one, as before.
 * Run against two qa/live_fake.py (WIZARD_CORE_DIR=<wizard-ux>/web/core): one with SWITCHES_ON=full-editing, one without:
 *   CALENDAR_ON_URL=<on> CALENDAR_OFF_URL=<off> [SHOTS_DIR=dir] node qa/following.cjs */
const {chromium} = require('playwright');
const path = require('node:path'), assert = require('node:assert/strict');
const ON = process.env.CALENDAR_ON_URL || 'http://127.0.0.1:18930', OFF = process.env.CALENDAR_OFF_URL || '';
const shots = process.env.SHOTS_DIR || '';
const G1 = 'live:google:me@gmail.com|primary|google-1';
const LAYOUTS = [['phone', 412, 860, true], ['wide', 1440, 900, false], ['narrow', 900, 800, false]];
(async () => {
  const browserPath = process.env.BROWSER_PATH;
  const browser = await chromium.launch(browserPath ? {headless: true, executablePath: browserPath} : {headless: true, channel: process.env.BROWSER_CHANNEL || 'chrome'});
  const checks = [], errors = [];
  const ctx = async (w, h, mobile) => {
    const c = await browser.newContext({viewport: {width: w, height: h}, isMobile: mobile, hasTouch: mobile});
    await c.clock.setFixedTime(new Date('2026-11-04T10:00:00+07:00'));
    return c;
  };
  const ready = (page) => page.waitForFunction(() => /visible events/.test(document.querySelector('[data-status]')?.textContent || ''));
  const posts = (page) => { const out = []; page.on('request', (r) => { if (r.method() === 'POST' && /api\/live\/(create|update|delete)$/.test(r.url())) out.push([r.url().split('/').pop(), r.postDataJSON()]); }); return out; };
  const hidden = (page) => page.waitForFunction(() => document.querySelector('[data-sheet]').hidden);
  const send = async (page, which) => { await page.waitForSelector('[data-send-ask]'); await page.locator(`[data-send-ask] [data-send="${which}"]`).click(); };
  let loads = 0;
  const openAt = async (page, base, hash) => { await page.goto(`${base}/?load=${++loads}#${hash}`); await ready(page); };
  const openEvent = async (page, base = ON) => {
    await openAt(page, base, `event=${encodeURIComponent(G1)}&day=2026-11-02`);
    await page.waitForSelector('[data-sheet]:not([hidden]) [data-edit]');
  };
  try {
    if (OFF) {
      const c = await ctx(412, 860, true), page = await c.newPage(), sent = posts(page);
      page.on('pageerror', (e) => errors.push(`off: ${e.message}`));
      await openEvent(page, OFF);
      await page.locator('[data-del]').click(); await page.locator('[data-del]').click();
      await hidden(page);
      assert.equal(await page.locator('[data-repeat]').count(), 0, 'switch off: no repeat question');
      assert.deepEqual(sent.at(-1), ['delete', {account: 'live:google:me@gmail.com', calendar_id: 'primary', id: 'google-1'}]);
      checks.push('off: deleting a Google repeat asks nothing and deletes only that one');
      await c.close();
    }
    for (const [name, w, h, mobile] of LAYOUTS) {
      const c = await ctx(w, h, mobile), page = await c.newPage(), sent = posts(page);
      page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));

      // Delete: three choices, and every button fits on the sheet.
      await openEvent(page);
      await page.locator('[data-del]').click(); await page.locator('[data-del]').click();
      await send(page, 'none');
      await page.waitForSelector('[data-repeat="following"]');
      assert.match(await page.locator('[data-repeat-ask]').textContent(), /this and the ones after it, or every repeat\?/);
      const boxes = await page.evaluate(() => [...document.querySelectorAll('[data-repeat]')].map((b) => {
        const r = b.getBoundingClientRect(), s = b.closest('.sheet').getBoundingClientRect();
        return {t: b.textContent, in: r.left >= s.left - 0.5 && r.right <= s.right + 0.5 && r.bottom <= innerHeight, cut: b.scrollWidth > b.clientWidth + 1};
      }));
      assert.deepEqual(boxes.map((b) => b.t), ['Cancel', 'All events', 'This and following', 'This event']);
      assert.ok(boxes.every((b) => b.in && !b.cut), `${name}: every button fits: ${JSON.stringify(boxes)}`);
      if (shots && name === 'phone') await page.screenshot({path: path.join(shots, 'following-delete.png')});
      await page.locator('[data-repeat="following"]').click(); await hidden(page);
      assert.deepEqual(sent.at(-1), ['delete', {account: 'live:google:me@gmail.com', calendar_id: 'primary', id: 'google-1', scope: 'following', send_updates: 'none'}]);
      await page.waitForFunction(() => /This and following deleted/.test(document.body.textContent));
      await openEvent(page);
      await page.locator('[data-del]').click(); await page.locator('[data-del]').click();
      await send(page, 'none'); await page.locator('[data-repeat="all"]').click(); await hidden(page);
      assert.equal(sent.at(-1)[1].scope, 'series');
      checks.push(`${name}: Delete asks This event / This and following / All events (all fit) and sends scope following / series`);

      // Edit the title and time from this repeat on: This and following sends this repeat's new times.
      await openEvent(page); await page.locator('[data-edit]').click();
      await page.waitForSelector('[data-form]');
      await page.fill('[data-form] [name=title]', 'Standup (new room)');
      await page.fill('[data-form] [name=start]', '10:00'); await page.fill('[data-form] [name=end]', '10:15');
      await page.locator('[data-form] [type=submit]').click(); await send(page, 'none');
      await page.waitForSelector('[data-repeat="following"]');
      assert.equal(await page.locator('[data-repeat="all"]').isDisabled(), true, 'All events keeps every repeat\'s times');
      assert.match(await page.locator('[data-repeat-ask]').textContent(), /To move every repeat, drag it/);
      if (shots && name === 'phone') await page.screenshot({path: path.join(shots, 'following-edit.png')});
      await page.locator('[data-repeat="following"]').click(); await hidden(page);
      let up = sent.at(-1)[1];
      assert.deepEqual([up.scope, up.id, up.title, up.start, up.end, up.time_zone, up.send_updates],
        ['following', 'google-1', 'Standup (new room)', '2026-11-02T10:00', '2026-11-02T10:15', 'Asia/Bangkok', 'none']);
      await page.waitForFunction(() => /This and following saved/.test(document.body.textContent));
      // Details only, All events: every repeat, no times sent.
      await openEvent(page); await page.locator('[data-edit]').click();
      await page.waitForSelector('[data-form]');
      await page.fill('[data-form] [name=title]', 'Standup all');
      await page.locator('[data-form] [type=submit]').click(); await send(page, 'all');
      await page.waitForSelector('[data-repeat="all"]:not([disabled])'); await page.locator('[data-repeat="all"]').click(); await hidden(page);
      up = sent.at(-1)[1];
      assert.deepEqual([up.scope, up.title, 'start' in up, 'end' in up], ['series', 'Standup all', false, false]);
      // This event: as before (no scope).
      await openEvent(page); await page.locator('[data-edit]').click();
      await page.waitForSelector('[data-form]');
      await page.fill('[data-form] [name=title]', 'Just this one');
      await page.locator('[data-form] [type=submit]').click(); await send(page, 'all');
      await page.locator('[data-repeat="one"]').click(); await hidden(page);
      assert.equal('scope' in sent.at(-1)[1], false);
      checks.push(`${name}: Edit with This and following sends this repeat's new times; All events (times unchanged) the details only; This event as before`);

      // Drag to Tuesday, This and following (desktop mouse).
      if (!mobile) {
        await openAt(page, ON, 'day=2026-11-02');
        await page.locator('[data-mode="week"]').click();
        const blk = page.locator(`[data-tin] .blk[data-ev="${G1}"]`);
        await blk.waitFor(); await blk.scrollIntoViewIfNeeded();
        const bb = await blk.boundingBox();
        const tue = await page.evaluate(() => { const r = document.querySelector('[data-tin] .col[data-col="2026-11-03"]').getBoundingClientRect(); return r.left + r.width / 2; });
        const x0 = bb.x + 5, y0 = bb.y + Math.min(5, bb.height / 2);
        await page.mouse.move(x0, y0); await page.mouse.down();
        for (let i = 1; i <= 8; i++) await page.mouse.move(x0 + (tue - x0) * i / 8, y0);
        await page.mouse.up();
        await page.waitForSelector('[data-repeat="following"]');
        await page.locator('[data-repeat="following"]').click();
        await page.waitForFunction(() => /This and following moved/.test(document.body.textContent));
        const mv = sent.at(-1)[1];
        assert.deepEqual([mv.scope, mv.id, mv.start, mv.end, mv.time_zone], ['following', 'google-1', '2026-11-03T09:00', '2026-11-03T09:15', 'Asia/Bangkok']);
        checks.push(`${name}: dragging a Monday repeat to Tuesday with This and following moves it and the later ones`);
      }
      await c.close();
    }
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ok: true, checks}, null, 2));
  } catch (err) {
    console.log(JSON.stringify({ok: false, checks, errors, error: String(err.stack || err)}, null, 2));
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
})();
