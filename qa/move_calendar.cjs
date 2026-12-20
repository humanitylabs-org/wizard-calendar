/* Move an event to another calendar (issue 111 part 8, switch full-editing), at phone size and on a wide and a narrow
 * desktop window, with the Google fake's Trip (google-3: all-day, Free, Private, colour Tomato):
 * - On: Edit shows a Calendar picker; picking Outlook shows a note that the event moves; Save sends one api/live/move
 *   with the event's fields for Outlook (Free and Private, no colour: Outlook has none) and says where it went.
 *   A repeating event (Standup) and an invitation from someone else (Lunch) show no picker.
 * - Off: Edit of the Trip shows no Calendar picker, as before.
 * Run against two qa/live_fake.py (WIZARD_CORE_DIR=<wizard-ux>/web/core): one with SWITCHES_ON=full-editing, one without:
 *   CALENDAR_ON_URL=<on> CALENDAR_OFF_URL=<off> [SHOTS_DIR=dir] node qa/move_calendar.cjs */
const {chromium} = require('playwright');
const path = require('node:path'), assert = require('node:assert/strict');
const ON = process.env.CALENDAR_ON_URL || 'http://127.0.0.1:18930', OFF = process.env.CALENDAR_OFF_URL || '';
const shots = process.env.SHOTS_DIR || '';
const G = (n) => `live:google:me@gmail.com|primary|google-${n}`;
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
  let loads = 0;
  const edit = async (page, base, n, day) => {
    await page.goto(`${base}/?load=${++loads}#event=${encodeURIComponent(G(n))}&day=${day}`); await ready(page);
    await page.waitForSelector('[data-sheet]:not([hidden]) [data-edit]'); await page.locator('[data-edit]').click();
    await page.waitForSelector('[data-form]');
  };
  try {
    if (OFF) {
      const c = await ctx(412, 860, true), page = await c.newPage();
      page.on('pageerror', (e) => errors.push(`off: ${e.message}`));
      await edit(page, OFF, 3, '2026-11-06');
      assert.equal(await page.locator('[data-form] [name=cal]').count(), 0, 'switch off: no Calendar picker on Edit');
      checks.push('off: Edit shows no Calendar picker');
      await c.close();
    }
    for (const [name, w, h, mobile] of LAYOUTS) {
      const c = await ctx(w, h, mobile), page = await c.newPage();
      page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
      const moves = [];
      page.on('request', (r) => { if (r.method() === 'POST' && /api\/live\/(move|create|update|delete)$/.test(r.url())) moves.push([r.url().split('/').pop(), r.postDataJSON()]); });
      await edit(page, ON, 1, '2026-11-02');
      assert.equal(await page.locator('[data-form] [name=cal]').count(), 0, `${name}: no picker on a repeating event`);
      // An invitation from someone else: its sheet has no Edit at all, so nothing can move it.
      await page.goto(`${ON}/?load=${++loads}#event=${encodeURIComponent(G(2))}&day=2026-11-03`); await ready(page);
      await page.waitForSelector('[data-sheet]:not([hidden]) h2');
      assert.equal(await page.locator('[data-sheet] [data-edit]').count(), 0, `${name}: an invitation has no Edit`);
      await edit(page, ON, 3, '2026-11-06');
      const pick = page.locator('[data-form] [name=cal]');
      assert.equal(await pick.inputValue(), 'live:google:me@gmail.com');
      assert.equal(await page.locator('[data-move-note]').isVisible(), false);
      await pick.selectOption('live:microsoft:me@outlook.com');
      assert.equal(await page.locator('[data-move-note]').isVisible(), true, 'the note says the event moves');
      assert.equal(await page.locator('[data-colour-field]').isVisible(), false, 'Outlook has no colours');
      await pick.scrollIntoViewIfNeeded();
      if (shots && name === 'phone') await page.screenshot({path: path.join(shots, 'move-form.png')});
      await page.locator('[data-form] [type=submit]').click();
      await page.waitForFunction(() => document.querySelector('[data-sheet]').hidden);
      await page.waitForFunction(() => /Moved to /.test(document.body.textContent));
      assert.equal(moves.length, 1, `${name}: one request: ${JSON.stringify(moves)}`);
      const [kind, body] = moves[0];
      assert.equal(kind, 'move');
      assert.deepEqual(body.from, {account: 'live:google:me@gmail.com', calendar_id: 'primary', id: 'google-3'});
      assert.deepEqual([body.account, body.title, body.start, body.end, body.busy, body.visibility, 'color' in body],
        ['live:microsoft:me@outlook.com', 'Trip', '2026-11-06', '2026-11-08', false, 'private', false]);
      checks.push(`${name}: Edit > Calendar moves the Trip to Outlook in one request (Free, Private kept; no colour); no picker on a repeat or an invitation`);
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
