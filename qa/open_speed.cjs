/* Calendar opens at once (issue 108). Opening Calendar must paint the grid for the current view straight away and
 * fill the events in when they come, without holding the page on the source apps (Google/Microsoft through
 * Composio can take seconds). Measures, per view (Day, Week, Month) and size (phone 390x844, desktop 1440x900):
 *   grid  = ms from navigation to the hour grid (or Month grid) on screen;
 *   events = ms to the first event block on screen;
 * for a first open of a window nobody read yet and for a re-open after the kept read has gone old (it must answer at
 * once and then fetch the new read with wait=1).
 * Run against qa/live_fake.py with slow fake sources (loopback dev mode) and a short freshness time:
 *   FAKE_SOURCE_DELAY=1.5 CALENDAR_LIVE_TTL=5 PORT=<p> WIZARD_CORE_DIR=<wizard-ux>/web/core python3 qa/live_fake.py
 *   STALE_WAIT_MS=6000 CALENDAR_LIVE_URL=http://127.0.0.1:<p> node qa/open_speed.cjs
 * GRID_MS (default 1500; main took 3-5 s) bounds the grid; REOPEN_MS (default 2000) bounds events on a re-open. CHECK=off only prints. */
const {chromium} = require('playwright');
const base = process.env.CALENDAR_LIVE_URL || 'http://127.0.0.1:18930';
const GRID_MS = +(process.env.GRID_MS || 1500), REOPEN_MS = +(process.env.REOPEN_MS || 2000);
const STALE_WAIT = +(process.env.STALE_WAIT_MS || 0);
const check = process.env.CHECK !== 'off';
const SIZES = {phone: {width: 390, height: 844, isMobile: true, hasTouch: true}, desktop: {width: 1440, height: 900}, narrow: {width: 900, height: 800}};

(async () => {
  const browserPath = process.env.BROWSER_PATH;
  const browser = await chromium.launch(browserPath ? {headless: true, executablePath: browserPath} : {headless: true, channel: process.env.BROWSER_CHANNEL || 'chrome'});
  const rows = [], fails = [];
  const open = async (size, mode, follow) => {
    const {width, height, ...rest} = SIZES[size];
    const context = await browser.newContext({viewport: {width, height}, ...rest});
    await context.clock.setFixedTime(new Date('2026-11-03T10:00:00+07:00')); // the fakes' events are 2-7 Nov 2026
    await context.addInitScript((m) => localStorage.setItem('wc.mode', m), mode);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    const followed = follow && page.waitForResponse((r) => /\/api\/events\?.*&wait=1/.test(r.url()), {timeout: 15000}).then((r) => r.json());
    await page.goto(base + '/', {waitUntil: 'commit'});
    const t0 = Date.now();
    const gridSel = mode === 'month' ? '[data-grid] [data-day]' : '[data-time]:not([hidden]) .tg-cols';
    await page.waitForSelector(gridSel, {state: 'visible', timeout: 30000});
    const grid = Date.now() - t0;
    await page.waitForSelector(mode === 'month' ? '[data-grid] .dots i' : '[data-time] .blk[data-ev], [data-lanes] [data-ev]', {state: 'visible', timeout: 30000});
    const events = Date.now() - t0;
    const after = followed ? await followed.catch((e) => ({error: String(e)})) : null;
    await context.close();
    return {grid, events, errors, after};
  };
  for (const [label, wait] of [['first open', 0], ['re-open', STALE_WAIT]]) {
    for (const size of Object.keys(SIZES)) {
      for (const mode of ['day', 'week', 'month']) {
        if (wait) await new Promise((ok) => setTimeout(ok, wait)); // each re-open finds the kept read old
        const r = await open(size, mode, label === 're-open' && STALE_WAIT > 0);
        rows.push(`${label.padEnd(10)} ${size.padEnd(7)} ${mode.padEnd(5)} grid ${String(r.grid).padStart(5)} ms  events ${String(r.events).padStart(5)} ms`);
        if (r.errors.length) fails.push(`${label} ${size} ${mode}: page errors ${r.errors.join('; ')}`);
        if (r.grid > GRID_MS) fails.push(`${label} ${size} ${mode}: grid took ${r.grid} ms (> ${GRID_MS})`);
        if (r.after && (r.after.error || r.after.stale !== false)) fails.push(`${label} ${size} ${mode}: no new read after the kept one (${JSON.stringify(r.after).slice(0, 120)})`);
        if (label === 're-open' && r.events > REOPEN_MS) fails.push(`${label} ${size} ${mode}: events took ${r.events} ms (> ${REOPEN_MS})`);
      }
    }
  }
  await browser.close();
  console.log(rows.join('\n'));
  if (check && fails.length) { console.error('FAIL\n' + fails.join('\n')); process.exit(1); }
  console.log(check ? 'PASS open_speed' : 'measured (CHECK=off)');
})().catch((e) => { console.error(e); process.exit(1); });
