/* Calendar's views in Wizard's standalone bottom bar (wizard-ux issue 2648). Calendar hands Day, 3 Day, Week and Month to
 * WizardApp.tabs.set with the current one on, switches view on a tap, re-sends on every view change (never the same list
 * twice) and hides its own switcher on phone size only while Wizard answers true. When Wizard answers false (an older
 * Wizard, Wizard's switch off) nothing changes: the page looks exactly as it does without the call.
 * WizardApp.tabs is replaced by a recording fake (the real app-client.js is served, then wrapped).
 * Run against qa/live_fake.py (loopback dev mode, WIZARD_CORE_DIR=<wizard-ux>/web/core):
 *   CALENDAR_LIVE_URL=<qa/live_fake.py> node qa/standalone_tabs.cjs */
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const base = process.env.CALENDAR_LIVE_URL || 'http://127.0.0.1:18930';
// Wraps WizardApp so tabs.set records each call and answers `answer` (null: no tabs API, like an older app-client).
const wrap = (answer) => `;(() => { const orig = window.WizardApp; window.__tabs = []; window.__onTab = null;
  const w = Object.create(orig);
  Object.defineProperty(w, 'tabs', { value: ${answer === null ? 'undefined' : `Object.freeze({ set: (tabs, onTab) => { window.__tabs.push(JSON.parse(JSON.stringify(tabs))); window.__onTab = onTab; return Promise.resolve(${answer}); } })`} });
  window.WizardApp = w; })();`;
(async () => {
  const browserPath = process.env.BROWSER_PATH;
  const browser = await chromium.launch(browserPath ? {headless: true, executablePath: browserPath} : {headless: true, channel: process.env.BROWSER_CHANNEL || 'chrome'});
  const checks = [], errors = [];
  const open = async (answer, viewport = {width: 412, height: 860}) => {
    const context = await browser.newContext({viewport, hasTouch: true, isMobile: viewport.width < 600});
    await context.clock.setFixedTime(new Date('2026-11-04T10:00:00+07:00'));
    await context.addInitScript(() => localStorage.setItem('wc.mode', 'week'));
    await context.route(/\/core\/app-client\.js$/, async (route) => {
      const res = await route.fetch();
      await route.fulfill({response: res, body: (await res.text()) + wrap(answer)});
    });
    const page = await context.newPage(); page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(base + '/');
    await page.waitForFunction(() => /visible events/.test(document.querySelector('[data-status]').textContent));
    await page.waitForTimeout(400);
    return {context, page};
  };
  const look = (page) => page.evaluate(() => {
    const vis = (s) => { const e = document.querySelector(s); return !!e && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().height > 0; };
    return {attr: document.documentElement.hasAttribute('data-wc-wizard-tabs'), ownTabs: vis('.app > .tabs'), topNew: vis('.bar > .new-btn'),
      bottomNew: vis('.tabs .tab-new'), settings: vis('[data-cals]'), mode: document.querySelector('[data-mode].on')?.dataset.mode};
  });
  const sent = (page) => page.evaluate(() => window.__tabs);
  try {
    // Without the tabs API (an older Wizard) and with Wizard answering false the phone page is the same, pixel for pixel.
    const old = await open(null), off = await open(false);
    const lookOld = await look(old.page), lookOff = await look(off.page);
    assert.deepEqual(lookOff, lookOld, 'false: same chrome as without the tabs API');
    assert.equal(lookOff.attr, false, 'false: no root attribute');
    assert.ok(lookOff.ownTabs && lookOff.bottomNew && !lookOff.topNew, 'false: own view switcher and its + stay at the bottom');
    await old.page.waitForTimeout(1500); // the top bar settles a moment after the events arrive (fitTitle)
    const same = async () => { for (let i = 0; i < 5; i++) {
      if (!Buffer.compare(await old.page.screenshot({animations: 'disabled'}), await off.page.screenshot({animations: 'disabled'}))) return true;
      await old.page.waitForTimeout(600); } return false; };
    assert.ok(await same(), 'false: identical screenshot');
    const offSent = await sent(off.page);
    assert.deepEqual(offSent[0], [{id: 'day', label: 'Day', on: false}, {id: '3day', label: '3 Day', on: false},
      {id: 'week', label: 'Week', on: true}, {id: 'month', label: 'Month', on: false}], 'the four real views, Week on');
    checks.push('false/absent: nothing changes; Day, 3 Day, Week, Month sent with Week on');
    await old.context.close(); await off.context.close();

    // Wizard draws them: the own switcher steps aside on phone size, + returns to the top bar, Settings stays.
    const on = await open(true);
    let l = await look(on.page);
    assert.ok(l.attr && !l.ownTabs && l.topNew && l.settings, `true: own switcher hidden, + in the top bar, Settings kept (${JSON.stringify(l)})`);
    assert.equal((await sent(on.page)).length, 1, 'sent once on open (switch re-reads do not re-send the same list)');
    // A tap in Wizard's bar switches view with Calendar's own function and re-sends with the new one on.
    await on.page.evaluate(() => window.__onTab({id: 'month'}));
    await on.page.waitForTimeout(200);
    l = await look(on.page);
    assert.equal(l.mode, 'month', 'tap Month: Month view');
    assert.ok(!(await on.page.$eval('[data-scroll]', (e) => e.hidden)), 'tap Month: the month grid shows');
    let s = await sent(on.page);
    assert.equal(s.length, 2); assert.equal(s[1].find((t) => t.on).id, 'month', 're-sent with Month on');
    await on.page.evaluate(() => window.__onTab({id: 'month'}));
    await on.page.evaluate(() => window.__onTab({id: 'nope'}));
    await on.page.waitForTimeout(200);
    assert.equal((await sent(on.page)).length, 2, 'same view or an unknown id: nothing re-sent');
    // A view change inside Calendar (Month's day number opens Day) re-sends too.
    await on.page.evaluate(() => window.__onTab({id: '3day'}));
    await on.page.waitForTimeout(200);
    s = await sent(on.page);
    assert.equal(s.at(-1).find((t) => t.on).id, '3day', 'tap 3 Day: re-sent with 3 Day on');
    assert.equal(await on.page.$$eval('[data-tin] .col', (c) => c.length), 3, 'tap 3 Day: three columns');
    checks.push('true: own switcher hidden on phone size, + in the top bar, taps switch view and re-send');
    await on.context.close();

    // Wide windows keep their own switcher even when Wizard answers true (phone size only).
    const wide = await open(true, {width: 1280, height: 900});
    l = await look(wide.page);
    assert.ok(l.attr && l.ownTabs, 'wide: own switcher stays');
    await wide.page.locator('.app > .tabs [data-mode="day"]').click();
    await wide.page.waitForTimeout(200);
    assert.equal((await sent(wide.page)).at(-1).find((t) => t.on).id, 'day', 'own tab click re-sends with Day on');
    checks.push('wide: own switcher kept; a click on it re-sends');
    await wide.context.close();
    assert.deepEqual(errors, [], 'no page errors');
    console.log(JSON.stringify({ok: true, count: checks.length, checks}, null, 2));
  } catch (e) {
    console.log(JSON.stringify({ok: false, checks, errors, error: String(e.stack || e)}, null, 2));
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
})();
