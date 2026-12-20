/* Issue 119: an event from a calendar Connected accounts shares read-only, whose account is not connected in the Google
 * app, offers "Connect Google to change it here" (Microsoft for an Outlook account) instead of sending the owner to
 * Google Calendar. The button opens Calendar's connect sheet at that app; once connected, the calendar shows once, from
 * the Google app, with Edit and Delete. Phone, narrow desktop and wide desktop.
 * Run against qa/live_fake.py with its Connected accounts fake and signed-out source apps:
 *   mkdir -p $SIGNIN; FAKE_SIGNIN_DIR=$SIGNIN CONNECTED_ACCOUNTS=1 PORT=18930 python3 qa/live_fake.py &
 *   SIGNIN_DIR=$SIGNIN CALENDAR_LIVE_URL=http://127.0.0.1:18930 node qa/connect_to_change.cjs   (SHOTS_DIR=<dir> saves after-*.png) */
const {chromium} = require('playwright');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const base = process.env.CALENDAR_LIVE_URL || 'http://127.0.0.1:18930';
const signin = process.env.SIGNIN_DIR;
const shots = process.env.SHOTS_DIR || '';
if (!signin) throw new Error('SIGNIN_DIR (the FAKE_SIGNIN_DIR of qa/live_fake.py) is required');
const signedIn = (on) => { const f = path.join(signin, 'google'); if (on) fs.writeFileSync(f, ''); else fs.rmSync(f, {force: true}); };
const view = (page) => page.evaluate(async () => (await fetch('api/events?from=2026-11-01&to=2026-11-10&wait=1', {headers: {'X-Wizard-Request': 'calendar'}})).json());

// The Google app's owner routes the connect sheet talks to: a Quick connect that finishes at once (and signs the fake
// Google app in, as connecting does on a box).
async function fakeGoogleApp(context) {
  await context.route(/\/wizard-google\//, (route) => {
    const url = new URL(route.request().url()), p = url.pathname.replace(/^\/wizard-google\//, '');
    const json = (v, status = 200) => route.fulfill({status, contentType: 'application/json', body: JSON.stringify(v)});
    if (p === 'api/session') return json({csrf: 'csrf-119'});
    if (p === 'api/quick/flow' && route.request().method() === 'POST') return json({flow: 'flow-119', go: 'about:blank', steps: [{id: 'google', label: 'Google', done: false}]});
    if (p === 'api/quick/flow') { signedIn(true); return json({state: 'done', result: {email: 'me@gmail.com'}, connected: true}); }
    return json({error: {code: 'not_found', message: 'not in this fake'}}, 404);
  });
}

(async () => {
  const browserPath = process.env.BROWSER_PATH;
  const browser = await chromium.launch(browserPath ? {headless: true, executablePath: browserPath} : {headless: true, channel: process.env.BROWSER_CHANNEL || 'chrome'});
  const checks = [], errors = [];
  try {
    for (const size of [{width: 390, height: 844}, {width: 900, height: 800}, {width: 1440, height: 900}]) {
      const w = size.width, phone = w < 600;
      signedIn(false);
      const context = await browser.newContext({viewport: size, timezoneId: 'Asia/Bangkok', ...(phone ? {isMobile: true, hasTouch: true} : {})});
      await context.clock.setFixedTime(new Date('2026-11-04T08:00:00+07:00'));
      await fakeGoogleApp(context);
      const page = await context.newPage();
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(base + '/');
      await page.evaluate(() => fetch('api/events?from=2026-11-01&to=2026-11-10&fresh=1', {headers: {'X-Wizard-Request': 'calendar'}}));
      await page.reload();
      await page.locator('[data-ev]', {hasText: 'Planning'}).first().waitFor({timeout: 15000});
      if (phone) await page.locator('[data-mode="day"]').first().click().catch(() => {});

      // Each read-only Connected accounts event offers its own app's connect button; none says "Change it in Google Calendar".
      const openPlanning = async (calendar) => {
        const blocks = page.locator('[data-ev]', {hasText: 'Planning'});
        for (let i = 0; i < await blocks.count(); i++) {
          await blocks.nth(i).click({position: {x: 5, y: 5}});
          await page.locator('[data-sheet] [data-read-only]').waitFor({timeout: 5000});
          if ((await page.locator('[data-sheet] .chip').textContent()).trim() === calendar) return;
          await page.locator('[data-sheet] [data-close]').click();
          await page.waitForTimeout(300);
        }
        throw new Error(`no Planning event in ${calendar}`);
      };
      const seen = {};
      for (const [calendar, app] of [['Work', 'Google'], ['Outlook', 'Microsoft'], ['Me', 'Google']]) {
        await openPlanning(calendar);
        const note = (await page.locator('[data-sheet] [data-read-only]').textContent()).trim();
        assert.doesNotMatch(note, /Change it in Google Calendar/, `${calendar}: ${note}`);
        assert.match(note, new RegExp(`Connect ${app} to change or delete it here`), note);
        const btn = page.locator(`[data-sheet] button[data-connect="${app.toLowerCase()}"]`);
        assert.equal((await btn.textContent()).trim(), `Connect ${app} to change it here`);
        assert.ok(await btn.isVisible(), `${calendar}: the button is visible`);
        assert.equal(await page.locator('[data-sheet] [data-edit], [data-sheet] [data-del]').count(), 0);
        seen[calendar] = app;
        if (calendar !== 'Me') await page.locator('[data-sheet] [data-close]').click();
        await page.waitForTimeout(300);
      }
      checks.push(`${w}: read-only events say "Connect Google/Microsoft to change it here" with that button, never "Change it in Google Calendar" (${JSON.stringify(seen)})`);

      // The button opens Calendar's connect sheet at Google; connecting there makes the calendar Google's, once.
      await page.locator('[data-sheet] button[data-connect="google"]').click();
      const sheet = page.locator('dialog.wz-sheet[open]');
      await sheet.waitFor({timeout: 5000});
      assert.equal((await sheet.locator('h2').textContent()).trim(), 'Connect Google');
      checks.push(`${w}: the button opens the connect sheet at Google`);
      await sheet.locator('button', {hasText: 'Quick connect'}).click();
      await page.waitForFunction(() => !document.querySelector('dialog.wz-sheet[open]'), null, {timeout: 15000});
      const standup = page.locator('[data-ev]', {hasText: 'Standup'});
      const after = await view(page);
      const me = after.calendars.filter((c) => (c.email || '').toLowerCase() === 'me@gmail.com' || c.id === 'live:google:me@gmail.com');
      assert.deepEqual(me.map((c) => [c.source, !!c.live]), [['google', true]], JSON.stringify(me));
      assert.ok(!after.events.some((e) => e.cal.startsWith('ca:') && after.calendars.find((c) => c.id === e.cal)?.email === 'me@gmail.com'));
      checks.push(`${w}: after connecting, me@gmail.com shows once, from the Google app`);
      // A Google event of that calendar has Edit and Delete (Standup is on Mon 2 Nov).
      await page.goto(base + '/');
      if (phone) await page.locator('[data-mode="week"]').first().click().catch(() => {});
      await standup.first().waitFor({timeout: 15000});
      await standup.first().click({position: {x: 5, y: 5}});
      await page.locator('[data-sheet] [data-edit]').waitFor({timeout: 5000});
      assert.equal(await page.locator('[data-sheet] [data-del]').count(), 1);
      assert.equal(await page.locator('[data-sheet] [data-read-only]').count(), 0);
      checks.push(`${w}: its events have Edit and Delete`);
      if (shots) { await page.waitForTimeout(400); await page.screenshot({path: path.join(shots, `after-connect-${w}.png`)}); }
      await context.close();
    }
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ok: true, count: checks.length, checks}, null, 1));
  } catch (e) {
    console.log(JSON.stringify({ok: false, checks, errors, error: String(e && e.stack || e)}, null, 1));
    process.exitCode = 1;
  } finally { signedIn(false); await browser.close(); }
})();
