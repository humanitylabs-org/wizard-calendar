/* The month title stays readable in the top bar on phones (issue 86).
 * On a touch phone (coarse pointer, 412 px and other common widths) the bar is `[« ‹ title › »] [Today] [Settings]`.
 * In every view (Day, 3 Day, Week, Month), also on a week that spans two months and a year, the title:
 * - shows its whole text on one line (not cut, not squeezed to a sliver);
 * - leaves every arrow at least 40 px wide (34 under 344 px) and 44 px tall, and Today/Settings at 44 x 44 (36 at <380 px);
 * - keeps the bar on one row (no button wraps or spills past the right edge).
 * Checked in the dark and the light colour scheme, as a plain window and full screen the way the WizardOS phone app
 * shows apps (data-presentation="immersive": the bar must not keep room for the desktop's Exit pill on a phone).
 * Run against app/server.py with CALENDAR_LIVE=off CALENDAR_DEV_MODE=loopback-single-owner,
 * WIZARD_CORE_DIR=<wizard-ux>/web/core:
 *   CALENDAR_URL=http://127.0.0.1:<port> node qa/phone_title.cjs   (SHOTS_DIR=<dir> saves screenshots) */
const {chromium} = require('playwright');
const path = require('node:path'), assert = require('node:assert/strict');
const base = process.env.CALENDAR_URL || 'http://127.0.0.1:18986';
const shots = process.env.SHOTS_DIR || '';
const WIDTHS = (process.env.WIDTHS || '320,330,340,344,350,360,375,393,412,415,430').split(',').map(Number);
const MODES = ['day', '3day', 'week', 'month'];
(async () => {
  const browserPath = process.env.BROWSER_PATH;
  const browser = await chromium.launch(browserPath ? {headless: true, executablePath: browserPath} : {headless: true, channel: process.env.BROWSER_CHANNEL || 'chrome'});
  const fails = [], errors = [];
  let checks = 0;
  for (const scheme of ['dark', 'light']) for (const width of WIDTHS) {
    const context = await browser.newContext({viewport: {width, height: 860}, hasTouch: true, isMobile: true,
      colorScheme: scheme, timezoneId: 'Europe/Berlin'});
    // The week of Mon 28 Dec 2026 - Sun 3 Jan 2027: two months and two years in one title.
    await context.clock.setFixedTime(new Date('2026-12-30T10:00:00+01:00'));
    const page = await context.newPage(); page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(base + '/');
    await page.waitForFunction(() => /visible events|No events|events/i.test(document.querySelector('[data-status]').textContent));
    await page.waitForTimeout(300);
    for (const pres of ['window', 'immersive']) for (const mode of MODES) {
      await page.evaluate((x) => { document.documentElement.dataset.presentation = x; }, pres);
      const tab = await page.$(`[data-mode="${mode}"]`);
      if (!tab || !(await tab.isVisible())) continue;
      await tab.click();
      await page.waitForTimeout(150);
      const m = await page.evaluate(() => {
        const t = document.querySelector('[data-month]');
        const shown = [...t.children].find((s) => getComputedStyle(s).display !== 'none');
        const r = (el) => { const b = el.getBoundingClientRect(); return {x: b.x, y: b.y, w: b.width, h: b.height, r: b.right, b: b.bottom}; };
        const bar = document.querySelector('.bar');
        const vis = [...bar.querySelectorAll('button')].filter((b) => getComputedStyle(b).display !== 'none' && !b.hidden && b.getBoundingClientRect().width > 0);
        const arrows = [...document.querySelectorAll('.wc-go .nav')].filter((b) => !b.hidden && b.getBoundingClientRect().width > 0);
        const cs = getComputedStyle(t);
        const room = t.getBoundingClientRect().width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - parseFloat(cs.borderLeftWidth) - parseFloat(cs.borderRightWidth);
        return {
          room, ellipsis: cs.textOverflow,
          text: shown ? shown.textContent : '', title: r(t), textW: shown ? shown.getBoundingClientRect().width : 0,
          titleScroll: t.scrollWidth, titleClient: t.clientWidth, lines: shown ? Math.round(shown.getBoundingClientRect().height / parseFloat(getComputedStyle(shown).lineHeight || 20)) : 0,
          arrows: arrows.map(r), barBtns: [...bar.querySelectorAll(':scope > .nav')].filter((b) => getComputedStyle(b).display !== 'none' && !b.hidden).map(r),
          tops: vis.map((b) => r(b).y + r(b).h / 2), vw: document.documentElement.clientWidth,
        };
      });
      const tag = `${scheme} ${pres} ${width}px ${mode} "${m.text}"`;
      const ok = (cond, what) => { checks++; if (!cond) fails.push(`${tag}: ${what}`); };
      ok(m.text.length > 0, 'title has text');
      // Fractional pixels: the text's own width against the room it gets (a 1 px shortfall already shows an ellipsis).
      ok(m.textW <= m.room + 0.01, `title cut: needs ${m.textW.toFixed(2)}px, has ${m.room.toFixed(2)}px`);
      ok(m.title.w >= 24, `title only ${m.title.w.toFixed(1)}px wide`);
      ok(m.title.h <= 48, `title wraps (${m.title.h}px tall)`);
      for (const a of m.arrows) ok(a.w >= (width < 344 ? 34 : 40) - 0.5 && a.h >= 44 - 0.5, `arrow ${a.w.toFixed(1)}x${a.h.toFixed(1)}`);
      const min = width < 380 ? 36 : 44;
      for (const b of m.barBtns) ok(b.w >= min - 0.5 && b.h >= 44 - 0.5, `bar button ${b.w.toFixed(1)}x${b.h.toFixed(1)}`);
      const all = [...m.arrows, ...m.barBtns, m.title];
      ok(all.every((b) => b.r <= m.vw + 0.5 && b.x >= -0.5), 'a bar control spills off screen');
      ok(Math.max(...m.tops) - Math.min(...m.tops) < 4, 'bar wraps to two rows');
      if (shots && (width === 412 || width === 344 || width === 320)) await page.screenshot({path: path.join(shots, `${scheme}-${pres}-${width}-${mode}.png`), clip: {x: 0, y: 0, width, height: 260}});
    }
    await context.close();
  }
  await browser.close();
  if (errors.length) fails.push('page errors: ' + errors.join('; '));
  if (fails.length) { console.error(fails.join('\n')); console.error(`FAIL ${fails.length} of ${checks} checks`); process.exit(1); }
  console.log(`ok ${checks} checks: the title is whole and readable on one line in every view at ${WIDTHS.join(', ')} px, dark and light, window and full screen`);
})().catch((e) => { console.error(e); process.exit(1); });
