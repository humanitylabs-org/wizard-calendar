/* The event sheet and the event forms end above Wizard's floating view bar and scroll to their last line (issue 118).
 * On the phone Wizard draws Calendar's Day / 3 Day / Week / Month in its own bar floating over the bottom of the app's
 * window (wizard-ux core/phone-sections.css .wapp-tabs: a 36 px bar 25 px above the window's bottom, over a 96 px fade).
 * The sheet that opens on an event, the Edit event form and the New event form must each scroll by finger to their last
 * button, with that button fully above the bar and tappable; long titles, places and notes wrap. In a desktop browser
 * (Calendar's own switcher) the sheet's last button is on screen too.
 * With the keyboard up (issue 147) the window is only a strip: the field you type in (Title, Where, Guests, Notes) is fully
 * visible in New, Edit and Duplicate, with no button row, sheet top or Wizard bar on it, and the button is still reached.
 * Calendar runs in a same-origin frame in a host page with a copy of that bar (as qa/bottom_hours.cjs).
 * Run against qa/live_fake.py (loopback dev mode, WIZARD_CORE_DIR=<wizard-ux>/web/core):
 *   CALENDAR_LIVE_URL=<qa/live_fake.py> node qa/sheet_bottom.cjs   (SHOTS_DIR=<dir> saves sheet-bottom.png) */
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const base = process.env.CALENDAR_LIVE_URL || 'http://127.0.0.1:18930';
const W = 412, H = 860, BAR_BOTTOM = 25, BAR_H = 36;
const LONG_TITLE = 'HHH 4: 9/26 quarterly planning with the whole regional operations team and partners';
const LONG_PLACE = 'Conference room Supercalifragilisticexpialidocious-Building-East-Wing, 1234 Very Long Street Name, Bangkok';
const LONG_NOTES = Array.from({length: 14}, (_, i) => `Line ${i + 1}: agenda item with a fairly long description to read in full`).join('\n');
const wrap = (answer) => `;(() => { const orig = window.WizardApp; if (!orig) return;
  const w = Object.create(orig);
  Object.defineProperty(w, 'tabs', { value: Object.freeze({ set: () => Promise.resolve(${answer}) }) });
  window.WizardApp = w; })();`;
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
  const open = async ({answer, phone, shell}) => {
    const context = await browser.newContext(phone ? {viewport: {width: W, height: H}, hasTouch: true, isMobile: true} : {viewport: {width: 1280, height: 800}});
    await context.clock.setFixedTime(new Date('2026-11-02T08:30:00+07:00'));
    await context.addInitScript(() => localStorage.setItem('wc.mode', 'day'));
    await context.route(/\/core\/app-client\.js$/, async (route) => {
      const res = await route.fetch();
      await route.fulfill({response: res, body: (await res.text()) + wrap(answer)});
    });
    await context.route(/\/__shell\.html$/, (route) => route.fulfill({contentType: 'text/html', body: SHELL}));
    // A long event like James's "HHH 4: 9/26": a long title, place and notes on the live Standup.
    await context.route(/\/api\/events\?/, async (route) => {
      const r = await route.fetch(); const j = await r.json();
      for (const e of j.events) if (e.id.endsWith('|google-1')) Object.assign(e, {title: LONG_TITLE, location: LONG_PLACE, description: LONG_NOTES});
      await route.fulfill({response: r, json: j});
    });
    const page = await context.newPage(); page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(base + (shell ? '/__shell.html' : '/'));
    const frame = shell ? await (await page.waitForSelector('iframe')).contentFrame() : page.mainFrame();
    await frame.waitForFunction(() => /visible events/.test(document.querySelector('[data-status]')?.textContent || ''));
    await frame.waitForTimeout(500);
    return {context, page, frame};
  };
  // Swipe up on the sheet with a real finger (CDP touch events on the page) until it stops moving.
  const swipe = async (page, frame, phone) => {
    const box = await frame.evaluate(() => { const r = document.querySelector('[data-sheet]').getBoundingClientRect(); return {x: r.left + r.width / 2, top: r.top, bottom: r.bottom}; });
    const before = await frame.evaluate(() => document.querySelector('[data-sheet]').scrollTop);
    if (!phone) { await page.mouse.move(box.x, (box.top + box.bottom) / 2); for (let i = 0; i < 20; i++) await page.mouse.wheel(0, 400); await page.waitForTimeout(300); }
    else {
      const cdp = await page.context().newCDPSession(page);
      const strip = box.bottom - box.top < 300; // the keyboard is up: shorter strokes, more of them
      const y0 = Math.min(box.bottom - (strip ? 66 : 120), box.top + 420), y1 = box.top + (strip ? 5 : 60);
      for (let n = 0; n < (strip ? 24 : 8); n++) {
        await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [{x: box.x, y: y0, id: 1}]});
        for (let k = 1; k <= 10; k++) await cdp.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: [{x: box.x, y: y0 + (y1 - y0) * k / 10, id: 1}]});
        await cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
        await page.waitForTimeout(250);
        if (strip && await frame.evaluate(() => { const e = document.querySelector('[data-sheet]'); return e.scrollTop >= e.scrollHeight - e.clientHeight - 1; })) break;
      }
      await page.waitForTimeout(600);
    }
    const after = await frame.evaluate(() => { const s = document.querySelector('[data-sheet]'); return {top: s.scrollTop, max: s.scrollHeight - s.clientHeight}; });
    return {before, ...after};
  };
  // The sheet's last button after swiping to the end: where it is, and what a tap on its middle reaches.
  const last = async (page, frame, shell) => {
    const b = await frame.evaluate(() => {
      const s = document.querySelector('[data-sheet]');
      const btns = [...s.querySelectorAll('button, a.btn, .acts a')].filter((x) => x.getBoundingClientRect().height > 0 && !x.closest('.sh-top'));
      const el = btns[btns.length - 1], r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      return {text: el.textContent.trim(), bottom: r.bottom, x, y, inFrame: el === hit || el.contains(hit), height: innerHeight};
    });
    b.hostHit = shell ? await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.tagName, [b.x, b.y]) : 'IFRAME';
    return b;
  };
  const wraps = (frame) => frame.evaluate(() => {
    const s = document.querySelector('[data-sheet]');
    return [...s.querySelectorAll('h2, .row .v')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent.slice(0, 40));
  });
  const barTop = H - BAR_BOTTOM - BAR_H;
  const openEvent = async (frame) => {
    await frame.locator('.blk', {hasText: 'HHH 4'}).first().click({position: {x: 5, y: 5}});
    await frame.waitForFunction(() => /HHH 4/.test(document.querySelector('[data-sheet]:not([hidden])')?.textContent || ''), null, {timeout: 5000});
    await frame.waitForTimeout(400);
  };
  const assertEnd = async (label, page, frame, {phone, shell, limit}) => {
    const s = await swipe(page, frame, phone);
    assert.ok(s.max > 0 ? s.top >= s.max - 2 : true, `${label}: the sheet scrolls to its end (scrollTop ${s.top} of ${s.max})`);
    const b = await last(page, frame, shell);
    assert.ok(b.bottom <= limit, `${label}: last button "${b.text}" ends above the bar (${Math.round(b.bottom)} vs ${limit})`);
    assert.ok(b.inFrame, `${label}: last button "${b.text}" is the thing under its middle`);
    assert.equal(b.hostHit, 'IFRAME', `${label}: last button "${b.text}" is not under Wizard's bar`);
    checks.push(`${label}: swiped ${Math.round(s.top - s.before)} px to the end, last button "${b.text}" ends at ${Math.round(b.bottom)} px (limit ${limit})`);
    return b;
  };
  try {
    // Phone in WizardOS: the event sheet, the Edit form, the New event form.
    {
      const o = {answer: true, phone: true, shell: true, limit: barTop - 4};
      const {context, page, frame} = await open(o);
      assert.ok(await frame.evaluate(() => document.documentElement.hasAttribute('data-wc-wizard-tabs')), 'Wizard draws the views');
      await openEvent(frame);
      const bad = await wraps(frame);
      assert.deepEqual(bad, [], 'long title, place and notes wrap');
      checks.push('phone sheet: long title, place and notes wrap (nothing cut off sideways)');
      const b = await assertEnd('phone event sheet', page, frame, o);
      assert.equal(b.text, 'Duplicate', 'the sheet ends with Duplicate');
      if (process.env.SHOTS_DIR) await page.screenshot({path: `${process.env.SHOTS_DIR}/sheet-bottom.png`});
      await frame.locator('[data-sheet] [data-dup]').tap();
      await frame.waitForFunction(() => /Duplicate event/.test(document.querySelector('[data-sheet] h2')?.textContent || ''), null, {timeout: 5000});
      checks.push('phone event sheet: Duplicate taps and opens the Duplicate event form');
      await frame.locator('[data-sheet] [data-close]').tap();
      await openEvent(frame);
      await frame.locator('[data-sheet] [data-edit]').tap();
      await frame.waitForFunction(() => /Edit event/.test(document.querySelector('[data-sheet] h2')?.textContent || ''), null, {timeout: 5000});
      await frame.waitForTimeout(400);
      await assertEnd('phone Edit event form', page, frame, o);
      await frame.locator('[data-sheet] [data-close]').tap();
      await frame.waitForTimeout(300);
      await frame.locator('.bar > .new-btn').tap();
      await frame.waitForFunction(() => /New event/.test(document.querySelector('[data-sheet] h2')?.textContent || ''), null, {timeout: 5000});
      await frame.waitForTimeout(400);
      await assertEnd('phone New event form', page, frame, o);
      await context.close();
    }
    // The keyboard is up (issue 147): the window shrinks under the focused field, as Android does. 193 px is the owner's
    // window with Wizard's bars still there, 263 px the same one without the bottom bar, 421 px a tall phone's (the button row still sticks there).
    for (const [w, h] of [[327, 193], [327, 263], [412, 421]]) {
      const {context, page, frame} = await open({answer: true, phone: true, shell: true});
      const tall = h > 300 ? 860 : 620;
      await page.setViewportSize({width: w, height: tall});
      const clear = async (label, name) => {
        await frame.waitForTimeout(250);
        const r = await frame.evaluate((n) => {
          const f = document.querySelector('[data-form]').elements[n], b = f.getBoundingClientRect();
          const on = [b.top + 2, (b.top + b.bottom) / 2, b.bottom - 2].map((y) => document.elementFromPoint(b.left + b.width / 2, y));
          return {focused: document.activeElement === f, top: Math.round(b.top), bottom: Math.round(b.bottom), x: b.left + b.width / 2, over: on.filter((e) => e !== f).map((e) => e ? e.className || e.tagName : 'outside')};
        }, name);
        const host = await page.evaluate(([x, t, b]) => [t + 2, (t + b) / 2, b - 2].map((y) => document.elementFromPoint(x, y)?.tagName), [r.x, r.top, r.bottom]);
        assert.ok(r.focused, `${label}: ${name} has the cursor`);
        assert.deepEqual(r.over, [], `${label}: nothing sits on ${name} (${r.top}-${r.bottom} px)`);
        assert.deepEqual(host, ['IFRAME', 'IFRAME', 'IFRAME'], `${label}: Wizard's bar is not on ${name} (${r.top}-${r.bottom} px)`);
        return `${name} ${r.top}-${r.bottom}`;
      };
      const opens = {
        'New event': async () => { await frame.locator('.bar > .new-btn').tap(); },
        'Edit event': async () => { await openEvent(frame); await frame.locator('[data-sheet] [data-edit]').tap(); },
        'Duplicate event': async () => { await openEvent(frame); await frame.locator('[data-sheet] [data-dup]').tap(); },
      };
      for (const [title, go] of Object.entries(opens)) {
        await go();
        await frame.waitForFunction((t) => document.querySelector('[data-sheet] h2')?.textContent === t, title, {timeout: 5000});
        await frame.waitForTimeout(300);
        const label = `${title}, keyboard up (${w}x${h})`, seen = [];
        for (const name of ['title', 'location', 'guest', 'description']) {
          if (!await frame.evaluate((n) => !!document.querySelector('[data-form]').elements[n]?.getClientRects().length, name)) continue;
          // The keyboard opens under a field that already has the cursor...
          if (!(title === 'New event' && name === 'title')) await frame.locator(`[data-form] [name=${name}]`).tap();
          await page.setViewportSize({width: w, height: h});
          if (name === 'title' && h < 300 && process.env.SHOTS_DIR) { await frame.waitForTimeout(250); await page.screenshot({path: `${process.env.SHOTS_DIR}/keyboard-${title.split(' ')[0].toLowerCase()}-${h}.png`}); }
          seen.push(await clear(label, name));
          // ... and closes again.
          await page.setViewportSize({width: w, height: tall});
          await frame.waitForTimeout(150);
        }
        assert.ok(seen.length >= 3, `${label}: Title, Where and Notes were tried (${seen})`);
        // The keyboard stays up and the cursor goes from field to field.
        await frame.locator('[data-form] [name=title]').tap();
        await page.setViewportSize({width: w, height: h});
        for (const name of ['location', 'description', 'title']) { await frame.evaluate((n) => document.querySelector('[data-form]').elements[n].focus(), name); await clear(`${label}, next field`, name); }
        const end = await assertEnd(label, page, frame, {phone: true, shell: true, limit: h - BAR_BOTTOM - BAR_H});
        assert.match(end.text, /^(Add event|Save)$/, `${label}: the form ends with its button`);
        checks.push(`${label}: fully visible: ${seen.join(', ')}`);
        await page.setViewportSize({width: w, height: tall});
        await frame.locator('[data-sheet] [data-close]').tap();
        await frame.waitForTimeout(300);
      }
      await context.close();
    }
    // Desktop browser (Calendar's own switcher): the sheet and the Edit form end on screen.
    {
      const {context, page, frame} = await open({answer: false, phone: false, shell: false});
      await openEvent(frame);
      assert.deepEqual(await wraps(frame), [], 'desktop: long title, place and notes wrap');
      await assertEnd('desktop event sheet', page, frame, {phone: false, shell: false, limit: 800});
      await frame.locator('[data-sheet] [data-edit]').click();
      await frame.waitForFunction(() => /Edit event/.test(document.querySelector('[data-sheet] h2')?.textContent || ''), null, {timeout: 5000});
      await assertEnd('desktop Edit event form', page, frame, {phone: false, shell: false, limit: 800});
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
