// Issue 134: Calendar opens with no connection from the copy this device saved last time online, read-only.
// PORT=28134 WIZARD_CORE_DIR=<wizard-ux>/web/core python3 qa/live_fake.py   (background), then
// CALENDAR_LIVE_URL=http://127.0.0.1:28134 node qa/offline_copy.cjs   (SHOTS_DIR=<dir> writes the phone shots)
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const base = (process.env.CALENDAR_LIVE_URL || 'http://127.0.0.1:28134').replace(/\/$/, '') + '/';
const browserPath = process.env.BROWSER_PATH;
const shots = process.env.SHOTS_DIR;
let failed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`); if (!ok) failed++; };
const NOW = new Date('2026-11-04T08:30:00+07:00'); // Wednesday; the fake's events are 2-12 Nov, the window 21 Oct-31 Dec
const LINE = /^Saved copy from \d\d:\d\d · changes wait for the connection$/;

const copyOf = (page) => page.evaluate(async () => {
  const r = await (await caches.open('wizard-calendar-events-v1')).match(new URL('saved-events.json', location.href).href);
  return r ? r.json() : null;
});
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn().catch(() => null); if (v || Date.now() > end) return v; await new Promise((r) => setTimeout(r, 150)); }
}
const evIds = (page) => page.$$eval('[data-ev]', (xs) => [...new Set(xs.map((x) => x.dataset.ev))].sort());
const status = (page) => page.$eval('[data-status]', (s) => ({ text: s.textContent, saved: s.hasAttribute('data-saved-copy'), shown: !s.hidden && !s.classList.contains('wc-sr') }));
const newOff = (page) => page.$$eval('[data-new]', (xs) => xs.filter((x) => !x.hidden).every((x) => x.disabled));
const newOn = (page) => page.$$eval('[data-new]', (xs) => xs.every((x) => !x.disabled));

async function layout(browser, name, opts, scheme) {
  const ctx = await browser.newContext({ ...opts, colorScheme: scheme });
  await ctx.clock.setFixedTime(NOW);
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base);
  await page.waitForSelector('[data-ev]', { timeout: 15000 });
  const online = await evIds(page);
  const st0 = await status(page);
  check(`${name}: online shows events, no saved-copy line, + on`, online.length > 0 && !st0.saved && !st0.shown && await newOn(page), `${online.length} events`);
  const worker = await until(() => page.evaluate(() => !!navigator.serviceWorker.controller), 15000);
  check(`${name}: the offline worker controls the page`, !!worker);
  const copy = await until(() => copyOf(page));
  check(`${name}: copy saved for today-14 .. today+56`, copy && copy.from === '2026-10-21' && copy.to === '2026-12-31' && copy.v === 1, copy && `${copy.from}..${copy.to}, ${copy.events.length} events`);
  check(`${name}: copy holds the flight 8 days ahead and no suggestions`, copy && copy.events.some((e) => e.id.includes('google-4')) && !copy.suggestions);
  if (shots && name === 'phone') await page.screenshot({ path: path.join(shots, `online-${scheme}.png`) });

  // Airplane mode, reopen.
  await ctx.setOffline(true);
  const t0 = Date.now();
  await page.reload();
  await page.waitForSelector('[data-ev]', { timeout: 5000 });
  const ms = Date.now() - t0;
  const offline = await evIds(page);
  const st = await status(page);
  check(`${name}: offline reopen shows the saved events at once`, JSON.stringify(offline) === JSON.stringify(online) && ms < 2500, `${offline.length} events in ${ms} ms`);
  check(`${name}: one quiet saved-copy line`, st.saved && st.shown && LINE.test(st.text), st.text);
  check(`${name}: + is off and says why`, await newOff(page) && LINE.test(await page.$eval('[data-new]:not([hidden])', (b) => b.title)));
  check(`${name}: no block can be dragged`, await page.$$eval('.blk', (xs) => xs.length > 0 && xs.every((x) => !x.classList.contains('dz'))));
  if (shots && name === 'phone') await page.screenshot({ path: path.join(shots, `offline-${scheme}.png`) });
  // An event: the same line instead of Edit / Delete / answers / Duplicate.
  await page.click('[data-ev]', { position: { x: 5, y: 5 } });
  await page.waitForSelector('[data-sheet]:not([hidden])');
  const sheet = await page.$eval('[data-sheet]', (s) => ({ note: s.querySelector('[data-saved-copy]')?.textContent || '', acts: [...s.querySelectorAll('[data-edit],[data-del],[data-rsvp],[data-dup],[data-move]')].length }));
  check(`${name}: event sheet is read-only with the line`, LINE.test(sheet.note) && sheet.acts === 0, JSON.stringify(sheet));
  if (shots && name === 'phone') await page.screenshot({ path: path.join(shots, `offline-sheet-${scheme}.png`) });
  await page.click('[data-sheet] [data-close]');
  // Drag-to-add / keyboard New end in the same note, never in a form that can't be saved.
  await page.evaluate(() => { const b = document.querySelector('[data-new]'); b.disabled = false; b.click(); });
  const form = await page.$eval('[data-sheet]', (s) => ({ form: !!s.querySelector('form'), note: s.querySelector('[data-saved-copy]')?.textContent || '' }));
  check(`${name}: New while offline explains instead of a form`, !form.form && LINE.test(form.note));
  await page.click('[data-sheet] [data-close]');
  // Next week from the copy (the flight on 12 Nov).
  if (name !== 'phone') {
    await page.evaluate(() => { location.hash = 'day=2026-11-12'; });
    const next = await until(() => evIds(page).then((x) => x.some((i) => i.includes('google-4')) && x), 3000);
    check(`${name}: next week offline comes from the copy too`, !!next);
  }
  // Airplane mode off: live again without a reopen.
  await ctx.setOffline(false);
  const back = await until(async () => { const s = await status(page); return !s.saved && !s.shown && await newOn(page); }, 8000);
  check(`${name}: back online it refreshes by itself`, !!back);
  check(`${name}: no page errors`, errors.length === 0, errors.join(' | '));
  await ctx.close();
}

async function outOfReach(browser) {
  // Online, but Wizard doesn't answer: no worker here, so the page loads and only the events read is held/refused.
  const ctx = await browser.newContext({ viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  await ctx.clock.setFixedTime(NOW);
  const page = await ctx.newPage();
  await page.goto(base);
  await page.waitForSelector('[data-ev]', { timeout: 15000 });
  check('out of reach: copy saved without a worker too', !!await until(() => copyOf(page)));
  // A refused read: the copy instead of "Unable to load calendar".
  await page.route(/\/api\/events\?/, (r) => r.abort('connectionrefused'));
  await page.reload();
  const s1 = await until(async () => { const s = await status(page); return s.saved && s; }, 5000);
  check('out of reach: a failed read shows the copy and the line', !!s1 && LINE.test(s1.text) && (await evIds(page)).length > 0, s1 && s1.text);
  // A read that hangs: the copy after 3 s, then the live answer replaces it when it comes.
  await page.unroute(/\/api\/events\?/);
  let release; const held = new Promise((r) => { release = r; });
  await page.route(/\/api\/events\?/, async (r) => { await held; await r.continue(); });
  const t0 = Date.now();
  await page.reload();
  const s2 = await until(async () => { const s = await status(page); return s.saved && s; }, 6000);
  check('out of reach: a hanging read shows the copy after ~3 s', !!s2 && Date.now() - t0 < 5500, `${Date.now() - t0} ms`);
  release();
  const live = await until(async () => { const s = await status(page); return !s.saved && await newOn(page); }, 8000);
  check('out of reach: the live answer replaces the copy', !!live);
  await page.unroute(/\/api\/events\?/);
  // Capped: 3500 events in one answer keep the 3000 latest-ending (oldest go first).
  await page.route(/\/api\/events\?/, async (r) => {
    const res = await r.fetch(); const d = await res.json();
    const extra = Array.from({ length: 3500 }, (_, i) => {
      const day = new Date(Date.UTC(2026, 9, 22) + Math.floor(i / 50) * 864e5), iso = (d) => d.toISOString().slice(0, 10);
      return { id: `x${i}`, cal: d.calendars[0].id, title: `x${i}`, allDay: true, start: iso(day), end: iso(new Date(+day + 864e5)) };
    });
    await r.fulfill({ response: res, json: { ...d, stale: false, events: [...d.events, ...extra] } });
  });
  await page.evaluate(() => caches.delete('wizard-calendar-events-v1'));
  await page.reload();
  const capped = await until(async () => { const c = await copyOf(page); return c && c.events.length >= 3000 && c; }, 8000);
  const ids = new Set((capped?.events || []).map((e) => e.id));
  check('cap: at most 3000 events, the oldest dropped first', capped && capped.events.length === 3000 && !ids.has('x0') && ids.has('x3499'), capped && `${capped.events.length}`);
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch(browserPath ? { headless: true, executablePath: browserPath } : { headless: true, channel: process.env.BROWSER_CHANNEL || 'chrome' });
  if (shots) fs.mkdirSync(shots, { recursive: true });
  await layout(browser, 'phone', { viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true }, 'dark');
  await layout(browser, 'phone', { viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true }, 'light');
  await layout(browser, 'desktop wide', { viewport: { width: 1440, height: 900 } }, 'light');
  await layout(browser, 'desktop narrow', { viewport: { width: 900, height: 800 } }, 'dark');
  await outOfReach(browser);
  await browser.close();
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
