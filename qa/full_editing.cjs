/* Edit like Google Calendar (issue 111, switch full-editing), the page half, at phone size and on a wide and a narrow
 * desktop window:
 * - Off: no Search button, no Duplicate, no Guests field, and dragging across empty time does nothing new.
 * - On: the sheet lists each guest with their answer; Guests on the form (add, remove); saving or deleting an event
 *   with guests on Google asks Send / Don't send and passes send_updates (Outlook: a note, no question); Duplicate
 *   opens a filled New event form;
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
  const posts = (page) => { const out = []; page.on('request', (r) => { if (r.method() === 'POST' && /api\/live\/(create|update|delete)$/.test(r.url())) out.push([r.url().split('/').pop(), r.postDataJSON()]); }); return out; };
  const M = (n) => `live:microsoft:me@outlook.com|primary|microsoft-${n}`;
  // Saving or deleting a repeat of the Google fake's Standup series asks This event / This and following / All events
  // (part 3): these older checks are about one repeat, so they answer This event.
  const closed = async (page) => {
    await page.waitForFunction(() => document.querySelector('[data-sheet]').hidden || document.querySelector('[data-repeat="one"]'));
    if (await page.locator('[data-repeat="one"]').count()) await page.locator('[data-repeat="one"]').click();
    await page.waitForFunction(() => document.querySelector('[data-sheet]').hidden);
  };
  const answer = async (page, which) => { await page.waitForSelector('[data-send-ask]'); await page.locator(`[data-send-ask] [data-send="${which}"]`).click(); };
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
      assert.equal(await page.locator('[data-details]').count(), 0, 'no Meet / reminders / colour / busy / visibility while off');
      await page.locator('[data-close]').click();
      // The trip's own colour (Tomato) is not used while off: it keeps its calendar's colour.
      await page.goto(`${OFF}/?x=1#event=${encodeURIComponent(G(3))}&day=2026-11-06`); await ready(page);
      await page.waitForSelector('[data-sheet]:not([hidden]) h2');
      assert.equal(await page.locator('[data-ev-colour], [data-ev-busy], [data-ev-visibility]').count(), 0, 'no detail rows while off');
      checks.push('switch off: no Search, no Duplicate, no Guests field, no event details, guests stay one line');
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
      assert.match(await page.locator('[data-send-ask] .note').textContent(), /Email invitations to the guests\?/);
      if (shots && name === 'phone') await page.screenshot({path: path.join(shots, 'send-ask.png')});
      await answer(page, 'all'); await closed(page);
      const [kind, body] = sent.at(-1);
      assert.equal(kind, 'create');
      assert.equal(body.title, 'Standup'); assert.equal(body.start, '2026-11-02T09:00'); assert.equal(body.end, '2026-11-02T09:15');
      assert.deepEqual(body.attendees, ['bob@example.com', 'cara@example.com', 'dev@example.com', 'eve@example.com']);
      assert.equal(body.send_updates, 'all');
      checks.push(`${name}: Duplicate opens a filled New event form (guests too); Add event asks Send / Don't send and sends the choice`);

      // Edit: remove Cara, add Zed (Enter adds); Save asks, Don't send saves without mail, the owner's own row kept.
      await openAt(page, `event=${encodeURIComponent(G(1))}&day=2026-11-02`);
      await page.waitForSelector('[data-sheet]:not([hidden]) [data-edit]'); await page.locator('[data-edit]').click();
      await page.waitForSelector('[data-guests-field]');
      assert.equal(await page.locator('[data-guest-mail]').isVisible(), false, 'Google can skip the mail: no warning');
      await page.locator('[data-guest-remove="cara@example.com"]').click();
      await page.fill('[data-form] [name=guest]', 'zed@example.com'); await page.press('[data-form] [name=guest]', 'Enter');
      assert.deepEqual(await page.locator('.wc-gchip span').allInnerTexts(), ['bob@example.com', 'dev@example.com', 'eve@example.com', 'zed@example.com']);
      if (shots && name === 'phone') await page.screenshot({path: path.join(shots, 'guests-form.png')});
      await page.fill('[data-form] [name=guest]', 'not-an-email'); await page.locator('[data-guest-add]').click();
      assert.match(await page.locator('[data-c-msg]').last().textContent(), /isn’t an email address/);
      await page.fill('[data-form] [name=guest]', '');
      const before = sent.length;
      await page.locator('[data-form] [type=submit]').click();
      assert.match(await page.locator('[data-send-ask] .note').textContent(), /Email the guests about this change\?/);
      assert.equal(sent.length, before, 'nothing is saved before the answer');
      await answer(page, 'none'); await closed(page);
      assert.equal(sent.at(-1)[0], 'update');
      assert.deepEqual(sent.at(-1)[1].attendees, ['me@gmail.com', 'bob@example.com', 'dev@example.com', 'eve@example.com', 'zed@example.com']);
      assert.equal(sent.at(-1)[1].send_updates, 'none');
      // Back keeps the form as typed; an edit that leaves the guests alone still asks, and sends no guest list.
      await openAt(page, `event=${encodeURIComponent(G(1))}&day=2026-11-02`);
      await page.waitForSelector('[data-sheet]:not([hidden]) [data-edit]'); await page.locator('[data-edit]').click();
      await page.fill('[data-form] [name=title]', 'Standup 2'); await page.locator('[data-form] [type=submit]').click();
      await page.waitForSelector('[data-send-ask]'); await page.locator('[data-send-back]').click();
      assert.equal(await page.inputValue('[data-form] [name=title]'), 'Standup 2');
      assert.equal(await page.locator('[data-send-ask]').count(), 0);
      await page.locator('[data-form] [type=submit]').click(); await answer(page, 'all'); await closed(page);
      assert.equal(sent.at(-1)[1].title, 'Standup 2'); assert.equal('attendees' in sent.at(-1)[1], false); assert.equal(sent.at(-1)[1].send_updates, 'all');
      checks.push(`${name}: Edit adds and removes guests; Save asks Send / Don't send (Back keeps the form) and sends the answer`);

      // Delete an event with guests: asks whether to email the cancellation.
      await openAt(page, `event=${encodeURIComponent(G(1))}&day=2026-11-02`);
      await page.waitForSelector('[data-sheet]:not([hidden]) [data-del]');
      await page.locator('[data-del]').click(); await page.locator('[data-del]').click();
      assert.match(await page.locator('[data-send-ask] .note').textContent(), /cancelled/);
      await answer(page, 'none'); await closed(page);
      assert.deepEqual(sent.at(-1), ['delete', {account: 'live:google:me@gmail.com', calendar_id: 'primary', id: 'google-1', send_updates: 'none'}]);
      checks.push(`${name}: Delete of an event with guests asks, Don't send cancels without mail`);

      // Microsoft (Outlook always emails guests): the form says so and does not ask.
      await openAt(page, `event=${encodeURIComponent(M(1))}&day=2026-11-02`);
      await page.waitForSelector('[data-sheet]:not([hidden]) [data-edit]'); await page.locator('[data-edit]').click();
      await page.waitForSelector('[data-guests-field]');
      assert.ok(await page.locator('[data-guest-mail]').isVisible(), 'Outlook: guests always get mail, said under Guests');
      await page.fill('[data-form] [name=title]', 'Standup MS'); await page.locator('[data-form] [type=submit]').click(); await closed(page);
      assert.equal(sent.at(-1)[1].title, 'Standup MS'); assert.equal('send_updates' in sent.at(-1)[1], false);
      checks.push(`${name}: a Microsoft event says guests always get mail and saves without asking`);

      // Event details (contract 1.9): the trip shows its colour, Free and Private on its sheet and in the grid.
      await openAt(page, `event=${encodeURIComponent(G(3))}&day=2026-11-06`);
      await page.waitForSelector('[data-sheet]:not([hidden]) [data-ev-colour]');
      assert.equal((await page.locator('[data-ev-colour] .v').textContent()).trim(), 'Tomato');
      assert.equal((await page.locator('[data-ev-busy] .v').textContent()).trim(), 'Free');
      assert.equal((await page.locator('[data-ev-visibility] .v').textContent()).trim(), 'Private');
      assert.match(await page.locator(`[data-ev="${G(3)}"]`).first().getAttribute('style'), /var\(--red\)/, 'the event is drawn in its own colour');
      assert.doesNotMatch(await page.locator('[data-sheet] .chip i').getAttribute('style'), /var\(--red\)/, 'the Calendar row keeps the calendar\'s colour');
      if (shots && name === 'phone') await page.screenshot({path: path.join(shots, 'details-sheet.png')});
      // Edit Standup: add Meet, 30 minutes + 1 day reminders, Banana, Free, Private; Save asks about the guests.
      await openAt(page, `event=${encodeURIComponent(G(1))}&day=2026-11-02`);
      await page.waitForSelector('[data-sheet]:not([hidden]) [data-edit]'); await page.locator('[data-edit]').click();
      await page.waitForSelector('[data-details]');
      for (const sel of ['[data-meet-field]', '[data-rem-field]', '[data-colour-field]', '[data-busy-field]', '[data-vis-field]']) assert.ok(await page.locator(sel).isVisible(), sel);
      assert.match(await page.locator('[data-rem-none]').textContent(), /usual reminders/);
      await page.locator('[data-form] [name=meet]').check();
      await page.selectOption('[data-form] [name=remAdd]', '1440'); await page.selectOption('[data-form] [name=remAdd]', '30');
      assert.deepEqual(await page.locator('[data-rem-list] span').allInnerTexts(), ['30 minutes before', '1 day before']);
      await page.locator('[data-form] .wc-sw[title="Banana"]').click();
      await page.selectOption('[data-form] [name=busy]', '0'); await page.selectOption('[data-form] [name=visibility]', 'private');
      if (shots && name === 'phone') { await page.locator('[data-details]').scrollIntoViewIfNeeded(); await page.screenshot({path: path.join(shots, 'details-form.png')}); }
      await page.locator('[data-form] [type=submit]').click(); await answer(page, 'none'); await closed(page);
      const det = sent.at(-1)[1];
      assert.deepEqual({color: det.color, busy: det.busy, visibility: det.visibility, reminders: det.reminders, add_meet: det.add_meet, send: det.send_updates},
        {color: '5', busy: false, visibility: 'private', reminders: [30, 1440], add_meet: true, send: 'none'});
      assert.equal('attendees' in det, false, 'guests untouched');
      // Reminders off for one event; nothing else changed is sent.
      await openAt(page, `event=${encodeURIComponent(G(1))}&day=2026-11-02`);
      await page.waitForSelector('[data-sheet]:not([hidden]) [data-edit]'); await page.locator('[data-edit]').click();
      await page.waitForSelector('[data-details]');
      await page.selectOption('[data-form] [name=remAdd]', 'off');
      assert.match(await page.locator('[data-rem-none]').textContent(), /No reminders/);
      await page.locator('[data-form] [type=submit]').click(); await answer(page, 'all'); await closed(page);
      const off = sent.at(-1)[1];
      assert.deepEqual(off.reminders, []);
      for (const k of ['color', 'busy', 'visibility', 'add_meet']) assert.equal(k in off, false, `${k} not sent when unchanged`);
      // Repeats on Google (part 1): a new weekly event; a custom every 2 weeks Mon/Wed/Fri until a date; a series changed
      // to daily from one repeat; a time change together with a repeat change is refused.
      await openAt(page, 'day=2026-11-04');
      await page.locator('[data-new]:visible').first().click(); await page.waitForSelector('[data-form]');
      await page.fill('[data-form] [name=title]', 'Gym');
      await page.selectOption('[data-form] [name=cal]', 'live:google:me@gmail.com');
      assert.ok(await page.locator('[data-grepeat-field]').isVisible(), 'Repeat picker on Google');
      assert.match(await page.locator('[name=grepeat] option[value=weekly]').textContent(), /Every week on Wed/);
      await page.selectOption('[name=grepeat]', 'weekly');
      await page.locator('[data-form] [type=submit]').click(); await closed(page);
      assert.deepEqual(sent.at(-1)[1].recurrence, ['RRULE:FREQ=WEEKLY;BYDAY=WE']);
      await page.locator('[data-new]:visible').first().click(); await page.waitForSelector('[data-form]');
      await page.fill('[data-form] [name=title]', 'Run'); await page.selectOption('[data-form] [name=cal]', 'live:google:me@gmail.com');
      await page.fill('[data-form] [name=start]', '07:00'); await page.fill('[data-form] [name=end]', '08:00');
      await page.selectOption('[name=grepeat]', 'custom'); await page.fill('[name=ginterval]', '2');
      for (const d of ['MO', 'FR']) await page.locator(`[name=gday][value=${d}]`).check();
      await page.selectOption('[name=gend]', 'on'); await page.fill('[name=guntil]', '2027-01-31');
      if (shots && name === 'phone') { await page.locator('[data-grepeat-field]').scrollIntoViewIfNeeded(); await page.screenshot({path: path.join(shots, 'repeat-custom.png')}); }
      await page.locator('[data-form] [type=submit]').click(); await closed(page);
      assert.deepEqual(sent.at(-1)[1].recurrence, ['RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR;UNTIL=20270131T165900Z'], '23:59 Bangkok on the end date, in UTC');
      // Standup repeats: the picker keeps it, Every day changes the whole series (times untouched).
      await openAt(page, `event=${encodeURIComponent(G(1))}&day=2026-11-02`);
      await page.waitForSelector('[data-sheet]:not([hidden]) [data-edit]'); await page.locator('[data-edit]').click();
      await page.waitForSelector('[data-grepeat-field]');
      assert.equal(await page.inputValue('[name=grepeat]'), 'keep');
      await page.selectOption('[name=grepeat]', 'daily'); await page.selectOption('[name=gend]', 'after'); await page.fill('[name=gcount]', '20');
      // A new rule never goes on one repeat; with the times changed too, only This and following can take it (part 3).
      await page.fill('[data-form] [name=start]', '08:30');
      await page.locator('[data-form] [type=submit]').click(); await answer(page, 'none');
      await page.waitForSelector('[data-repeat="following"]');
      assert.equal(await page.locator('[data-repeat="one"]').count(), 0, 'no This event for a new rule');
      assert.equal(await page.locator('[data-repeat="all"]').isDisabled(), true, 'All events keeps every repeat\'s times');
      await page.locator('[data-repeat="cancel"]').click(); await page.waitForFunction(() => document.querySelector('[data-sheet]').hidden);
      await openAt(page, `event=${encodeURIComponent(G(1))}&day=2026-11-02`);
      await page.waitForSelector('[data-sheet]:not([hidden]) [data-edit]'); await page.locator('[data-edit]').click();
      await page.waitForSelector('[data-grepeat-field]');
      await page.selectOption('[name=grepeat]', 'daily'); await page.selectOption('[name=gend]', 'after'); await page.fill('[name=gcount]', '20');
      await page.locator('[data-form] [type=submit]').click(); await answer(page, 'none');
      await page.waitForSelector('[data-repeat="all"]:not([disabled])'); await page.locator('[data-repeat="all"]').click();
      await page.waitForFunction(() => document.querySelector('[data-sheet]').hidden);
      const ser = sent.at(-1)[1];
      assert.deepEqual([ser.scope, ser.recurrence, 'start' in ser, ser.id, ser.send_updates], ['series', ['RRULE:FREQ=DAILY;COUNT=20'], false, 'google-1', 'none']);
      checks.push(`${name}: Google repeats: weekly on create, custom every 2 weeks Mon/Wed/Fri until a date, a series changed to daily x20 (times untouched)`);

      // Part 4: drag the Monday Standup series to Tuesday with All events (desktop mouse; the series moves a day).
      if (!mobile) {
        await openAt(page, 'day=2026-11-02');
        await page.locator('[data-mode="week"]').click();
        const blk = page.locator(`[data-tin] .blk[data-ev="${G(1)}"]`);
        await blk.waitFor();
        await blk.scrollIntoViewIfNeeded();
        const bb = await blk.boundingBox();
        const tue = await page.evaluate(() => { const r = document.querySelector('[data-tin] .col[data-col="2026-11-03"]').getBoundingClientRect(); return r.left + r.width / 2; });
        const x0 = bb.x + 5, y0 = bb.y + Math.min(5, bb.height / 2);
        await page.mouse.move(x0, y0); await page.mouse.down();
        for (let i = 1; i <= 8; i++) await page.mouse.move(x0 + (tue - x0) * i / 8, y0);
        await page.mouse.up();
        await page.waitForSelector('[data-repeat="all"]');
        assert.equal(await page.locator('[data-repeat="all"]').isDisabled(), false, 'All events can move the series to Tuesday');
        await page.locator('[data-repeat="all"]').click();
        await page.waitForFunction(() => /Every repeat moved/.test(document.body.textContent));
        const mv = sent.at(-1)[1];
        assert.deepEqual([mv.scope, mv.id, mv.shift_start_minutes, mv.shift_end_minutes], ['series', 'google-standup', 1440, 1440]);
        checks.push(`${name}: dragging the Monday series to Tuesday with All events moves every repeat a day`);
      }

      // Outlook (wizard-microsoft 1.9): Teams meeting, one reminder, Busy / Free, visibility; no colour, no zone pickers.
      await openAt(page, `event=${encodeURIComponent(M(1))}&day=2026-11-02`);
      await page.waitForSelector('[data-sheet]:not([hidden]) [data-edit]'); await page.locator('[data-edit]').click();
      await page.waitForSelector('[data-details]');
      for (const sel of ['[data-meet-field]', '[data-rem-field]', '[data-busy-field]', '[data-vis-field]']) assert.ok(await page.locator(sel).isVisible(), `Outlook ${sel}`);
      assert.equal(await page.locator('[data-colour-field]').isVisible(), false, 'Outlook: no colours');
      assert.equal(await page.locator('[data-zone-field]').isVisible(), false, 'Outlook: no zone pickers');
      assert.equal(await page.locator('[data-grepeat-field]').isVisible(), false, 'Outlook: no repeat picker yet');
      assert.equal((await page.locator('[data-meet-label]').textContent()).trim(), 'Add Teams meeting');
      await page.selectOption('[data-form] [name=remAdd]', '30'); await page.selectOption('[data-form] [name=remAdd]', '1440');
      assert.deepEqual(await page.locator('[data-rem-list] span').allInnerTexts(), ['1 day before'], 'Outlook keeps one reminder');
      await page.locator('[data-form] [name=meet]').check(); await page.selectOption('[data-form] [name=busy]', '0');
      if (shots && name === 'phone') { await page.locator('[data-details]').scrollIntoViewIfNeeded(); await page.screenshot({path: path.join(shots, 'outlook-details.png')}); }
      await page.locator('[data-form] [type=submit]').click(); await closed(page);
      const ms = sent.at(-1)[1];
      assert.deepEqual([ms.busy, ms.reminders, ms.add_meet, 'color' in ms, 'end_time_zone' in ms, 'send_updates' in ms], [false, [1440], true, false, false, false]);
      // Time zones (part 12): a flight from Bangkok that lands in Tokyo keeps both zones; its times show in them.
      await openAt(page, `event=${encodeURIComponent(G(4))}&day=2026-11-12`);
      await page.waitForSelector('[data-sheet]:not([hidden]) [data-ev-zone]');
      assert.equal((await page.locator('[data-ev-zone] .v').textContent()).trim(), 'Asia/Bangkok → Asia/Tokyo');
      await page.locator('[data-edit]').click(); await page.waitForSelector('[data-details]');
      assert.ok(await page.locator('[data-zone-field]').isVisible(), 'zone pickers on Google');
      assert.deepEqual([await page.inputValue('[name=zone]'), await page.inputValue('[name=endZone]')], ['Asia/Bangkok', 'Asia/Tokyo']);
      assert.deepEqual([await page.inputValue('[name=start]'), await page.inputValue('[name=end]')], ['10:00', '17:30'], 'times in each zone');
      if (shots && name === 'phone') { await page.locator('[data-zone-field]').scrollIntoViewIfNeeded(); await page.screenshot({path: path.join(shots, 'zones-form.png')}); }
      await page.fill('[data-form] [name=end]', '18:00');
      await page.locator('[data-form] [type=submit]').click(); await closed(page);
      const fl = sent.at(-1)[1];
      assert.deepEqual([fl.start, fl.end, fl.time_zone, fl.end_time_zone], ['2026-11-12T10:00', '2026-11-12T18:00', 'Asia/Bangkok', 'Asia/Tokyo']);
      // Duplicate the flight onto Outlook (no zone pickers there): the same moments, shown and sent in the box's zone.
      await openAt(page, `event=${encodeURIComponent(G(4))}&day=2026-11-12`);
      await page.waitForSelector('[data-sheet]:not([hidden]) [data-dup]'); await page.locator('[data-dup]').click();
      await page.waitForSelector('[data-details]');
      assert.deepEqual([await page.inputValue('[name=start]'), await page.inputValue('[name=end]')], ['10:00', '17:30']);
      await page.selectOption('[data-form] [name=cal]', 'live:microsoft:me@outlook.com');
      assert.equal(await page.locator('[data-zone-field]').isVisible(), false);
      assert.deepEqual([await page.inputValue('[name=start]'), await page.inputValue('[name=end]')], ['10:00', '15:30'], '17:30 Tokyo is 15:30 Bangkok');
      await page.selectOption('[data-form] [name=cal]', 'live:google:me@gmail.com');
      assert.deepEqual([await page.inputValue('[name=start]'), await page.inputValue('[name=end]')], ['10:00', '17:30'], 'back on Google: Tokyo again');
      await page.selectOption('[data-form] [name=cal]', 'live:microsoft:me@outlook.com');
      await page.locator('[data-form] [type=submit]').click(); await closed(page);
      const dupMs = sent.at(-1)[1];
      assert.deepEqual([dupMs.start, dupMs.end, dupMs.time_zone, 'end_time_zone' in dupMs], ['2026-11-12T10:00', '2026-11-12T15:30', 'Asia/Bangkok', false]);
      checks.push(`${name}: a Bangkok to Tokyo flight shows both zones, its times in each, and saves both; duplicated onto Outlook it keeps the same moments in the box's zone`);
      checks.push(`${name}: event colour / Free / Private on the sheet; Edit sets Meet, reminders (30 min + 1 day, or none), colour, Free and Private and sends only what changed; none on Outlook`);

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
