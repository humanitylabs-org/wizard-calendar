/* Wizard Calendar — Day / Week / Month views (bottom tabs, Week default), agenda, event sheet. Data: ./api/events — connected
 * Google/Microsoft calendars (through their apps; add, edit, delete, answer invites), private iCal links and snapshot import. */
(() => {
  const $ = (s) => document.querySelector(s);
  const API = new URL('api/events', location.href).pathname;
  // The calendar's time zone comes with the events; until they arrive (issue 108: the grid paints at once) the last one
  // seen, else this device's own.
  let TZ = (() => { try { return localStorage.getItem('wc.tz') || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } })();
  let doc = null, byDay = new Map(), view = null, sel = null, sheetOpen = false;
  const MODES = ['day', '3day', 'week', 'month'];
  // Days shown side by side in the time grid: Day 1, 3 Day 3 (issue 47), Week 7.
  const SPAN = { day: 1, '3day': 3, week: 7 };
  // Day/Week hours are a readable 48 px (Google Calendar's default) and the grid scrolls; only a window tall enough to
  // show all 24 hours at that size or more fits the whole day (issue 42: on phones 24 squeezed hours were unreadable).
  const BASE_HOUR = 48, MIN_BLK = 14;
  let HOUR = BASE_HOUR;
  // Pinch-zoom level of the Day/Week hours (issue 43): 0.5x to 3x of BASE_HOUR, shared by
  // Day and Week and kept across restarts.
  const ZOOM_MIN = 0.5, ZOOM_MAX = 3;
  const clampZoom = (z) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number.isFinite(z) ? z : 1));
  let zoom = clampZoom(parseFloat(localStorage.getItem('wc.zoom') || '1'));
  let mode = MODES.includes(localStorage.getItem('wc.mode')) ? localStorage.getItem('wc.mode') : 'week';
  const multi = () => mode === 'week' || mode === '3day'; // several day columns that step and drag across days
  let needScroll = true; // scroll the time grid to "now" on the next render
  let range = null, loading = null; // the loaded live window [from, to)

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // ---- tappable Where and Notes (issue 81): web links, map pins, emails and phone numbers in an event's text become
  // links that open outside the Wizard frame. Text is escaped first-class: only the detected links become anchors,
  // and an href is only ever http(s), mailto or tel. Bounded quantifiers only (no catastrophic backtracking). ----
  const LINK_RE = /(\bhttps?:\/\/[^\s<>"']{1,2000})|(\bwww\.[^\s<>"']{1,2000})|(\b(?:maps\.app\.goo\.gl|goo\.gl\/maps|maps\.google\.com)\/[^\s<>"']{0,2000})|(\b[\w.+-]{1,64}@[\w-]{1,63}\.[\w.-]{1,190}[a-z])|(\+?\(?\d[\d ().-]{5,20}\d)/gi;
  const DATE_LIKE = /^(\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./]\d{2,4}|\d{1,2}[:.]\d{2}\s*-\s*\d{1,2}[:.]\d{2})$/;
  const anchor = (href, label) => `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;
  const safeHref = (h) => { try { const u = new URL(h); return /^(https?|mailto|tel):$/.test(u.protocol) ? String(h).trim() : ''; } catch { return ''; } };
  // Trailing punctuation belongs to the sentence, not the link ("see https://x.com/a." links x.com/a).
  function trimTail(s) {
    let t = s;
    for (;;) {
      const c = t.slice(-1);
      if (/[.,;:!?'"\]}>]/.test(c)) t = t.slice(0, -1);
      else if (c === ')' && (t.match(/\(/g) || []).length < (t.match(/\)/g) || []).length) t = t.slice(0, -1);
      else return t;
    }
  }
  function phoneHref(raw) {
    const t = raw.trim(), digits = t.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15 || DATE_LIKE.test(t)) return '';
    if (!t.startsWith('+') && !/[ ().-]/.test(t)) return ''; // a bare run of digits is an id, not a phone number
    return 'tel:' + (t.startsWith('+') ? '+' : '') + digits;
  }
  function linkify(text) {
    const s = String(text ?? '');
    let out = '', at = 0;
    for (const m of s.matchAll(LINK_RE)) {
      let raw = m[0], href = '';
      if (m[1] || m[2] || m[3]) { raw = trimTail(raw); href = safeHref(m[1] ? raw : 'https://' + raw); }
      else if (m[4]) href = 'mailto:' + raw;
      else { raw = raw.replace(/[ (.-]+$/, ''); href = phoneHref(raw); }
      if (!href || !raw) continue;
      out += esc(s.slice(at, m.index)) + anchor(href, raw);
      at = m.index + raw.length;
    }
    return out + esc(s.slice(at));
  }
  // Google sends descriptions as HTML: keep its <a href> links (with their label) and line breaks, drop the rest of
  // the markup. Parsed inert by DOMParser (no scripts run, nothing loads). Typed notes on this Wizard stay plain text.
  function notesHtml(e) {
    const d = String(e.description || '');
    if (!d) return '';
    if (e.live?.local || !/<\/?[a-z][^>]{0,500}>|&[a-z#0-9]{2,8};/i.test(d)) return linkify(d);
    const body = new DOMParser().parseFromString(d, 'text/html').body;
    let out = '', text = '';
    const flush = () => { out += linkify(text); text = ''; };
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) { text += c.nodeValue; continue; }
        if (c.nodeType !== 1) continue;
        const tag = c.tagName;
        if (tag === 'BR') { text += '\n'; continue; }
        if (tag === 'SCRIPT' || tag === 'STYLE') continue;
        const href = tag === 'A' ? safeHref(c.getAttribute('href') || '') : '';
        if (href) { flush(); out += anchor(href, c.textContent || href); continue; }
        if (/^(P|DIV|LI|TR|H\d)$/.test(tag) && text && !text.endsWith('\n')) text += '\n';
        walk(c);
        if (/^(P|DIV|LI|TR|H\d)$/.test(tag) && !text.endsWith('\n')) text += '\n';
      }
    };
    walk(body); text = text.replace(/\n+$/, ''); flush();
    return out;
  }
  // The place an event's Where opens: a pasted link as-is, otherwise directions in Google Maps (the Map button).
  function placeHref(loc) {
    const l = String(loc || '').trim();
    if (!l) return '';
    if (/^(https?:\/\/|www\.|maps\.app\.goo\.gl\/|goo\.gl\/maps|maps\.google\.com\/)\S*$/i.test(l)) {
      const h = safeHref(/^https?:/i.test(l) ? l : 'https://' + l);
      if (h) return h;
    }
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(l)}`;
  }
  // Where: the whole value opens the place; a value that holds a link (e.g. "Zoom: https://…") links that instead.
  const whereHtml = (loc) => (/https?:\/\/|\bwww\./i.test(loc) ? linkify(loc) : anchor(placeHref(loc), loc));
  const keyFmt = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
  const dayKey = (d) => keyFmt().format(d);
  const civil = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d, 12)); };
  const keyOf = (c) => c.toISOString().slice(0, 10);
  const addDays = (k, n) => { const c = civil(k); c.setUTCDate(c.getUTCDate() + n); return keyOf(c); };
  const fmtC = (k, o) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', ...o }).format(civil(k));
  const fmtT = (iso) => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
  const todayKey = () => dayKey(new Date());

  // Spread every event across the local days it covers.
  function index() {
    byDay = new Map();
    for (const e of doc?.events || []) {
      let a, b;
      if (e.allDay) { a = e.start.slice(0, 10); b = addDays(e.end.slice(0, 10), -1); if (b < a) b = a; }
      else {
        a = dayKey(new Date(e.start));
        const end = new Date(e.end);
        b = dayKey(new Date(end.getTime() - 1));
        if (b < a) b = a;
      }
      for (let k = a, i = 0; k <= b && i < 60; k = addDays(k, 1), i++) {
        if (!byDay.has(k)) byDay.set(k, []);
        byDay.get(k).push(e);
      }
    }
    for (const list of byDay.values()) list.sort((x, y) => (y.allDay - x.allDay) || x.start.localeCompare(y.start));
  }



  function renderGrid() {
    const [y, m] = view;
    const mt = (month) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month, year: 'numeric' }).format(new Date(Date.UTC(y, m, 15)));
    setTitle(mt('long'), mt('short'), new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month: 'short' }).format(new Date(Date.UTC(y, m, 15))));
    const first = `${y}-${String(m + 1).padStart(2, '0')}-01`;
    const lead = (civil(first).getUTCDay() - firstDow() + 7) % 7; // the week-start day first (Monday unless issue 89's switch)
    const start = addDays(first, -lead);
    const tk = todayKey();
    const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    let html = names.map((_, i) => names[(i + firstDow()) % 7]).map((d) => `<div class="wd">${d}</div>`).join('');
    for (let i = 0; i < 42; i++) {
      const k = addDays(start, i);
      const c = civil(k);
      if (i === 35 && c.getUTCMonth() !== m) break;
      const evs = byDay.get(k) || [];
      const dots = [...new Set(evs.map((e) => e.color))].slice(0, 3).map((c) => `<i style="background:${esc(c)}"></i>`).join('');
      const cls = ['day', c.getUTCMonth() !== m && 'out', k === tk && 'today', k === sel && 'sel', [0, 6].includes(c.getUTCDay()) && 'wkend'].filter(Boolean).join(' ');
      html += `<button class="${cls}" data-day="${k}" aria-label="${fmtC(k, { weekday: 'long', day: 'numeric', month: 'long' })}, ${evs.length} events"><span class="n">${c.getUTCDate()}</span><span class="dots">${dots}</span></button>`;
    }
    $('[data-grid]').innerHTML = html;
  }

  function evRow(e, k, now) {
    let tm;
    if (e.allDay) tm = 'All day';
    else {
      const sk = dayKey(new Date(e.start)), ek = dayKey(new Date(new Date(e.end) - 1));
      tm = sk === k ? fmtT(e.start) : 'cont.';
      tm += `<br>${ek === k ? fmtT(e.end) : '→'}`;
    }
    const s = new Date(e.allDay ? civil(e.start.slice(0, 10)) : e.start).getTime(), en = e.allDay ? civil(e.end.slice(0, 10)).getTime() - 12 * 36e5 : new Date(e.end).getTime();
    const cls = ['ev', en < now && 'past', !e.allDay && s <= now && en > now && 'now'].filter(Boolean).join(' ');
    return `<button class="${cls}" data-ev="${esc(e.id)}"><i style="background:${esc(e.color)}"></i><span class="tm">${tm}</span><span class="tt"><b>${esc(e.title)}</b>${e.location ? `<span>${esc(e.location)}</span>` : ''}</span></button>`;
  }

  function renderAgenda() {
    const tk = todayKey(), now = Date.now();
    let html = '', shown = 0;
    for (let i = 0, k = sel; i < 60 && (shown < 12 || i < 7); i++, k = addDays(k, 1)) {
      const evs = byDay.get(k) || [];
      if (!evs.length && i > 0) continue;
      const rel = k === tk ? 'Today' : k === addDays(tk, 1) ? 'Tomorrow' : fmtC(k, { weekday: 'long' });
      html += `<div class="dh${k === tk ? ' is-today' : ''}">${rel}<small>${fmtC(k, { day: 'numeric', month: 'long', year: k.slice(0, 4) === tk.slice(0, 4) ? undefined : 'numeric' })}</small></div>`;
      html += evs.length ? evs.map((e) => evRow(e, k, now)).join('') : `<div class="free">Nothing scheduled.</div>`;
      shown++;
    }
    $('[data-agenda]').innerHTML = html;
  }

  const fmtSynced = (iso) => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
  function renderFoot() {
    if (!doc) return;
    const when = doc.syncedAt ? fmtSynced(doc.syncedAt) : 'never';
    const cals = (doc.calendars || []).filter((c) => !c.hidden).map((c) => `${esc(c.name)}`).join(' · ');
    const err = doc.syncError || (doc.errors || []).join('; ');
    const source = (doc.connected || []).length ? 'Updated' : 'Imported';
    $('[data-foot]').innerHTML = `Calendar · ${cals}<br>${source} ${when} · <button class="lnk" data-cals>Settings</button>${err ? `<br><span class="err">Sync issue: ${esc(err)}</span>` : ''}`;
  }

  // The bar title: the long form, plus a short one that narrow windows show (CSS) so the arrows and title share one line.
  // A third, shortest form ("Dec–Jan", "30 Dec") takes over whenever the shown one would be cut (issue 86), so the
  // month is always readable on a phone; fitTitle() re-checks it whenever the bar changes size.
  function setTitle(long, short, tiny) {
    const t = $('[data-month]');
    t.innerHTML = `<span class="wc-tl">${esc(long)}</span><span class="wc-ts" aria-hidden="true">${esc(short)}</span><span class="wc-tx" aria-hidden="true">${esc(tiny || short)}</span>`;
    t.setAttribute('aria-label', `${long}. Jump to today`);
    fitTitle();
  }
  // Steps down: without the arrow labels (issue 143) -> shortest title -> shortest in a smaller font, until the shown text
  // fits the room it gets (measured in fractional pixels: a 1 px rounding is enough for an ellipsis).
  function fitTitle() {
    const t = $('[data-month]'), go = $('[data-go]');
    const fits = () => {
      const span = [...t.children].find((c) => c.getClientRects().length);
      if (!span) return true;
      const cs = getComputedStyle(t);
      const room = t.getBoundingClientRect().width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - parseFloat(cs.borderLeftWidth) - parseFloat(cs.borderRightWidth);
      return span.getBoundingClientRect().width <= room + 0.01;
    };
    t.classList.remove('wc-tight', 'wc-small'); go.classList.remove('wc-nolabels');
    if (fits()) return;
    go.classList.add('wc-nolabels');
    if (fits()) return;
    t.classList.add('wc-tight');
    if (!fits()) t.classList.add('wc-small');
  }

  // ---- Day / Week time grid ----
  // Whole weeks (issue 89, switch google-week): Week has only ‹ › and they move a whole week, and a week starts on the
  // owner's week-start day (Settings > Week starts on, kept on the box; Sunday when never chosen). Switch off: Monday
  // first and the rolling Week below, as before.
  const wholeWeeks = () => switchOn('google-week');
  let weekPref = 'sunday';
  const firstDow = () => wholeWeeks() && weekPref === 'sunday' ? 0 : 1; // getUTCDay() of a week's first day
  const weekStart = (k) => addDays(k, -((civil(k).getUTCDay() - firstDow() + 7) % 7));
  // Week view is a rolling 7 days: wkDow is its first weekday (0 = Monday … 6 = Sunday). The one-day buttons move it;
  // 7-day steps, swipes, Today and view switches keep it, so a Tuesday–Monday week stays one until stepped back.
  let wkDow = 0;
  const dowMon = (k) => (civil(k).getUTCDay() + 6) % 7;
  const rollStart = (k) => addDays(k, -((dowMon(k) - wkDow + 7) % 7));
  // Move the Week window by n days (±7 = a week, ±1 = one day). Today is chosen when it is in view, else the selected day
  // moves with the window and stays inside it.
  // 3 Day (issue 47) starts on the selected day (or today) and moves with the same rule; d3 is its first day.
  let d3 = null;
  const start3 = () => { if (!d3 || sel < d3 || sel > addDays(d3, 2)) d3 = sel; return d3; };
  const spanStart = () => mode === '3day' ? start3() : wholeWeeks() ? weekStart(sel) : rollStart(sel);
  function stepWeek(n) {
    if (mode === 'week' && wholeWeeks()) n = n < 0 ? -7 : 7; // no one-day steps: every Week move is a whole week
    const ws = addDays(spanStart(), n), we = addDays(ws, SPAN[mode] - 1), tk = todayKey();
    if (mode === '3day') d3 = ws; else if (!wholeWeeks()) wkDow = dowMon(ws);
    let k = addDays(sel, n);
    if (tk >= ws && tk <= we) k = tk; else if (k < ws) k = ws; else if (k > we) k = we;
    sel = k; needScroll = true; renderTime(); ensureRange();
  }
  const hm = (iso) => {
    const p = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(iso));
    return +p.find((x) => x.type === 'hour').value * 60 + +p.find((x) => x.type === 'minute').value;
  };
  const minsIn = (iso, k) => { const dk = dayKey(new Date(iso)); return dk < k ? 0 : dk > k ? 1440 : hm(iso); };
  const nowMins = () => hm(new Date().toISOString());

  // Timed events of one day, packed into side-by-side columns where they overlap.
  function layoutDay(k) {
    const items = (byDay.get(k) || []).filter((e) => !e.allDay).map((e) => {
      const s = minsIn(e.start, k), en = minsIn(e.end, k);
      return { e, s, en: Math.max(en, s + 20) };
    }).sort((a, b) => a.s - b.s || b.en - a.en);
    let cluster = [], cols = [], end = -1;
    const flush = () => { for (const it of cluster) it.n = cols.length; cluster = []; cols = []; };
    for (const it of items) {
      if (it.s >= end) { flush(); end = -1; }
      let c = cols.findIndex((x) => x <= it.s);
      if (c < 0) { c = cols.length; cols.push(0); }
      cols[c] = it.en; it.col = c; cluster.push(it); end = Math.max(end, it.en);
    }
    flush();
    return items;
  }

  // All-day events as bars across the visible days, stacked into lanes.
  function allDayLanes(days) {
    const first = days[0], last = days[days.length - 1], seen = new Set(), bars = [];
    for (const k of days) for (const e of byDay.get(k) || []) {
      if (!e.allDay || seen.has(e.id)) continue;
      seen.add(e.id);
      const a = e.start.slice(0, 10), b = addDays(e.end.slice(0, 10), -1);
      const s = days.indexOf(a < first ? first : a), en = days.indexOf(b > last ? last : (b < a ? a : b));
      bars.push({ e, s, en, cutL: a < first, cutR: b > last });
    }
    bars.sort((x, y) => x.s - y.s || (y.en - y.s) - (x.en - x.s));
    const lanes = [];
    for (const bar of bars) {
      let l = lanes.findIndex((end) => end < bar.s);
      if (l < 0) { l = lanes.length; lanes.push(-1); }
      lanes[l] = bar.en; bar.lane = l;
    }
    return bars;
  }

  // Hour height: the readable default (BASE_HOUR), or larger when the grid is tall enough to fit all 24 hours anyway.
  function fitHour() {
    const body = $('[data-tbody]'), tin = $('[data-tin]');
    const h = body.clientHeight;
    if (!h) return HOUR;
    const cs = getComputedStyle(tin);
    const avail = h - parseFloat(cs.marginTop) - parseFloat(cs.marginBottom) - 1;
    const fill = Math.floor(avail / 24 * 4) / 4;
    // Pinch to zoom (issue 43): the remembered zoom scales the readable default, never below a grid that still fills
    // the window.
    return Math.max(fill, Math.round(BASE_HOUR * zoom * 4) / 4);
  }

  // Where hour 0 starts inside the scrolling hours (the grid's top margin).
  const tinOffset = () => { const b = $('[data-tbody]'); return $('[data-tin]').getBoundingClientRect().top - b.getBoundingClientRect().top + b.scrollTop; };

  // While an event is being dragged, redraws (the minute tick, a switch poll, a background load) wait for the drop:
  // they would replace the dragged element under the finger and end a touch drag on phones (issue 19).
  var dragBusy = false, renderLater = false;
  var pinch = null; // a two-finger zoom in progress (issue 43)
  function renderTime() {
    if (dragBusy) { renderLater = true; return; }
    const tk = todayKey(), now = Date.now(), ws = multi() ? spanStart() : weekStart(sel);
    const strip = [...Array(mode === '3day' ? 3 : 7)].map((_, i) => addDays(ws, i));
    const days = multi() ? strip : [sel];
    const n = days.length, tg = $('[data-time]');
    tg.classList.toggle('is-day', mode === 'day');
    tg.style.setProperty('--n', n);

    // Title
    if (multi()) {
      const a = civil(strip[0]), b = civil(strip[strip.length - 1]);
      const mo = (c, y) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month: y ? 'long' : 'short', ...(y ? { year: 'numeric' } : {}) }).format(c);
      const long = a.getUTCMonth() === b.getUTCMonth() ? mo(a, 1) : `${mo(a)} – ${mo(b)} ${b.getUTCFullYear()}`;
      // Narrow windows show a short title ("Nov", "Oct–Nov") so the week and day arrows fit beside it on one line.
      const yr = b.getUTCFullYear() === +tk.slice(0, 4) ? '' : ` ${b.getUTCFullYear()}`;
      const tiny = a.getUTCMonth() === b.getUTCMonth() ? mo(a) : `${mo(a)}–${mo(b)}`;
      setTitle(long, tiny + yr, tiny);
    } else {
      const yr = sel.slice(0, 4) === tk.slice(0, 4) ? '' : ` ${sel.slice(0, 4)}`;
      setTitle(fmtC(sel, { weekday: 'short', day: 'numeric', month: 'long' }) + yr, fmtC(sel, { weekday: 'short', day: 'numeric', month: 'short' }) + yr,
        fmtC(sel, { day: 'numeric', month: 'short' }));
    }

    // Day heads: Week → tap opens that day; Day → week strip to hop between days.
    $('[data-heads]').style.setProperty('--heads', strip.length); // one cell per labelled day, over its column
    $('[data-heads]').innerHTML = strip.map((k) => {
      const c = civil(k), evs = (byDay.get(k) || []).length;
      const cls = ['dhd', k === tk && 'today', mode === 'day' && k === sel && 'sel', k < tk && 'past', [0, 6].includes(c.getUTCDay()) && 'wkend'].filter(Boolean).join(' ');
      return `<button class="${cls}" data-dayview="${k}" aria-label="${fmtC(k, { weekday: 'long', day: 'numeric', month: 'long' })}, ${evs} events"><span class="w">${fmtC(k, { weekday: 'short' })}</span><span class="n">${c.getUTCDate()}</span></button>`;
    }).join('');

    // All-day row
    const bars = allDayLanes(days);
    $('[data-allrow]').hidden = !bars.length;
    $('[data-lanes]').innerHTML = bars.map(({ e, s, en, lane, cutL, cutR }) =>
      `<button class="ad${cutL ? ' cut-l' : ''}${cutR ? ' cut-r' : ''}${canDrag(e) ? ' dz' : ' nodrag'}" data-ev="${esc(e.id)}" style="--c:${esc(e.color)};grid-column:${s + 1} / ${en + 2};grid-row:${lane + 1}">${esc(e.title)}</button>`).join('');

    // Hours + columns: 24 readable rows (the grid scrolls); labels thin out only if rows ever get too short for every one.
    const body = $('[data-tbody]'), hour0 = HOUR;
    const top0 = (body.scrollTop - tinOffset()) / hour0; // hours above the top edge, to keep in view on a zoom change
    HOUR = fitHour();
    tg.style.setProperty('--hour', `${HOUR}px`);
    tg.classList.toggle('dense', HOUR < 30);
    const every = HOUR >= 13 ? 1 : HOUR >= 9 ? 2 : 3;
    let hours = '';
    for (let h = 0; h < 24; h += every) hours += `<span style="top:${h * HOUR}px">${String(h).padStart(2, '0')}:00</span>`;
    const cols = days.map((k) => {
      const blocks = layoutDay(k).map(({ e, s, en, col, n: nc }) => {
        const top = Math.min(s / 60 * HOUR, 24 * HOUR - MIN_BLK), h = Math.max((en - s) / 60 * HOUR, MIN_BLK);
        const tight = h < (mode === 'day' ? 36 : 28);
        const past = new Date(e.end).getTime() < now;
        const live = new Date(e.start).getTime() <= now && !past;
        const time = `${minsIn(e.start, k) === 0 && dayKey(new Date(e.start)) < k ? '…' : fmtT(e.start)}–${dayKey(new Date(new Date(e.end) - 1)) > k ? '…' : fmtT(e.end)}`;
        // Lines of title that fit above the optional time line (the rest ends with an ellipsis).
        const lh = mode === 'day' ? 16.2 : 12.6;
        const sub0 = mode === 'day' || h >= 44;
        const lines = Math.max(1, Math.floor((h - (mode === 'day' ? 9 : 5) - (sub0 ? lh : 0)) / lh));
        const sub = mode === 'day' ? `${time}${e.location ? ` · ${esc(e.location)}` : ''}` : (h >= 44 ? fmtT(e.start) : '');
        // Drag to move and resize (issue 19): a bottom-edge handle on the block that holds the event's end.
        const dz = canDrag(e), rsz = dz && dayKey(new Date(new Date(e.end) - 1)) === k;
        return `<button class="blk${past ? ' past' : ''}${live ? ' live' : ''}${tight ? ' tight' : ''}${dz ? ' dz' : ' nodrag'}" data-ev="${esc(e.id)}" style="--c:${esc(e.color)};top:${top}px;height:${Math.max(h - 1, MIN_BLK - 1)}px;--k:${nc > 1 ? col / (nc - 1) : 0};--nc:${nc}" aria-label="${esc(e.title)}, ${time}${e.live?.by_agent ? ', by your agent' : ''}"><b${tight ? '' : ` style="-webkit-line-clamp:${lines}"`}>${esc(e.title)}</b>${sub ? `<span>${sub}</span>` : ''}${rsz ? `<i class="rsz" aria-hidden="true" style="height:${Math.round(Math.min(7, Math.max(3, h * .3)))}px"></i>` : ''}</button>`;
      }).join('');
      const nowLine = k === tk ? `<i class="now" style="top:${nowMins() / 60 * HOUR}px"></i>` : '';
      return `<div class="col${k === tk ? ' today' : ''}" data-col="${k}">${blocks}${nowLine}</div>`;
    }).join('');
    $('[data-tin]').innerHTML = `<div class="tg-hrs">${hours}</div><div class="tg-cols">${cols}</div>`;
    if (HOUR !== hour0 && !needScroll && !pinch) body.scrollTop = tinOffset() + Math.max(0, top0) * HOUR;

    if (needScroll) {
      needScroll = false;
      let m;
      // Today: the current time about an hour below the top. Other days: 07:00 (never midnight), like Google Calendar.
      m = days.includes(tk) ? nowMins() - 60 : 7 * 60;
      $('[data-tbody]').scrollTop = Math.max(0, m) / 60 * HOUR;
    }
  }

  function applyMode() {
    const month = mode === 'month';
    $('[data-scroll]').hidden = !month;
    $('[data-time]').hidden = month;
    for (const b of document.querySelectorAll('[data-mode]')) { const on = b.dataset.mode === mode; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); }
    // 3 Day: ‹ › move three days (issue 47).
    if (mode === '3day') {
      for (const [sel3, l] of [['[data-prev]', 'Back 3 days'], ['[data-next-month]', 'Forward 3 days']]) { $(sel3).setAttribute('aria-label', l); $(sel3).title = l; }
      for (const b of document.querySelectorAll('[data-step], [data-unit]')) b.hidden = true;
      $('[data-go]').classList.remove('is-week');
      return;
    }
    // Week with whole weeks (issue 89): only ‹ ›, each a whole week, like Google Calendar.
    if (mode === 'week' && wholeWeeks()) {
      for (const [s, l] of [['[data-prev]', 'Previous week'], ['[data-next-month]', 'Next week']]) { $(s).setAttribute('aria-label', l); $(s).title = l; }
      for (const b of document.querySelectorAll('[data-step], [data-unit]')) b.hidden = true;
      $('[data-go]').classList.remove('is-week');
      return;
    }
    // Week: « » move a week, ‹ › (beside the title) move one day. Day and Month: ‹ › move one day / month.
    const week = mode === 'week', unit = { day: 'day', week: 'day', month: 'month' }[mode];
    $('[data-prev]').setAttribute('aria-label', week ? 'Back one day' : `Previous ${unit}`);
    $('[data-next-month]').setAttribute('aria-label', week ? 'Forward one day' : `Next ${unit}`);
    $('[data-prev]').title = week ? 'Back one day' : `Previous ${unit}`;
    $('[data-next-month]').title = week ? 'Forward one day' : `Next ${unit}`;
    for (const b of document.querySelectorAll('[data-step], [data-unit]')) b.hidden = !week;
    $('[data-go]').classList.toggle('is-week', week);
  }

  function setMode(m) {
    if (!MODES.includes(m)) return;
    if (m === '3day') d3 = null; // starts on the selected day
    mode = m; localStorage.setItem('wc.mode', m); needScroll = true;
    if (m === 'month' && sel) view = [+sel.slice(0, 4), +sel.slice(5, 7) - 1];
    applyMode(); render(); sendTabs();
  }

  // Standalone bottom bar (wizard-ux issue 2648): Calendar hands its views (the bottom tab buttons) to Wizard through
  // WizardApp.tabs.set. Only while Wizard says it draws them (true) does Calendar hide its own switcher on phone size
  // (html[data-wc-wizard-tabs], app.css); false (an older Wizard, Wizard's switch off) changes nothing.
  let tabsSent = '', tabsTry = 0;
  function sendTabs() {
    if (!window.WizardApp?.tabs?.set) return;
    // No calendar yet (the Connect your calendar page): no views to go to, so no tabs (wizard-ux#2648: Wizard then keeps its
    // floating orb instead of a bar of views that show the same page).
    // Before the first answer (the grid painted at once, issue 108) every Calendar has its own calendar on this Wizard.
    const tabs = doc && !doc.calendars?.length ? null : [...document.querySelectorAll('.app > .tabs [data-mode], .bar .tabs [data-mode]')].filter((b) => !b.hidden && MODES.includes(b.dataset.mode))
      .slice(0, 4).map((b) => ({ id: b.dataset.mode, label: b.textContent.trim().slice(0, 24), on: b.dataset.mode === mode }));
    const key = JSON.stringify(tabs);
    if (key === tabsSent) return;
    tabsSent = key;
    const n = ++tabsTry;
    let sent;
    try { sent = Promise.resolve(window.WizardApp.tabs.set(tabs, ({ id } = {}) => { if (MODES.includes(id) && id !== mode) setMode(id); })); } catch { sent = Promise.resolve(false); }
    sent.then((on) => on === true, () => false).then((on) => { if (n === tabsTry) document.documentElement.toggleAttribute('data-wc-wizard-tabs', on); });
  }

  // In the Wizard shell, two fingers on a window normally pinch the window itself (spread: full screen). While Day or
  // Week zooms its hours (issue 43), Calendar claims them with the shell's opt-out
  // <meta name="wizard-os-pinch" content="app"> (wizard-ux bindWinPinch); Month leaves them to the shell.
  function claimPinch() {
    const want = mode !== 'month';
    let m = document.querySelector('meta[name="wizard-os-pinch"]');
    if (want && !m) { m = document.createElement('meta'); m.name = 'wizard-os-pinch'; m.content = 'app'; document.head.append(m); }
    else if (!want && m) m.remove();
  }
  function renderView() {
    claimPinch();
    if (!sel) return;
    if (mode === 'month') { renderGrid(); renderAgenda(); } else renderTime();
  }

  // Calendars take the skin's palette (CSS --k0…, --k-holiday), not Google's colours. Stable by calendar order.
  function skinColours() {
    const slot = new Map(); let n = 0;
    for (const c of doc.calendars || []) slot.set(c.id, /#holiday@/.test(c.id) ? 'var(--k-holiday)' : `var(--k${n++ % 5})`);
    for (const c of doc.calendars || []) c.color = slot.get(c.id);
    for (const e of doc.events || []) if (slot.has(e.cal)) e.color = slot.get(e.cal);
    // An event's own colour (issue 111, contract 1.9), in the skin's palette.
    for (const e of doc.events || []) if (e.color_id && calFeatures(e.cal).includes('color')) e.color = gColour(e.color_id) || e.color;
  }
  function renderTodayBtn() { $('[data-today-num]').textContent = +todayKey().slice(8); }
  function goToday() {
    sel = todayKey(); needScroll = true;
    if (mode === 'month') { view = [+sel.slice(0, 4), +sel.slice(5, 7) - 1]; $('[data-scroll]').scrollTo({ top: 0, behavior: 'smooth' }); renderView(); }
    else renderTime();
  }

  const liveCals = () => (doc?.calendars || []).filter((c) => c.live);
  function render() {
    skinColours(); index(); renderTodayBtn(); renderView(); renderFoot(); renderSugg();
    const none = !doc.calendars?.length;
    $('[data-hello]').hidden = !none;
    document.querySelector('.app').classList.toggle('is-empty', none);
    // + shows whenever Calendar shows anything (issue 29): without a Google or Microsoft calendar it explains how to
    // get one you can change, instead of Calendar silently looking read-only.
    // A saved copy (issue 134) can't change anything: + stays, switched off, and says why.
    for (const b of document.querySelectorAll('[data-new]')) { b.hidden = none; b.disabled = !!savedAt; b.title = savedAt ? savedLine() : 'New event'; }
    sendTabs(); // the views go to Wizard's bar once there is a calendar, and away again without one
    // The count is for screen readers only: the calendar itself shows the events. A saved copy says so, visibly.
    const st = $('[data-status]');
    st.toggleAttribute('data-saved-copy', !!savedAt);
    if (savedAt) { st.textContent = savedLine(); st.hidden = false; st.classList.remove('wc-sr'); }
    else if (!(st.dataset.toastUntil > Date.now())) { st.textContent = none ? '' : `${doc.events.length} visible events · ${TZ}`; st.hidden = none; st.classList.add('wc-sr'); }
  }

  // Domain overlays use the shared Back stack, never app-owned root guards.
  let sheetBack = null;
  function openSheet(id) {
    const e = (doc?.events || []).find((x) => x.id === id);
    if (!e) return;
    const cal = (doc.calendars || []).find((c) => c.id === e.cal);
    let when;
    if (e.allDay) {
      const a = e.start.slice(0, 10), b = addDays(e.end.slice(0, 10), -1);
      when = fmtC(a, { weekday: 'long', day: 'numeric', month: 'long' }) + (b > a ? ` – ${fmtC(b, { weekday: 'short', day: 'numeric', month: 'short' })}` : '') + ' · All day';
    } else {
      const a = dayKey(new Date(e.start)), b = dayKey(new Date(new Date(e.end) - 1));
      when = `${fmtC(a, { weekday: 'long', day: 'numeric', month: 'long' })} · ${fmtT(e.start)} – ${b !== a ? fmtC(b, { day: 'numeric', month: 'short' }) + ' ' : ''}${fmtT(e.end)}`;
    }
    const maps = placeHref(e.location);
    const desc = notesHtml(e);
    $('[data-sheet]').innerHTML = `<div class="sh-top"><span class="grab"></span><button class="x" data-close aria-label="Close">✕</button></div><h2>${esc(e.title)}</h2>
      <div class="row"><span class="k">When</span><span class="v">${when}</span></div>
      <div class="row"><span class="k">Calendar</span><span class="v chip"><i style="background:${esc(cal?.color || e.color)}"></i>${esc(cal?.name || '')}</span></div>
      ${e.location ? `<div class="row"><span class="k">Where</span><span class="v">${whereHtml(e.location)}</span></div>` : ''}
      ${e.attendees ? `<div class="row"><span class="k">Guests</span><span class="v">${e.attendees}</span></div>` : ''}
      ${guestRows(e) ? `<div class="row" data-guest-answers><span class="k">Guests</span><span class="v">${guestRows(e)}</span></div>` : e.guests ? `<div class="row"><span class="k">Guests</span><span class="v">${esc(e.guests)}</span></div>` : ''}
      ${desc ? `<div class="row"><span class="k">Notes</span><span class="v">${desc}</span></div>` : ''}
      ${e.live?.local && e.live.repeat !== 'none' ? `<div class="row" data-repeats><span class="k">Repeats</span><span class="v">${esc(REPEAT_TEXT[e.live.repeat] || 'Yes')}</span></div>` : ''}
      ${detailRows(e)}
      ${e.live?.by_agent ? '<div class="row" data-by-agent><span class="k">Changed</span><span class="v">by your agent</span></div>' : ''}
      <div class="acts">${e.meet ? `<a href="${esc(e.meet)}" target="_blank" rel="noopener">${cal?.source === 'microsoft' ? 'Join meeting' : 'Join Meet'}</a>` : ''}${maps ? `<a href="${esc(maps)}" target="_blank" rel="noopener">Map</a>` : ''}${e.link ? `<a href="${esc(e.link)}" target="_blank" rel="noopener">${e.live ? 'Open in ' + (cal?.source === 'microsoft' ? 'Outlook' : 'Google Calendar') : 'Open in Google Calendar'}</a>` : ''}</div>
      ${e.live && !savedAt ? liveActions(e) : readOnlyNote(cal)}${liveCals().length && !savedAt ? `<div class="live-acts"><button class="btn" data-dup="${esc(e.id)}">Duplicate</button></div>` : ''}<div class="msg" data-c-msg role="status"></div>`;
    showSheet();
    if (!sheetOpen) { sheetOpen = true; sheetBack = WizardApp.back.push(() => { closeSheet(); return true; }); }
  }
  // role/aria-modal only while open: the Wizard shell reads them to confirm a Back press closed something.
  // ---- read-only calendars (issue 29): private iCal links and snapshots can't be changed from anywhere, so say so and
  // offer the calendars that can (Google, Microsoft) instead of showing an event with no way to change it. ----
  function readOnlyNote(cal) {
    if (savedAt) return `<p class="note" data-read-only data-saved-copy>${esc(savedLine())}</p>`;
    // Connected accounts (issue 31) shares calendars read-only: it has no way to change an event.
    const from = cal?.source === 'connected-accounts' ? 'Connected accounts, which shares calendars read-only' : 'a private iCal link, which is read-only';
    // Issue 119: connecting the account in the Google app (Microsoft for Outlook) makes this very calendar changeable
    // here (it then shows once, from that app), so offer that instead of sending the owner out to Google Calendar.
    if (cal?.source === 'connected-accounts') {
      const src = cal.provider === 'microsoft' ? 'microsoft' : 'google', name = src === 'microsoft' ? 'Microsoft' : 'Google';
      return `<p class="note" data-read-only>This event comes from ${from}. Connect ${name} to change or delete it here.</p><div class="live-acts"><button class="btn primary" data-connect="${src}">Connect ${name} to change it here</button></div>`;
    }
    // "On this Wizard" is always there (0.3.28) and doesn't make a Google calendar changeable: count only Google and Microsoft.
    if (liveCals().some((c) => !c.local)) return `<p class="note" data-read-only>This event comes from ${from}. Change it in Google Calendar; it shows here on the next sync.</p>`;
    return `<p class="note" data-read-only>This event comes from ${from}. Connect Google or Microsoft to add, change and delete events and answer invites here.</p><div class="live-acts"><button class="btn primary" data-connect-any>Connect Google or Microsoft</button></div>`;
  }
  function writableHelp() {
    $('[data-sheet]').innerHTML = `${SHEET_TOP}<h2>Add events</h2><p class="note" data-writable-help>${(doc?.calendars || []).some((c) => c.source === 'connected-accounts') ? 'Your calendars here come from Connected accounts or private iCal links, which are read-only.' : 'Your calendars here come from private iCal links, which are read-only.'} Connect Google or Microsoft to add, change and delete events and answer invites in Calendar.</p>
      <div class="hello-list"><button class="hello-row" data-connect="google"><span class="tile">G</span><span class="main"><b>Google</b><small>Google Calendar</small></span><span class="chev" aria-hidden="true">›</span></button><button class="hello-row" data-connect="microsoft"><span class="tile">M</span><span class="main"><b>Microsoft</b><small>Outlook, Hotmail, Microsoft 365</small></span><span class="chev" aria-hidden="true">›</span></button></div>`;
    showSheet();
    if (!sheetOpen) { sheetOpen = true; sheetBack = WizardApp.back.push(() => { closeSheet(); return true; }); }
  }
  // New, Edit and Duplicate while a saved copy shows (issue 134): nothing to fill in that could be lost, just why.
  function savedHelp() {
    $('[data-sheet]').innerHTML = `${SHEET_TOP}<h2>No connection</h2><p class="note" data-saved-copy>${esc(savedLine())}</p>`;
    showSheet();
    if (!sheetOpen) { sheetOpen = true; sheetBack = WizardApp.back.push(() => { closeSheet(); return true; }); }
  }
  function sheetPage(title, nodes) {
    $('[data-sheet]').innerHTML = `${SHEET_TOP}<h2></h2><div class="wcs" data-wcs-page></div><div class="msg" data-c-msg role="status"></div>`;
    $('[data-sheet] h2').textContent = title;
    $('[data-wcs-page]').append(...nodes);
    $('[data-sheet]').scrollTop = 0;
    showSheet();
    if (!sheetOpen) { sheetOpen = true; sheetBack = WizardApp.back.push(() => { closeSheet(); return true; }); }
  }
  // Right after connecting (issue 29): the owner chooses what agents may do with this calendar, the same choice as
  // Settings > Agent access. Skipped when the source app has no agent access setting or nothing got connected.
  async function askAccess(source, backToSettings) {
    const S = window.WizardCalendarSettings;
    if (!S?.chooseAccess) return backToSettings && openCals();
    const shown = await S.chooseAccess(source, { say, page: sheetPage, done: () => (backToSettings ? openCals() : closeSheet()) }).catch(() => false);
    if (!shown && backToSettings) openCals();
  }

  // ---- connected calendars: answer, add, edit, delete (the source app does the work) ----
  const REPEAT_TEXT = { none: 'Doesn’t repeat', daily: 'Every day', weekly: 'Every week', monthly: 'Every month', yearly: 'Every year', custom: 'Custom (from the imported file)' };
  const RSVP = [['accepted', 'Going'], ['tentative', 'Maybe'], ['declined', 'Not going']];
  function liveActions(e) {
    const L = e.live;
    const rsvp = L.invited ? `<div class="sec">Your answer</div><div class="rsvp">${RSVP.map(([v, t]) => `<button class="chip-btn${L.my_response === v ? ' on' : ''}" data-rsvp="${v}" data-evid="${esc(e.id)}" aria-pressed="${L.my_response === v}">${t}</button>`).join('')}</div>` : '';
    const edit = L.is_organizer || !L.invited ? `<button class="btn" data-edit="${esc(e.id)}">Edit</button><button class="btn danger" data-del="${esc(e.id)}">Delete</button>` : '';
    const note = L.local ? (L.recurring ? '<p class="note">This event repeats. When you change or delete it, choose this one or every repeat.</p>' : '')
      : L.recurring ? '<p class="note">This event repeats. Changes apply to this one when your calendar allows it, otherwise to every repeat.</p>' : '';
    return `${rsvp}${edit ? `<div class="live-acts">${edit}</div>` : ''}${note}`;
  }
  async function livePost(path, body) {
    const r = await fetch(new URL(path, location.href).pathname, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Wizard-Request': 'calendar' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `Request failed (${r.status})`);
    return d;
  }
  const evById = (id) => (doc?.events || []).find((x) => x.id === id);
  const target = (e) => ({ account: e.live.account, calendar_id: e.live.calendar_id, id: e.live.id });
  async function rsvp(btn) {
    const e = evById(btn.dataset.evid); if (!e) return;
    for (const b of btn.parentElement.children) { b.disabled = true; }
    try { await livePost('api/live/respond', { ...target(e), response: btn.dataset.rsvp }); closeSheet(); toast(`Answered: ${btn.textContent}`); await load(false); }
    catch (err) { for (const b of btn.parentElement.children) b.disabled = false; say(err.message); }
  }
  async function del(btn) {
    const e = evById(btn.dataset.del); if (!e) return;
    if (btn.dataset.sure !== '1') { btn.dataset.sure = '1'; btn.textContent = 'Delete for good?'; return; }
    const tell = !e.live.local && e.live.is_organizer && mailChoice(e.cal) && (e.people || []).some((p) => !p.self);
    const host = btn.closest('.sheet');
    if (tell && !host.dataset.send) return askSend(host, 'Email the guests that it’s cancelled?', () => del(btn));
    const send = tell ? host.dataset.send : null; delete host.dataset.send;
    btn.disabled = true;
    // A repeat on this Wizard's calendar (issue 58): only this one, or the whole series. A source with `following`
    // (issue 111 part 3) also deletes this one and every later one, or every repeat.
    const asks = e.live.recurring && (e.live.local || (e.live.series_id && calFeatures(e.cal).includes('following')));
    const which = asks ? await askRepeat(e, { sameDay: true }, 'Delete a repeating event', 'Delete only this event, or every repeat?') : 'one';
    if (!which) return;
    const scope = { all: { scope: 'series' }, following: { scope: 'following' } }[which] || {};
    try { await livePost('api/live/delete', { ...target(e), ...scope, ...(send ? { send_updates: send } : {}) }); closeSheet(); toast({ all: 'Every repeat deleted', following: 'This and following deleted' }[which] || 'Event deleted'); await load(false); }
    catch (err) { btn.disabled = false; if (sheetOpen) say(err.message); else toast(err.message); }
  }
  // ---- Edit like Google Calendar (issue 111, on for everyone): guests, Duplicate, Search, drag across empty time ----
  const GUEST_ANSWER = { accepted: 'Going', tentative: 'Maybe', declined: 'Not going', none: 'No answer yet' };
  function guestRows(e) {
    const people = (e.people || []).filter((p) => p.email);
    if (!people.length) return '';
    return `<ul class="wc-guests">${people.map((p) => `<li data-guest="${esc(p.email)}"><span class="wc-gn">${esc(p.name || p.email)}${p.self ? ' (you)' : ''}${p.organizer ? ' · organiser' : ''}</span><span class="wc-ga wc-a-${esc(p.response)}">${GUEST_ANSWER[p.response] || GUEST_ANSWER.none}</span></li>`).join('')}</ul>`;
  }
  const GUEST_FIELD = `<div class="field" data-guests-field>Guests<ul class="wc-glist" data-guest-list></ul>
          <div class="wc-gadd"><input type="email" name="guest" placeholder="Add a guest’s email" autocomplete="off" aria-label="Add a guest’s email"><button type="button" class="btn" data-guest-add>Add</button></div>
          <p class="note" data-guest-mail hidden>Guests get an email about every change: this calendar’s app can’t skip it.</p></div>`;
  const GUEST_EMAIL = /^[^@\s<>,;]+@[^@\s<>,;]+\.[^@\s<>,;]+$/;
  function drawGuests(f) {
    const ul = f.querySelector('[data-guest-list]');
    ul.innerHTML = f.guests.list.map((g) => `<li class="wc-gchip"><span>${esc(g)}</span><button type="button" data-guest-remove="${esc(g)}" aria-label="Remove ${esc(g)}">✕</button></li>`).join('');
  }
  function addGuest(f) {
    const raw = f.guest.value.split(/[\s,;]+/).filter(Boolean);
    if (!raw.length) return true;
    const bad = raw.find((x) => !GUEST_EMAIL.test(x));
    if (bad) { say(`“${bad}” isn’t an email address.`); return false; }
    for (const x of raw) if (!f.guests.list.some((g) => g.toLowerCase() === x.toLowerCase())) f.guests.list.push(x);
    if (f.guests.list.length > 49) { f.guests.list.length = 49; say('An event here can have up to 49 guests.'); }
    f.guest.value = ''; drawGuests(f); return true;
  }
  function guestsForm(f, src, cals) {
    f.guests = { list: (src?.people || []).filter((p) => !p.self).map((p) => p.email) };
    drawGuests(f);
    f.querySelector('[data-guest-add]').addEventListener('click', () => { addGuest(f); f.guest.focus(); });
    f.guest.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); addGuest(f); } });
    f.querySelector('[data-guest-list]').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-guest-remove]'); if (!b) return;
      f.guests.list = f.guests.list.filter((g) => g !== b.dataset.guestRemove); drawGuests(f);
    });
    // This Wizard's own calendar keeps no guests: the field shows only for Google and Microsoft calendars.
    const field = f.querySelector('[data-guests-field]');
    const note = f.querySelector('[data-guest-mail]');
    const syncG = () => {
      const id = f.cal ? f.cal.value : src?.cal;
      if (f.cal) field.hidden = !!(cals.find((c) => c.id === id) || {}).local;
      note.hidden = mailChoice(id);
    };
    f.cal?.addEventListener('change', syncG); syncG();
  }
  // Contract 1.8: the calendar's source app can save a change without mailing the guests (Google; not Outlook).
  const mailChoice = (calId) => !!((doc?.calendars || []).find((c) => c.id === calId) || {}).sendUpdates;
  // The question sits in place of the buttons, so Back keeps everything typed; a choice runs the action again.
  function askSend(host, question, again) {
    const acts = host.querySelector('.live-acts'); if (!acts) return;
    acts.hidden = true;
    const box = document.createElement('div'); box.className = 'wc-send'; box.setAttribute('data-send-ask', '');
    box.innerHTML = `<p class="note">${esc(question)}</p><div class="live-acts"><button type="button" class="btn" data-send-back>Back</button><button type="button" class="btn" data-send="none">Don’t send</button><button type="button" class="btn primary" data-send="all">Send</button></div>`;
    acts.after(box);
    box.addEventListener('click', (ev) => {
      const b = ev.target.closest('button'); if (!b) return;
      ev.stopPropagation(); box.remove(); acts.hidden = false;
      if (b.dataset.send) { host.dataset.send = b.dataset.send; again(); }
    });
    box.querySelector('[data-send="all"]').focus();
  }
  // ---- Event details (contract 1.9, issue 111): Google Meet, the event's own reminders, colour, Busy / Free and
  // visibility. Each control shows only for a calendar whose source app lists that feature. Colours keep Google's
  // names but are drawn in the skin's palette, like calendars (no literal colours in an app). ----
  const GCOLOURS = [['1', 'Lavender', 'color-mix(in oklab, var(--violet) 55%, var(--cyan))'], ['2', 'Sage', 'color-mix(in oklab, var(--green) 60%, var(--ink-3))'],
    ['3', 'Grape', 'color-mix(in oklab, var(--violet) 55%, var(--pink))'], ['4', 'Flamingo', 'color-mix(in oklab, var(--pink) 60%, var(--amber))'],
    ['5', 'Banana', 'var(--amber)'], ['6', 'Tangerine', 'color-mix(in oklab, var(--red) 50%, var(--amber))'], ['7', 'Peacock', 'var(--cyan)'],
    ['8', 'Graphite', 'var(--ink-3)'], ['9', 'Blueberry', 'color-mix(in oklab, var(--violet) 70%, var(--ink-3))'], ['10', 'Basil', 'var(--green)'],
    ['11', 'Tomato', 'var(--red)']];
  const gColour = (id) => (GCOLOURS.find((c) => c[0] === id) || [])[2] || '';
  const REM_PRESETS = [0, 5, 10, 15, 30, 60, 120, 1440, 2880, 10080];
  function remText(m) {
    if (!m) return 'At the start';
    const [n, u] = m % 10080 === 0 ? [m / 10080, 'week'] : m % 1440 === 0 ? [m / 1440, 'day'] : m % 60 === 0 ? [m / 60, 'hour'] : [m, 'minute'];
    return `${n} ${u}${n === 1 ? '' : 's'} before`;
  }
  // Time zones (part 12): an event may start and end in zones other than the box's (a flight Bangkok to Tokyo).
  const zoneName = (z) => z.replace(/_/g, ' ');
  const ZONES = (() => { try { return Intl.supportedValuesOf('timeZone'); } catch { return []; } })();
  function wallIn(iso, zone) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
    return { day: `${p.year}-${p.month}-${p.day}`, mins: (+p.hour % 24) * 60 + +p.minute };
  }
  // The moment a wall time in a zone stands for (two passes cover a zone's offset change on that day).
  function instantOf(day, time, zone) {
    const [y, mo, d] = day.split('-').map(Number), [h, mi] = time.split(':').map(Number), want = Date.UTC(y, mo - 1, d, h, mi);
    let t = want;
    for (let i = 0; i < 2; i++) {
      const w = wallIn(new Date(t).toISOString(), zone);
      t += want - Date.UTC(+w.day.slice(0, 4), +w.day.slice(5, 7) - 1, +w.day.slice(8, 10), Math.floor(w.mins / 60), w.mins % 60);
    }
    return new Date(t).toISOString();
  }
  const zoneOpts = (sel, more = []) => [...new Set([sel, TZ, ...more, ...ZONES])].map((z) => `<option value="${esc(z)}"${z === sel ? ' selected' : ''}>${esc(zoneName(z))}</option>`).join('');
  const calFeatures = (calId) => ((doc?.calendars || []).find((c) => c.id === calId) || {}).features || [];
  function detailRows(e) {
    if (!e.live || e.live.local) return '';
    const f = calFeatures(e.cal), out = [];
    if (f.includes('reminders') && Array.isArray(e.reminders)) out.push(['Reminders', e.reminders.length ? e.reminders.map(remText).join(', ') : 'None', 'data-ev-reminders']);
    if (f.includes('color') && e.color_id) out.push(['Colour', (GCOLOURS.find((c) => c[0] === e.color_id) || [])[1], 'data-ev-colour']);
    if (f.includes('busy') && e.busy === false) out.push(['Show as', 'Free', 'data-ev-busy']);
    const sz = e.live.time_zone, ez = e.live.end_time_zone || sz;
    if (f.includes('end_time_zone') && !e.allDay && sz && (sz !== TZ || ez !== sz)) out.push(['Time zone', ez !== sz ? `${zoneName(sz)} → ${zoneName(ez)}` : zoneName(sz), 'data-ev-zone']);
    if (f.includes('visibility') && e.visibility && e.visibility !== 'default') out.push(['Visibility', e.visibility === 'private' ? 'Private' : 'Public', 'data-ev-visibility']);
    return out.map(([k, v, a]) => `<div class="row" ${a}><span class="k">${k}</span><span class="v">${esc(v)}</span></div>`).join('');
  }
  const DETAIL_FIELD = `<div data-details>
        <div class="field" data-meet-field>Video call<label class="check"><input type="checkbox" name="meet"> <span data-meet-label>Add Google Meet</span></label><p class="note" data-meet-has hidden>This event has an online meeting link.</p></div>
        <div class="field" data-rem-field>Reminders<ul class="wc-glist" data-rem-list></ul><p class="note" data-rem-none></p>
          <select name="remAdd" aria-label="Add a reminder"><option value="">Add a reminder…</option>${REM_PRESETS.map((m) => `<option value="${m}">${remText(m)}</option>`).join('')}<option value="off">No reminders</option><option value="default">Calendar’s usual reminders</option></select></div>
        <div class="field" data-colour-field>Colour<div class="wc-swatches" role="radiogroup" aria-label="Colour">${[['', 'Calendar colour', '']].concat(GCOLOURS).map(([id, name, v]) => `<label class="wc-sw" title="${name}"><input type="radio" name="colour" value="${id}" aria-label="${name}"><i${v ? ` style="background:${v}"` : ' class="cal"'}></i></label>`).join('')}</div></div>
        <div class="two wc-even" data-zone-field><label class="field">Starts in<select name="zone"></select></label><label class="field">Ends in<select name="endZone"></select></label></div>
        <div class="two wc-even"><label class="field" data-busy-field>Show as<select name="busy"><option value="1">Busy</option><option value="0">Free</option></select></label>
          <label class="field" data-vis-field>Visibility<select name="visibility"><option value="default">Default</option><option value="public">Public</option><option value="private">Private</option></select></label></div>
      </div>`;
  function detailsForm(f, src, e) {
    f.rem = { list: Array.isArray(src?.reminders) ? [...src.reminders] : null, touched: !e && !!src && Array.isArray(src.reminders) };
    const draw = () => {
      const ul = f.querySelector('[data-rem-list]'), none = f.querySelector('[data-rem-none]');
      ul.innerHTML = (f.rem.list || []).map((m) => `<li class="wc-gchip"><span>${remText(m)}</span><button type="button" data-rem-remove="${m}" aria-label="Remove ${remText(m)}">✕</button></li>`).join('');
      none.textContent = f.rem.list === null ? 'Your calendar’s usual reminders.' : f.rem.list.length ? '' : 'No reminders for this event.';
      none.hidden = !none.textContent;
    };
    const remOne = () => calFeatures(f.cal ? f.cal.value : e?.cal).includes('reminders_one');
    f.remAdd.addEventListener('change', () => {
      const v = f.remAdd.value; f.remAdd.value = ''; if (!v) return;
      f.rem.touched = true;
      if (v === 'off') f.rem.list = [];
      else if (v === 'default') f.rem.list = null;
      // Outlook keeps one reminder per event (feature reminders_one): a new pick replaces the old one.
      else if (remOne()) f.rem.list = [+v];
      else if ((f.rem.list || []).length >= 5) say('An event can have up to 5 reminders.');
      else f.rem.list = [...new Set([...(f.rem.list || []), +v])].sort((a, b) => a - b);
      draw();
    });
    f.querySelector('[data-rem-list]').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-rem-remove]'); if (!b) return;
      f.rem.touched = true; f.rem.list = f.rem.list.filter((m) => m !== +b.dataset.remRemove); draw();
    });
    draw();
    const colour = src?.color_id || '';
    for (const r of f.querySelectorAll('[name=colour]')) r.checked = r.value === colour;
    f.busy.value = src?.busy === false ? '0' : '1';
    f.visibility.value = src?.visibility || 'default';
    // Zones: an event's own, else the box's. The form's times are wall times in these zones.
    const sz = (!src?.allDay && src?.live?.time_zone) || TZ, ez = (!src?.allDay && (src?.live?.end_time_zone || src?.live?.time_zone)) || TZ;
    f.zone.innerHTML = zoneOpts(sz); f.endZone.innerHTML = zoneOpts(ez);
    // The zone pickers sit right under Starts / Ends, the times they belong to.
    const zf = f.querySelector('[data-zone-field]'), endsRow = f.endDay.closest('.two'), tzNote = f.querySelector('[data-tz-note]');
    endsRow.after(zf);
    // openForm wrote the times in the box's zone. Whenever the pickers show or hide, the same moments are rewritten in
    // the zones the form now uses; picking another zone keeps the typed times (they are then in that zone).
    f.curZones = [TZ, TZ];
    const rezone = () => {
      const want = zf.hidden ? [TZ, TZ] : [f.zone.value || TZ, f.endZone.value || TZ];
      if (want[0] === f.curZones[0] && want[1] === f.curZones[1]) return;
      if (!f.allDay.checked && f.day.value && f.endDay.value && f.start.value && f.end.value) {
        const a = wallIn(instantOf(f.day.value, f.start.value, f.curZones[0]), want[0]), b = wallIn(instantOf(f.endDay.value, f.end.value, f.curZones[1]), want[1]);
        f.day.value = a.day; f.start.value = hhmm(a.mins); f.endDay.value = b.day; f.end.value = hhmm(b.mins);
      }
      f.curZones = want;
    };
    f.zone.addEventListener('change', () => { f.curZones = [f.zone.value, f.curZones[1]]; });
    f.endZone.addEventListener('change', () => { f.curZones = [f.curZones[0], f.endZone.value]; });
    const has = !!(e && e.meet);
    f.querySelector('[data-meet-has]').hidden = !has; f.meet.closest('label').hidden = has;
    const sync = () => {
      const feats = calFeatures(f.cal ? f.cal.value : e?.cal);
      zf.hidden = !feats.includes('end_time_zone') || f.allDay.checked;
      if (tzNote) tzNote.hidden = !zf.hidden;
      rezone();
      // Outlook's online meeting is Teams (Skype on personal accounts); Google's is Meet.
      const ms = ((doc?.calendars || []).find((c) => c.id === (f.cal ? f.cal.value : e?.cal)) || {}).source === 'microsoft';
      f.querySelector('[data-meet-label]').textContent = ms ? 'Add Teams meeting' : 'Add Google Meet';
      if (remOne() && (f.rem.list || []).length > 1) { f.rem.list = f.rem.list.slice(0, 1); draw(); }
      for (const [sel, feat] of [['[data-meet-field]', 'meet'], ['[data-rem-field]', 'reminders'], ['[data-colour-field]', 'color'], ['[data-busy-field]', 'busy'], ['[data-vis-field]', 'visibility']]) f.querySelector(sel).hidden = !feats.includes(feat);
      f.querySelector('[data-details]').hidden = !feats.length;
    };
    f.cal?.addEventListener('change', sync); f.allDay.addEventListener('change', sync); sync();
  }
  // The start and end zones the form's times are in, when the zone control is showing.
  const formZones = (f) => (f.curZones ? [...f.curZones] : [TZ, TZ]);
  // Only what the owner changed (an edit) or set away from the usual (a new event) is sent.
  function detailBody(f, e) {
    if (!f.rem) return {};
    const feats = calFeatures(e ? e.cal : f.cal.value), out = {};
    const colour = f.querySelector('[name=colour]:checked')?.value ?? '';
    if (feats.includes('color') && colour !== (e?.color_id || '')) out.color = colour;
    const busy = f.busy.value === '1';
    if (feats.includes('busy') && busy !== (e ? e.busy !== false : true)) out.busy = busy;
    if (feats.includes('visibility') && f.visibility.value !== (e?.visibility || 'default')) out.visibility = f.visibility.value;
    if (feats.includes('reminders') && f.rem.touched) out.reminders = f.rem.list === null ? 'default' : f.rem.list;
    if (feats.includes('meet') && f.meet.checked && !f.meet.closest('label').hidden) out.add_meet = true;
    return out;
  }
  // ---- Repeats on Google calendars (part 1, contract 1.10): presets, every weekday, or custom (every N days / weeks /
  // months / years, weekdays), each with an end (never, on a date, after N times). Sent as one RRULE. ----
  const RDAYS = [['MO', 'Mon'], ['TU', 'Tue'], ['WE', 'Wed'], ['TH', 'Thu'], ['FR', 'Fri'], ['SA', 'Sat'], ['SU', 'Sun']];
  const GREPEAT_FIELD = `<div class="field" data-grepeat-field hidden>Repeat<select name="grepeat"></select>
        <div data-gcustom hidden><div class="two wc-even"><label class="field">Every<input type="number" name="ginterval" min="1" max="99" value="1"></label>
          <label class="field">Unit<select name="gunit"><option value="DAILY">days</option><option value="WEEKLY" selected>weeks</option><option value="MONTHLY">months</option><option value="YEARLY">years</option></select></label></div>
          <div class="wc-gdays" data-gdays>${RDAYS.map(([k, t]) => `<label class="check"><input type="checkbox" name="gday" value="${k}"> ${t}</label>`).join('')}</div></div>
        <div class="two wc-even" data-gends hidden><label class="field">Ends<select name="gend"><option value="never">Never</option><option value="on">On a date</option><option value="after">After</option></select></label>
          <label class="field" data-gend-on hidden>On<input type="date" name="guntil"></label><label class="field" data-gend-after hidden>Times<input type="number" name="gcount" min="1" max="999" value="10"></label></div></div>`;
  const dowCode = (day) => RDAYS[(new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7][0];
  function grepeatForm(f, e) {
    f.grep = true;
    const fill = () => {
      const day = f.day.value || todayKey(), dn = RDAYS.find((d) => d[0] === dowCode(day))[1];
      const keep = e?.live?.recurring, was = f.grepeat.value;
      f.grepeat.innerHTML = `${keep ? '<option value="keep">Keep the repeat as it is</option>' : ''}<option value="none">${keep ? 'Stop repeating' : 'Doesn’t repeat'}</option><option value="daily">Every day</option><option value="weekly">Every week on ${dn}</option><option value="weekdays">Every weekday (Mon–Fri)</option><option value="monthly">Every month</option><option value="yearly">Every year</option><option value="custom">Custom…</option>`;
      f.grepeat.value = was && [...f.grepeat.options].some((o) => o.value === was) ? was : keep ? 'keep' : 'none';
    };
    const syncR = () => {
      const v = f.grepeat.value;
      f.querySelector('[data-gcustom]').hidden = v !== 'custom';
      f.querySelector('[data-gdays]').hidden = f.gunit.value !== 'WEEKLY';
      f.querySelector('[data-gends]').hidden = ['keep', 'none'].includes(v);
      f.querySelector('[data-gend-on]').hidden = f.gend.value !== 'on';
      f.querySelector('[data-gend-after]').hidden = f.gend.value !== 'after';
      if (v === 'custom' && ![...f.querySelectorAll('[name=gday]')].some((c) => c.checked)) for (const c of f.querySelectorAll('[name=gday]')) c.checked = c.value === dowCode(f.day.value || todayKey());
    };
    const syncF = () => {
      const feats = calFeatures(f.cal ? f.cal.value : e?.cal);
      f.querySelector('[data-grepeat-field]').hidden = !feats.includes('recurrence');
    };
    fill(); syncR(); syncF();
    for (const n of [f.grepeat, f.gunit, f.gend]) n.addEventListener('change', syncR);
    f.day.addEventListener('change', () => { fill(); syncR(); });
    f.cal?.addEventListener('change', syncF);
  }
  // [rule] for the chosen repeat, [] to stop one, null to leave it, false when something is missing (said on the form).
  function grepeatRule(f) {
    if (f.querySelector('[data-grepeat-field]').hidden) return null;
    const v = f.grepeat.value;
    if (v === 'keep') return null;
    if (v === 'none') return f.grepeat.querySelector('[value=keep]') ? [] : null;
    let r = { daily: 'FREQ=DAILY', weekly: `FREQ=WEEKLY;BYDAY=${dowCode(f.day.value)}`, weekdays: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', monthly: 'FREQ=MONTHLY', yearly: 'FREQ=YEARLY' }[v];
    if (v === 'custom') {
      const n = Math.round(+f.ginterval.value);
      if (!(n >= 1 && n <= 99)) { say('Repeat every 1 to 99.'); return false; }
      r = `FREQ=${f.gunit.value}${n > 1 ? `;INTERVAL=${n}` : ''}`;
      if (f.gunit.value === 'WEEKLY') {
        const days = [...f.querySelectorAll('[name=gday]:checked')].map((c) => c.value);
        if (!days.length) { say('Pick at least one day.'); return false; }
        r += `;BYDAY=${days.join(',')}`;
      }
    }
    if (f.gend.value === 'on') {
      if (!f.guntil.value || f.guntil.value < f.day.value) { say('Pick an end date on or after the start.'); return false; }
      // A timed event's last repeat may start any time that day, in the event's own zone.
      const until = f.allDay.checked ? f.guntil.value.replace(/-/g, '') : instantOf(f.guntil.value, '23:59', formZones(f)[0]).replace(/[-:]/g, '').slice(0, 15) + 'Z';
      r += `;UNTIL=${until}`;
    } else if (f.gend.value === 'after') {
      const c = Math.round(+f.gcount.value);
      if (!(c >= 1 && c <= 999)) { say('End after 1 to 999 times.'); return false; }
      r += `;COUNT=${c}`;
    }
    return [`RRULE:${r}`];
  }
  function duplicate(btn) {
    const e = evById(btn.dataset.dup); if (!e) return;
    openForm(null, { dup: e });
  }
  // Search (GET api/search): every word in the title, place, notes or guests, half a year back and forward.
  let searchSeq = 0;
  function openSearch() {
    const box = document.createElement('div'); box.className = 'wc-search';
    box.innerHTML = '<input type="search" data-search-q placeholder="Search events" aria-label="Search events" autocomplete="off" enterkeyhint="search"><ul class="wc-results" data-search-results></ul><p class="note" data-search-note>Finds events by title, place, notes or guest, six months back and forward.</p>';
    sheetPage('Search', [box]);
    const q = box.querySelector('[data-search-q]');
    let timer = null;
    q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => runSearch(box, q.value), 250); });
    q.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); clearTimeout(timer); runSearch(box, q.value); } });
    setTimeout(() => q.focus(), 60);
  }
  async function runSearch(box, text) {
    const seq = ++searchSeq, ul = box.querySelector('[data-search-results]'), note = box.querySelector('[data-search-note]');
    if (!text.trim()) { ul.innerHTML = ''; note.textContent = 'Finds events by title, place, notes or guest, six months back and forward.'; return; }
    note.textContent = 'Searching…';
    try {
      const r = await fetch(new URL('api/search', location.href).pathname + '?q=' + encodeURIComponent(text.slice(0, 200)), { credentials: 'same-origin', cache: 'no-store', headers: { 'X-Wizard-Request': 'calendar' } });
      const d = await r.json().catch(() => ({}));
      if (seq !== searchSeq) return;
      if (!r.ok) throw new Error(d.error || `Search failed (${r.status})`);
      const colour = (id) => ((doc?.calendars || []).find((c) => c.id === id) || {}).color || 'var(--accent)';
      ul.innerHTML = (d.events || []).map((e) => `<li><button class="wc-hit" data-hit="${esc(e.id)}" data-hit-day="${esc(e.allDay ? e.start.slice(0, 10) : dayKey(new Date(e.start)))}"><i style="background:${esc(colour(e.cal))}"></i><span class="wc-ht"><b>${esc(e.title)}</b><small>${esc(evWhen(e))}${e.location ? ' · ' + esc(e.location) : ''}</small></span></button></li>`).join('');
      note.textContent = d.events?.length ? (d.events.length >= 50 ? 'The first 50 matches.' : '') : 'No events match.';
    } catch (err) { if (seq === searchSeq) note.textContent = err.message; }
  }
  async function openHit(btn) {
    const day = btn.dataset.hitDay, id = btn.dataset.hit;
    closeSheet();
    if (mode === 'month') select(day, false);
    await openLink({ day, ev: id });
  }
  const pad = (n) => String(n).padStart(2, '0');
  const hhmm = (mins) => `${pad(Math.floor(mins / 60) % 24)}:${pad(mins % 60)}`;
  function openForm(e, preset) {
    if (savedAt) return savedHelp();
    const cals = liveCals(); if (!cals.length) return writableHelp();
    // Duplicate (issue 111): a New event form filled from another event (src); e is only the event being edited.
    const src = e || preset?.dup || null;
    const all = src ? src.allDay : !!preset?.allDay;
    const day = src ? (src.allDay ? src.start.slice(0, 10) : dayKey(new Date(src.start))) : (preset?.day || sel || todayKey());
    const endDay = src ? (src.allDay ? addDays(src.end.slice(0, 10), -1) : dayKey(new Date(new Date(src.end) - 1))) : day;
    const sm = src && !src.allDay ? hm(src.start) : (preset?.mins ?? Math.min(23 * 60, Math.ceil((nowMins() + 1) / 30) * 30));
    const em = src && !src.allDay ? hm(src.end) : (preset?.endMins ?? Math.min(sm + 60, 23 * 60 + 59));
    const opts = cals.map((c) => `<option value="${esc(c.id)}"${src && src.cal === c.id ? ' selected' : ''}>${esc(c.name)}</option>`).join('');
    // Repeat: only on this Wizard's calendar (issue 58); Google and Microsoft repeats are set in their own apps.
    const rep0 = src?.live?.local && !(preset?.dup && src.live.repeat === 'custom') ? src.live.repeat : 'none';
    const repeatSel = `<label class="field" data-repeat-field>Repeat<select name="repeat">${Object.entries(REPEAT_TEXT).filter(([k]) => k !== 'custom' || rep0 === 'custom').map(([k, t]) => `<option value="${k}"${k === rep0 ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select></label>`;
    const hasLocal = cals.some((c) => c.local);
    $('[data-sheet]').innerHTML = `<div class="sh-top"><span class="grab"></span><button class="x" data-close aria-label="Close">✕</button></div><h2>${e ? 'Edit event' : preset?.dup ? 'Duplicate event' : 'New event'}</h2>
      <form class="ev-form" data-form novalidate>
        <label class="field">Title<input type="text" name="title" maxlength="300" required value="${esc(src?.title || '')}" autocomplete="off"></label>
        <label class="check"><input type="checkbox" name="allDay"${all ? ' checked' : ''}> All day</label>
        <div class="two"><label class="field">Starts<input type="date" name="day" value="${day}" required></label><label class="field t">Time<input type="time" name="start" value="${hhmm(sm)}" step="300"></label></div>
        <div class="two"><label class="field">Ends<input type="date" name="endDay" value="${endDay}" required></label><label class="field t">Time<input type="time" name="end" value="${hhmm(em)}" step="300"></label></div>
        ${hasLocal && (!e || e.live?.local) ? repeatSel : ''}
        ${(!e || !e.live?.local) ? GREPEAT_FIELD : ''}
        <label class="field">Where<input type="text" name="location" maxlength="300" value="${esc(src?.location || '')}" autocomplete="off"></label>
        ${(!e || !e.live?.local) ? GUEST_FIELD : ''}
        <label class="field">Notes<textarea name="description" rows="3" maxlength="4000">${esc(src?.description || '')}</textarea></label>
        ${(!e || !e.live?.local) ? DETAIL_FIELD : ''}
        ${!e || canMove(e) ? `<label class="field" data-cal-field>Calendar<select name="cal">${opts}</select></label>` : ''}
        ${e && canMove(e) ? '<p class="note" data-move-note hidden>Saving moves the event to that calendar: it is added there and removed from this one. Guests get a new invitation.</p>' : ''}
        <p class="note"><span data-saved-to>${e ? 'Saved to' : 'Adds the event to'} your ${e ? esc((cals.find((c) => c.id === e.cal) || {}).name || 'calendar') : 'chosen calendar'}.</span> <span data-tz-note>Times are ${esc(TZ)}.</span></p>
        <div class="live-acts"><div class="msg" data-c-msg role="status"></div><button class="btn primary" type="submit">${e ? 'Save' : 'Add event'}</button></div>
      </form>`;
    const f = $('[data-form]');
    const sync = () => { for (const n of f.querySelectorAll('.t')) n.hidden = f.allDay.checked; };
    f.allDay.addEventListener('change', sync); sync();
    const repF = f.querySelector('[data-repeat-field]');
    const syncRep = () => { if (repF && f.cal) repF.hidden = !(cals.find((c) => c.id === f.cal.value) || {}).local; };
    f.cal?.addEventListener('change', syncRep); syncRep();
    const moveNote = f.querySelector('[data-move-note]');
    if (moveNote) f.cal.addEventListener('change', () => { moveNote.hidden = f.cal.value === e.cal; f.querySelector('[data-saved-to]').hidden = !moveNote.hidden; });
    if (f.querySelector('[data-guests-field]')) guestsForm(f, src, cals);
    if (f.querySelector('[data-details]')) detailsForm(f, src, e);
    if (f.querySelector('[data-grepeat-field]')) grepeatForm(f, e);
    f.dataset.times = [f.day.value, f.start.value, f.endDay.value, f.end.value, f.allDay.checked].join('|');
    f.day.addEventListener('change', () => { if (f.endDay.value < f.day.value) f.endDay.value = f.day.value; });
    f.addEventListener('submit', (ev) => { ev.preventDefault(); save(f, e); });
    showSheet();
    if (!sheetOpen) { sheetOpen = true; sheetBack = WizardApp.back.push(() => { closeSheet(); return true; }); }
    if (!e) setTimeout(() => f.title.focus(), 60);
  }
  // Move to another calendar (issue 111 part 8, on for everyone): any event Edit can change (not an invitation from
  // someone else) that doesn't repeat. Each account here holds one calendar, so a move is to another account: Calendar
  // adds the event there and removes it here (api/live/move, one request that undoes the add when the removal fails).
  const canMove = (e) => !savedAt && !!e?.live && !e.live.recurring && (e.live.is_organizer || !e.live.invited) && liveCals().length > 1;
  async function save(f, e) {
    if (e && f.cal && f.cal.value !== e.cal) return moveSave(f, e);
    const title = f.title.value.trim();
    if (!title) return say('Give the event a title.');
    if (!f.day.value || !f.endDay.value) return say('Choose the dates.');
    const all = f.allDay.checked;
    const body = { title, location: f.location.value.trim(), description: f.description.value };
    if (all) { body.start = f.day.value; body.end = addDays(f.endDay.value < f.day.value ? f.day.value : f.endDay.value, 1); }
    else {
      const [sz, ez] = formZones(f);
      body.start = `${f.day.value}T${f.start.value || '09:00'}`; body.end = `${f.endDay.value}T${f.end.value || '10:00'}`; body.time_zone = sz;
      if (ez !== sz) body.end_time_zone = ez;
      else if (body.end <= body.start) return say('The event ends before it starts.');
    }
    const local = e ? !!e.live?.local : !!(liveCals().find((c) => c.id === f.cal.value) || {}).local;
    if (local && f.repeat) {
      if (!e || f.repeat.value !== 'custom') body.repeat = f.repeat.value;
      // Editing one repeat of this Wizard's calendar (issue 58): this one, or every repeat (always every repeat when the
      // repeat itself changes).
      if (e?.live?.recurring) {
        const changedRule = f.repeat.value !== e.live.repeat;
        const which = changedRule ? 'all' : await askRepeat(e, {}, 'Change a repeating event', 'Change only this event, or every repeat?');
        if (!which) return;
        if (which === 'all') body.scope = 'series'; else delete body.repeat;
      }
    }
    Object.assign(body, detailBody(f, e));
    // Repeats on Google (part 1, contract 1.10): a new event or a single one gets the rule; a repeating one changes its
    // whole series (the times of this one are left as they were).
    const rule = f.grep ? grepeatRule(f) : null;
    if (rule === false) return;
    const sameTimes = [f.day.value, f.start.value, f.endDay.value, f.end.value, f.allDay.checked].join('|') === f.dataset.times;
    // A source with `following` (issue 111 part 3) asks This event / This and following / All events before saving.
    const following = !!(e?.live?.recurring && !local && e.live.series_id && calFeatures(e.cal).includes('following'));
    if (rule && e?.live?.recurring && !following) {
      if (!sameTimes) return say('Change the repeat on its own, then the times.');
      for (const k of ['start', 'end', 'time_zone', 'end_time_zone', 'color', 'busy', 'visibility', 'reminders', 'add_meet']) delete body[k];
      body.scope = 'series';
    }
    if (rule) body.recurrence = rule;
    if (f.guests) {
      // Guests (issue 111): sent on a new event when there are any, on an edit only when the list changed. The owner's
      // own row stays on the event.
      if (f.guest.value.trim() && !addGuest(f)) return;
      const list = f.guests.list, keep = (e?.people || []).filter((p) => p.self).map((p) => p.email);
      const was = (e?.people || []).filter((p) => !p.self).map((p) => p.email.toLowerCase()).sort().join(',');
      if (e ? list.map((x) => x.toLowerCase()).sort().join(',') !== was : list.length) body.attendees = [...keep, ...list];
    }
    // Send / Don't send (contract 1.8): asked whenever the event has, or had, guests and its calendar can skip the mail.
    if (!local && mailChoice(e ? e.cal : f.cal.value) && (f.guests?.list.length || (e?.people || []).some((p) => !p.self))) {
      if (!f.dataset.send) return askSend(f, e ? 'Email the guests about this change?' : 'Email invitations to the guests?', () => save(f, e));
      body.send_updates = f.dataset.send;
    }
    delete f.dataset.send;
    let saved = e ? 'Event saved' : 'Event added';
    if (following) {
      // A new repeat rule can't go on one repeat; every repeat keeps its own times (move those by dragging).
      const which = await askRepeat(e, { sameDay: true }, 'Change a repeating event', 'Change only this event, or every repeat?',
        { noOne: !!rule, allWhy: sameTimes ? '' : 'To move every repeat, drag it and pick All events.' });
      if (!which) return;
      if (which === 'all') { for (const k of ['start', 'end', 'time_zone', 'end_time_zone']) delete body[k]; body.scope = 'series'; saved = 'Every repeat saved'; }
      if (which === 'following') { body.scope = 'following'; saved = 'This and following saved'; }
    }
    const btn = f.querySelector('[type=submit]'); btn.disabled = true; btn.textContent = 'Saving…';
    try {
      if (e) await livePost('api/live/update', { ...target(e), ...body });
      else await livePost('api/live/create', { account: f.cal.value, ...body });
      sel = f.day.value; closeSheet(); toast(saved); await load(false);
    } catch (err) { btn.disabled = false; btn.textContent = e ? 'Save' : 'Add event'; if (sheetOpen) say(err.message); else toast(err.message); }
  }
  async function moveSave(f, e) {
    const title = f.title.value.trim();
    if (!title) return say('Give the event a title.');
    if (!f.day.value || !f.endDay.value) return say('Choose the dates.');
    const to = f.cal.value, toCal = liveCals().find((c) => c.id === to) || {};
    const body = { title, location: f.location.value.trim(), description: f.description.value };
    if (f.allDay.checked) { body.start = f.day.value; body.end = addDays(f.endDay.value < f.day.value ? f.day.value : f.endDay.value, 1); }
    else {
      const [sz, ez] = formZones(f);
      body.start = `${f.day.value}T${f.start.value || '09:00'}`; body.end = `${f.endDay.value}T${f.end.value || '10:00'}`; body.time_zone = sz;
      if (ez !== sz) body.end_time_zone = ez;
      else if (body.end <= body.start) return say('The event ends before it starts.');
    }
    if (toCal.local && f.repeat) body.repeat = f.repeat.value === 'custom' ? 'none' : f.repeat.value;
    // The new calendar gets the event's details as a new event would, where its app can keep them.
    Object.assign(body, detailBody(f, null));
    const feats = calFeatures(to);
    if (f.rem && feats.includes('reminders') && f.rem.list !== null && !('reminders' in body)) body.reminders = feats.includes('reminders_one') ? f.rem.list.slice(0, 1) : f.rem.list;
    if (e.meet && feats.includes('meet')) body.add_meet = true;
    const rule = f.grep ? grepeatRule(f) : null;
    if (rule === false) return;
    if (rule && rule.length) body.recurrence = rule;
    const guests = !toCal.local && f.guests ? (f.guest.value.trim() && !addGuest(f) ? null : f.guests.list) : [];
    if (guests === null) return;
    if (guests.length) body.attendees = guests;
    const had = (e.people || []).some((p) => !p.self);
    if ((guests.length || had) && (mailChoice(e.cal) || mailChoice(to))) {
      if (!f.dataset.send) return askSend(f, 'Email the guests about the move?', () => save(f, e));
      body.send_updates = f.dataset.send;
    }
    delete f.dataset.send;
    const btn = f.querySelector('[type=submit]'); btn.disabled = true; btn.textContent = 'Moving…';
    try {
      await livePost('api/live/move', { from: target(e), account: to, ...body });
      sel = f.day.value; closeSheet(); toast(`Moved to ${toCal.name || 'that calendar'}`); await load(false);
    } catch (err) { btn.disabled = false; btn.textContent = 'Save'; if (sheetOpen) say(err.message); else toast(err.message); }
  }
  function connect(source, backToSettings) {
    if (!window.WizardConnect) return;
    if (sheetOpen) closeSheet();
    window.WizardConnect.open({ purpose: 'calendar', source, onDone: async (done) => {
      range = null;
      await load('fresh').catch(() => {});
      if (done?.source) return askAccess(done.source, backToSettings);
      if (backToSettings) openCals();
    } });
  }

  // ---- agents' suggestions (Suggest only): kept by the Google / Microsoft apps, shown here with Approve / Dismiss.
  // Only the owner's tap applies one: Calendar's server forwards it with Calendar's App Manager grant. ----
  const ANSWER = { accepted: 'Going', tentative: 'Maybe', declined: 'Not going' };
  const sgKey = (s) => `${s.source}:${s.id}`;
  const sgEvent = (s) => (doc?.events || []).find((e) => e.live && e.live.id === s.event_id && (!s.account || e.live.account === s.account));
  function sgPart(v) {
    if (!v || typeof v !== 'string') return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return { day: v, all: true };
    if (/(Z|[+-]\d{2}:\d{2})$/.test(v)) return { day: dayKey(new Date(v)), time: fmtT(v) };
    return { day: v.slice(0, 10), time: v.slice(11, 16) };
  }
  function sgWhen(start, end) {
    const a = sgPart(start), b = sgPart(end);
    if (!a) return '';
    const d = (k) => fmtC(k, { weekday: 'short', day: 'numeric', month: 'short' });
    if (a.all) { const last = b ? addDays(b.day, -1) : a.day; return `${d(a.day)}${last > a.day ? ` – ${d(last)}` : ''} · All day`; }
    return `${d(a.day)} · ${a.time}${b ? `–${b.day !== a.day ? `${d(b.day)} ` : ''}${b.time}` : ''}`;
  }
  function evWhen(e) { return e ? (e.allDay ? sgWhen(e.start.slice(0, 10), e.end.slice(0, 10)) : sgWhen(e.start, e.end)) : ''; }
  function sgTitle(s) {
    const ev = sgEvent(s), name = ev?.title || s.title || 'an event';
    if (s.action === 'respond') return `Answer “${name}”: ${ANSWER[s.response] || s.response}`;
    if (s.action === 'delete') return `Delete “${name}”`;
    if (s.action === 'update') return `Change “${ev?.title || 'an event'}”`;
    return `Add “${s.title || 'New event'}”`;
  }
  function sgSub(s) {
    const ev = sgEvent(s), bits = [];
    if (s.action === 'create') bits.push(sgWhen(s.start, s.end));
    else if (s.action === 'update') {
      if (s.title && s.title !== ev?.title) bits.push(`rename to “${s.title}”`);
      if (s.start) bits.push(`move to ${sgWhen(s.start, s.end)}`);
      if (!bits.length) bits.push('new details');
    } else bits.push(evWhen(ev));
    return bits.filter(Boolean).join(' · ');
  }
  const pending = () => (savedAt ? [] : doc?.suggestions || []);
  function renderSugg() {
    const box = $('[data-sugg]'), list = pending();
    box.hidden = !list.length;
    if (!list.length) { box.replaceChildren(); return; }
    const s = list[0];
    box.innerHTML = `<div class="wcs-sg"><button class="wcs-sg-main" data-sg-open><span class="wcs-sg-who">Your agent suggests</span><b>${esc(sgTitle(s))}</b><span>${esc(sgSub(s))}</span></button>
      <span class="wcs-sg-acts"><button class="wcs-btn" data-sg-dismiss="${esc(sgKey(s))}">Dismiss</button><button class="wcs-btn wcs-primary" data-sg-approve="${esc(sgKey(s))}">Approve</button></span></div>
      ${list.length > 1 ? `<button class="wcs-sg-more" data-sg-open>${list.length - 1} more suggestion${list.length > 2 ? 's' : ''}</button>` : ''}<p class="wcs-sg-err" data-sg-err role="alert"></p>`;
  }
  function openSuggestions() {
    const list = pending();
    if (!list.length) return;
    const rows = list.map((s) => {
      const ev = sgEvent(s), cal = (doc.calendars || []).find((c) => c.id === s.account);
      const facts = [['Calendar', cal?.name || s.email], s.location && ['Where', s.location], s.attendees?.length && ['Guests', s.attendees.join(', ')],
        s.description && ['Notes', s.description], ev && s.action !== 'create' && ['Now', evWhen(ev)]].filter(Boolean);
      return `<div class="wcs-sgi" data-sg-row="${esc(sgKey(s))}"><b>${esc(sgTitle(s))}</b><span class="wcs-sgi-when">${esc(sgSub(s))}</span>
        ${facts.map(([k, v]) => `<div class="row"><span class="k">${esc(k)}</span><span class="v">${k === 'Where' ? whereHtml(v) : k === 'Notes' ? linkify(v) : esc(v)}</span></div>`).join('')}
        <div class="wcs-sg-acts"><button class="wcs-btn" data-sg-dismiss="${esc(sgKey(s))}">Dismiss</button><button class="wcs-btn wcs-primary" data-sg-approve="${esc(sgKey(s))}">Approve</button></div></div>`;
    }).join('');
    $('[data-sheet]').innerHTML = `<div class="sh-top"><span class="grab"></span><button class="x" data-close aria-label="Close">✕</button></div><h2>Suggestions</h2>
      <p class="note">Your agent suggested ${list.length === 1 ? 'this change' : 'these changes'}. Nothing changes until you approve.</p>${rows}<div class="msg" data-c-msg role="status"></div>`;
    showSheet();
    if (!sheetOpen) { sheetOpen = true; sheetBack = WizardApp.back.push(() => { closeSheet(); return true; }); }
  }
  async function decide(btn, approve) {
    const key = approve ? btn.dataset.sgApprove : btn.dataset.sgDismiss;
    const s = pending().find((x) => sgKey(x) === key); if (!s) return;
    const acts = btn.parentElement; for (const b of acts.children) b.disabled = true;
    deciding++; sgGen++;
    btn.textContent = approve ? 'Approving…' : 'Dismissing…';
    const err = $('[data-sg-err]'); if (err) err.textContent = '';
    try {
      await livePost(`api/live/suggestions/${approve ? 'approve' : 'dismiss'}`, { source: s.source, id: s.id });
      doc.suggestions = pending().filter((x) => sgKey(x) !== key);
      renderSugg();
      const row = document.querySelector(`[data-sg-row="${CSS.escape(key)}"]`);
      if (row) { row.remove(); if (!pending().length) closeSheet(); }  // the last one handled: back to the calendar
      if (approve) load(false).catch(() => {});
    } catch (e) {
      for (const b of acts.children) b.disabled = false;
      btn.textContent = approve ? 'Approve' : 'Dismiss';
      if (sheetOpen) say(e.message); else if (err) err.textContent = e.message;
    } finally { deciding--; sgGen++; }
  }

  // An agent can suggest while this window stays open and visible (no visibilitychange then): poll the suggestions
  // alone (the source apps' own lists, no calendar reads) on focus and every 30 s, and redraw only the banner.
  let deciding = 0, sgGen = 0, sgBusy = false;
  const sgSig = (list) => list.map((s) => `${sgKey(s)}@${s.created}`).join('|');
  async function refreshSugg() {
    if (!doc || document.hidden || deciding || sgBusy) return;
    sgBusy = true;
    const gen = sgGen;
    try {
      const r = await fetch('api/live/suggestions', { cache: 'no-store', credentials: 'same-origin', headers: { 'X-Wizard-Request': 'calendar' } });
      if (!r.ok) return;
      const d = await r.json(), list = Array.isArray(d.suggestions) ? d.suggestions : null;
      if (!list || !doc || deciding || gen !== sgGen || sgSig(list) === sgSig(pending())) return;
      const known = new Set(pending().map(sgKey));
      doc.suggestions = list;
      renderSugg();
      // A suggested change to an event this page has not loaded yet: fetch the view once so the banner can name it.
      if (!sheetOpen && list.some((s) => !known.has(sgKey(s)) && s.action !== 'create' && !sgEvent(s))) load(false).catch(() => {});
    } catch { /* offline for a moment: the next tick retries */ } finally { sgBusy = false; }
  }

  function showSheet() { const sh = $('[data-sheet]'); sh.hidden = false; sh.setAttribute('role', 'dialog'); sh.setAttribute('aria-modal', 'true'); $('[data-sheet-back]').hidden = false; }
  function hideSheet() { const sh = $('[data-sheet]'); sh.hidden = true; sh.removeAttribute('role'); sh.removeAttribute('aria-modal'); $('[data-sheet-back]').hidden = true; }
  let repeatAsk = null; // the open "Change a repeating event" question (issue 19): closing the sheet any way answers Cancel
  function closeSheet() { sheetOpen = false; hideSheet(); sheetBack?.release(); sheetBack = null; if (repeatAsk) { const f = repeatAsk; repeatAsk = null; f(false); } }
  if (!window.WizardApp) {
    document.querySelector('[data-status]').textContent = 'Wizard core is missing. Follow the standalone setup in README.md.';
    return;
  }
  const VERSION = '0.3.62';
  WizardApp.ready({ name: 'Calendar', version: VERSION });

  // Owner feature switches (GET/POST api/switches, wizard.app-switches/1). All off by default; the Tracker's Try it
  // flips the same box state, so this page re-reads them whenever it becomes visible.
  let switches = [];
  const switchOn = (id) => !!switches.find((x) => x.id === id)?.on;
  const SW_HEAD = { 'X-Wizard-Request': 'calendar', 'X-Wizard-Switch': '1' };
  const barEl = $('.bar'), barGrow = $('.bar .grow'), statusEl = $('[data-status]'), tabsEl = $('.app > .tabs');
  const statusHome = statusEl.nextElementSibling, tabsHome = tabsEl && tabsEl.nextElementSibling;
  // Compact top bar (issue 20): the status line joins the header row, and so does the view switcher when the bar has room
  // for it beside the arrows, a whole title and the buttons (issue 143); otherwise it stays in its own row below.
  const TABS_ROOM = 700;
  const barRoom = () => { const cs = getComputedStyle(barEl); return barEl.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight); };
  function placeTabs() {
    if (!tabsEl) return;
    const inBar = switchOn('compact-header') && barRoom() >= TABS_ROOM;
    if (inBar === (tabsEl.parentNode === barEl)) return;
    if (inBar) barEl.insertBefore(tabsEl, barGrow); else if (tabsHome) tabsHome.before(tabsEl); else $('.app').append(tabsEl);
  }
  function placeChrome() {
    const compact = switchOn('compact-header');
    $('[data-search]').hidden = false;
    document.documentElement.toggleAttribute('data-compact-header', compact);
    if (compact) barEl.insertBefore(statusEl, barGrow); else if (statusEl.parentNode === barEl) statusHome.before(statusEl);
    placeTabs(); fitTitle();
    statusEl.title = compact ? statusEl.textContent : '';
    claimPinch();
  }
  async function loadSwitches() {
    const was = JSON.stringify(switches);
    try {
      const r = await fetch(new URL('api/switches', location.href).pathname, { cache: 'no-store', headers: SW_HEAD });
      if (r.ok) switches = (await r.json()).switches || [];
    } catch { /* keep the last known switches (off by default) */ }
    const wasPref = weekPref;
    if (wholeWeeks()) await loadPrefs();
    placeChrome();
    // The arrows follow the switches even before the events arrive (issue 89: opening straight into Week kept « ‹ › »).
    if (was !== JSON.stringify(switches) || wasPref !== weekPref) { applyMode(); if (doc) { skinColours(); renderView(); } }
  }
  async function loadPrefs() {
    try {
      const r = await fetch(new URL('api/prefs', location.href).pathname, { cache: 'no-store', credentials: 'same-origin', headers: { 'X-Wizard-Request': 'calendar' } });
      const d = r.ok ? await r.json() : null;
      if (d && ['sunday', 'monday'].includes(d.weekStart)) weekPref = d.weekStart;
    } catch { /* keep the last known choice (Sunday by default) */ }
  }
  // Settings > Week starts on (issue 89): shown while the google-week switch is on.
  const weekStartBox = () => wholeWeeks() ? `<h3 class="wcs-h">Week starts on</h3><label class="field">First day of the week in Week and Month<select data-week-start aria-label="Week starts on">${['sunday', 'monday'].map((d) => `<option value="${d}"${d === weekPref ? ' selected' : ''}>${d[0].toUpperCase() + d.slice(1)}</option>`).join('')}</select></label>` : '';
  async function setWeekStart(selEl) {
    selEl.disabled = true;
    try {
      const d = await livePost('api/prefs', { weekStart: selEl.value });
      weekPref = d.weekStart;
      if (doc) renderView();
      say(`Weeks start on ${weekPref[0].toUpperCase() + weekPref.slice(1)}.`, true);
    } catch (e) { selEl.value = weekPref; say(e.message); }
    finally { selEl.disabled = false; }
  }
  // Settings > Time zone (issue 139): the one zone the whole Wizard uses, saved by the box; here it counts at once.
  const zoneNote = () => `It is ${fmtT(new Date().toISOString())} there now. Your whole Wizard uses this time zone: Calendar, reminders, daily jobs and reports.`;
  const timeZoneBox = () => `<h3 class="wcs-h">Time zone</h3><label class="field">Your time zone<select data-time-zone aria-label="Time zone"${!doc || savedAt ? ' disabled' : ''}>${zoneOpts(TZ, ['UTC'])}</select></label><p class="note" data-time-zone-note role="status">${esc(zoneNote())}</p>`;
  async function setTimeZone(selEl) {
    const note = $('[data-time-zone-note]'), onToday = sel === todayKey();
    selEl.disabled = true; note.textContent = 'Saving…';
    try {
      const d = await livePost('api/time-zone', { timeZone: selEl.value });
      await load(false).catch(() => {});
      if (d.time_zone !== TZ) throw new Error('Saved, but Calendar could not load your events. Try again in a moment.');
      if (onToday) goToday();
      note.textContent = zoneNote();
    } catch (e) { selEl.value = TZ; note.textContent = e.message; }
    finally { selEl.disabled = false; }
  }
  async function toggleSwitch(btn) {
    const id = btn.dataset.switch, on = !switchOn(id);
    btn.disabled = true;
    try {
      const r = await fetch(new URL('api/switches', location.href).pathname, { method: 'POST', headers: { ...SW_HEAD, 'Content-Type': 'application/json' }, body: JSON.stringify({ id, on }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `Request failed (${r.status})`);
      switches = d.switches || switches;
      if (wholeWeeks()) await loadPrefs();
      placeChrome(); if (doc) { applyMode(); render(); }
      if (sheetOpen) openCals();
    } catch (e) { btn.disabled = false; say(e.message); }
  }
  const switchRows = () => switches.map((x) => `<button class="cal${x.on ? '' : ' off'}" data-switch="${esc(x.id)}" role="switch" aria-checked="${!!x.on}"><span class="nm">${esc(x.name)}<small>${esc(x.description || '')}</small></span><span class="sw"></span></button>`).join('');

  // Settings: Connected accounts + Agent access (settings.js, Mail's and Messenger's design), then private iCal links
  // and the snapshot (read-only). The private iCal URL is submitted once and never rendered back into the page.
  const SHEET_TOP = '<div class="sh-top"><span class="grab"></span><button class="x" data-close aria-label="Close">✕</button></div>';
  function openCals() {
    const list = (doc?.calendars || []).filter(c => !c.live && !c.readOnly).map(c => `<button class="cal${c.hidden ? ' off' : ''}" data-vis="${esc(c.id)}" role="switch" aria-checked="${!c.hidden}"><i style="background:${esc(c.color)}"></i><span class="nm">${esc(c.name)}<small>${c.hidden ? 'Hidden' : `${c.count} events`}</small></span><span class="sw"></span></button>`).join('');
    const sources = (doc?.connected || []).map(source => `<div class="source"><span class="nm">${esc(source.name)}<small>${source.error ? esc(source.error) : source.lastSyncedAt ? `Updated ${esc(fmtSynced(source.lastSyncedAt))}` : 'Google iCal'}</small></span><button class="remove" data-remove-source="${esc(source.id)}">Remove</button></div>`).join('');
    const sync = (doc?.connected || []).length ? `<div class="sync"><span>${doc?.syncedAt ? `Updated ${esc(fmtSynced(doc.syncedAt))}` : 'Not updated yet'}</span><button class="btn" data-sync>Sync now</button></div>` : '';
    $('[data-sheet]').innerHTML = `${SHEET_TOP}<h2>Settings</h2><div class="wcs" data-wcs></div>${timeZoneBox()}${weekStartBox()}${remindersBox()}${localSettings()}
      <h3 class="wcs-h">Private iCal links</h3><p class="note">Read-only. Anyone with the link can read that calendar, so it stays private on this Wizard.</p>${sync}${sources}
      <label class="field">Calendar name<input type="text" data-source-name maxlength="300" autocomplete="off" placeholder="Personal"></label><label class="field">Google iCal link<input type="text" data-source-url maxlength="4096" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://calendar.google.com/…/basic.ics"></label><button class="btn" data-add-source>Add link</button>
      ${list ? `<h3 class="wcs-h">Shown calendars</h3>${list}` : ''}
      ${switches.length ? `<h3 class="wcs-h">Try changes</h3>${switchRows()}` : ''}
      <h3 class="wcs-h">Snapshot</h3><p class="note">Importing replaces the current snapshot, not your Google calendar. Saved iCal links come back on the next sync.</p><input type="file" data-import accept="application/json,.json" aria-label="Import snapshot JSON"><a class="btn" href="api/export" download="calendar-snapshot.json">Export snapshot</a><div class="msg" data-c-msg role="status"></div>`;
    showSheet();
    if (!sheetOpen) { sheetOpen = true; sheetBack = WizardApp.back.push(() => { closeSheet(); return true; }); }
    drawPhoneSync();
    drawReminders();
    if (window.WizardCalendarSettings && window.WizardConnect && window.WizardConnect.client) {
      window.WizardCalendarSettings.render($('[data-wcs]'), {
        say, accounts: () => doc?.accounts || [], connect: (source) => connect(source, true), home: openCals, local: () => !!doc?.localCalendar,
        changed: async () => { range = null; await load('fresh').catch(() => {}); },
        page: sheetPage,
      });
    }
  }

  // This Wizard's own calendar (issue 58): what agents may do, .ics import and export.
  function localSettings() {
    const L = doc?.localCalendar; if (!L) return '';
    const levels = (L.levels || []).map((l) => `<option value="${esc(l.id)}"${l.id === L.agentAccess ? ' selected' : ''}>${esc(l.label)}${l.recommended ? ' (recommended)' : ''}</option>`).join('');
    const what = ((L.levels || []).find((l) => l.id === L.agentAccess) || {}).what || '';
    return `<h3 class="wcs-h">This Wizard’s calendar</h3><p class="note">Kept on this Wizard, no account needed, and saved with your backups.</p>
      <label class="field">Agents<select data-local-level aria-label="What your agents may do with this Wizard’s calendar">${levels}</select></label><p class="note" data-local-level-note>${esc(what)}</p>
      <label class="field">Import a .ics file<input type="file" data-local-import accept=".ics,text/calendar" aria-label="Import a .ics file into this Wizard’s calendar"></label>
      <button class="btn" data-local-export>Export .ics</button>${phoneSync()}`;
  }

  // Reminders before events (wizard-os#1198, on for everyone): the default, on/off and the all-day morning line.
  // The box sends them (app/reminders.py) through the Notifications app; this only shows and changes the settings.
  const remindersBox = () => '<h3 class="wcs-h">Reminders</h3><div data-reminders><p class="note">Loading…</p></div>';
  const REM_TEXT = (m) => m === null ? 'Only events with their own reminder' : m === 0 ? 'When it starts' : `${m} minutes before`;
  async function drawReminders(given) {
    const box = $('[data-reminders]'); if (!box) return;
    let r = given;
    if (!r) {
      try {
        const res = await fetch(new URL('api/reminders', location.href).pathname, { cache: 'no-store', credentials: 'same-origin', headers: { 'X-Wizard-Request': 'calendar' } });
        r = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(r.error || `Request failed (${res.status})`);
      } catch (e) { box.innerHTML = `<p class="note">${esc(e.message)}</p>`; return; }
    }
    const opts = (r.choices || []).map((m) => `<option value="${m === null ? 'none' : m}"${m === r.minutes ? ' selected' : ''}>${esc(REM_TEXT(m))}</option>`).join('');
    box.innerHTML = `<button class="cal${r.on ? '' : ' off'}" data-rem-on role="switch" aria-checked="${!!r.on}"><span class="nm">Remind me before events<small>A notification on your phone through the Notifications app. Events you declined and all-day events are left out.</small></span><span class="sw"></span></button>`
      + (r.on ? `<label class="field">When an event has no reminder of its own<select data-rem-minutes aria-label="Default reminder">${opts}</select></label>`
        + `<button class="cal${r.morning ? '' : ' off'}" data-rem-morning role="switch" aria-checked="${!!r.morning}"><span class="nm">Morning line for all-day events<small>At 8:00, one line with today’s all-day events.</small></span><span class="sw"></span></button>`
        + `<p class="note" data-rem-status>${r.lastError ? esc(r.lastError) : 'Reminders go to the Notifications app as Calendar’s, so they follow your choice for Calendar there.'}</p><button class="btn" data-rem-test>Send a test reminder</button>` : '');
  }
  async function changeReminders(el, body) {
    el.disabled = true;
    try { await drawReminders(await livePost('api/reminders', body)); say('Reminders saved.', true); }
    catch (e) { el.disabled = false; say(e.message); }
  }
  async function testReminder(btn) {
    btn.disabled = true;
    try { await livePost('api/reminders/test', {}); say('Test reminder sent.', true); }
    catch (e) { say(e.message); }
    finally { btn.disabled = false; }
  }

  // Phone sync (issue 61): this Wizard's calendar and Contacts live in the bundled Radicale server,
  // which a phone adds as a CalDAV / CardDAV account. The password is shown once, right after it is made.
  function phoneSync() {
    return '<h3 class="wcs-h">Phone sync</h3><div data-phone-sync><p class="note">Loading…</p></div>';
  }
  async function drawPhoneSync(made) {
    const box = $('[data-phone-sync]'); if (!box) return;
    let s = made;
    if (!s) {
      try {
        const r = await fetch(new URL('api/dav', location.href).pathname, { cache: 'no-store', credentials: 'same-origin', headers: { 'X-Wizard-Request': 'calendar' } });
        s = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(s.error || `Request failed (${r.status})`);
      } catch (e) { box.innerHTML = `<p class="note">${esc(e.message)}</p>`; return; }
    }
    const row = (k, v) => `<label class="field">${esc(k)}<input type="text" readonly value="${esc(v)}" autocapitalize="off" spellcheck="false"></label>`;
    box.innerHTML = '<p class="note">Add this Wizard’s calendar and your contacts to an iPhone or Android phone (CalDAV and CardDAV, for example with DAVx⁵ on Android). Changes sync both ways, only on your tailnet.</p>'
      + (s.server_ok ? '' : '<p class="note">The calendar server is not answering right now. Your events are safe here and sync when it is back.</p>')
      + (s.enabled ? row('Server', s.url) + row('User name', s.username) : '')
      + (s.password ? row('Password (shown once)', s.password) + `<a class="btn" href="api/dav/profile.mobileconfig?token=${encodeURIComponent(s.profile_token)}">Install on iPhone</a> ` : '')
      + (s.enabled && !s.password ? `<p class="note">${s.last_sync ? `Last phone sync ${esc(fmtSynced(new Date(s.last_sync * 1000).toISOString()))}` : 'No phone has synced yet.'}</p>` : '')
      + `<button class="btn${s.enabled ? '' : ' primary'}" data-phone-setup>${s.enabled ? 'New password' : 'Set up phone sync'}</button>`
      + (s.enabled ? ' <button class="btn danger" data-phone-off>Turn off phone sync</button>' : '');
  }
  async function phoneSyncChange(btn, path) {
    btn.disabled = true;
    try { await drawPhoneSync(path === 'api/dav/setup' ? await livePost(path, {}) : (await livePost(path, {}), null)); }
    catch (e) { btn.disabled = false; say(e.message); }
  }
  async function setLocalLevel(sel) {
    sel.disabled = true;
    try {
      const d = await livePost('api/local/agent-access', { level: sel.value });
      doc.localCalendar = { agentAccess: d.level, levels: d.levels };
      const l = d.levels.find((x) => x.id === d.level);
      $('[data-local-level-note]').textContent = l?.what || '';
      say(`Agents: ${l?.label || d.level}`, true);
    } catch (e) { sel.value = doc.localCalendar.agentAccess; say(e.message); }
    finally { sel.disabled = false; }
  }
  async function importIcs(input) {
    const file = input.files[0]; if (!file) return;
    const hold = WizardApp.update.hold('calendar .ics import');
    input.disabled = true;
    try {
      if (file.size > 8 * 1024 * 1024) throw new Error('File exceeds 8 MiB.');
      const r = await livePost('api/local/import', { ics: await file.text() });
      await load(false);
      if (sheetOpen) openCals();
      const n = r.added + r.updated;
      say(`Imported ${n} event${n === 1 ? '' : 's'}${r.updated ? ` (${r.updated} updated)` : ''}.${r.simplified ? ` ${r.simplified} with a repeat Calendar can’t follow were kept once.` : ''}`, true);
    } catch (e) { input.disabled = false; input.value = ''; say(e.message); }
    finally { hold.release(); }
  }
  async function exportIcs(btn) {
    btn.disabled = true;
    try {
      const r = await fetch(new URL('api/local/export.ics', location.href).pathname, { cache: 'no-store', credentials: 'same-origin', headers: { 'X-Wizard-Request': 'calendar' } });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `Export failed (${r.status})`);
      const url = URL.createObjectURL(await r.blob());
      const a = document.createElement('a'); a.href = url; a.download = 'calendar.ics'; document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      say('Exported calendar.ics', true);
    } catch (e) { say(e.message); }
    finally { btn.disabled = false; }
  }

  async function post(path, body) {
    const r = await fetch(new URL(path, location.href).pathname, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Wizard-Request': 'calendar' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `Request failed (${r.status})`);
    return d;
  }
  async function toggleCal(btn) {
    const id = btn.dataset.vis, visible = btn.classList.contains('off');
    btn.classList.toggle('off', !visible); btn.setAttribute('aria-checked', String(visible)); btn.disabled = true;
    btn.querySelector('small').textContent = visible ? 'Showing…' : 'Hidden';
    try { await post('api/calendars/visibility', { id, visible }); await load(false); if (sheetOpen) openCals(); }
    catch (e) { btn.classList.toggle('off', visible); btn.disabled = false; say(e.message); }
  }

  async function addSource(btn) {
    const name = $('[data-source-name]')?.value.trim(), url = $('[data-source-url]')?.value.trim();
    if (!name || !url) return say('Enter a calendar name and Google iCal link.');
    const hold = WizardApp.update.hold('adding calendar source');
    btn.disabled = true; btn.textContent = 'Adding…';
    try {
      await post('api/sources', { name, url });
      await load(false); openCals(); say('Calendar added.', true);
    } catch (e) { btn.disabled = false; btn.textContent = 'Add calendar'; say(e.message); }
    finally { hold.release(); }
  }

  async function removeSource(btn) {
    const hold = WizardApp.update.hold('removing calendar source');
    btn.disabled = true;
    try {
      await post('api/sources/remove', { id: btn.dataset.removeSource });
      await load(false); openCals(); say('Calendar removed.', true);
    } catch (e) { btn.disabled = false; say(e.message); }
    finally { hold.release(); }
  }

  // The shell's toast (WizardApp.shell.toast); the sheet's message line when there is no shell.
  const toast = (t) => { let shown = false; try { shown = !!WizardApp.shell?.toast?.('✓', t); } catch (_) { /* standalone */ } if (!shown) { const s = $('[data-status]'); s.classList.remove('wc-sr'); s.hidden = false; s.textContent = t; s.dataset.toastUntil = Date.now() + 4000; } };
  const say = (t, ok) => { const m = $('[data-c-msg]'); if (m) { m.className = `msg ${ok ? 'ok' : 'err'}`; m.textContent = t; } };

  document.addEventListener('change', async event => {
    if (event.target.matches('[data-local-level]')) return setLocalLevel(event.target);
    if (event.target.matches('[data-time-zone]')) return setTimeZone(event.target);
    if (event.target.matches('[data-week-start]')) return setWeekStart(event.target);
    if (event.target.matches('[data-rem-minutes]')) { const v = event.target.value; return changeReminders(event.target, { minutes: v === 'none' ? null : +v }); }
    if (event.target.matches('[data-local-import]')) return importIcs(event.target);
    if (!event.target.matches('[data-import]')) return;
    const input = event.target, file = input.files[0];
    if (!file) return;
    if (!confirm('Replace the current snapshot with this file?')) { input.value = ''; return; }
    const hold = WizardApp.update.hold('calendar import');
    input.disabled = true;
    try {
      if (file.size > 4 * 1024 * 1024) throw new Error('File exceeds 4 MiB.');
      const result = await post('api/import', JSON.parse(await file.text()));
      await load(false);
      if (doc?.contentSha256 !== result.contentSha256) throw new Error('Import readback failed. Reload to verify.');
      if (sheetOpen) { openCals(); say(`Imported ${result.events} events.`, true); }
    } catch (e) { say(e.message); input.disabled = false; }
    finally { hold.release(); }
  });

  function select(k, scroll) {
    sel = k; view = [+k.slice(0, 4), +k.slice(5, 7) - 1];
    renderGrid(); renderAgenda();
    if (scroll) $('[data-agenda]').scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  document.addEventListener('click', (ev) => {
    const t = ev.target.closest('button, [data-sheet-back]');
    if (!t) return;
    if (t.matches('[data-sheet-back], [data-close]')) return closeSheet();
    if (t.matches('[data-add-source]')) return addSource(t);
    if (t.matches('[data-local-export]')) return exportIcs(t);
    if (t.matches('[data-phone-setup]')) return phoneSyncChange(t, 'api/dav/setup');
    if (t.matches('[data-phone-off]')) return phoneSyncChange(t, 'api/dav/off');
    if (t.matches('[data-rem-on]')) return changeReminders(t, { on: t.getAttribute('aria-checked') !== 'true' });
    if (t.matches('[data-rem-morning]')) return changeReminders(t, { morning: t.getAttribute('aria-checked') !== 'true' });
    if (t.matches('[data-rem-test]')) return testReminder(t);
    if (t.dataset.sgApprove) return decide(t, true);
    if (t.dataset.sgDismiss) return decide(t, false);
    if (t.matches('[data-sg-open]')) return openSuggestions();
    if (t.dataset.connect) return connect(t.dataset.connect);
    if (t.matches('[data-connect-any]')) return connect();
    if (t.dataset.fix) return WizardApp.nav?.openApp ? WizardApp.nav.openApp(`wizard-${t.dataset.fix}`) : connect(t.dataset.fix);
    if (t.matches('[data-new]')) return openForm(null, { day: sel });
    if (t.dataset.rsvp) return rsvp(t);
    if (t.dataset.dup) return duplicate(t);
    if (t.matches('[data-search]')) return openSearch();
    if (t.dataset.hit) return openHit(t);
    if (t.dataset.edit) { const e = evById(t.dataset.edit); return e && openForm(e); }
    if (t.dataset.del) return del(t);
    if (t.dataset.removeSource) return removeSource(t);
    if (t.dataset.vis) return toggleCal(t);
    if (t.dataset.switch) return toggleSwitch(t);
    if (t.dataset.ev) return openSheet(t.dataset.ev);
    if (t.dataset.day) return select(t.dataset.day, true);
    if (t.dataset.mode) return setMode(t.dataset.mode);
    if (t.dataset.dayview) { sel = t.dataset.dayview; return setMode('day'); }
    if (t.matches('[data-month]')) {
      return goToday();
    }
    if (t.matches('[data-today-btn]')) return goToday();
    if (t.matches('[data-sync]')) return syncNow(t);
    if (t.dataset.step && mode === 'week') return stepWeek(+t.dataset.step);
    if (mode === '3day' && t.matches('[data-prev], [data-next-month]')) return stepWeek(t.matches('[data-prev]') ? -3 : 3);
    if (mode === 'week' && t.matches('[data-prev], [data-next-month]')) return stepWeek(t.matches('[data-prev]') ? -1 : 1);
    if (mode === 'day' && t.matches('[data-prev], [data-next-month]')) {
      sel = addDays(sel, t.matches('[data-prev]') ? -1 : 1);
      needScroll = true; renderTime(); return ensureRange();
    }
    if (t.matches('[data-prev], [data-next-month]')) {
      const d = new Date(Date.UTC(view[0], view[1] + (t.matches('[data-prev]') ? -1 : 1), 1));
      view = [d.getUTCFullYear(), d.getUTCMonth()];
      sel = keyOf(new Date(Date.UTC(view[0], view[1], 1, 12)));
      if (sel.slice(0, 7) === todayKey().slice(0, 7)) sel = todayKey();
      renderGrid(); renderAgenda(); return ensureRange();
    }
    if (t.matches('[data-cals]')) return openCals();

  });

  // Drag the sheet's top bar down to close it.
  let gy = null;
  $('[data-sheet]').addEventListener('touchstart', (e) => { gy = e.target.closest('.sh-top') ? e.touches[0].clientY : null; }, { passive: true });
  $('[data-sheet]').addEventListener('touchend', (e) => { if (gy != null && e.changedTouches[0].clientY - gy > 60) closeSheet(); gy = null; }, { passive: true });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && sheetOpen) closeSheet(); });
  // The field you type in stays in sight (issue 147): when the keyboard opens the window shrinks under it, and with the
  // keyboard already up the next field may sit under the button row or Wizard's bar. app.css's scroll-padding says how far.
  const showField = () => requestAnimationFrame(() => {
    const f = document.activeElement;
    if (sheetOpen && f?.matches('input, textarea') && f.closest('[data-sheet]')) f.scrollIntoView({ block: 'nearest' });
  });
  window.addEventListener('resize', showField);
  $('[data-sheet]').addEventListener('focusin', () => { if (matchMedia('(pointer: coarse)').matches) showField(); }); // never under a mouse button

  // Horizontal swipe on the grid changes month.
  let sx = null, sy = null;
  $('[data-grid]').addEventListener('touchstart', (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
  $('[data-grid]').addEventListener('touchend', (e) => {
    if (sx == null) return;
    const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy; sx = null;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) $(dx < 0 ? '[data-next-month]' : '[data-prev]').click();
  }, { passive: true });

  // Tap an empty spot in Day/Week to add an event there (without a Google or Microsoft calendar: how to get one).
  $('[data-tin]').addEventListener('click', (ev) => {
    const col = ev.target.closest('.col');
    if (!col || ev.target.closest('button')) return;
    const y = ev.clientY - col.getBoundingClientRect().top;
    openForm(null, { day: col.dataset.col, mins: Math.max(0, Math.min(23 * 60, Math.floor(y / HOUR * 2) * 30)) });
  });

  // Horizontal swipe on the time grid changes week/day.
  let tx = null, ty = null;
  $('[data-time]').addEventListener('touchstart', (e) => {
    if (e.touches.length > 1) { tx = null; return; } // a second finger: a pinch (issue 43), not a swipe
    tx = e.touches[0].clientX; ty = e.touches[0].clientY;
  }, { passive: true });
  $('[data-time]').addEventListener('touchend', (e) => {
    if (tx == null) return;
    if (eatClick) { tx = null; return; } // that touch dragged an event (issue 19), not the week
    const dx = e.changedTouches[0].clientX - tx, dy = e.changedTouches[0].clientY - ty; tx = null;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      if (mode === 'week') return stepWeek(dx < 0 ? 7 : -7); // swipes still turn a whole week
      if (mode === '3day') return stepWeek(dx < 0 ? 3 : -3);
      $(dx < 0 ? '[data-next-month]' : '[data-prev]').click();
    }
  }, { passive: true });

  async function syncNow(btn) {
    btn.disabled = true; btn.textContent = 'Syncing…';
    try {
      const result = await post('api/sync', {});
      await load(false);
      if (sheetOpen) {
        openCals();
        if (result.syncing) say('A calendar sync is already running.');
        else say(result.failed ? `${result.failed} calendar failed to sync.` : 'Calendars updated.', !result.failed);
      }
    } catch (e) { btn.disabled = false; btn.textContent = 'Sync now'; say(e.message); }
  }

  // ---- Saved copy for no connection (issue 134, wizard.md home_screen.offline) ----
  // After each live read the page keeps today-14 .. today+56 (events, calendars, time zone) on this device, in the
  // wizard-calendar- WizOffline replica's caches (WizOffline.clear() wipes them): the answer replaces what it covers,
  // anything older than the window goes, and at most COPY_MAX events stay (the oldest go first). Read-only: while it
  // shows (savedAt), every control that changes something is off and says why. It is never kept as "offline": a live
  // answer always replaces it.
  const COPY_CACHE = 'wizard-calendar-events-v1', COPY_KEY = new URL('saved-events.json', location.href).href;
  const COPY_MAX = 3000, COPY_BACK = 14, COPY_AHEAD = 57, COPY_EVERY = 10 * 60e3;
  let savedAt = 0, copyAsked = 0, copyChain = Promise.resolve();
  const canKeep = (() => { try { return isSecureContext && self.origin !== 'null' && !!window.caches; } catch { return false; } })();
  const copyWindow = () => { const t = todayKey(); return [addDays(t, -COPY_BACK), addDays(t, COPY_AHEAD)]; };
  // The days an event covers, [first, last], in the calendar's zone (an all-day end is exclusive).
  const evDays = (e) => (e.allDay ? [e.start.slice(0, 10), addDays((e.end || e.start).slice(0, 10), -1)]
    : [dayKey(new Date(e.start)), dayKey(new Date(Math.max(+new Date(e.start), new Date(e.end || e.start) - 1)))]);
  const overlaps = (e, a, b) => { try { const [s, t] = evDays(e); return s < b && t >= a; } catch { return false; } };
  function savedLine() {
    const at = new Date(savedAt), day = dayKey(at), time = fmtT(at.toISOString());
    const when = day === todayKey() ? time : `${fmtC(day, { weekday: 'short', day: 'numeric', month: 'short' })}, ${time}`;
    return `Saved copy from ${when} · changes wait for the connection`;
  }
  async function readCopy() {
    if (!canKeep) return null;
    try { const r = await (await caches.open(COPY_CACHE)).match(COPY_KEY); const c = r && await r.json(); return c?.v === 1 && Array.isArray(c.events) ? c : null; } catch { return null; }
  }
  // Show the copy; a live answer on screen wins unless the connection just went (force).
  function showCopy(c, force) {
    if (!c || (doc && !doc.savedCopy && !force)) return false;
    const { v, at, from, to, ...rest } = c;
    const first = !doc;
    savedAt = at; doc = { ...rest, suggestions: [], liveRange: [from, to], savedCopy: true }; range = doc.liveRange;
    if (c.timezone && c.timezone !== TZ) { TZ = c.timezone; if (first && !startLink?.day) { sel = todayKey(); view = [+sel.slice(0, 4), +sel.slice(5, 7) - 1]; needScroll = true; } }
    if (sheetOpen) closeSheet(); // an open form can't be saved any more: it says so when opened again
    render(); return true;
  }
  // d: a live (not stale) answer for [from, to).
  function keepCopy(d, from, to) {
    if (!canKeep || !d || d.stale || d.savedCopy) return;
    copyChain = copyChain.then(async () => {
      const [a, b] = copyWindow(), old = await readCopy();
      const { events, suggestions, stale, liveRange, ...rest } = d;
      let kept = [...(old?.events || []).filter((e) => !overlaps(e, from, to)), ...(events || [])].filter((e) => overlaps(e, a, b));
      if (kept.length > COPY_MAX) kept = kept.map((e) => [evDays(e)[1], e]).sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)).slice(-COPY_MAX).map((x) => x[1]);
      const body = JSON.stringify({ ...rest, v: 1, at: Date.now(), from: a, to: b, events: kept });
      await (await caches.open(COPY_CACHE)).put(COPY_KEY, new Response(body, { headers: { 'Content-Type': 'application/json' } }));
    }).catch(() => { /* storage full or blocked: Calendar works online as before */ });
    // The view's own read may not reach the whole window (another month, or late in this one): read the rest now and
    // then, and at once after a change (a load right after a write is a fresh answer covering it already).
    const [a, b] = copyWindow();
    if ((from <= a && to >= b) || Date.now() - copyAsked < COPY_EVERY) return;
    copyAsked = Date.now();
    (async () => {
      for (const q of ['', '&wait=1']) {
        const r = await fetch(`${API}?from=${a}&to=${b}${q}`, { cache: 'no-store', credentials: 'same-origin', headers: { 'X-Wizard-Request': 'calendar' } });
        if (!r.ok) return;
        const w = await r.json();
        if (!w.stale) return keepCopy(w, a, b);
      }
    })().catch(() => {});
  }
  // The WizOffline worker (sw.js) keeps the page itself and the Wizard files it loads, so a pin opens with no connection.
  // A sandboxed window (opaque origin) has none: Calendar then opens online only, as before.
  function startOffline() {
    try {
      if (!canKeep || !window.WizOffline || !navigator.serviceWorker) return;
      const kit = window.WizOffline.create({ prefix: 'wizard-calendar-', base: './', worker: 'sw.js' });
      // The shared Wizard files loaded before the worker took control: ask for them once more through it, so the
      // very first open already keeps them.
      kit.started.then(() => {
        for (const e of performance.getEntriesByType('resource')) {
          const u = new URL(e.name);
          if (u.origin === location.origin && /^\/wizard-os-home\/(core|kit)\//.test(u.pathname)) fetch(u.href, { credentials: 'same-origin' }).catch(() => {});
        }
      }, () => {});
    } catch { /* no offline copy: Calendar opens online as before */ }
  }

  // The live window follows the view: about two weeks before the shown month to two months after.
  function wanted() {
    const k = sel || todayKey(), first = `${k.slice(0, 7)}-01`;
    return [addDays(first, -21), addDays(first, 70)];
  }
  function ensureRange() {
    if (!range || !sel) return;
    const k = mode === 'month' ? `${(view ? `${view[0]}-${pad(view[1] + 1)}` : sel.slice(0, 7))}-15` : sel;
    if (!loading && (addDays(k, -14) < range[0] || addDays(k, 21) > range[1])) { loading = load(false).catch(() => {}).finally(() => { loading = null; }); }
  }
  // Opening answers at once from the box's last read of Google, Microsoft and Connected accounts (issue 108); when that
  // read is older than a minute the answer says `stale` and a follow-up (wait=1) brings the new read in a moment later.
  // how: 'fresh' (an account connected or removed) has the box read every source again first.
  let loadSeq = 0;
  async function load(how) {
    const seq = ++loadSeq;
    try {
      const [from, to] = wanted();
      const q = how === 'fresh' ? '&fresh=1' : how === 'wait' ? '&wait=1' : '';
      // X-Wizard-Request marks the owner's own page: Calendar then reads with its grant and lists the agents' suggestions.
      const r = await fetch(`${API}?from=${from}&to=${to}${q}`, { cache: 'no-store', credentials: 'same-origin', headers: { 'X-Wizard-Request': 'calendar' } });
      if (!r.ok) throw new Error(`Load failed (${r.status})`);
      const d = await r.json();
      if (seq !== loadSeq) return; // a later load (another window, a change just saved) already answered or will
      if (d.timezone && d.timezone !== TZ) {
        TZ = d.timezone; try { localStorage.setItem('wc.tz', TZ); } catch { /* private mode */ }
        // The grid painted before this answer used this device's zone: on the first answer go to the calendar's own
        // today and now (unless a reminder's link chose the day).
        if (!doc) { if (!startLink?.day) { sel = todayKey(); view = [+sel.slice(0, 4), +sel.slice(5, 7) - 1]; } needScroll = true; }
      }
      doc = d; range = d.liveRange || null; sgGen++; savedAt = 0;
      if (!sel) sel = todayKey();
      if (!view) view = [+sel.slice(0, 4), +sel.slice(5, 7) - 1];
      render();
      if (d.stale && how !== 'wait') load('wait').catch(() => {});
      else keepCopy(d, from, to);
    } catch (err) {
      if (how === 'wait') return; // the follow-up failed: the last read stays on screen
      // No connection, or Wizard out of reach (issue 134): the saved copy, if this device has one, instead of an error.
      if (seq === loadSeq && doc?.savedCopy) { render(); throw err; } // (a link may have moved the day)
      if (seq === loadSeq && showCopy(await readCopy())) throw err;
      $('[data-status]').textContent = 'Unable to load calendar. Open Settings and Sync now to retry.'; $('[data-status]').classList.remove('wc-sr'); $('[data-status]').hidden = false;
      $('[data-foot]').textContent = 'Unable to load calendar. Open Settings and Sync now to retry.';
      throw err;
    }
  }

  // Trackpad day swipe (switch trackpad-swipe, issue 21). Sideways wheel deltas (two-finger swipe, or Shift + wheel)
  // move Day and Week one day per column width swiped; mostly vertical wheels are left alone so the hours still scroll.
  const tgEl = $('[data-time]');
  let swipeAcc = 0, swipeTimer = 0, vUntil = 0;
  function shiftDay(k) {
    if (multi()) return stepWeek(k);
    sel = addDays(sel, k); needScroll = true; renderTime(); ensureRange();
  }
  tgEl.addEventListener('wheel', (e) => {
    if (!switchOn('trackpad-swipe') || mode === 'month' || tgEl.hidden || sheetOpen) return;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? tgEl.clientWidth : 1;
    let x = e.deltaX * unit, y = e.deltaY * unit;
    if (e.shiftKey && !x) { x = y; y = 0; }
    const t = performance.now();
    if (!swipeAcc && (t < vUntil || Math.abs(x) <= Math.abs(y) * 1.2 || Math.abs(x) < 1)) { vUntil = t + 140; return; }
    e.preventDefault();
    swipeAcc += x;
    const step = Math.max(40, ($('.tg-cols')?.clientWidth || 280) / (SPAN[mode] || 3));
    while (Math.abs(swipeAcc) >= step) { const k = Math.sign(swipeAcc); swipeAcc -= k * step; shiftDay(k); }
    clearTimeout(swipeTimer);
    swipeTimer = setTimeout(() => { if (Math.abs(swipeAcc) >= step / 3) shiftDay(Math.sign(swipeAcc)); swipeAcc = 0; }, 140);
  }, { passive: false });


  // ---- Pinch to zoom the hours (issue 43; like Google Calendar). Day and Week only. Two fingers
  // pinched (at any angle) make the hours taller or shorter (0.5x to 3x of the 48 px default, never shorter than a
  // grid that fills the window); the time between the fingers stays under them. One finger still scrolls, swipes and drags
  // as before. On a computer, Ctrl + wheel and a trackpad pinch zoom the same way. The level is shared by Day and
  // Week and kept across restarts. ----
  const saveZoom = () => { try { localStorage.setItem('wc.zoom', String(Math.round(zoom * 1000) / 1000)); } catch { /* private mode */ } };
  // Zoom to z, keeping `mins` (minutes since 00:00; default: the time under y) at the screen height y.
  function zoomAt(z, y, mins) {
    const body = $('[data-tbody]'), r = body.getBoundingClientRect();
    y = Math.min(r.bottom, Math.max(r.top, y));
    if (mins == null) mins = (y - r.top + body.scrollTop - tinOffset()) / HOUR * 60;
    zoom = clampZoom(z);
    renderTime();
    if (HOUR > BASE_HOUR * zoom + 0.5) zoom = clampZoom(HOUR / BASE_HOUR); // the window's fill is the floor: no dead zone
    body.scrollTop = tinOffset() + mins / 60 * HOUR - (y - r.top);
  }
  const zoomable = () => mode !== 'month' && !tgEl.hidden && !sheetOpen;
  // The fingers' distance at any angle (as Android and iOS measure a pinch): a sideways or diagonal pinch zooms too,
  // where the vertical gap alone barely changes (18 Nov kick-back: "pinch to zoom doesn't work").
  const span = (a, b) => Math.max(30, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY));
  function pinchStart(ev) {
    if (pinch || ev.touches.length !== 2 || !zoomable()) return;
    const [a, b] = ev.touches, body = $('[data-tbody]'), r = body.getBoundingClientRect();
    const y = (a.clientY + b.clientY) / 2;
    const p = pinch = { d0: span(a, b), z0: zoom, y, raf: 0,
      mins: (y - r.top + body.scrollTop - tinOffset()) / HOUR * 60, seen: new WeakSet() };
    const apply = () => { p.raf = 0; if (pinch === p) zoomAt(p.z0 * p.d / p.d0, p.y, p.mins); };
    // Listeners on the touched elements themselves: a redraw replaces them, and a removed element's touch events no
    // longer reach the grid (the drag code does the same).
    const nodes = new Set([a.target, b.target, body]);
    const move = (te) => {
      if (pinch !== p || p.seen.has(te)) return; p.seen.add(te);
      if (te.cancelable) te.preventDefault(); // no page zoom, no scroll while pinching
      if (te.touches.length < 2) return;
      const [f, g] = te.touches;
      p.d = span(f, g);
      p.y = (f.clientY + g.clientY) / 2;
      if (!p.raf) p.raf = requestAnimationFrame(apply);
    };
    const end = (te) => {
      if (pinch !== p || te.touches.length >= 2) return;
      cancelAnimationFrame(p.raf); if (p.d) apply();
      pinch = null; saveZoom();
      for (const n of nodes) for (const [t, f] of [['touchmove', move], ['touchend', end], ['touchcancel', end]]) n.removeEventListener(t, f);
    };
    for (const n of nodes) {
      n.addEventListener('touchmove', move, { passive: false });
      n.addEventListener('touchend', end);
      n.addEventListener('touchcancel', end);
    }
  }
  $('[data-tbody]').addEventListener('touchstart', pinchStart, { passive: true });
  tgEl.addEventListener('wheel', (e) => {
    if (!e.ctrlKey || !zoomable()) return; // Chrome and Firefox send a trackpad pinch as Ctrl + wheel
    e.preventDefault();
    const dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
    zoomAt(zoom * Math.exp(-Math.max(-100, Math.min(100, dy)) / 200), e.clientY);
    saveZoom();
  }, { passive: false });
  // Safari on a Mac trackpad: gesture events (iOS also sends them, but there the touch pinch above already runs).
  let gz = null;
  tgEl.addEventListener('gesturestart', (e) => {
    if (pinch || !zoomable()) return;
    e.preventDefault();
    const body = $('[data-tbody]'), r = body.getBoundingClientRect(), y = Math.min(r.bottom, Math.max(r.top, e.clientY));
    gz = { z0: zoom, y, mins: (y - r.top + body.scrollTop - tinOffset()) / HOUR * 60 };
  });
  tgEl.addEventListener('gesturechange', (e) => { if (!gz || pinch) return; e.preventDefault(); zoomAt(gz.z0 * e.scale, gz.y, gz.mins); });
  tgEl.addEventListener('gestureend', () => { if (gz) saveZoom(); gz = null; });


  // ---- Drag to move and resize (issue 19; on for everyone). Day and Week only. A press-and-drag on an event you can
  // change moves it (15-minute steps; across day columns in Week the date changes too); its bottom edge resizes it;
  // all-day bars move between days. Touch needs a short hold first, so the grid still scrolls. Esc cancels. The drop
  // saves through the editor's own path (api/live/update, same account and calendar), then offers Undo.
  // Events you can't change (iCal, Connected accounts, invites you didn't organise) don't move: not-allowed cursor. ----
  const SNAP = 15;
  const canDrag = (e) => !savedAt && !!e?.live && (e.live.is_organizer || !e.live.invited);
  const wallOf = (iso) => ({ day: dayKey(new Date(iso)), m: hm(iso) });
  const wallAt = (day, m) => { const d = Math.floor(m / 1440); return { day: addDays(day, d), m: m - d * 1440 }; };
  const wallStr = (w) => `${w.day}T${hhmm(w.m)}`;
  const dayDiff = (a, b) => Math.round((civil(b) - civil(a)) / 864e5);
  const wallMins = (a, b) => dayDiff(a.day, b.day) * 1440 + b.m - a.m; // minutes from wall time a to b
  let drag = null, eatClick = false;
  const HAS_TOUCH = 'ontouchstart' in window, HOLD_MS = 300;
  let holdHinted = false;
  const tbodyEl = $('[data-tbody]');
  function dragCols() { return [...document.querySelectorAll('[data-tin] .col')]; }
  function colIndexAt(x) {
    const cols = dragCols(); let i = cols.findIndex((c) => { const r = c.getBoundingClientRect(); return x >= r.left && x < r.right; });
    if (i < 0) i = x < (cols[0]?.getBoundingClientRect().left ?? 0) ? 0 : cols.length - 1;
    return i;
  }
  function laneIndexAt(x) {
    const box = $('[data-lanes]').getBoundingClientRect(), n = SPAN[mode] || 1;
    return Math.max(0, Math.min(n - 1, Math.floor((x - box.left) / (box.width / n))));
  }
  function dragDown(ev) {
    if (mode === 'month' || sheetOpen || drag || ev.button !== 0) return;
    if (ev.pointerType === 'touch' && HAS_TOUCH) return; // fingers use the touch path below
    const el = ev.target.closest('.blk, .ad'); if (!el || el.classList.contains('ghost')) return;
    const e = evById(el.dataset.ev); if (!e) return;
    drag = { el, e, id: ev.pointerId, x0: ev.clientX, y0: ev.clientY, x: ev.clientX, y: ev.clientY, scroll0: tbodyEl.scrollTop,
      allDay: el.classList.contains('ad'), kind: ev.target.closest('.rsz') ? 'resize' : 'move', ok: canDrag(e), on: false,
      touch: ev.pointerType === 'touch' };
    if (!drag.allDay) drag.col0 = dragCols().indexOf(el.closest('.col'));
    else drag.lane0 = laneIndexAt(ev.clientX);
    if (drag.touch) drag.timer = setTimeout(() => { if (drag && !drag.on) begin(); }, 380);
  }
  function begin() {
    const d = drag; d.on = true; dragBusy = true;
    if (!d.touch) { try { d.el.setPointerCapture(d.id); } catch { /* the pointer is already gone */ } }
    if (!d.ok) {
      document.documentElement.classList.add('wc-nodrop');
      if (d.touch) toast('This event can’t be moved here: it isn’t yours to change.'); // no cursor on a phone
      return;
    }
    if (d.touch) { try { navigator.vibrate?.(10); } catch { /* no haptics */ } }
    document.documentElement.classList.add('wc-dragging');
    d.el.classList.add('dragging');
    if (!d.allDay) {
      d.ghost = document.createElement('div');
      d.ghost.className = 'blk ghost';
      d.ghost.style.setProperty('--c', d.e.color);
      d.ghost.setAttribute('aria-hidden', 'true');
    }
    preview();
  }
  // Where the event would go now: {start, end} as wall times (timed) or dates (all-day).
  function dragTarget() {
    const d = drag, e = d.e;
    if (d.allDay) {
      const n = laneIndexAt(d.x) - d.lane0;
      return { allDay: true, start: addDays(e.start.slice(0, 10), n), end: addDays(e.end.slice(0, 10), n), n };
    }
    const dm = (d.y - d.y0 + tbodyEl.scrollTop - d.scroll0) / HOUR * 60;
    const s = wallOf(e.start), en = wallOf(e.end), dur = wallMins(s, en);
    if (d.kind === 'resize') {
      const raw = wallAt(en.day, Math.round((en.m + dm) / SNAP) * SNAP);
      return { s, e: wallMins(s, raw) < SNAP ? wallAt(s.day, s.m + SNAP) : raw };
    }
    const dd = multi() ? colIndexAt(d.x) - d.col0 : 0;
    const t = wallAt(s.day, s.m + dd * 1440 + dm);
    const ns = wallAt(t.day, Math.round(t.m / SNAP) * SNAP);
    return { s: ns, e: wallAt(ns.day, ns.m + dur) };
  }
  function preview() {
    const d = drag; if (!d?.on || !d.ok) return;
    const t = d.target = dragTarget();
    if (d.allDay) {
      const days = SPAN[mode] || 1, ws = multi() ? spanStart() : sel, last = addDays(ws, days - 1);
      const a = t.start < ws ? ws : t.start, b0 = addDays(t.end, -1), b = b0 > last ? last : b0;
      if (a <= last && b >= ws) d.el.style.gridColumn = `${dayDiff(ws, a) + 1} / ${dayDiff(ws, b) + 2}`;
      d.el.dataset.when = fmtC(t.start, { weekday: 'short', day: 'numeric', month: 'short' });
      return;
    }
    // The ghost sits in the column of the new start (moving) or the new end (resizing), clipped to that day.
    const key = d.kind === 'move' ? t.s.day : (t.e.m === 0 ? addDays(t.e.day, -1) : t.e.day);
    const col = document.querySelector(`[data-tin] .col[data-col="${key}"]`) || d.el.closest('.col');
    const top = col.dataset.col === t.s.day ? t.s.m : col.dataset.col > t.s.day ? 0 : 1440;
    const bot = col.dataset.col === t.e.day ? t.e.m : col.dataset.col < t.e.day ? 1440 : 0;
    d.ghost.style.top = `${top / 60 * HOUR}px`;
    const gh = Math.max(MIN_BLK, (bot - top) / 60 * HOUR);
    d.ghost.style.height = `${gh - 1}px`;
    d.ghost.classList.toggle('tight', gh < 30); // short: title and new time on one line, so the time always shows
    d.ghost.innerHTML = `<b>${esc(d.e.title)}</b><span>${hhmm(t.s.m)}–${hhmm(t.e.m)}</span>`;
    if (d.ghost.parentNode !== col) col.append(d.ghost);
    edgeScroll();
  }
  // The hours scroll (issue 42), so holding a dragged event near the top or bottom edge of the grid scrolls it, faster
  // the closer to (or past) the edge, until the event reaches the hour you want.
  function edgeScroll() {
    const d = drag; if (!d?.on || !d.ok || d.allDay || d.edgeRaf) return;
    d.edgeRaf = requestAnimationFrame(() => {
      d.edgeRaf = 0;
      if (drag !== d) return;
      const r = tbodyEl.getBoundingClientRect(), zone = 40;
      // Only towards where the finger or mouse is heading, so grabbing an event that already sits near an edge doesn't scroll.
      const v = d.y < r.top + zone && d.y < d.y0 - 4 ? -(r.top + zone - d.y) : d.y > r.bottom - zone && d.y > d.y0 + 4 ? d.y - (r.bottom - zone) : 0;
      if (!v) return;
      const before = tbodyEl.scrollTop;
      tbodyEl.scrollTop += Math.sign(v) * Math.min(16, Math.ceil(Math.abs(v) / 4));
      if (tbodyEl.scrollTop !== before) preview();
    });
  }
  function dragMove(ev) {
    const d = drag; if (!d || ev.pointerId !== d.id) return;
    d.x = ev.clientX; d.y = ev.clientY;
    if (!d.on) {
      if (Math.hypot(d.x - d.x0, d.y - d.y0) < (d.touch ? 8 : 4)) return;
      if (d.touch) { clearTimeout(d.timer); drag = null; return; } // moved before the hold: the grid scrolls instead
      begin();
    }
    ev.preventDefault();
    preview();
  }
  function endDrag(redraw) {
    const d = drag; if (!d) return null;
    clearTimeout(d.timer); cancelAnimationFrame(d.edgeRaf || 0); drag = null; dragBusy = false;
    d.unlisten?.();
    document.documentElement.classList.remove('wc-dragging', 'wc-nodrop');
    if (d.on) { eatClick = true; setTimeout(() => { eatClick = false; }, 60); }
    if ((redraw && d.on) || renderLater) { renderLater = false; renderTime(); }
    return d;
  }
  function dragUp(ev) {
    const d = drag; if (!d || ev.pointerId !== d.id) return;
    drop(d);
  }
  function drop(d) {
    if (!d.on || !d.ok) return void endDrag(true);
    preview();
    const t = d.target; endDrag(false);
    const same = t.allDay ? t.n === 0 : wallMins(wallOf(d.e.start), t.s) === 0 && wallMins(wallOf(d.e.end), t.e) === 0;
    if (same) return renderTime();
    if (d.ghost) d.ghost.classList.add('saving');
    // An end kept in its own zone (issue 111, a flight) would read the new wall time in that zone: say it is the box's.
    const endZ = !d.e.allDay && d.e.live?.end_time_zone && d.e.live.end_time_zone !== TZ && calFeatures(d.e.cal).includes('end_time_zone') ? { end_time_zone: TZ } : {};
    const next = t.allDay ? { start: t.start, end: t.end } : { start: wallStr(t.s), end: wallStr(t.e), time_zone: TZ, ...endZ };
    const prev = d.e.allDay ? { start: d.e.start.slice(0, 10), end: d.e.end.slice(0, 10) }
      : { start: wallStr(wallOf(d.e.start)), end: wallStr(wallOf(d.e.end)), time_zone: TZ, ...endZ };
    // Every repeat moves by the same minutes (issue 33): only a timed event that stays on its own day, because the
    // repeat rule (e.g. every Monday) is not rewritten.
    // A source with series_move_day (issue 111 part 4) also moves a series to another day, all-day ones too.
    const dayMove = d.e.live.local || calFeatures(d.e.cal).includes('series_move_day');
    const shift = t.allDay ? (dayMove ? { start: t.n * 1440, end: t.n * 1440, sameDay: true } : null)
      : { start: wallMins(wallOf(d.e.start), t.s), end: wallMins(wallOf(d.e.end), t.e), sameDay: dayMove || t.s.day === wallOf(d.e.start).day };
    dropSave(d.e, next, prev, d.kind === 'resize' ? 'resized' : 'moved', shift);
  }
  // Repeating events: ask before changing. "This event" changes one occurrence by its own id. "All events" (issue 33)
  // moves the whole series by the same minutes through the source app (contract 1.5 `scope: series`): offered when the
  // source names the series (`series_id`) and the drop keeps the event on its own day; otherwise it says where to do it.
  // Resolves 'one', 'all' or null (Cancel, Esc, Back).
  // A source with `following` (issue 111 part 3, contract 1.12) also offers "This and following": this repeat and every
  // later one, the earlier ones left as they were. opt.noOne hides This event (a new repeat rule can't go on one
  // repeat); opt.allWhy says why All events can't do this change.
  function askRepeat(e, shift, title = 'Change a repeating event', ask = 'Change only this event, or every repeat?', opt = {}) {
    // This Wizard's own calendar (issue 58) moves, changes and deletes every repeat itself, also to another day.
    const why = opt.allWhy || (e.live.local ? '' : !shift ? 'To move every repeat of an all-day event, use Google Calendar or Outlook.'
      : !e.live.series_id ? 'Moving every repeat needs a newer Google or Microsoft app on this Wizard; until then, do that in Google Calendar or Outlook.'
        : !shift.sameDay ? 'All events can move to another time on the same day. To move every repeat to another day, use Google Calendar or Outlook.' : '');
    const following = !e.live.local && !!e.live.series_id && calFeatures(e.cal).includes('following');
    if (following) ask = ask.replace(', or every repeat?', ', this and the ones after it, or every repeat?');
    return new Promise((done) => {
      $('[data-sheet]').innerHTML = `${SHEET_TOP}<h2>${esc(title)}</h2><p class="note" data-repeat-ask>${esc(ask)}${why ? ` ${esc(why)}` : shift?.start != null ? ' Every repeat moves by the same amount.' : ''}</p>
        <div class="live-acts"><button class="btn" data-repeat="cancel">Cancel</button><button class="btn" data-repeat="all"${why ? ` disabled title="${esc(why)}"` : ''}>All events</button>${following ? '<button class="btn" data-repeat="following">This and following</button>' : ''}${opt.noOne ? '' : '<button class="btn primary" data-repeat="one">This event</button>'}</div>`;
      showSheet();
      if (!sheetOpen) { sheetOpen = true; sheetBack = WizardApp.back.push(() => { closeSheet(); return true; }); }
      repeatAsk = done;
      for (const b of document.querySelectorAll('[data-repeat]')) b.addEventListener('click', (ev) => { ev.stopPropagation(); repeatAsk = null; closeSheet(); done(b.dataset.repeat === 'cancel' ? null : b.dataset.repeat); });
    });
  }
  async function dropSave(e, next, prev, verb, shift) {
    const which = e.live.recurring ? await askRepeat(e, shift) : 'one';
    if (!which) return renderTime();
    const series = (k) => ({ account: e.live.account, calendar_id: e.live.calendar_id, id: e.live.series_id, scope: 'series',
      shift_start_minutes: k * shift.start, shift_end_minutes: k * shift.end });
    const [doIt, undoIt] = which === 'all' ? [series(1), series(-1)] : [{ ...target(e), ...next }, { ...target(e), ...prev }];
    try {
      if (which === 'following') {
        // This repeat and every later one move (the source splits the series here); no Undo: that would join two series.
        await livePost('api/live/update', { ...target(e), ...next, scope: 'following' });
        await load(false).catch(() => {});
        return toast(`This and following ${verb}`);
      }
      await livePost('api/live/update', doIt);
      await load(false).catch(() => {});
      undoToast(which === 'all' ? `Every repeat ${verb}` : `Event ${verb}`, async () => {
        try { await livePost('api/live/update', undoIt); toast('Change undone'); }
        catch (err) { toast(err.message); }
        await load(false).catch(() => {});
      });
    } catch (err) { renderTime(); toast(err.message); }
  }
  // A short toast with Undo (the shell's toast has no buttons), kept in the page for 6 s.
  let undoTimer = 0;
  function undoToast(text, undo) {
    let box = $('[data-undo]');
    if (!box) { box = document.createElement('div'); box.className = 'wc-undo'; box.dataset.undo = ''; box.setAttribute('role', 'status'); $('.app').append(box); }
    box.innerHTML = `<span>${esc(text)}</span><button class="lnk" type="button" data-undo-btn>Undo</button>`;
    box.hidden = false; clearTimeout(undoTimer);
    const hide = () => { box.hidden = true; clearTimeout(undoTimer); };
    undoTimer = setTimeout(hide, 6000);
    box.querySelector('[data-undo-btn]').addEventListener('click', (ev) => { ev.stopPropagation(); hide(); undo(); }, { once: true });
  }
  // Touch (phones and tablets): touch events, not pointer events, because a browser that starts scrolling cancels the
  // pointer and the drag with it. Hold an event still for a moment (a short buzz where the phone can), then drag; a
  // quick swipe still scrolls the hours or turns the week. Pressing the lower edge of an event (a finger-sized band,
  // not the thin mouse handle) resizes it. The listeners sit on the touched element itself, so the drag keeps going
  // whatever happens around it.
  function touchDown(ev) {
    if (drag?.touch && ev.touches.length > 1) return void endDrag(true); // a second finger: pinch or scroll, not a drag
    if (mode === 'month' || sheetOpen || drag || ev.touches.length !== 1) return;
    const el = ev.target.closest('.blk, .ad'); if (!el || el.classList.contains('ghost')) return;
    const e = evById(el.dataset.ev); if (!e) return;
    const f = ev.touches[0], r = el.getBoundingClientRect(), allDay = el.classList.contains('ad');
    const band = r.height >= 20 ? Math.min(24, r.height * .4) : 0; // the lower part; a very short event only moves
    const resize = !allDay && !!el.querySelector('.rsz') && r.bottom - f.clientY <= band;
    drag = { el, e, id: 'touch', x0: f.clientX, y0: f.clientY, x: f.clientX, y: f.clientY, scroll0: tbodyEl.scrollTop,
      allDay, kind: resize ? 'resize' : 'move', ok: canDrag(e), on: false, touch: true };
    if (!allDay) drag.col0 = dragCols().indexOf(el.closest('.col'));
    else drag.lane0 = laneIndexAt(f.clientX);
    const d = drag, node = ev.target;
    const move = (te) => {
      if (drag !== d) return;
      const t = [...te.touches][0]; if (!t) return;
      d.x = t.clientX; d.y = t.clientY;
      if (!d.on) {
        if (Math.hypot(d.x - d.x0, d.y - d.y0) > 10) { // moved before the hold: scroll or swipe instead
          endDrag(false);
          // Once per visit, say how a finger moves an event (a quick drag on a phone swipes the week instead).
          // Shown after the finger lifts: the status line appearing mid-gesture would redraw the grid under it.
          if (d.ok && !holdHinted) { holdHinted = true; node.addEventListener('touchend', () => setTimeout(() => toast('To move an event, hold it for a moment, then drag.'), 0), { once: true }); }
        }
        return;
      }
      if (!te.cancelable) return void endDrag(true); // the browser is already scrolling
      te.preventDefault();
      preview();
    };
    const end = (te) => {
      if (drag !== d) return;
      if (d.on) te.preventDefault(); // no click (opening the event) after a drag
      if (te.type === 'touchcancel') return void endDrag(true);
      drop(d);
    };
    node.addEventListener('touchmove', move, { passive: false });
    node.addEventListener('touchend', end, { passive: false });
    node.addEventListener('touchcancel', end, { passive: false });
    d.unlisten = () => { for (const [t, f2] of [['touchmove', move], ['touchend', end], ['touchcancel', end]]) node.removeEventListener(t, f2); };
    d.timer = setTimeout(() => { if (drag === d && !d.on) begin(); }, HOLD_MS);
  }
  // Drag across empty time (issue 111, on for everyone): a mouse drag, or a finger held then dragged, over empty
  // time in Day / 3 Day / Week marks a span and opens New event set to it. A plain tap still adds an event at that spot.
  let pick = null;
  const pickAt = (col, y) => Math.max(0, Math.min(1440, (y - col.getBoundingClientRect().top) / HOUR * 60));
  function pickStart(target, y, touch) {
    if (mode === 'month' || sheetOpen || drag || pick) return null;
    const col = target.closest?.('.col'); if (!col || target.closest('.blk, button')) return null;
    return (pick = { col, y0: y, y, touch, on: false });
  }
  function pickSpan(p) {
    const a = pickAt(p.col, Math.min(p.y0, p.y)), b = pickAt(p.col, Math.max(p.y0, p.y));
    const s = Math.min(1425, Math.floor(a / 15) * 15);
    return [s, Math.min(1439, Math.max(s + 15, Math.ceil(b / 15) * 15))];
  }
  function pickShow(p) {
    if (!p.on) {
      p.on = true; dragBusy = true;
      p.ghost = document.createElement('div'); p.ghost.className = 'blk ghost wc-pick'; p.ghost.setAttribute('aria-hidden', 'true');
      p.ghost.style.setProperty('--c', 'var(--accent)'); p.col.append(p.ghost);
      if (p.touch) { try { navigator.vibrate?.(10); } catch { /* no haptics */ } }
    }
    const [s, e] = pickSpan(p);
    p.ghost.style.top = `${s / 60 * HOUR}px`; p.ghost.style.height = `${Math.max(MIN_BLK, (e - s) / 60 * HOUR) - 1}px`;
    p.ghost.innerHTML = `<b>New event</b><span>${hhmm(s)}–${hhmm(e)}</span>`;
  }
  function pickEnd(open) {
    const p = pick; if (!p) return; pick = null; clearTimeout(p.timer); p.unlisten?.();
    if (!p.on) return;
    p.ghost.remove(); dragBusy = false;
    eatClick = true; setTimeout(() => { eatClick = false; }, 60);
    if (renderLater) { renderLater = false; renderTime(); }
    if (open) { const [s, e] = pickSpan(p); openForm(null, { day: p.col.dataset.col, mins: s, endMins: e }); }
  }
  $('[data-tin]').addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || (ev.pointerType === 'touch' && HAS_TOUCH)) return;
    if (pickStart(ev.target, ev.clientY, false)) pick.id = ev.pointerId;
  });
  document.addEventListener('pointermove', (ev) => {
    if (!pick || pick.touch || ev.pointerId !== pick.id) return;
    pick.y = ev.clientY;
    if (pick.on || Math.abs(pick.y - pick.y0) > 6) { ev.preventDefault(); pickShow(pick); }
  });
  document.addEventListener('pointerup', (ev) => { if (pick && !pick.touch && ev.pointerId === pick.id) pickEnd(true); });
  document.addEventListener('pointercancel', (ev) => { if (pick && !pick.touch && ev.pointerId === pick.id) pickEnd(false); });
  $('[data-tin]').addEventListener('touchstart', (ev) => {
    if (ev.touches.length !== 1) return void pickEnd(false);
    const f = ev.touches[0], p = pickStart(ev.target, f.clientY, true); if (!p) return;
    const node = ev.target, x0 = f.clientX;
    const move = (te) => {
      const t = te.touches[0]; if (pick !== p || !t) return;
      if (!p.on) { if (Math.hypot(t.clientX - x0, t.clientY - p.y0) > 10) pickEnd(false); return; } // scrolling, not marking
      if (te.cancelable) te.preventDefault();
      p.y = t.clientY; pickShow(p);
    };
    const end = (te) => { if (pick !== p) return; if (p.on) te.preventDefault(); pickEnd(te.type === 'touchend'); };
    node.addEventListener('touchmove', move, { passive: false });
    node.addEventListener('touchend', end, { passive: false });
    node.addEventListener('touchcancel', end, { passive: false });
    p.unlisten = () => { for (const [t, fn] of [['touchmove', move], ['touchend', end], ['touchcancel', end]]) node.removeEventListener(t, fn); };
    p.timer = setTimeout(() => { if (pick === p && !p.on) pickShow(p); }, HOLD_MS);
  }, { passive: true });
  document.addEventListener('touchmove', (ev) => { if (pick?.on) ev.preventDefault(); }, { passive: false });

  for (const el of [$('[data-tin]'), $('[data-lanes]')]) {
    el.addEventListener('pointerdown', dragDown);
    el.addEventListener('touchstart', touchDown, { passive: true });
  }
  document.addEventListener('pointermove', dragMove, { passive: false });
  document.addEventListener('pointerup', dragUp);
  document.addEventListener('pointercancel', (ev) => { if (drag && ev.pointerId === drag.id) endDrag(true); });
  // Once a touch drag has started, the finger moves the event, not the page.
  document.addEventListener('touchmove', (ev) => { if (drag?.on) ev.preventDefault(); }, { passive: false });
  document.addEventListener('contextmenu', (ev) => { if (drag) ev.preventDefault(); });
  document.addEventListener('click', (ev) => { if (eatClick) { eatClick = false; ev.stopPropagation(); ev.preventDefault(); } }, true);
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && drag) { ev.stopPropagation(); endDrag(true); } }, true);

  // A reminder's tap (wizard-os#1198) opens Calendar at #event=<id>&day=<date>: that day, with the event open.
  function readLink() {
    const h = new URLSearchParams(location.hash.slice(1));
    // The day is rebuilt from its numbers, so nothing from the address reaches the page as text.
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(h.get('day') || ''), ev = h.get('event');
    const day = m && Number(m[2]) >= 1 && Number(m[2]) <= 12 && Number(m[3]) >= 1 && Number(m[3]) <= 31
      ? `${Number(m[1])}-${pad(Number(m[2]))}-${pad(Number(m[3]))}` : null;
    if (!day && !ev) return null;
    try { history.replaceState(null, '', location.pathname + location.search); } catch { /* keep the hash */ }
    return { day, ev };
  }
  let linkSeq = 0;
  async function openLink(link) {
    if (!link) return;
    const seq = ++linkSeq;
    if (!doc) await firstLoad.catch(() => {});  // tapped while Calendar was still opening: its first answer picks a day
    if (seq !== linkSeq) return;  // a newer link was tapped meanwhile
    if (link.day) { sel = link.day; view = [+sel.slice(0, 4), +sel.slice(5, 7) - 1]; needScroll = true; }
    await load(false).catch(() => {});
    if (link.ev) await openLinkedEvent(link, seq);
  }
  // From a link (a reminder, or the agent's tools, wizard-os#2017). The calendar on screen comes from a read up to a
  // minute old, which may not have an event the agent just added. So that one event is looked up in its own source, and
  // what is on screen stays. "Gone" is only said when that source answered. No other event stays open in its place.
  async function openLinkedEvent({ ev: id, day }, seq) {
    const there = () => (doc?.events || []).some((e) => e.id === id);
    let found = null;
    for (let i = 0; i < 3 && !there() && !(doc && found?.event) && !found?.gone; i++) {
      if (i) await new Promise((f) => setTimeout(f, 500));
      if (!doc) await load(false).catch(() => {}); // Calendar's first read was cut off as its window opened
      if (seq !== linkSeq) return;
      if (there()) break;
      found = await fetch(`${API.replace(/events$/, 'event')}?id=${encodeURIComponent(id)}${day ? `&day=${day}` : ''}`, { cache: 'no-store', credentials: 'same-origin', headers: { 'X-Wizard-Request': 'calendar' } })
        .then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (seq !== linkSeq) return; // a newer link was tapped meanwhile
    }
    if (found?.event && doc && !there()) {
      doc.events.push(found.event);
      if (found.calendar && !doc.calendars.some((c) => c.id === found.calendar.id)) doc.calendars.push(found.calendar);
      render();
      load('wait').catch(() => {}); // the whole calendar catches up behind the open event
    }
    if (there()) return openSheet(id);
    const why = found?.gone ? 'That event is not in Calendar any more.' : 'Calendar could not look that event up right now. Tap the link again in a moment.';
    if (!sheetOpen) return toast(why);
    $('[data-sheet]').innerHTML = `${SHEET_TOP}<h2>Event not found</h2><p class="note" data-link-gone role="status"></p>`; // in the open sheet: closing it would step back
    $('[data-link-gone]').textContent = why;
  }
  const startLink = readLink();
  window.addEventListener('hashchange', () => { openLink(readLink()); });

  sel = startLink?.day || todayKey(); view = [+sel.slice(0, 4), +sel.slice(5, 7) - 1];
  applyMode();
  sendTabs();
  renderTodayBtn();
  // Issue 108: the grid for the saved view paints now; the events fill in when the box answers.
  renderView(); $('[data-status]').classList.add('wc-sr');
  loadSwitches();
  // Issue 134: every open reads live first. With no connection the saved copy shows at once; with one that doesn't
  // answer in 3 s it shows until the answer comes, which then replaces it.
  if (navigator.onLine === false) readCopy().then((c) => { if (!doc) showCopy(c); });
  setTimeout(() => { if (!doc) readCopy().then((c) => { if (!doc) showCopy(c); }); }, 3000);
  const firstLoad = load(false);
  firstLoad.catch(() => {}).then(() => { if (startLink?.ev) return openLinkedEvent(startLink, 0); });
  startOffline();
  // Back online (airplane mode off): the live view returns without a reopen; Wizard out of reach: tried every 30 s.
  window.addEventListener('online', () => { load(false).catch(() => {}); });
  window.addEventListener('offline', () => { readCopy().then((c) => showCopy(c, true)); });
  setInterval(() => { if (savedAt && !document.hidden && navigator.onLine !== false) load(false).catch(() => {}); }, 30e3);
  setInterval(() => { renderTodayBtn(); if (doc && mode !== 'month') renderTime(); }, 60e3);
  // Window resized (phone rotated, window tiled/maximised): refit the hour height.
  new ResizeObserver(() => { if (doc && mode !== 'month' && fitHour() !== HOUR) renderTime(); }).observe($('[data-tbody]'));
  // The bar's room changes with the window and the presentation (full screen): keep the title whole (issue 86)
  // and the view switcher where it fits (issue 143).
  new ResizeObserver(() => { placeTabs(); fitTitle(); }).observe($('.bar'));
  WizardApp.theme.onChange(() => { if (doc) render(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { loadSwitches(); load(false).catch(() => {}); } });
  window.addEventListener('focus', () => { loadSwitches(); });
  window.addEventListener('focus', () => { refreshSugg(); });
  setInterval(refreshSugg, 30e3);
})();
