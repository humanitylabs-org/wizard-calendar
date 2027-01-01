/* wizard-os#2017: a link from the agent's tools opens exactly that event, on a phone and on a desktop:
 * - every event in calendar_events has an item_link; its place opens the event's own sheet, cold and while Calendar is open.
 * - each repeat opens its own day; the address loses the link once read.
 * - an event the agent added a moment ago, missing from the answer Calendar gives first, opens when the new read is in;
 *   also when another load (Wizard refreshes an app it brings to the front) replaces the link's own.
 * - one that is gone, and one that can't be looked up now, each say so.
 * Run against app/server.py with CALENDAR_LIVE=off CALENDAR_DEV_MODE=loopback-single-owner, WIZARD_CORE_DIR=<wizard-ux>/web/core:
 *   CALENDAR_URL=http://127.0.0.1:<port> node qa/item_links.cjs */
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert = require('node:assert/strict');
const base = process.env.CALENDAR_URL || 'http://127.0.0.1:18981';
const post = async (path, body, headers = {}) => (await fetch(base + path, {method: 'POST', headers: {'Content-Type': 'application/json', ...headers}, body: JSON.stringify(body)})).json();
const tool = async (name, args = {}) => JSON.parse((await post('/mcp', {jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}})).result.content[0].text);
const placeOf = (link) => new URL(link, base).searchParams.get('page');
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
(async () => {
  await post('/api/local/agent-access', {level: 'can_edit'}, {'X-Wizard-Request': 'calendar', Origin: base, 'Sec-Fetch-Site': 'same-origin'});
  const one = placeOf((await tool('local_calendar_create', {title: 'Dentist', start: day(3) + 'T11:00', end: day(3) + 'T12:00'})).item_link);
  await tool('local_calendar_create', {title: 'Weekly call', start: day(0) + 'T15:00', repeat: 'weekly'});
  const calls = (await tool('calendar_events')).events.filter((e) => e.title === 'Weekly call');
  assert.ok(calls.length > 3 && new Set(calls.map((e) => e.item_link)).size === calls.length, 'each repeat has its own link');
  const third = placeOf(calls[2].item_link), thirdDay = new URLSearchParams(third.slice(1)).get('day');
  const browserPath = process.env.BROWSER_PATH;
  const browser = await chromium.launch(browserPath ? {executablePath: browserPath} : {}), errors = [], checks = [];
  for (const [name, options] of [['phone', {viewport: {width: 412, height: 860}, hasTouch: true, isMobile: true}], ['desktop', {viewport: {width: 1440, height: 900}}]]) {
    const context = await browser.newContext(options), page = await context.newPage(); page.on('pageerror', (e) => errors.push(String(e)));
    const title = () => page.locator('[data-sheet] h2'), tap = (place) => page.evaluate((p) => { history.replaceState(history.state, '', p); dispatchEvent(new HashChangeEvent('hashchange')); }, place); // a new place for the open app, without the standalone page's Back guard
    const opened = async (want) => { await page.waitForFunction((w) => document.querySelector('[data-sheet]:not([hidden]) h2')?.textContent.includes(w), want, {timeout: 8000}); assert.equal(await title().count(), 1); };
    const said = (re) => page.waitForFunction((s) => new RegExp(s).test(document.body?.innerText), re.source, {timeout: 8000});
    await page.goto(base + '/?cold' + one); await opened('Dentist');
    assert.equal(await page.evaluate(() => location.hash), '', 'dropped once read');
    await tap(third); await opened('Weekly call');
    const shown = new Date(thirdDay + 'T12:00Z').getUTCDate();
    assert.match(await page.locator('[data-sheet]').innerText(), new RegExp('\\b' + shown + '\\b'), 'the third repeat, on its own day');
    checks.push(name + ': cold, and while another event is open');

    // Added a moment ago: the first answer is the last read (stale) without it; the follow-up (wait=1) has it.
    const fresh = await tool('local_calendar_create', {title: 'Just added', start: day(5) + 'T09:00', end: day(5) + 'T10:00'}), place = placeOf(fresh.item_link);
    const id = new URLSearchParams(place.slice(1)).get('event');
    let mode = 'late'; // late: only a new read of every source (fresh=1) brings it; down: no answer for it
    await page.route((u) => u.searchParams.has('from') && u.searchParams.has('to'), async (r) => {
      const wait = new URL(r.request().url()).searchParams.get('fresh');
      if (wait && mode === 'down') return r.abort();
      if (wait) { await new Promise((f) => setTimeout(f, 700)); return r.continue(); }
      const res = await r.fetch(), body = await res.json(); return r.fulfill({response: res, json: {...body, stale: false, events: body.events.filter((e) => e.id !== id && e.title !== 'Not seen yet')}});
    });
    await tap(third); await opened('Weekly call');
    await tap(place); await page.waitForTimeout(350); await page.evaluate(() => dispatchEvent(new Event('online'))); // another load replaces the link's
    await opened('Just added');
    assert.ok(!/not in Calendar any more/.test(await page.evaluate(() => document.body.innerText)));
    await page.goto(base + '/?again' + place); await opened('Just added'); checks.push(name + ': an event added a moment ago');
    mode = 'down'; const unseen = await tool('local_calendar_create', {title: 'Not seen yet', start: day(6) + 'T09:00'});
    await page.goto(base + '/?down' + placeOf(unseen.item_link)); await said(/could not look that event up/); await page.unroute(() => true).catch(() => {});
    await page.unrouteAll(); await page.goto(base + '/?gone'); await page.waitForTimeout(500);
    await tap(third); await opened('Weekly call');
    await tap('#event=local%3A000000000000000000000000&day=' + day(1)); await said(/not in Calendar any more/);
    assert.equal(await title().innerText(), 'Event not found', 'no other event stays open in its place'); checks.push(name + ': gone and out of reach say so');
    for (const e of [fresh, unseen]) await tool('local_calendar_delete', {id: e.id}); await context.close();
  }
  await browser.close(); assert.deepEqual(errors, []); console.log('PASS ' + checks.join('\nPASS '));
})().catch((e) => { console.error(e); process.exit(1); });
