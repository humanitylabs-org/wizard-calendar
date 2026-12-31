"""Reminders before events (humanitylabs-org/wizard-os#1198, on for everyone).

The loop on the box looks at the next couple of days every 30 seconds and posts a notification
to the Notifications app (its `notify` tool, `app: wizard-calendar`) a few minutes before each event starts, so it
follows the owner's per-app choice there (Chats / Badge / Off) and reaches the Wizard phone app.

- Which minutes: the event's own reminders when its source says (Google / Microsoft: contract 1.7 `reminders`; this
  Wizard's calendar and iCal links: VALARM), else the owner's default (10 minutes; None = only events with their own).
  An event whose own reminders are off (`[]`) gets none.
- Never for all-day events or events the owner declined. All-day events can get one optional morning line instead.
- No duplicates: what was sent is kept per event + start + minutes (DATA/reminders-sent.json), so an edit that keeps
  the time sends nothing again, a restart sends nothing again, and a reminder that was missed by more than GRACE_S
  (the box was off) is skipped rather than sent late. An event moved by a few minutes right after its reminder does not
  get a second one either.
- The tap opens the event: the link is Calendar's own https address (learnt from the owner's page, which the box can't
  see otherwise) + `#event=<id>&day=<date>`. Until the page was opened once with the switch on, the item has no link.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import quote, urlsplit
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

APP = 'wizard-calendar'
NOTIFY_URL = os.environ.get('CALENDAR_NOTIFICATIONS_URL', 'http://notifications:8080/mcp')
TICK_S = max(5, int(os.environ.get('CALENDAR_REMINDER_TICK', '30')))
GRACE_S = 5 * 60            # a reminder more than this late (box off, Calendar restarting) is skipped
MORNING_GRACE_S = 60 * 60
MORNING_AT = dt.time(8, 0)
CHOICES = [None, 0, 5, 10, 15, 30, 60]   # the default; None = only events that have their own reminder
DEFAULTS = {'on': True, 'minutes': 10, 'morning': False}
KEEP_S = 3 * 86400


def _parse(value):
    try:
        when = dt.datetime.fromisoformat(str(value).replace('Z', '+00:00'))
    except ValueError:
        return None
    return when if when.tzinfo else None


def _clip(text, limit):
    text = ' '.join(str(text or '').split())
    return text if len(text) <= limit else text[:limit - 1].rstrip() + '\u2026'


def _in(minutes):
    if minutes <= 0:
        return 'Starting now'
    if minutes < 60:
        return f'In {minutes} min'
    h, m = divmod(minutes, 60)
    return f'In {h} h' + (f' {m} min' if m else '')


def clean_base(value):
    """Calendar's own https address (e.g. https://box.ts.net/wizard-calendar/), or None."""
    if not isinstance(value, str) or len(value) > 500 or any(c.isspace() or ord(c) < 32 for c in value):
        return None
    try:
        u = urlsplit(value)
        port = u.port
    except ValueError:
        return None
    if u.scheme != 'https' or not u.hostname or u.username or u.password or u.query or u.fragment:
        return None
    path = u.path or '/'
    if not path.endswith('/'):
        path += '/'
    return 'https://' + u.hostname + (f':{port}' if port else '') + path


def post(args, url=NOTIFY_URL, timeout=10):
    """One MCP tools/call to the Notifications app's `notify`. True when it took the item."""
    body = json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
                       'params': {'name': 'notify', 'arguments': args}}).encode()
    req = Request(url, data=body, method='POST', headers={'Content-Type': 'application/json',
                                                          'Accept': 'application/json, text/event-stream'})
    with urlopen(req, timeout=timeout) as r:  # noqa: S310 - fixed box-internal URL
        text = r.read(65536).decode('utf-8', 'replace')
    return '"result"' in text and '"isError":true' not in text.replace(' ', '')


class Reminders:
    def __init__(self, data_dir, events, timezone, send=None, clock=time.time, log=None):
        self.dir = Path(data_dir)
        self.events, self.zone = events, timezone
        self.send = send or post
        self.clock = clock
        self.log = log or (lambda message: None)
        self.lock = threading.RLock()
        self.last_error = ''
        self.last_sent = None

    @property
    def tz(self):
        """The zone now: a name, or a function that gives it (the owner can change his any time, wizard-os#1948)."""
        return self.zone() if callable(self.zone) else self.zone

    # ---------- the owner's settings (DATA/reminders.json) ----------
    def _read(self, name, fallback):
        try:
            with open(self.dir / name) as f:
                value = json.load(f)
            return value if isinstance(value, dict) else fallback
        except (OSError, ValueError):
            return fallback

    def _write(self, name, value):
        self.dir.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self.dir, prefix='.' + name)
        with os.fdopen(fd, 'w') as f:
            json.dump(value, f)
        os.replace(tmp, self.dir / name)

    def settings(self):
        raw = self._read('reminders.json', {})
        out = dict(DEFAULTS)
        if isinstance(raw.get('on'), bool):
            out['on'] = raw['on']
        if raw.get('minutes', 10) in CHOICES and not isinstance(raw.get('minutes'), bool):
            out['minutes'] = raw.get('minutes', 10)
        if isinstance(raw.get('morning'), bool):
            out['morning'] = raw['morning']
        out['base'] = clean_base(raw.get('base'))
        return out

    def public(self):
        s = self.settings()
        return {'on': s['on'], 'minutes': s['minutes'], 'morning': s['morning'],
                'choices': CHOICES, 'linked': bool(s['base']), 'lastError': self.last_error, 'lastSent': self.last_sent}

    def update(self, body):
        if not isinstance(body, dict):
            raise ValueError('Send on, minutes or morning.')
        with self.lock:
            raw = self._read('reminders.json', {})
            if 'on' in body:
                if not isinstance(body['on'], bool):
                    raise ValueError('on is true or false.')
                raw['on'] = body['on']
            if 'minutes' in body:
                if body['minutes'] not in CHOICES or isinstance(body['minutes'], bool):
                    raise ValueError('minutes is one of ' + ', '.join(str(c) for c in CHOICES) + '.')
                raw['minutes'] = body['minutes']
            if 'morning' in body:
                if not isinstance(body['morning'], bool):
                    raise ValueError('morning is true or false.')
                raw['morning'] = body['morning']
            self._write('reminders.json', raw)
        return self.public()

    def set_base(self, url):
        base = clean_base(url)
        if not base:
            return False
        with self.lock:
            raw = self._read('reminders.json', {})
            if raw.get('base') != base:
                raw['base'] = base
                self._write('reminders.json', raw)
        return True

    # ---------- what is due ----------
    def _link(self, base, event_id=None, day=None):
        if not base:
            return ''
        parts = ([f'event={quote(event_id, safe="")}'] if event_id else []) + ([f'day={day}'] if day else [])
        return base + '#' + '&'.join(parts)

    def note(self, e, minutes_left, base):
        zone = ZoneInfo(self.tz)
        start, end = _parse(e.get('start')), _parse(e.get('end'))
        when = start.astimezone(zone).strftime('%H:%M') + (f"\u2013{end.astimezone(zone).strftime('%H:%M')}" if end else '')
        lines = [f'{_in(minutes_left)} \u00b7 {when}']
        if e.get('location'):
            lines.append('Where: ' + _clip(e['location'], 300))
        meet = e.get('meet') if isinstance(e.get('meet'), str) and e['meet'].startswith('https://') else ''
        if meet:
            lines.append('Join: ' + meet[:500])
        args = {'title': _clip(e.get('title') or 'Event', 120), 'message': '\n'.join(lines), 'priority': 'default',
                'tags': 'calendar', 'app': APP}
        link = self._link(base, e.get('id'), start.astimezone(zone).date().isoformat())
        if link:
            args['link'] = link
        return args

    def due(self, events, now, settings, sent):
        """[(key, notify arguments)] for every reminder due now that was not sent yet."""
        out = []
        for e in events:
            if not isinstance(e, dict) or e.get('allDay') or not isinstance(e.get('id'), str):
                continue
            if ((e.get('live') or {}).get('my_response') or '') == 'declined':
                continue
            start = _parse(e.get('start'))
            if start is None:
                continue
            own = e.get('reminders')
            minutes = own if isinstance(own, list) else ([] if settings['minutes'] is None else [settings['minutes']])
            for m in sorted({x for x in minutes if type(x) is int and 0 <= x <= 40320}):
                fire = start.timestamp() - m * 60
                if not (fire <= now < fire + GRACE_S and now < start.timestamp() + 60):
                    continue
                key = hashlib.sha256(f"{e['id']}|{start.timestamp():.0f}|{m}".encode()).hexdigest()[:32]
                if key in sent:
                    continue
                # Moved a little right after its reminder (an edit): one reminder is enough.
                again = 'ev:' + hashlib.sha256(f"{e['id']}|{m}".encode()).hexdigest()[:32]
                if now - sent.get(again, 0) < max(m, 15) * 60:
                    sent[key] = now
                    continue
                out.append((key, again, self.note(e, int(round((start.timestamp() - now) / 60)), settings['base'])))
        return out

    def morning(self, events, now, settings, sent):
        zone = ZoneInfo(self.tz)
        today = dt.datetime.fromtimestamp(now, zone).date()
        fire = dt.datetime.combine(today, MORNING_AT, zone).timestamp()
        key = 'morning:' + today.isoformat()
        if not settings['morning'] or not fire <= now < fire + MORNING_GRACE_S or key in sent:
            return []
        titles = []
        for e in events:
            if not isinstance(e, dict) or not e.get('allDay') or ((e.get('live') or {}).get('my_response') or '') == 'declined':
                continue
            try:
                first, last = dt.date.fromisoformat(str(e.get('start'))[:10]), dt.date.fromisoformat(str(e.get('end'))[:10])
            except ValueError:
                continue
            if first <= today < max(last, first + dt.timedelta(days=1)):
                titles.append(_clip(e.get('title') or 'Event', 80))
        if not titles:
            return []
        args = {'title': 'Today', 'message': 'All day: ' + ' \u00b7 '.join(titles[:8]) + (' \u2026' if len(titles) > 8 else ''),
                'priority': 'low', 'tags': 'calendar', 'app': APP}
        link = self._link(settings['base'], None, today.isoformat())
        if link:
            args['link'] = link
        return [(key, None, args)]

    def tick(self, now=None):
        """One pass. Returns the notify arguments it posted."""
        settings = self.settings()
        if not settings['on']:
            return []
        now = self.clock() if now is None else now
        zone = ZoneInfo(self.tz)
        today = dt.datetime.fromtimestamp(now, zone).date()
        events = self.events((today - dt.timedelta(days=1)).isoformat(), (today + dt.timedelta(days=2)).isoformat())
        with self.lock:
            sent = {k: v for k, v in self._read('reminders-sent.json', {}).items()
                    if isinstance(v, (int, float)) and now - v < KEEP_S}
            todo = self.due(events, now, settings, sent) + self.morning(events, now, settings, sent)
            posted = []
            for key, again, args in todo:
                try:
                    ok = self.send(args)
                except Exception as exc:  # noqa: BLE001 - Notifications missing or down: try again next tick
                    ok, self.last_error = False, f'Notifications: {str(exc)[:200]}'
                if not ok:
                    self.last_error = self.last_error or 'Notifications did not take the reminder.'
                    continue
                self.last_error = ''
                self.last_sent = int(now)
                sent[key] = now
                if again:
                    sent[again] = now
                posted.append(args)
            self._write('reminders-sent.json', sent)
        return posted

    def test(self):
        """Send one sample reminder now (the owner's Send a test button)."""
        settings = self.settings()
        args = {'title': 'Calendar reminder', 'message': 'This is how a reminder looks. In 10 min \u00b7 09:30\u201310:00',
                'priority': 'default', 'tags': 'calendar', 'app': APP}
        if settings['base']:
            args['link'] = settings['base']
        try:
            ok = self.send(args)
        except Exception as exc:  # noqa: BLE001
            self.last_error = f'Notifications: {str(exc)[:200]}'
            return False
        self.last_error = '' if ok else 'Notifications did not take the reminder.'
        return ok

    def loop(self):
        while True:
            try:
                self.tick()
            except Exception as exc:  # noqa: BLE001 - a bad pass never stops the next one
                self.log(f'reminders: {exc}')
            time.sleep(TICK_S)
