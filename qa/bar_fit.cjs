/* The top bar never runs over itself, at any window width (issue 143).
 * With a mouse, from phone width to a wide desktop window, in Day, 3 Day, Week and Month, with the Compact top bar and
 * whole weeks switches on and off, in a plain window and full screen (data-presentation="immersive"), on the week of
 * 28 Dec 2026 - 3 Jan 2027 (two months and two years in one title):
 * - no control of the bar overlaps another one or spills off the window;
 * - every arrow label, the title and the view buttons show whole, on one line, inside their own button.
 * Run against qa/live_fake.py or app/server.py (CALENDAR_LIVE=off CALENDAR_DEV_MODE=loopback-single-owner):
 *   CALENDAR_URL=http://127.0.0.1:<port> node qa/bar_fit.cjs   (WIDTHS=600,700 narrows it; SHOTS_DIR=<dir> saves Week at 600, 700, 860) */
const {chromium} = require('playwright');
const path = require('node:path');
const base = process.env.CALENDAR_URL || 'http://127.0.0.1:18930';
const shots = process.env.SHOTS_DIR || '';
const WIDTHS = process.env.WIDTHS ? process.env.WIDTHS.split(',').map(Number)
  : [320, 360, 412, 480, 540, 558, 560, 580, 600, 620, 638, 640, 660, 680, 700, 718, 720, 740, 760, 800, 860, 900, 960, 1024, 1100, 1280];
const SETS = [[], ['compact-header'], ['google-week'], ['compact-header', 'google-week']];

const measure = () => {
  const shown = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const bar = document.querySelector('.bar'), out = [], vw = document.documentElement.clientWidth;
  const name = (b) => b.dataset.mode || b.getAttribute('aria-label') || b.textContent.trim();
  const btns = [...document.querySelectorAll('.bar button, .app > .tabs button')].filter(shown);
  const box = btns.map((b) => [name(b), b.getBoundingClientRect()]);
  const status = bar.querySelector('.status');
  if (status && shown(status) && !status.classList.contains('wc-sr')) box.push(['status', status.getBoundingClientRect()]);
  for (const [n, r] of box) if (r.left < -0.5 || r.right > vw + 0.5) out.push(`"${n}" spills off the window (${r.left.toFixed(0)}-${r.right.toFixed(0)})`);
  box.forEach(([n, r], i) => { for (const [m, q] of box.slice(i + 1)) {
    if (Math.min(r.right, q.right) - Math.max(r.left, q.left) > 0.5 && Math.min(r.bottom, q.bottom) - Math.max(r.top, q.top) > 0.5) out.push(`"${n}" overlaps "${m}"`);
  } });
  for (const b of btns) {
    const r = b.getBoundingClientRect(), walk = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
    for (let t; (t = walk.nextNode());) {
      if (!t.data.trim() || !shown(t.parentElement)) continue;
      const range = document.createRange(); range.selectNodeContents(t);
      const rs = [...range.getClientRects()], tr = range.getBoundingClientRect();
      if (rs.length > 1) out.push(`"${t.data}" takes ${rs.length} lines`);
      if (tr.left < r.left - 0.5 || tr.right > r.right + 0.5) out.push(`"${t.data}" runs out of its button`);
    }
  }
  return {out, title: document.querySelector('[data-month]').innerText};
};

(async () => {
  const browserPath = process.env.BROWSER_PATH;
  const browser = await chromium.launch(browserPath ? {headless: true, executablePath: browserPath} : {headless: true, channel: process.env.BROWSER_CHANNEL || 'chrome'});
  const fails = [], errors = [];
  let checks = 0;
  for (const set of SETS) {
    const ctx = await browser.newContext({viewport: {width: 1280, height: 760}, colorScheme: 'dark', timezoneId: 'Europe/Berlin', serviceWorkers: 'block'});
    await ctx.clock.setFixedTime(new Date('2026-12-30T10:00:00+01:00'));
    await ctx.route(/\/api\/switches$/, async (route) => {
      const res = await route.fetch(), d = await res.json();
      for (const s of d.switches) s.on = set.includes(s.id);
      await route.fulfill({response: res, json: d});
    });
    const page = await ctx.newPage(); page.on('pageerror', (e) => errors.push(String(e)));
    const switched = page.waitForResponse((r) => /\/api\/switches$/.test(r.url()));
    await page.goto(base + '/');
    await switched;
    await page.waitForFunction(() => document.querySelector('[data-tin] .col'));
    await page.waitForTimeout(500);
    for (const pres of ['window', 'immersive']) {
      await page.evaluate((x) => { document.documentElement.dataset.presentation = x; }, pres);
      for (const mode of ['day', '3day', 'week', 'month']) {
        await page.evaluate((m) => document.querySelector(`[data-mode="${m}"]`).click(), mode);
        for (const width of WIDTHS) {
          await page.setViewportSize({width, height: 760});
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
          const m = await page.evaluate(measure);
          checks++;
          if (m.out.length) fails.push(`[${set.join('+') || 'no switches'}] ${pres} ${width}px ${mode} "${m.title}": ${m.out.join('; ')}`);
          if (shots && mode === 'week' && pres === 'window' && [600, 700, 860].includes(width)) await page.screenshot({path: path.join(shots, `${set.join('+') || 'plain'}-${width}.png`), clip: {x: 0, y: 0, width, height: 260}});
        }
      }
    }
    await ctx.close();
  }
  await browser.close();
  if (errors.length) fails.push('page errors: ' + [...new Set(errors)].join('; '));
  if (fails.length) { console.error(fails.join('\n')); console.error(`FAIL ${fails.length} of ${checks} checks`); process.exit(1); }
  console.log(`ok ${checks} checks: the top bar fits on one line with nothing overlapping at ${WIDTHS.join(', ')} px`);
})().catch((e) => { console.error(e); process.exit(1); });
