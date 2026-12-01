/* Event location and links in notes are tappable (issue 81), on a phone:
 * - Add an event from + with a Where address and Notes holding a web link, a Zoom link, a maps.app.goo.gl pin, an
 *   email address and a phone number. In its sheet the Where value is a link to directions (same target as Map), and
 *   every link, email and phone number in Notes is an anchor opening outside the frame (target=_blank).
 * - A pasted pin link as the Where value links straight to that pin.
 * - A Google-style HTML description (<a href>, <br>, <b>) keeps its links; a javascript: link and markup stay plain text.
 * - The agent's suggestion sheet links Where and Notes the same way.
 * Run against app/server.py with CALENDAR_LIVE=off CALENDAR_DEV_MODE=loopback-single-owner,
 * WIZARD_CORE_DIR=<wizard-ux>/web/core:
 *   CALENDAR_URL=http://127.0.0.1:<port> node qa/tappable_links.cjs   (SHOTS_DIR=<dir> saves screenshots) */
const {chromium} = require('playwright');
const path = require('node:path'), assert = require('node:assert/strict');
const base = process.env.CALENDAR_URL || 'http://127.0.0.1:18981';
const shots = process.env.SHOTS_DIR || '';
const MAPS = (q) => 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(q);
(async () => {
  const browserPath = process.env.BROWSER_PATH;
  const browser = await chromium.launch(browserPath ? {headless: true, executablePath: browserPath} : {headless: true, channel: process.env.BROWSER_CHANNEL || 'chrome'});
  const checks = [], errors = [];
  const context = await browser.newContext({viewport: {width: 412, height: 860}, hasTouch: true, isMobile: true, timezoneId: 'Europe/Berlin'});
  await context.clock.setFixedTime(new Date('2026-11-04T10:00:00+01:00'));
  const page = await context.newPage(); page.on('pageerror', (e) => errors.push(String(e)));
  const shot = async (name) => { if (shots) { await page.waitForTimeout(300); await page.screenshot({path: path.join(shots, name + '.png')}); } };
  const links = (sel) => page.$$eval(sel, (as) => as.map((a) => ({href: a.getAttribute('href'), text: a.textContent, target: a.target, rel: a.rel})));
  const row = (k) => `[data-sheet] .row:has(> .k:text-is("${k}")) .v`;
  const open = async () => {
    await page.goto(base + '/');
    await page.waitForFunction(() => /visible events/.test(document.querySelector('[data-status]').textContent));
    await page.waitForTimeout(400);
    if (await page.$eval('[data-mode="week"]', (b) => !b.classList.contains('on'))) await page.click('[data-mode="week"]');
  };
  const add = async (title, location, notes) => {
    await page.click('.tab-new[data-new]');
    await page.waitForSelector('[data-form]');
    await page.fill('[data-form] [name=title]', title);
    await page.fill('[data-form] [name=day]', '2026-11-05');
    await page.fill('[data-form] [name=endDay]', '2026-11-05');
    await page.fill('[data-form] [name=start]', title === 'Pin' ? '15:00' : '09:00');
    await page.fill('[data-form] [name=end]', title === 'Pin' ? '16:00' : '10:00');
    await page.fill('[data-form] [name=location]', location);
    await page.fill('[data-form] [name=description]', notes);
    await page.click('[data-form] [type=submit]');
    await page.waitForFunction((t) => [...document.querySelectorAll('[data-tin] .blk b')].some((b) => b.textContent === t), title);
    await page.waitForTimeout(500);
  };
  const openEvent = async (title) => {
    await page.locator('[data-tin] .blk', {hasText: title}).first().click({position: {x: 5, y: 5}});
    await page.waitForSelector('[data-sheet] h2');
  };
  const close = async () => { await page.click('[data-sheet] [data-close]'); await page.waitForTimeout(300); };

  await open();
  const addr = '1600 Amphitheatre Pkwy, Mountain View';
  const notes = 'Agenda: https://example.com/agenda?a=1&b=2.\nZoom https://us02web.zoom.us/j/123456789?pwd=abc\n' +
    'Pin: maps.app.goo.gl/AbCdEf123 and www.example.org\nCall +1 (650) 253-0000 or mail jo@example.com\n<b>not bold</b> 2026-11-05';
  await add('Planning', addr, notes);
  await openEvent('Planning');
  const where = await links(row('Where') + ' a');
  assert.deepEqual(where.map((a) => [a.href, a.text, a.target]), [[MAPS(addr), addr, '_blank']], JSON.stringify(where));
  const mapBtn = await page.$eval('[data-sheet] .acts a:text-is("Map")', (a) => a.getAttribute('href'));
  assert.equal(where[0].href, mapBtn, 'Where opens the same place as the Map button');
  checks.push('Where is a link to directions, same target as the Map button, opening outside the frame');
  const n = await links(row('Notes') + ' a');
  assert.deepEqual(n.map((a) => [a.href, a.text]), [
    ['https://example.com/agenda?a=1&b=2', 'https://example.com/agenda?a=1&b=2'],
    ['https://us02web.zoom.us/j/123456789?pwd=abc', 'https://us02web.zoom.us/j/123456789?pwd=abc'],
    ['https://maps.app.goo.gl/AbCdEf123', 'maps.app.goo.gl/AbCdEf123'],
    ['https://www.example.org', 'www.example.org'],
    ['tel:+16502530000', '+1 (650) 253-0000'],
    ['mailto:jo@example.com', 'jo@example.com'],
  ], JSON.stringify(n));
  assert.ok(n.every((a) => a.target === '_blank' && /noopener/.test(a.rel)), JSON.stringify(n));
  const notesText = await page.$eval(row('Notes'), (v) => v.textContent);
  assert.equal(notesText, notes, 'Notes text is unchanged, markup stays text');
  assert.equal(await page.$$eval(row('Notes') + ' b', (b) => b.length), 0, 'typed markup is not rendered');
  assert.equal(await page.$eval(row('Notes'), (v) => getComputedStyle(v).whiteSpace), 'pre-wrap');
  checks.push('Notes: web, Zoom, pin and www links, a phone number and an email are tappable; the text stays the same and escaped');
  await shot('links-sheet');
  // A real tap opens a new window (outside the frame) at the link.
  const [popup] = await Promise.all([context.waitForEvent('page'), page.locator(row('Notes') + ' a').first().click()]);
  assert.match(popup.url(), /^https:\/\/example\.com\/agenda/);
  await popup.close();
  checks.push('tapping a Notes link opens it in a new window');
  await close();

  await add('Pin', 'https://maps.app.goo.gl/XyZ987', '');
  await openEvent('Pin');
  const pin = await links(row('Where') + ' a');
  assert.deepEqual(pin.map((a) => [a.href, a.target]), [['https://maps.app.goo.gl/XyZ987', '_blank']], JSON.stringify(pin));
  checks.push('a pasted pin link as Where links straight to the pin');
  await close();

  // A Google event's HTML description: keep its links, drop the markup, never link javascript:.
  await page.route(/\/api\/events\?/, async (route) => {
    const r = await route.fetch(); const j = await r.json();
    j.events.push({id: 'g-html', cal: 'local', title: 'Google html', start: '2026-11-05T12:00:00+01:00', end: '2026-11-05T13:00:00+01:00',
      color: '#888', location: '', description: 'Join: <a href="https://meet.google.com/abc-defg-hij">Google Meet</a><br>Doc <a href="https://docs.google.com/d/1?x=1&amp;y=2">here</a><br><a href="javascript:alert(1)">bad</a> <b>bold</b> &amp; more'});
    await route.fulfill({response: r, json: j});
  });
  await open();
  await openEvent('Google html');
  const g = await links(row('Notes') + ' a');
  assert.deepEqual(g.map((a) => a.href), ['https://meet.google.com/abc-defg-hij', 'https://docs.google.com/d/1?x=1&y=2'], JSON.stringify(g));
  const gt = await page.$eval(row('Notes'), (v) => v.textContent);
  assert.ok(!/javascript/.test(g.map((a) => a.href).join()) && !/<|>/.test(gt), gt);
  checks.push('a Google HTML description keeps its links (Meet, doc) and never links javascript:');
  await close();
  await page.unrouteAll();

  // The suggestion sheet's Where and Notes are linked the same way.
  await page.route(/\/api\/events\?/, async (route) => {
    const r = await route.fetch(); const j = await r.json();
    j.suggestions = [{id: 's1', action: 'create', account: 'local', title: 'Lunch', start: '2026-11-06T12:00:00+01:00', end: '2026-11-06T13:00:00+01:00',
      location: 'Cafe Central, Vienna', description: 'Menu https://cafe.example/menu'}];
    await route.fulfill({response: r, json: j});
  });
  await open();
  await page.waitForSelector('[data-sg-open]');
  await page.click('[data-sg-open]');
  await page.waitForSelector('.wcs-sgi');
  const sw = await links('.wcs-sgi .row:has(> .k:text-is("Where")) .v a');
  const sn = await links('.wcs-sgi .row:has(> .k:text-is("Notes")) .v a');
  assert.deepEqual([sw.map((a) => a.href), sn.map((a) => a.href)], [[MAPS('Cafe Central, Vienna')], ['https://cafe.example/menu']], JSON.stringify([sw, sn]));
  checks.push('suggestion sheet: Where and Notes links are tappable too');

  assert.deepEqual(errors, []);
  for (const c of checks) console.log('ok -', c);
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
