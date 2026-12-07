// wizard-calendar#94 (rule since 28 Oct 2026): a floating panel that carries text is never see-through, in any skin,
// hosted in WizardOS (transparent canvas, translucent --wz-surface / --wz-overlay, no --wz-panel) or opened on its own.
// Proof, modelled on wizard-messenger tests/opaque_overlays_browser.cjs: open the real Calendar page, put each panel
// over loud text, screenshot its inside once with the text shown and once hidden, and require identical pixels.
// Env: CALENDAR_URL (app/server.py, CALENDAR_LIVE=off, CALENDAR_DEV_MODE=loopback-single-owner), BROWSER_PATH.
const assert = require('node:assert/strict');
const {chromium} = require('playwright');
const base = process.env.CALENDAR_URL || 'http://127.0.0.1:8799';

// What the shell's Appearance host sends (wizard-ux web/kit/wizard-tokens.css values; canvas transparent when hosted).
const NEBULA = {canvas: 'transparent', base: '#05030c', chrome: 'rgba(16,10,34,.6)', overlay: 'rgba(28,19,58,.72)',
  surface: 'color-mix(in srgb, #f3efff 6%, transparent)', 'surface-raised': 'color-mix(in srgb, #f3efff 10%, transparent)',
  text: '#f3efff', 'text-secondary': '#b9b0d8', 'text-muted': '#9890b8', border: 'rgba(243,239,255,.14)',
  accent: '#9d85ff', 'accent-soft': 'rgba(157,133,255,.18)', 'on-accent': '#10121c', 'reader-surface': '#120d22'};
const PAPER = {canvas: 'transparent', base: '#f4ecd8', chrome: 'rgba(244,236,216,.6)', overlay: 'rgba(255,250,238,.72)',
  surface: 'color-mix(in srgb, #2b2118 6%, transparent)', 'surface-raised': 'color-mix(in srgb, #2b2118 10%, transparent)',
  text: '#2b2118', 'text-secondary': '#5a4a3a', 'text-muted': '#7a6a58', border: 'rgba(43,33,24,.16)',
  accent: '#8a5a2b', 'accent-soft': 'rgba(138,90,43,.16)', 'on-accent': '#fff8ec', 'reader-surface': '#f8f1e0'};
const SKINS = [
  {name: 'nebula hosted', tokens: NEBULA, scheme: 'dark'},
  {name: 'paper (light) hosted', tokens: PAPER, scheme: 'light'},
  {name: 'standalone dark', scheme: 'dark'},
  {name: 'standalone light', scheme: 'light'},
];

const loudRows = n => Array.from({length: n}, (_, i) =>
  `<p style="margin:0;font:700 1.75rem sans-serif;color:${i % 2 ? '#fff' : '#ff0'};background:${i % 3 ? '#c00' : '#00c'}">BEHIND ${i} WWWWWWWWWWWWWW</p>`).join('');

// Each panel with the markup Calendar renders (web/app.js) and where its text sits.
const PANELS = {
  'undo toast': {sel: '.wc-undo[data-qa-panel]', html: `<div class="wc-undo" data-qa-panel role="status"><span>Event moved</span><button class="lnk" type="button">Undo</button></div>`},
  'event sheet': {sel: '.sheet[data-qa-panel]', html: `<div class="sheet-back" data-qa-panel style="background:none"></div><div class="sheet" data-qa-panel style="animation:none;height:22rem">
      <div class="sh-top"><b>Event</b></div><h2>Dentist</h2><div class="row">Tuesday 8 December · 10:00–11:00</div>
      <form class="ev-form"><div class="row">Notes</div><div class="live-acts"><button class="btn primary" type="button">Save</button></div></form></div>`, inset: 24},
  'event sheet top bar': {sel: '.sheet[data-qa-panel] .sh-top', html: null},
  'event sheet action bar': {sel: '.sheet[data-qa-panel] .ev-form > .live-acts', html: null},
  'settings layer': {sel: '.wc-layer[data-qa-panel]', html: `<div class="wc-layer" data-qa-panel><div class="bar"><b>Settings</b></div><p>Calendars and accounts</p></div>`},
  'connect sheet': {sel: 'dialog.wc-sheet[data-qa-panel]', html: `<dialog class="wc-sheet" data-qa-panel><h2>Connect a calendar</h2><p class="muted">Google, Microsoft or a link</p></dialog>`, modal: true},
  'agenda day label': {sel: '#qa-agenda .dh', html: `<div class="agenda" data-qa-panel id="qa-agenda" style="position:fixed;inset:0;overflow:auto;z-index:40;margin:0">
      <div class="dh">Today<small>7 December</small></div><div data-qa-loud>${loudRows(40)}</div></div>`, scroll: '#qa-agenda'},
};

(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.BROWSER_PATH || undefined, args: ['--no-sandbox']});
  const results = [];
  try {
    for (const skin of SKINS) {
      const page = await browser.newPage({viewport: {width: 412, height: 860}, deviceScaleFactor: 1, colorScheme: skin.scheme});
      await page.goto(base + '/');
      await page.waitForSelector('.app');
      if (skin.tokens) await page.evaluate(({t, scheme}) => {
        const r = document.documentElement;
        for (const [k, v] of Object.entries(t)) r.style.setProperty('--wz-' + k, v);
        r.style.colorScheme = scheme; r.dataset.skin = 'qa'; r.setAttribute('data-wz-hosted', '');
      }, {t: skin.tokens, scheme: skin.scheme});
      // Loud text over the whole app, under every floating panel (sheets start at z-index 10).
      await page.evaluate(html => {
        const d = document.createElement('div'); d.id = 'qa-loud'; d.dataset.qaLoud = '';
        d.style.cssText = 'position:fixed;inset:0;z-index:5;overflow:hidden;pointer-events:none'; d.innerHTML = html;
        document.querySelector('.app').append(d); // .app is fixed, so its own stacking context: stay inside it
      }, loudRows(40));
      let open = null;
      for (const [name, p] of Object.entries(PANELS)) {
        if (p.html) {
          open = name;
          await page.evaluate(({html, modal, scroll}) => {
            document.querySelectorAll('[data-qa-panel]').forEach(e => e.remove());
            const host = document.querySelector('.app'); const t = document.createElement('template'); t.innerHTML = html;
            for (const el of [...t.content.children]) (el.tagName === 'DIALOG' ? document.body : host).append(el);
            if (modal) document.querySelector('dialog[data-qa-panel]').showModal();
            if (scroll) document.querySelector(scroll).scrollTop = 240;
          }, p);
        }
        const el = page.locator(p.sel).first();
        const b = await el.boundingBox(); assert(b && b.width > 40 && b.height > 16, `${name} rendered in ${skin.name}`);
        const ix = p.inset || 14, iy = Math.min(6, b.height / 4);
        const clip = {x: Math.max(0, b.x + ix), y: Math.max(0, b.y + iy), width: Math.min(412, b.width) - 2 * ix, height: Math.min(860 - b.y, b.height) - 2 * iy};
        const show = v => page.evaluate(v => document.querySelectorAll('[data-qa-loud]').forEach(e => { e.style.visibility = v; }), v);
        await show('visible'); const over = await page.screenshot({clip});
        await show('hidden'); const bare = await page.screenshot({clip});
        await show('visible');
        results.push({skin: skin.name, panel: name, opaque: over.equals(bare), bg: await el.evaluate(e => getComputedStyle(e).backgroundColor)});
      }
      assert(open);
      await page.close();
    }
  } finally { await browser.close(); }
  const bad = results.filter(r => !r.opaque);
  console.log(JSON.stringify({checked: results.length, see_through: bad}, null, 1));
  assert.equal(bad.length, 0, 'every floating panel with text must be fully opaque');
  console.log(`PASS opaque panels (${results.length} panel x skin checks)`);
})().catch(e => { console.error(e); process.exit(1); });
