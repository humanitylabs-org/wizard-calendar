/* The last hours clear Wizard's floating view bar (issue 103). On the phone Wizard draws Calendar's Day / 3 Day / Week /
 * Month in its own bar that floats over the bottom of the app's window (wizard-ux core/phone-sections.css .wapp-tabs:
 * a 36 px bar 25 px above the window's bottom edge, over a 96 px fade). Scrolled to the bottom, the hour grid must end
 * with 23:00-24:00 fully above that bar, and an event at 23:00 must be tappable, in Day, 3 Day and Week; Month's last
 * week too. Without Wizard's bar (Calendar's own switcher) the page keeps its old spacing.
 * Calendar runs in a same-origin frame in a host page with a copy of that bar; WizardApp.tabs answers true or false.
 * Run against qa/live_fake.py (loopback dev mode, WIZARD_CORE_DIR=<wizard-ux>/web/core):
 *   CALENDAR_LIVE_URL=<qa/live_fake.py> node qa/bottom_hours.cjs   (SHOTS_DIR=<dir> saves the Day view scrolled to the bottom) */
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const base = process.env.CALENDAR_LIVE_URL || 'http://127.0.0.1:18930';
const W = 412, H = 860, BAR_BOTTOM = 25, BAR_H = 36;
const wrap = (answer) => `;(() => { const orig = window.WizardApp; if (!orig) return;
  const w = Object.create(orig);
  Object.defineProperty(w, 'tabs', { value: Object.freeze({ set: () => Promise.resolve(${answer}) }) });
  window.WizardApp = w; })();`;
// The shell's window with its floating tabs dock (same geometry as wizard-ux .win > .ch-pdock.wapp-tabs).
const SHELL = `<!doctype html><meta name="viewport" content="width=device-width"><style>
  html, body { margin: 0; height: 100%; background: #111; }
  .win { position: absolute; inset: 0; overflow: hidden; }
  .win iframe { width: 100%; height: 100%; border: 0; display: block; }
  .dock { position: absolute; left: 0; right: 0; bottom: 0; height: 96px; pointer-events: none;
    background: linear-gradient(to bottom, transparent 0, rgba(17,17,17,.82) 46%, #111 78%); }
  .dock nav { position: absolute; right: 78px; bottom: ${BAR_BOTTOM}px; height: ${BAR_H}px; width: 250px; border-radius: 18px;
    background: #333; pointer-events: auto; }
</style><div class="win"><iframe src="/"></iframe><div class="dock"><nav></nav></div></div>`;
(async () => {
  const browserPath = process.env.BROWSER_PATH;
  const browser = await chromium.launch(browserPath ? {headless: true, executablePath: browserPath} : {headless: true, channel: process.env.BROWSER_CHANNEL || 'chrome'});
  const checks = [], errors = [];
  const open = async (answer, mode) => {
    const context = await browser.newContext({viewport: {width: W, height: H}, hasTouch: true, isMobile: true});
    await context.clock.setFixedTime(new Date('2026-12-14T10:00:00+07:00'));
    await context.addInitScript((m) => localStorage.setItem('wc.mode', m), mode);
    await context.route(/\/core\/app-client\.js$/, async (route) => {
      const res = await route.fetch();
      await route.fulfill({response: res, body: (await res.text()) + wrap(answer)});
    });
    await context.route(/\/__shell\.html$/, (route) => route.fulfill({contentType: 'text/html', body: SHELL}));
    await context.route(/\/api\/events\?/, async (route) => {
      const r = await route.fetch(); const j = await r.json();
      j.events.push({id: 'late-103', cal: 'local', title: 'Late meeting', start: '2026-12-14T23:00:00+07:00', end: '2026-12-15T00:00:00+07:00'});
      await route.fulfill({response: r, json: j});
    });
    const page = await context.newPage(); page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(base + '/__shell.html');
    const frame = await (await page.waitForSelector('iframe')).contentFrame();
    await frame.waitForFunction(() => /visible events/.test(document.querySelector('[data-status]')?.textContent || ''));
    await frame.waitForTimeout(500);
    return {context, page, frame};
  };
  // Scrolled to the bottom: where the grid's 24:00 line and the 23:00 event end, in the frame's coordinates.
  const bottom = (frame) => frame.evaluate(async () => {
    const body = document.querySelector('.tg-body');
    body.scrollTop = body.scrollHeight;
    await new Promise((r) => setTimeout(r, 150));
    const cols = document.querySelector('.tg-cols').getBoundingClientRect();
    const ev = [...document.querySelectorAll('.blk')].find((b) => /Late meeting/.test(b.textContent));
    const r = ev?.getBoundingClientRect();
    return {gridEnd: cols.bottom, ev: r ? {top: r.top, bottom: r.bottom, x: r.left + r.width / 2, y: r.top + r.height / 2} : null,
      wizTabs: document.documentElement.hasAttribute('data-wc-wizard-tabs'), height: innerHeight};
  });
  const barTop = H - BAR_BOTTOM - BAR_H;
  try {
    for (const mode of ['day', '3day', 'week']) {
      const {context, page, frame} = await open(true, mode);
      const b = await bottom(frame);
      if (mode === 'day' && process.env.SHOTS_DIR) await page.screenshot({path: `${process.env.SHOTS_DIR}/day-bottom.png`});
      assert.ok(b.wizTabs, `${mode}: Wizard draws the views`);
      assert.ok(b.gridEnd <= barTop - 4, `${mode}: 24:00 ends above the bar (grid ends ${b.gridEnd}, bar top ${barTop})`);
      assert.ok(b.ev, `${mode}: the 23:00 event is drawn`);
      assert.ok(b.ev.bottom <= barTop - 4, `${mode}: the 23:00 event ends above the bar (${b.ev.bottom} vs ${barTop})`);
      const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.tagName, [b.ev.x, b.ev.y]);
      assert.equal(hit, 'IFRAME', `${mode}: the 23:00 event is not under the bar`);
      if (mode === 'day') {
        await page.mouse.click(b.ev.x, b.ev.y);
        await frame.waitForFunction(() => /Late meeting/.test(document.querySelector('.sheet')?.textContent || ''), null, {timeout: 5000});
      }
      checks.push(`${mode}: scrolled to the bottom, 24:00 at ${Math.round(b.gridEnd)} px, bar from ${barTop} px; 23:00 event tappable`);
      await context.close();
    }
    // Month: the last week row ends above the bar.
    {
      const {context, frame} = await open(true, 'month');
      const end = await frame.evaluate(async () => {
        const s = document.querySelector('[data-scroll]'); s.scrollTop = s.scrollHeight;
        await new Promise((r) => setTimeout(r, 150));
        const cells = [...s.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().height > 0);
        return Math.max(...cells.map((e) => e.getBoundingClientRect().bottom));
      });
      assert.ok(end <= barTop - 4, `month: last row ends above the bar (${end} vs ${barTop})`);
      checks.push(`month: last row ends at ${Math.round(end)} px, above the bar`);
      await context.close();
    }
    // Calendar's own switcher (Wizard answers false): the old spacing, the grid ends just above its own bar.
    {
      const {context, frame} = await open(false, 'day');
      const b = await bottom(frame);
      const own = await frame.evaluate(() => document.querySelector('.app > .tabs').getBoundingClientRect().top);
      assert.ok(!b.wizTabs, 'false: Calendar keeps its own switcher');
      assert.ok(b.gridEnd <= own && own - b.gridEnd < 20, `false: grid ends just above Calendar's own switcher (${b.gridEnd} vs ${own})`);
      checks.push('own switcher: spacing unchanged');
      await context.close();
    }
    assert.deepEqual(errors, [], 'no page errors');
    console.log(JSON.stringify({ok: true, count: checks.length, checks}, null, 2));
  } catch (e) {
    console.log(JSON.stringify({ok: false, checks, errors, error: String(e.stack || e)}, null, 2));
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
})();
