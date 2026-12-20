/* Edit like Google Calendar (issue 111, switch full-editing), the page half, at phone size and on a wide and a narrow
 * desktop window:
 * - Off: no Search button, no Duplicate, no Guests field, and dragging across empty time does nothing new.
 * - On: the sheet lists each guest with their answer; Guests on the form (add, remove) go to api/live/create and
 *   api/live/update (an edit sends them only when the list changed); Duplicate opens a filled New event form;
 *   Search finds events by title, place, notes or guest and a hit opens the event; a mouse drag, or a held finger
 *   dragged, across empty time opens New event set to that span.
 * Run against two qa/live_fake.py (WIZARD_CORE_DIR=<wizard-ux>/web/core): one with SWITCHES_ON=full-editing, one without:
 *   CALENDAR_ON_URL=<on> CALENDAR_OFF_URL=<off> [SHOTS_DIR=dir] node qa/full_editing.cjs */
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
  const posts = (page) => { const out = []; page.on('request', (r) => { if (r.method() === 'POST' && /api\/live\/(create|update)$/.test(r.url())) out.push([r.url().split('/').pop(), r.postDataJSON()]); }); return out; };
  // The y of a wall time in the open Day / Week column.
  const yOf = (page, day, mins) => page.evaluate(([d, m]) => {
    const col = document.querySelector(`[data-tin] .col[data-col="${d}"]`); col.scrollIntoView({block: 'nearest'});
    const hour = parseFloat(getComputedStyle(document.querySelector('[data-time]')).getPropertyValue('--hour'));
    const body = document.querySelector('[data-tbody]'); body.scrollTop = Math.max(0, m / 60 * hour - 100);
    const r = col.getBoundingClientRect(); return {x: r.left + r.width / 2, y: r.top + m / 60 * hour};
  }, [day, mins]);
  // A fresh load at a Calendar link (#event=…&day=…), as a reminder's tap opens it.
  let loads = 0;
  const openAt = async (page, hash) => { await page.goto(`${ON}/?load=${++loads}#${hash}`); await ready(page); };
  try {
    // ---- switch off: nothing changes ----
    if (OFF) {
      const c = await ctx(412, 860, true), page = await c.newPage();
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(`${OFF}/#event=${encodeURIComponent(G(1))}&day=2026-11-02`); await ready(page);
      await page.waitForSelector('[data-sheet]:not([hidden]) h2');
      assert.equal(await page.locator('[data-search]').isVisible(), false, 'no Search button while off');
      assert.equal(await page.locator('[data-dup]').count(), 0, 'no Duplicate while off');
      assert.equal(await page.locator('[data-guest-answers]').count(), 0, 'the old guests line while off');
      if (shots) await page.screenshot({path: path.join(shots, 'before.png')});
      await page.locator('[data-edit]').click();
      assert.equal(await page.locator('[data-guests-field]').count(), 0, 'no Guests field while off');
      await page.locator('[data-close]').click();
      checks.push('switch off: no Search, no Duplicate, no Guests field, guests stay one line');
      await c.close();
    }

    for (const [name, w, h, mobile] of LAYOUTS) {
      const c = await ctx(w, h, mobile), page = await c.newPage(), sent = posts(page);
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(`${ON}/#event=${encodeURIComponent(G(1))}&day=2026-11-02`); await ready(page);
      await page.waitForSelector('[data-guest-answers]');
      const rows = await page.locator('[data-guest-answers] li').allInnerTexts();
      assert.deepEqual(rows.map((r) => r.replace(/\s+/g, ' ').trim()), ['me@gmail.com (you) · organiser Going', 'Bob Going', 'Cara Not going', 'dev@example.com Maybe', 'eve@example.com No answer yet']);
      assert.ok(await page.locator('[data-search]').isVisible(), 'Search button in the bar');
      if (shots && name === 'phone') await page.screenshot({path: path.join(shots, 'after.png')});
      if (shots && name === 'wide') await page.screenshot({path: path.join(shots, 'wide-sheet.png')});
      checks.push(`${name}: the sheet lists each guest with their answer; Search in the bar`);

      // Duplicate: a filled New event form, guests included; Add event creates a copy.
      await page.locator('[data-dup]').click();
      await page.waitForSelector('[data-form]');
      assert.equal(await page.locator('[data-sheet] h2').textContent(), 'Duplicate event');
      assert.equal(await page.inputValue('[data-form] [name=title]'), 'Standup');
      assert.equal(await page.inputValue('[data-form] [name=day]'), '2026-11-02');
      assert.equal(await page.inputValue('[data-form] [name=start]'), '09:00');
      assert.deepEqual(await page.locator('.wc-gchip span').allInnerTexts(), ['bob@example.com', 'cara@example.com', 'dev@example.com', 'eve@example.com']);
      await page.locator('[data-form] [type=submit]').click();
      await page.waitForFunction(() => document.querySelector('[data-sheet]').hidden);
      const [kind, body] = sent.at(-1);
      assert.equal(kind, 'create');
      assert.equal(body.title, 'Standup'); assert.equal(body.start, '2026-11-02T09:00'); assert.equal(body.end, '2026-11-02T09:15');
      assert.deepEqual(body.attendees, ['bob@example.com', 'cara@example.com', 'dev@example.com', 'eve@example.com']);
      checks.push(`${name}: Duplicate opens a filled New event form and adds the copy with its guests`);

      // Edit: remove Cara, add Zed (Enter adds), save sends the new list with the owner's own row kept.
      await openAt(page, `event=${encodeURIComponent(G(1))}&day=2026-11-02`);
      await page.waitForSelector('[data-sheet]:not([hidden]) [data-edit]');
      await page.locator('[data-edit]').click();
      await page.waitForSelector('[data-guests-field]');
      if (shots && name === 'phone') await page.screenshot({path: path.join(shots, 'guests-form.png')});
      await page.locator('[data-guest-remove="cara@example.com"]').click();
      await page.fill('[data-form] [name=guest]', 'zed@example.com'); await page.press('[data-form] [name=guest]', 'Enter');
      assert.deepEqual(await page.locator('.wc-gchip span').allInnerTexts(), ['bob@example.com', 'dev@example.com', 'eve@example.com', 'zed@example.com']);
      await page.fill('[data-form] [name=guest]', 'not-an-email'); await page.locator('[data-guest-add]').click();
      assert.match(await page.locator('[data-c-msg]').last().textContent(), /isn’t an email address/);
      await page.fill('[data-form] [name=guest]', '');
      await page.locator('[data-form] [type=submit]').click();
      await page.waitForFunction(() => document.querySelector('[data-sheet]').hidden);
      assert.equal(sent.at(-1)[0], 'update');
      assert.deepEqual(sent.at(-1)[1].attendees, ['me@gmail.com', 'bob@example.com', 'dev@example.com', 'eve@example.com', 'zed@example.com']);
      // An edit that leaves the guests alone sends no guests (no new invite mail).
      await openAt(page, `event=${encodeURIComponent(G(1))}&day=2026-11-02`);
      await page.waitForSelector('[data-sheet]:not([hidden]) [data-edit]'); await page.locator('[data-edit]').click();
      await page.fill('[data-form] [name=title]', 'Standup 2'); await page.locator('[data-form] [type=submit]').click();
      await page.waitForFunction(() => document.querySelector('[data-sheet]').hidden);
      assert.equal(sent.at(-1)[1].title, 'Standup 2'); assert.equal('attendees' in sent.at(-1)[1], false);
      checks.push(`${name}: Edit removes and adds guests (saved list keeps you), an unchanged list is not sent`);

      // Search: a guest's name finds the event; tapping the hit opens it.
      await page.locator('[data-search]').click();
      await page.fill('[data-search-q]', 'cara');
      await page.waitForSelector('[data-hit]');
      const hits = await page.locator('[data-hit] b').allInnerTexts();
      assert.deepEqual(hits, ['Standup', 'Standup']);
      if (shots && name === 'phone') await page.screenshot({path: path.join(shots, 'search.png')});
      await page.fill('[data-search-q]', 'lunch');
      await page.waitForFunction(() => [...document.querySelectorAll('[data-hit] b')].every((b) => /Lunch/.test(b.textContent)) && document.querySelectorAll('[data-hit]').length === 2);
      await page.locator('[data-hit]').first().click();
      await page.waitForFunction(() => /Lunch/.test(document.querySelector('[data-sheet]:not([hidden]) h2')?.textContent || ''));
      await page.locator('[data-close]').click();
      checks.push(`${name}: Search finds by guest and title; a hit opens the event`);

      // Drag across empty time in Day: 14:00 to 16:00 on Wed 4 Nov.
      await openAt(page, 'day=2026-11-04');
      await page.locator('[data-mode="day"]').click();
      await page.waitForSelector('[data-tin] .col[data-col="2026-11-04"]');
      await page.waitForTimeout(300);
      const a = await yOf(page, '2026-11-04', 14 * 60 + 5), b = await yOf(page, '2026-11-04', 15 * 60 + 50);
      if (mobile) {
        const cdp = await c.newCDPSession(page);
        const t = (type, y) => cdp.send('Input.dispatchTouchEvent', {type, touchPoints: type === 'touchEnd' ? [] : [{x: a.x, y, id: 1}]});
        await t('touchStart', a.y); await page.waitForTimeout(450);
        for (let i = 1; i <= 6; i++) { await t('touchMove', a.y + (b.y - a.y) * i / 6); await page.waitForTimeout(30); }
        await t('touchEnd', b.y);
      } else {
        await page.mouse.move(a.x, a.y); await page.mouse.down();
        for (let i = 1; i <= 6; i++) await page.mouse.move(a.x, a.y + (b.y - a.y) * i / 6);
        await page.mouse.up();
      }
      await page.waitForSelector('[data-form]');
      assert.equal(await page.inputValue('[data-form] [name=day]'), '2026-11-04');
      assert.equal(await page.inputValue('[data-form] [name=start]'), '14:00');
      assert.equal(await page.inputValue('[data-form] [name=end]'), '16:00');
      if (shots && name === 'phone') await page.screenshot({path: path.join(shots, 'drag-new.png')});
      await page.locator('[data-close]').click();
      // A tap still adds at that half hour, one hour long.
      const tap = await yOf(page, '2026-11-04', 17 * 60 + 10);
      if (mobile) await page.touchscreen.tap(tap.x, tap.y); else await page.mouse.click(tap.x, tap.y);
      await page.waitForSelector('[data-form]');
      assert.equal(await page.inputValue('[data-form] [name=start]'), '17:00');
      assert.equal(await page.inputValue('[data-form] [name=end]'), '18:00');
      await page.locator('[data-close]').click();
      checks.push(`${name}: ${mobile ? 'a held finger dragged' : 'a mouse drag'} across 14:00–16:00 opens New event 14:00–16:00; a tap still adds at 17:00`);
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
