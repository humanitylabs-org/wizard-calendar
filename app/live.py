"""Live calendars: the Google and Microsoft apps on this box, through their box-only `wizard.mail-calendar/1` API.

Calendar never holds a sign-in. Connecting happens in the source apps (the connect sheet in web/connect.js talks to
their owner routes); here Calendar lists events from every connected account with calendar switched on, and forwards
the owner's own changes (create, edit, delete, answer an invite). Event text is other people's data: shown, never acted on.
"""
from __future__ import annotations

import datetime as dt
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

from fresh import Fresh

DEFAULT_SOURCES = 'google=http://wizard-google:18812,microsoft=http://wizard-microsoft:18814'
NAMES = {'google': 'Google', 'microsoft': 'Microsoft'}
APPS = {'google': 'wizard-google', 'microsoft': 'wizard-microsoft'}
TTL = int(os.environ.get('CALENDAR_LIVE_TTL') or 60)  # seconds a read of the sources counts as fresh
SUGGESTIONS_TTL = 10  # the owner's page: pending suggestions, kept a moment (the page also polls them every 30 s)
MAX_SPAN_DAYS = 400
DATE = re.compile(r'^\d{4}-\d{2}-\d{2}$')
DATETIME = re.compile(r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$')
EMAIL = re.compile(r'^[^@\s<>,;"]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,}$')
RESPONSES = ('accepted', 'declined', 'tentative')
OWNER = 'owner'
AGENT_NAME = re.compile(r'[a-z0-9][a-z0-9_-]{0,62}')
SUGGESTION_ID = re.compile(r'sg_[0-9a-f]{16}')
OLD_SOURCE = ('agent_access_denied', 'agent_approve_refused')
READS = ('/v1/status', '/v1/calendar_list_events')


def agent(name):
    """The caller for a request made by an agent through Calendar's MCP. The source applies the owner's agent level."""
    name = str(name or 'main').strip().lower()
    return 'agent:' + (name if AGENT_NAME.fullmatch(name) else 'main')


class Grants:
    """Calendar's App Manager grants (`outgoing: {<app id>: <token>}` in $WIZARD_GRANTS_FILE). Calendar shows a source
    app its grant only for requests made by the owner's signed-in screen, so the source can tell the owner's own
    changes and Approve taps apart from an agent (wizard-google / wizard-microsoft `agent_access.py`). Never logged."""

    def __init__(self, path):
        self.path = path
        self.stamp, self.tokens = None, {}
        self.lock = threading.Lock()

    def token(self, app_id):
        if not self.path:
            return None
        with self.lock:
            try:
                st = os.stat(self.path)
                stamp = (st.st_mtime_ns, st.st_size, st.st_ino)
                if stamp != self.stamp:
                    with open(self.path) as f:
                        doc = json.loads(f.read(256 * 1024))
                    out = doc.get('outgoing') if isinstance(doc, dict) else None
                    self.tokens = {k: v for k, v in (out or {}).items() if isinstance(k, str) and isinstance(v, str)}
                    self.stamp = stamp
            except (OSError, ValueError, AttributeError):
                self.stamp, self.tokens = None, {}
            return self.tokens.get(app_id)


class LiveError(Exception):
    def __init__(self, status, code, message):
        super().__init__(code)
        self.status, self.code, self.message = status, code, message

    def as_dict(self):
        return {'code': self.code, 'message': self.message}


def parse_sources(value):
    found = {}
    for item in (value or DEFAULT_SOURCES).split(','):
        name, _, url = item.strip().partition('=')
        parts = urllib.parse.urlsplit(url.strip())
        if name in NAMES and parts.scheme == 'http' and parts.hostname and not parts.path.strip('/'):
            found[name] = f'http://{parts.netloc}'
    return found


class Source:
    def __init__(self, sid, base, timeout=30, grants=None):
        self.id, self.base, self.timeout = sid, base, timeout
        self.grants = grants
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def call(self, method, path, body=None, caller=None):
        data = json.dumps(body).encode() if body is not None else None
        headers = {'Accept': 'application/json', 'Content-Type': 'application/json'}
        grant = self.grants.token(APPS[self.id]) if caller == OWNER and self.grants else None
        if caller == OWNER and not grant and not path.endswith(READS):
            # Without its grant Calendar would look like an agent: the owner's change would only be suggested.
            raise LiveError(403, 'owner_not_recognised', f'Calendar can\'t prove it is you to the {NAMES[self.id]} app yet. '
                            'Update Calendar from the App Store, then try again.')
        if grant:
            headers['X-Wizard-Grant'] = grant  # the owner's own tap in Calendar
        else:
            # An agent (through Calendar's MCP) or Calendar without a grant: the source applies the owner's agent level.
            headers['X-Wizard-Agent'] = caller.split(':', 1)[-1] if caller and caller != OWNER else 'wizard-calendar'
        request = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with self.opener.open(request, timeout=self.timeout) as response:
                raw, status = response.read(8_000_001), response.status
        except urllib.error.HTTPError as error:
            raw, status = error.read(65536), error.code
            error.close()
        except (urllib.error.URLError, OSError, TimeoutError):
            raise LiveError(503, 'source_unavailable', f'The {NAMES[self.id]} app is not reachable.') from None
        try:
            value = json.loads(raw) if raw else {}
        except ValueError:
            value = {}
        if status >= 400:
            err = value.get('error') if isinstance(value, dict) and isinstance(value.get('error'), dict) else {}
            if caller == OWNER and err.get('code') in OLD_SOURCE:
                # The source did not recognise Calendar's grant (an older App Manager or source app): say so to the owner.
                raise LiveError(403, 'owner_not_recognised', f'The {NAMES[self.id]} app did not recognise Calendar. Update Calendar '
                                f'and the {NAMES[self.id]} app, then try again.')
            raise LiveError(status if 400 <= status < 600 else 502, str(err.get('code') or 'source_error'),
                            str(err.get('message') or f'The {NAMES[self.id]} app could not do that.')[:400])
        return value if isinstance(value, dict) else {}


PEOPLE_ANSWERS = ('accepted', 'tentative', 'declined', 'none')


def _key(sid, email):
    return f'live:{sid}:{email}'


def _split(key):
    if not isinstance(key, str) or not key.startswith('live:'):
        raise LiveError(400, 'invalid_account', 'Choose a connected calendar.')
    _, sid, email = key.split(':', 2) if key.count(':') >= 2 else ('', '', '')
    if sid not in NAMES or not EMAIL.match(email or ''):
        raise LiveError(400, 'invalid_account', 'Choose a connected calendar.')
    return sid, email


def _when(value, name, required=True):
    if value in (None, '') and not required:
        return None
    if not isinstance(value, str) or not (DATE.match(value) or DATETIME.match(value)):
        raise LiveError(400, 'invalid_time', f'{name} must be a date (2026-11-04) or a time (2026-11-04T09:30).')
    # Google Calendar answers 400 Bad Request to a time without seconds (2026-11-04T14:00): always send HH:MM:SS.
    return re.sub(r'^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?=$|Z|[+-]\d{2}:\d{2}$)', r'\1:00', value)


def _iso(value, all_day):
    """Contract times -> Calendar's shape: all-day 'YYYY-MM-DD', else ISO 8601 with offset."""
    if not isinstance(value, dict):
        return None
    if all_day or value.get('date'):
        return str(value.get('date') or '')[:10] or None
    raw = str(value.get('date_time') or '')
    if not raw:
        return None
    if raw.endswith('Z') or re.search(r'[+-]\d{2}:\d{2}$', raw):
        return raw
    try:  # a local time plus an IANA zone
        from zoneinfo import ZoneInfo
        return dt.datetime.fromisoformat(raw).replace(tzinfo=ZoneInfo(value.get('time_zone') or 'UTC')).isoformat()
    except (ValueError, KeyError, ImportError):
        return raw + 'Z'


# Contract 1.9 (issue 111): event details a source may support; Calendar offers each only where the source lists it.
DETAIL_FEATURES = ('color', 'busy', 'visibility', 'reminders', 'reminders_one', 'meet', 'end_time_zone', 'recurrence', 'series_move_day',
                   'following')
COLORS = tuple(str(n) for n in range(1, 12))
VISIBILITY = ('default', 'public', 'private')
RRULE_CHARS = set('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789=;,+-')


def _details(body):
    out = {}
    if 'color' in body:
        if body['color'] not in COLORS + ('',):
            raise LiveError(400, 'invalid_color', 'Pick one of the colours.')
        out['color'] = body['color']
    if 'busy' in body:
        if not isinstance(body['busy'], bool):
            raise LiveError(400, 'invalid_busy', 'Show as Busy or Free.')
        out['busy'] = body['busy']
    if 'visibility' in body:
        if body['visibility'] not in VISIBILITY:
            raise LiveError(400, 'invalid_visibility', 'Visibility is Default, Public or Private.')
        out['visibility'] = body['visibility']
    if 'reminders' in body:
        r = body['reminders']
        if r != 'default' and not (isinstance(r, list) and len(r) <= 5 and all(type(m) is int and 0 <= m <= 40320 for m in r)):
            raise LiveError(400, 'invalid_reminders', 'Up to 5 reminders, each up to 4 weeks before.')
        out['reminders'] = r
    if 'recurrence' in body:
        # Contract 1.10: one RRULE (the source app checks it part by part); [] stops a series repeating.
        r = body['recurrence']
        if not isinstance(r, list) or len(r) > 1 or not all(isinstance(x, str) and len(x) <= 300 and x.startswith('RRULE:')
                                                              and set(x[6:]) <= RRULE_CHARS for x in r):
            raise LiveError(400, 'invalid_recurrence', 'That repeat can\u2019t be saved.')
        out['recurrence'] = r
    if 'add_meet' in body:
        if not isinstance(body['add_meet'], bool):
            raise LiveError(400, 'invalid_add_meet', 'Add Google Meet is yes or no.')
        if body['add_meet']:
            out['add_meet'] = True
    return out


def _known_zone(name):
    from zoneinfo import ZoneInfo
    try:
        ZoneInfo(name)
        return True
    except (ValueError, KeyError, OSError):
        return False


def _ends_first(start, end, zone, end_zone):
    """Whether an event ends before it starts. An end in another zone (issue 111: a flight from Bangkok to Tokyo) is
    compared as a moment, not as wall-clock text."""
    if end_zone and end_zone != zone and not DATE.match(start) and 'T' in end and 'T' in start:
        from zoneinfo import ZoneInfo
        try:
            a = dt.datetime.fromisoformat(start)
            b = dt.datetime.fromisoformat(end)
            a = a if a.tzinfo else a.replace(tzinfo=ZoneInfo(zone or 'UTC'))
            b = b if b.tzinfo else b.replace(tzinfo=ZoneInfo(end_zone))
        except (ValueError, KeyError, OSError):
            raise LiveError(400, 'invalid_time_zone', 'Unknown time zone.') from None
        return b < a
    return end < start


def _reminders(value):
    if not isinstance(value, list):
        return None
    return sorted({m for m in value if type(m) is int and 0 <= m <= 40320})[:5]


class Live:
    def __init__(self, sources, clock=time.time, grants_file=None):
        self.grants = Grants(grants_file)
        self.sources = {sid: (s if isinstance(s, Source) else Source(sid, s, grants=self.grants)) for sid, s in sources.items()}
        self.clock = clock
        # The last answers (issue 108): an open answers from them at once while the sources are read again.
        self.kept, self.kept_suggestions = Fresh(TTL, clock=clock), Fresh(SUGGESTIONS_TTL, clock=clock)
        self.pool = ThreadPoolExecutor(max_workers=8)

    def _status(self, source, caller=None):
        try:
            value = source.call('GET', '/v1/status', None, caller)
        except LiveError as error:
            return {'id': source.id, 'name': NAMES[source.id], 'app': APPS[source.id], 'available': False, 'error': error.as_dict(), 'accounts': []}
        accounts = []
        for item in value.get('accounts') or []:
            if not isinstance(item, dict) or not EMAIL.match(str(item.get('email') or '')):
                continue
            services = [s for s in item.get('services') or [] if isinstance(s, str)]
            accounts.append({'key': _key(source.id, item['email']), 'source': source.id, 'email': item['email'],
                             'label': str(item.get('label') or '')[:80], 'status': str(item.get('status') or 'active'),
                             'calendar': 'calendar' in services, 'via': str(item.get('via') or '')})
        access = value.get('calendar_access') if isinstance(value.get('calendar_access'), dict) else None
        # Contract 1.8 (issue 111): a source that can save a change without mailing the guests lists send_updates.
        mc = value.get('mail_calendar') if isinstance(value.get('mail_calendar'), dict) else {}
        features = mc.get('features') if isinstance(mc.get('features'), list) else []
        return {'id': source.id, 'name': NAMES[source.id], 'app': APPS[source.id], 'available': True, 'error': None, 'accounts': accounts,
                'send_updates': 'send_updates' in features,
                # Contract 1.9 (issue 111): which event details the source can write (colour, busy, visibility, ...).
                'features': sorted({str(f) for f in features if f in DETAIL_FEATURES}),
                'agent_access': {'level': access.get('level'), 'label': access.get('label')} if access else None}

    def status(self, caller=None):
        rows = list(self.pool.map(lambda src: self._status(src, caller), self.sources.values()))
        usable = [a for r in rows for a in r['accounts'] if a['calendar'] and a['status'] == 'active']
        return {'sources': rows, 'connected': bool(usable),
                'needs_attention': [a for r in rows for a in r['accounts'] if a['calendar'] and a['status'] != 'active']}

    def calendars(self, status=None):
        status = status or self.status()
        return [a for r in status['sources'] for a in r['accounts'] if a['calendar'] and a['status'] == 'active']

    def _list(self, account, time_min, time_max, caller=None):
        sid, email = _split(account['key'])
        out, token = [], None
        for _ in range(5):  # at most 5 pages of 100 per account and window
            args = {'account': email, 'time_min': time_min, 'time_max': time_max, 'max': 100}
            if token:
                args['page_token'] = token
            value = self.sources[sid].call('POST', '/v1/calendar_list_events', args, caller)
            out += [e for e in value.get('events') or [] if isinstance(e, dict)]
            token = value.get('next_page_token')
            if not token:
                break
        return [self._event(account, e) for e in out if e.get('id')]

    def _event(self, account, e):
        all_day = bool(e.get('all_day')) or bool((e.get('start') or {}).get('date'))
        start, end = _iso(e.get('start'), all_day), _iso(e.get('end'), all_day)
        if all_day and start and (not end or end <= start):
            end = (dt.date.fromisoformat(start) + dt.timedelta(days=1)).isoformat()
        people = [a for a in e.get('attendees') or [] if isinstance(a, dict)]
        guests = ', '.join(str(a.get('name') or a.get('email') or '')[:80] for a in people[:30] if not a.get('self'))
        meet = e.get('online_meeting')
        meet = meet.get('url') if isinstance(meet, dict) else (meet if isinstance(meet, str) else '')
        link = e.get('link') if isinstance(e.get('link'), str) and str(e.get('link')).startswith('https://') else ''
        return {
            'id': f"{account['key']}|{e.get('calendar_id') or 'primary'}|{e['id']}", 'cal': account['key'],
            'title': str(e.get('title') or '(No title)')[:300], 'start': start or '', 'end': end or start or '', 'allDay': all_day,
            'location': str(e.get('location') or '')[:300], 'description': str(e.get('description') or '')[:4000],
            'guests': guests,
            # Each guest with their answer (issue 111): accepted / tentative / declined / none; the owner's own row
            # is marked self, the one who sent the invite organizer.
            'people': [{'email': str(a.get('email') or '')[:320], 'name': str(a.get('name') or '')[:120],
                        'response': a.get('response') if a.get('response') in PEOPLE_ANSWERS else 'none',
                        'self': a.get('self') is True, 'organizer': a.get('organizer') is True}
                       for a in people[:100] if EMAIL.match(str(a.get('email') or ''))],
            'meet': meet if isinstance(meet, str) and meet.startswith('https://') else '', 'link': link,
            # The event's own reminders (contract 1.7, wizard-os#1198): minutes before the start; None = unknown.
            'reminders': _reminders(e.get('reminders')),
            # Contract 1.9 (issue 111): the event's own colour ('' = its calendar's), Busy / Free and visibility.
            'color_id': str(e.get('color')) if str(e.get('color') or '') in COLORS else '',
            'busy': e.get('busy') is not False, 'visibility': e.get('visibility') if e.get('visibility') in VISIBILITY else 'default',
            'live': {'account': account['key'], 'calendar_id': str(e.get('calendar_id') or 'primary'), 'id': str(e['id']),
                     'is_organizer': bool(e.get('is_organizer')), 'my_response': str(e.get('my_response') or 'none'),
                     'invited': bool(people) and not e.get('is_organizer'), 'recurring': bool(e.get('recurring')),
                     'time_zone': str((e.get('start') or {}).get('time_zone') or ''),
                     # The end's own zone when the source names one (contract 1.9, issue 111: a flight that lands elsewhere).
                     'end_time_zone': str((e.get('end') or {}).get('time_zone') or ''),
                     # The series this repeat belongs to (contract 1.5, issue 33); empty from sources before 1.5.
                     'series_id': str(e.get('series_id') or '')[:1024] if isinstance(e.get('series_id'), str) else '',
                     # The source app marks an event an agent added or last changed (issue 29): shown as "by your agent".
                     'by_agent': e.get('by_agent') is True},
        }

    def window(self, start, end, caller=None, wait=True, again=False):
        """Events for [start, end) (dates) from every connected calendar, with the sources' status; kept a minute
        (owner and agents apart). wait=False (the owner's page opening) may answer from an older read at once, marked
        'stale', while the sources are read again in the background (issue 108). again=True reads the sources now,
        beside what is kept."""
        for v in (start, end):
            if not isinstance(v, str) or not DATE.match(v):
                raise LiveError(400, 'invalid_range', 'from and to must be dates.')
        a, b = dt.date.fromisoformat(start), dt.date.fromisoformat(end)
        if b <= a or (b - a).days > MAX_SPAN_DAYS:
            raise LiveError(400, 'invalid_range', 'Ask for at most a year at a time.')
        if again:
            self._grants_seen(caller)
            return self._window(start, end, caller)
        key = (caller or '', start, end, self._grants_seen(caller))  # never shared between the owner and agents
        value, stale = self.kept.get(key, lambda: self._keep_lost(self.kept.peek(key), self._window(start, end, caller), caller), wait)
        return dict(value, stale=True) if stale else value

    def _keep_lost(self, had, new, caller):
        """An account that fails for a moment keeps the events it had on the owner's own screen, next to its error, for up
        to an hour: a link that makes Calendar read again must not empty the calendar (wizard-os#2017). Never for an agent,
        whose access may have changed, and not when the account itself was refused."""
        if caller != OWNER or not had:
            return new
        since = had.get('failing') or {}
        new['failing'] = {e['account']: since.get(e['account'], self.clock()) for e in new['errors'] if e.pop('passing', False)}
        lost = {a for a, at in new['failing'].items() if self.clock() - at < 3600}
        new['events'] += [e for e in had['events'] if e['cal'] in lost]
        return new

    def _window(self, start, end, caller):
        status = self.status(caller)
        accounts = self.calendars(status)
        time_min, time_max = f'{start}T00:00:00Z', f'{end}T00:00:00Z'
        jobs = {x['key']: self.pool.submit(self._list, x, time_min, time_max, caller) for x in accounts}
        events, errors = [], []
        for x in accounts:
            try:
                events += jobs[x['key']].result()
            except LiveError as error:
                errors.append({'account': x['key'], 'email': x['email'], 'passing': error.status >= 500 or error.status == 429, **error.as_dict()})
        choice = {r['id'] for r in status['sources'] if r.get('send_updates')}
        feats = {r['id']: r.get('features') or [] for r in status['sources']}
        calendars = [{'id': x['key'], 'name': x['label'] or x['email'], 'email': x['email'], 'source': x['source'], 'live': True,
                      'sendUpdates': x['source'] in choice, 'features': feats.get(x['source'], [])} for x in accounts]
        return {'calendars': calendars, 'events': events, 'errors': errors, 'status': status, 'from': start, 'to': end}

    def _grants_seen(self, caller):
        """Which grants file the owner's reads used: a new grant (App Manager) means a new read, not a kept one."""
        if caller != OWNER:
            return None
        for sid in self.sources:
            self.grants.token(APPS[sid])
        return self.grants.stamp

    def changed(self):
        self.kept.clear()
        self.kept_suggestions.clear()

    # ---------- the owner's changes ----------
    def _target(self, body):
        sid, email = _split(body.get('account'))
        return sid, email

    def _fields(self, body, partial):
        out = {}
        if not partial or 'title' in body:
            title = body.get('title')
            if not isinstance(title, str) or not title.strip() or len(title) > 300:
                raise LiveError(400, 'invalid_title', 'Give the event a title (up to 300 characters).')
            out['title'] = title.strip()
        for name in ('start', 'end'):
            if not partial or name in body:
                out[name] = _when(body.get(name), name.capitalize())
        if 'start' in out and 'end' in out and bool(DATE.match(out['start'])) != bool(DATE.match(out['end'])):
            raise LiveError(400, 'invalid_time', 'Start and end must both be dates (all day) or both times.')
        zones = {}
        for name in ('time_zone', 'end_time_zone'):
            if name in body and body[name]:
                if not isinstance(body[name], str) or not re.match(r'^[A-Za-z_]+(/[A-Za-z0-9_+\-]+){0,2}$', body[name]) or not _known_zone(body[name]):
                    raise LiveError(400, 'invalid_time_zone', 'Unknown time zone.')
                zones[name] = body[name]
        if 'start' in out and 'end' in out and _ends_first(out['start'], out['end'], zones.get('time_zone'), zones.get('end_time_zone')):
            raise LiveError(400, 'invalid_time', 'The event ends before it starts.')
        for name, limit in (('location', 300), ('description', 4000)):
            if name in body:
                if not isinstance(body[name], str) or len(body[name]) > limit:
                    raise LiveError(400, f'invalid_{name}', f'{name.capitalize()} is too long.')
                out[name] = body[name]
        out.update(zones)
        if 'attendees' in body:
            people = body['attendees']
            if not isinstance(people, list) or len(people) > 50 or not all(isinstance(p, str) and EMAIL.match(p) for p in people):
                raise LiveError(400, 'invalid_attendees', 'Guests must be email addresses.')
            out['attendees'] = people
        out.update(_details(body))
        out.update(self._send(body))
        return out

    @staticmethod
    def _send(body):
        """The owner's Send / Don't send (contract 1.8, issue 111): all (guests get mail) or none; absent = the source's default."""
        if body.get('send_updates') in (None, ''):
            return {}
        if body['send_updates'] not in ('all', 'none'):
            raise LiveError(400, 'invalid_send_updates', 'Choose Send or Don\u2019t send.')
        return {'send_updates': body['send_updates']}

    def _ids(self, body):
        cal, eid = body.get('calendar_id') or 'primary', body.get('id')
        if not isinstance(eid, str) or not eid or len(eid) > 1024 or not isinstance(cal, str) or len(cal) > 512:
            raise LiveError(400, 'invalid_event', 'Unknown event.')
        return {'calendar_id': cal, 'id': eid}

    def create(self, body):
        sid, email = self._target(body)
        result = self.sources[sid].call('POST', '/v1/calendar_create_event', {'account': email, **self._fields(body, False)}, OWNER)
        self.changed()
        return {'created': True, 'id': ((result.get('event') or {}).get('id'))}

    def update(self, body):
        sid, email = self._target(body)
        if body.get('scope') == 'series':
            return self.update_series(sid, email, body)
        fields = self._fields(body, True)
        if not {k: v for k, v in fields.items() if k != 'send_updates'}:
            raise LiveError(400, 'nothing_to_change', 'Nothing to change.')
        # "This and following" (issue 111 part 3, contract 1.12): this repeat and every later one; the source splits
        # the series there and refuses it when it can't.
        following = {'scope': 'following'} if body.get('scope') == 'following' else {}
        self.sources[sid].call('POST', '/v1/calendar_update_event', {'account': email, **self._ids(body), **fields, **following}, OWNER)
        self.changed()
        return {'updated': True, **following}

    def update_series(self, sid, email, body):
        """Move every repeat of a series by the same minutes (drag with "All events", issue 33). The source app moves the
        series' own start/end in its time zone and refuses a change of day (contract 1.5)."""
        shifts = {}
        for name in ('shift_start_minutes', 'shift_end_minutes'):
            value = body.get(name, 0)
            # Up to a week either way (issue 111 part 4: a source with series_move_day moves a series to another day;
            # an older source still refuses a day change itself).
            if isinstance(value, bool) or not isinstance(value, int) or abs(value) > 10080:
                raise LiveError(400, 'invalid_shift', 'Move a series by up to a week.')
            if value:
                shifts[name] = value
        # A new repeat rule for the whole series (issue 111, contract 1.10), with the text fields changed in the same save.
        # Edit with All events on a source with `following` (contract 1.12) also changes every repeat's details without a
        # new rule; an older source refuses a change it can't make. A drag's series move (a shift) keeps ignoring other
        # fields, as before.
        keys = ('title', 'location', 'description', 'attendees', 'recurrence') + (() if shifts else ('color', 'busy', 'visibility', 'reminders', 'add_meet'))
        extra = self._fields({k: body[k] for k in keys if k in body}, True) if 'recurrence' in body or not shifts else {}
        extra.pop('send_updates', None)
        if not shifts and not extra:
            raise LiveError(400, 'nothing_to_change', 'Nothing to change.')
        self.sources[sid].call('POST', '/v1/calendar_update_event', {'account': email, **self._ids(body), 'scope': 'series', **shifts, **extra, **self._send(body)}, OWNER)
        self.changed()
        return {'updated': True, 'scope': 'series'}

    def delete(self, body):
        sid, email = self._target(body)
        # Of a repeat (contract 1.12): only it (default), it and every later one, or every repeat.
        scope = body.get('scope') or 'occurrence'
        if scope not in ('occurrence', 'following', 'series'):
            raise LiveError(400, 'invalid_scope', 'Delete this event, this and following, or all events.')
        extra = {} if scope == 'occurrence' else {'scope': scope}
        self.sources[sid].call('POST', '/v1/calendar_delete_event', {'account': email, **self._ids(body), **self._send(body), **extra}, OWNER)
        self.changed()
        return {'deleted': True, **extra}

    def respond(self, body):
        sid, email = self._target(body)
        if body.get('response') not in RESPONSES:
            raise LiveError(400, 'invalid_response', 'Answer accepted, tentative or declined.')
        self.sources[sid].call('POST', '/v1/calendar_respond', {'account': email, **self._ids(body), 'response': body['response']}, OWNER)
        self.changed()
        return {'responded': body['response']}

    # ---------- agents' suggestions (Suggest only): kept by the source apps, applied only by the owner's Approve ----------
    def _suggestions(self, source):
        try:
            value = source.call('POST', '/v1/calendar_suggestions', {}, OWNER)
        except LiveError as error:
            return [], error
        out = []
        for item in value.get('suggestions') or []:
            if not isinstance(item, dict) or not SUGGESTION_ID.fullmatch(str(item.get('id') or '')):
                continue
            args = item.get('args') if isinstance(item.get('args'), dict) else {}
            email = str(item.get('account') or '')
            out.append({'source': source.id, 'id': item['id'], 'action': str(item.get('action') or ''), 'tool': str(item.get('tool') or ''),
                        'account': _key(source.id, email) if EMAIL.match(email) else '', 'email': email,
                        'agent': str(item.get('agent') or '').split(':', 1)[-1][:40], 'created': str(item.get('created') or ''),
                        'title': str(args.get('title') or '')[:300], 'start': args.get('start') if isinstance(args.get('start'), str) else '',
                        'end': args.get('end') if isinstance(args.get('end'), str) else '',
                        'time_zone': str(args.get('time_zone') or '')[:64], 'location': str(args.get('location') or '')[:300],
                        'description': str(args.get('description') or '')[:2000],
                        'attendees': [a for a in args.get('attendees') or [] if isinstance(a, str)][:50] if isinstance(args.get('attendees'), list) else [],
                        'event_id': str(args.get('id') or '')[:1024], 'calendar_id': str(args.get('calendar_id') or 'primary')[:512],
                        'response': str(args.get('response') or '')[:20]})
        return out, None

    def suggestions(self, available=None):
        """Pending suggestions from every source app (owner only: read with Calendar's grant)."""
        rows = [s for s in self.sources.values() if available is None or s.id in available]
        found = list(self.pool.map(self._suggestions, rows))
        items = [x for out, _ in found for x in out]
        items.sort(key=lambda x: x['created'])
        return items

    def owner_suggestions(self, available, wait=True):
        """(suggestions, stale) for the owner's page; wait=False may answer from the last read (issue 108)."""
        key = (tuple(sorted(available)), self._grants_seen(OWNER))
        return self.kept_suggestions.get(key, lambda: self.suggestions(available), wait)

    def pending(self):
        """Only the owner's pending suggestions (status + the source apps' local suggestion lists; no calendar reads),
        so an open Calendar page can poll for new ones cheaply."""
        usable = {s['id'] for s in self.status(OWNER)['sources'] if s['available']}
        return self.suggestions(usable) if usable else []

    def _suggestion(self, body):
        sid, item = body.get('source'), body.get('id')
        if sid not in self.sources or not isinstance(item, str) or not SUGGESTION_ID.fullmatch(item):
            raise LiveError(400, 'invalid_suggestion', 'Unknown suggestion.')
        return self.sources[sid], item

    def approve(self, body):
        source, item = self._suggestion(body)
        source.call('POST', '/v1/calendar_suggestion_approve', {'id': item}, OWNER)
        self.changed()
        return {'approved': True, 'id': item}

    def dismiss(self, body):
        source, item = self._suggestion(body)
        source.call('POST', '/v1/calendar_suggestion_dismiss', {'id': item}, OWNER)
        self.kept_suggestions.clear()
        return {'dismissed': True, 'id': item}
