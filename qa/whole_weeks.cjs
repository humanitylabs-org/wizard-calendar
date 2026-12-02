/* Whole-week arrows and the week-start day (issue 89, switch google-week).
 * Switch on: Week shows only ‹ › (each a whole week, no one-day steps, no rolling window), weeks start on Sunday unless
 * Settings > Week starts on says Monday (kept on the box, api/prefs), in Week, Month and the Day strip; Day and 3 Day keep
 * their arrows; swipes and Today still work; the title stays on one line at phone width. Switch off: the old four arrows
 * and a Monday start.
 * Run against two app/server.py copies (CALENDAR_LIVE=off, CALENDAR_DEV_MODE=loopback-single-owner, WIZARD_CORE_DIR):
 *   CALENDAR_ON_URL=<switch on: DATA_DIR/switches.json {"google-week": true}> CALENDAR_OFF_URL=<switch off> node qa/whole_weeks.cjs */
const {chromium} = require('playwright');
const assert = require('node:assert/strict'), path = require('node:path');
const on = process.env.CALENDAR_ON_URL || 'http://127.0.0.1:18931', off = process.env.CALENDAR_OFF_URL || 'http://127.0.0.1:18932';
const shots = process.env.SHOTS_DIR || '';
(async () => {
  const browserPath = process.env.BROWSER_PATH;
  const browser = await chromium.launch(browserPath ? {headless: true, executablePath: browserPath} : {headless: true, channel: process.env.BROWSER_CHANNEL || 'chrome'});
  const checks = [], errors = [];
  const ctxFor = async (vp, touch) => {
    const c = await browser.newContext({viewport: vp, hasTouch: touch, isMobile: touch});
    await c.clock.setFixedTime(new Date('2026-12-02T10:00:00Z')); // Wednesday 2 Dec 2026; that week's Sunday is 29 Nov
    return c;
  };
  const open = async (page, base, m) => {
    await page.addInitScript((m) => localStorage.setItem('wc.mode', m), m || 'week');
    const sw = page.waitForResponse((r) => /\/api\/switches$/.test(r.url()) && r.request().method() === 'GET');
    await page.goto(base + '/');
    await sw;
    await page.waitForTimeout(700);
  };
  const st = (page) => page.evaluate(() => ({
    arrows: [...document.querySelectorAll('[data-go] .nav')].filter((b) => !b.hidden && b.getClientRects().length).map((b) => b.getAttribute('aria-label')),
    cols: [...document.querySelectorAll('[data-tin] .col')].map((c) => c.dataset.col),
    heads: [...document.querySelectorAll('[data-heads] .dhd')].map((c) => c.dataset.dayview),
    month: [...document.querySelectorAll('[data-grid] .wd')].map((w) => w.textContent),
    firstDay: document.querySelector('[data-grid] .day')?.dataset.day,
  }));
  const oneLine = (page) => page.evaluate(() => {
    const t = document.querySelector('[data-month]'), span = [...t.children].find((c) => c.getClientRects().length);
    const cs = getComputedStyle(t), room = t.getBoundingClientRect().width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    return {fits: span.getBoundingClientRect().width <= room + 0.01, single: span.getBoundingClientRect().height < 30, text: span.textContent};
  });
  const week = (s) => [...Array(7)].map((_, i) => { const d = new Date(Date.UTC(...s.split('-').map((x, j) => j === 1 ? x - 1 : +x)) + i * 864e5); return d.toISOString().slice(0, 10); });
  try {
    for (const [vp, touch, label] of [[{width: 412, height: 860}, true, 'phone'], [{width: 1280, height: 860}, false, 'desktop']]) {
      const ctx = await ctxFor(vp, touch), page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(String(e)));
      await open(page, on);
      let s = await st(page);
      assert.deepEqual(s.arrows, ['Previous week', 'Next week'], `${label}: Week shows only ‹ ›`);
      assert.deepEqual(s.cols, week('2026-11-29'), `${label}: Week starts Sunday 29 Nov`);
      const t = await oneLine(page);
      assert.ok(t.fits && t.single, `${label}: title on one line (${JSON.stringify(t)})`);
      if (shots && label === 'phone') await page.screenshot({path: path.join(shots, 'after.png')});
      await page.click('[data-next-month]'); await page.waitForTimeout(200);
      assert.deepEqual((await st(page)).cols, week('2026-12-06'), `${label}: › lands on Sun 6 – Sat 12 Dec`);
      await page.click('[data-prev]'); await page.waitForTimeout(200);
      assert.deepEqual((await st(page)).cols, week('2026-11-29'), `${label}: ‹ goes back to 29 Nov`);
      await page.click('[data-prev]'); await page.waitForTimeout(200);
      assert.deepEqual((await st(page)).cols, week('2026-11-22'), `${label}: ‹ again a whole week back`);
      await page.click('[data-today-btn]'); await page.waitForTimeout(200);
      assert.deepEqual((await st(page)).cols, week('2026-11-29'), `${label}: Today comes back to this week`);
      if (touch) {
        const box = await page.locator('[data-tbody]').boundingBox();
        const swipe = async (x0, x1) => page.evaluate(([x0, x1, y]) => {
          const el = document.querySelector('[data-tbody]');
          const tch = (x) => new Touch({identifier: 1, target: el, clientX: x, clientY: y});
          el.dispatchEvent(new TouchEvent('touchstart', {bubbles: true, touches: [tch(x0)], changedTouches: [tch(x0)]}));
          el.dispatchEvent(new TouchEvent('touchend', {bubbles: true, touches: [], changedTouches: [tch(x1)]}));
        }, [x0, x1, box.y + 100]);
        await swipe(300, 100); await page.waitForTimeout(200);
        assert.deepEqual((await st(page)).cols, week('2026-12-06'), 'swipe left: next whole week');
        await swipe(100, 300); await page.waitForTimeout(200);
        assert.deepEqual((await st(page)).cols, week('2026-11-29'), 'swipe right: previous whole week');
      }
      await page.click('[data-mode="month"]'); await page.waitForTimeout(200);
      s = await st(page);
      assert.equal(s.month[0], 'Sun', `${label}: Month's first column is Sunday`);
      assert.equal(s.firstDay, '2026-11-29', `${label}: December grid starts Sun 29 Nov`);
      await page.click('[data-mode="day"]'); await page.waitForTimeout(200);
      s = await st(page);
      assert.deepEqual(s.arrows, ['Previous day', 'Next day'], `${label}: Day keeps its arrows`);
      assert.equal(s.heads[0], '2026-11-29', `${label}: Day's week strip starts Sunday`);
      await page.click('[data-next-month]'); await page.waitForTimeout(200);
      assert.equal((await st(page)).cols[0], '2026-12-03', `${label}: Day › moves one day`);
      await page.click('[data-mode="3day"]'); await page.waitForTimeout(200);
      s = await st(page);
      assert.deepEqual(s.arrows, ['Back 3 days', 'Forward 3 days'], `${label}: 3 Day keeps its arrows`);
      assert.deepEqual(s.cols, ['2026-12-03', '2026-12-04', '2026-12-05'], `${label}: 3 Day starts on the selected day`);
      await page.click('[data-next-month]'); await page.waitForTimeout(200);
      assert.equal((await st(page)).cols[0], '2026-12-06', `${label}: 3 Day › moves three days`);
      checks.push(`${label}: switch on: Week ‹ › only, whole weeks from Sunday (29 Nov -> 6 Dec -> back), Today${touch ? ', swipes' : ''}; Month and Day strip Sunday-first; Day and 3 Day arrows unchanged; title one line`);
      await ctx.close();
    }
    // Cold load straight into Week when the switches answer before the events (James's phone, 2 Dec kick-back): the
    // phone app's immersive presentation, events held back 1.5 s; also after a reload and a resume (visibilitychange).
    {
      const ctx = await ctxFor({width: 412, height: 860}, true), page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.addInitScript(() => {
        localStorage.setItem('wc.mode', 'week');
        const set = () => { document.documentElement.dataset.presentation = 'immersive'; };
        if (document.documentElement) set(); else new MutationObserver((_, o) => { if (document.documentElement) { set(); o.disconnect(); } }).observe(document, {childList: true});
      });
      await page.route(/\/api\/events/, async (r) => { await new Promise((s) => setTimeout(s, 1500)); await r.continue(); });
      for (const how of ['cold load', 'reload']) {
        if (how === 'cold load') await page.goto(on + '/'); else await page.reload();
        await page.waitForFunction(() => document.querySelectorAll('[data-tin] .col').length === 7, null, {timeout: 15000});
        await page.waitForTimeout(300);
        const s = await st(page);
        assert.deepEqual(s.arrows, ['Previous week', 'Next week'], `${how} into Week, events after switches: only ‹ ›`);
        assert.deepEqual(s.cols, week('2026-11-29'), `${how}: Week starts Sunday 29 Nov`);
      }
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await page.waitForTimeout(2000);
      assert.deepEqual((await st(page)).arrows, ['Previous week', 'Next week'], 'resume: still only ‹ ›');
      checks.push('cold load, reload and resume straight into Week (immersive phone, events slower than switches): only ‹ ›, Sunday start');
      await ctx.close();
    }
    // Settings > Week starts on: Monday is kept on the box and moves both views; back to Sunday.
    {
      const ctx = await ctxFor({width: 412, height: 860}, true), page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(String(e)));
      await open(page, on);
      await page.click('.bar [data-cals]'); await page.waitForSelector('[data-week-start]');
      assert.equal(await page.$eval('[data-week-start]', (s) => s.value), 'sunday', 'Settings shows Sunday by default');
      const saved = page.waitForResponse((r) => /\/api\/prefs$/.test(r.url()) && r.request().method() === 'POST');
      await page.selectOption('[data-week-start]', 'monday');
      assert.equal((await saved).status(), 200, 'Monday saved on the box');
      await page.reload(); await page.waitForTimeout(900);
      let s = await st(page);
      assert.deepEqual(s.cols, week('2026-11-30'), 'after reload Week starts Monday 30 Nov');
      await page.click('[data-next-month]'); await page.waitForTimeout(200);
      assert.deepEqual((await st(page)).cols, week('2026-12-07'), 'Monday weeks step a whole week too');
      await page.click('[data-mode="month"]'); await page.waitForTimeout(200);
      s = await st(page);
      assert.equal(s.month[0], 'Mon', 'Month starts Monday');
      await page.click('.bar [data-cals]'); await page.waitForSelector('[data-week-start]');
      await page.selectOption('[data-week-start]', 'sunday'); await page.waitForTimeout(400);
      await page.click('[data-close]').catch(() => {}); await page.waitForTimeout(300);
      assert.equal((await st(page)).month[0], 'Sun', 'back to Sunday at once');
      checks.push('Settings > Week starts on: Monday kept on the box across a reload (Week 30 Nov, Month Mon), back to Sunday');
      await ctx.close();
    }
    // Switch off: nothing changes (four arrows, rolling one-day step, Monday first, no setting).
    {
      const ctx = await ctxFor({width: 412, height: 860}, true), page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(String(e)));
      await open(page, off);
      let s = await st(page);
      assert.deepEqual(s.arrows, ['Back one week', 'Back one day', 'Forward one day', 'Forward one week'], 'off: four arrows');
      assert.deepEqual(s.cols, week('2026-11-30'), 'off: Week starts Monday');
      if (shots) await page.screenshot({path: path.join(shots, 'before.png')});
      await page.click('[data-next-month]'); await page.waitForTimeout(200);
      assert.deepEqual((await st(page)).cols, week('2026-12-01'), 'off: › still steps one day (rolling week)');
      await page.click('[data-mode="month"]'); await page.waitForTimeout(200);
      assert.equal((await st(page)).month[0], 'Mon', 'off: Month starts Monday');
      await page.click('.bar [data-cals]'); await page.waitForTimeout(400);
      assert.equal(await page.$('[data-week-start]'), null, 'off: no Week starts on setting');
      checks.push('switch off: four arrows, rolling one-day step, Monday first, no setting');
      await ctx.close();
    }
    assert.deepEqual(errors, [], 'no page errors');
    console.log(JSON.stringify({ok: true, count: checks.length, checks}, null, 2));
  } catch (e) {
    console.error(e); console.log(JSON.stringify({ok: false, checks, errors}, null, 2)); process.exitCode = 1;
  } finally { await browser.close(); }
})();
