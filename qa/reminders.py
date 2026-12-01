#!/usr/bin/env python3
"""Reminders before events (humanitylabs-org/wizard-os#1198, switch `reminders`).

python3 qa/reminders.py

1. The reminder rules (app/reminders.py) with a fake clock and a fake Notifications.
2. Where each event's own reminder comes from: Google / Microsoft (contract 1.7 `reminders`), iCal and this Wizard's
   calendar (VALARM, kept on export so a phone's alarm survives an edit here).
3. The real server (app/server.py, the same source a box runs) with a fake Notifications app: switch on, an event in
   ~10 minutes gets one notification tagged for Calendar; the same box with the switch off sends nothing.
"""
import datetime as dt
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'app'))
import ical_feed  # noqa: E402
import live  # noqa: E402
import local_cal  # noqa: E402
import reminders  # noqa: E402

checks = []


def check(cond, name):
    if not cond:
        raise SystemExit(f'FAIL {name}')
    checks.append(name)


# ---------- 1. rules ----------
T = dt.datetime(2026, 12, 1, 10, 0, tzinfo=dt.timezone.utc)


def ev(i, start=T, **kw):
    e = {'id': i, 'cal': 'c', 'title': f'Event {i}', 'start': start.isoformat(), 'end': (start + dt.timedelta(hours=1)).isoformat(),
         'allDay': False, 'location': '', 'meet': ''}
    e.update(kw)
    return e


class Rig:
    def __init__(self, events, on=True):
        self.dir = tempfile.mkdtemp(prefix='cal1198-')
        self.events, self.on, self.sent, self.fail = events, on, [], False
        self.r = reminders.Reminders(self.dir, lambda a, b: self.events, lambda: self.on, 'Europe/Berlin', send=self.send)

    def send(self, args):
        if self.fail:
            raise OSError('connection refused')
        self.sent.append(args)
        return True

    def at(self, when):
        return self.r.tick(when.timestamp())


def rules():
    meet = 'https://meet.google.com/abc-defg-hij'
    rig = Rig([ev('a', location='Room 4', meet=meet)])
    check(rig.at(T - dt.timedelta(minutes=11)) == [], 'nothing 11 minutes before (default 10)')
    out = rig.at(T - dt.timedelta(minutes=10) + dt.timedelta(seconds=20))
    check(len(out) == 1 and out[0]['app'] == 'wizard-calendar', 'one notification 10 minutes before, tagged app wizard-calendar')
    check(out[0]['title'] == 'Event a' and 'In 10 min' in out[0]['message'] and '11:00' in out[0]['message'],
          'text says how soon and the local time (Europe/Berlin)')
    check('Where: Room 4' in out[0]['message'] and f'Join: {meet}' in out[0]['message'], 'text carries the place and the meeting link')
    check('link' not in out[0], 'no link until the owner opened Calendar once (its https address is unknown)')
    check(rig.at(T - dt.timedelta(minutes=9)) == [], 'no second one on the next pass')
    rig.events = [ev('a', title='Renamed', location='Room 5')]
    check(rig.at(T - dt.timedelta(minutes=8)) == [], 'no duplicate when the event is edited (title, place)')
    rig.events = [ev('a', start=T + dt.timedelta(minutes=5))]
    check(rig.at(T - dt.timedelta(minutes=5)) == [], 'no duplicate when the event is moved by a few minutes right after')
    rig.events = [ev('a', start=T + dt.timedelta(hours=2))]
    check(len(rig.at(T + dt.timedelta(hours=2) - dt.timedelta(minutes=10))) == 1, 'moved hours later: reminded again for the new time')

    rig = Rig([ev('own', reminders=[30]), ev('off', reminders=[]), ev('dec', live={'my_response': 'declined'}),
               ev('day', start=T, allDay=True), ev('two', reminders=[5, 15])])
    sent = rig.at(T - dt.timedelta(minutes=30))
    check([x['title'] for x in sent] == ['Event own'], "the event's own reminder (30) wins over the default")
    check(rig.at(T - dt.timedelta(minutes=10)) == [], 'reminder turned off on the event: none; declined: none; all-day: none')
    check([x['title'] for x in rig.at(T - dt.timedelta(minutes=15))] == ['Event two'], 'several own reminders: the first')
    check([x['title'] for x in rig.at(T - dt.timedelta(minutes=5))] == ['Event two'], 'several own reminders: the second')

    rig = Rig([ev('late')])
    check(rig.at(T - dt.timedelta(minutes=4)) == [], 'more than 5 minutes late (box was off): skipped, not sent late')

    rig = Rig([ev('a')], on=False)
    check(rig.at(T - dt.timedelta(minutes=10)) == [] and rig.sent == [], 'switch off: nothing is sent')
    check(not Path(rig.dir, 'reminders-sent.json').exists() and not Path(rig.dir, 'reminders.json').exists(), 'switch off: nothing is written')

    rig = Rig([ev('a'), ev('own', reminders=[10])])
    rig.r.update({'minutes': None})
    check([x['title'] for x in rig.at(T - dt.timedelta(minutes=10))] == ['Event own'], 'default None: only events with their own reminder')
    rig = Rig([ev('a')])
    rig.r.update({'on': False})
    check(rig.at(T - dt.timedelta(minutes=10)) == [], 'owner turned reminders off in Calendar: none')
    rig = Rig([ev('a')])
    rig.r.update({'minutes': 30})
    check(len(rig.at(T - dt.timedelta(minutes=30))) == 1, 'owner changed the default to 30 minutes')
    for bad in ({'minutes': 7}, {'minutes': True}, {'on': 'yes'}):
        try:
            rig.r.update(bad)
            check(False, 'bad setting refused')
        except ValueError:
            pass
    check(True, 'bad settings are refused')

    rig = Rig([ev('a')])
    rig.fail = True
    check(rig.at(T - dt.timedelta(minutes=10)) == [] and 'connection refused' in rig.r.public()['lastError'], 'Notifications down: said in Settings')
    rig.fail = False
    check(len(rig.at(T - dt.timedelta(minutes=9))) == 1, 'Notifications back within the grace: sent once then')

    rig = Rig([ev('a')])
    check(rig.r.set_base('https://box.example.ts.net/wizard-calendar/') and not rig.r.set_base('http://127.0.0.1:8799/'), 'only an https address is kept')
    out = rig.at(T - dt.timedelta(minutes=10))
    check(out[0]['link'] == 'https://box.example.ts.net/wizard-calendar/#event=a&day=2026-12-01', 'tap opens that event in Calendar')

    morning = dt.datetime(2026, 12, 1, 8, 0, tzinfo=ZoneInfo('Europe/Berlin'))
    rig = Rig([dict(ev('h'), allDay=True, title='Holiday', start='2026-12-01', end='2026-12-02'),
               dict(ev('h2'), allDay=True, title='Trip', start='2026-11-30', end='2026-12-03')])
    check(rig.at(morning) == [], 'morning line off by default')
    rig.r.update({'morning': True})
    out = rig.at(morning + dt.timedelta(minutes=1))
    check(len(out) == 1 and out[0]['title'] == 'Today' and 'Holiday' in out[0]['message'] and 'Trip' in out[0]['message'], 'morning line lists today’s all-day events')
    check(rig.at(morning + dt.timedelta(minutes=2)) == [], 'morning line once a day')


# ---------- 2. where reminders come from ----------
def sources():
    lv = live.Live({})
    acc = {'key': 'google:me@example.com'}
    base = {'id': 'x', 'start': {'date_time': '2026-12-01T10:00:00Z'}, 'end': {'date_time': '2026-12-01T11:00:00Z'}}
    check(lv._event(acc, dict(base, reminders=[30, 10]))['reminders'] == [10, 30], 'Google / Microsoft 1.7 reminders are kept')
    check(lv._event(acc, dict(base, reminders=[]))['reminders'] == [], 'reminder turned off at the source stays off')
    check(lv._event(acc, base)['reminders'] is None, 'a source before 1.7: unknown, so the default applies')

    ics = ('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:a\r\nDTSTART:20261201T100000Z\r\nDTEND:20261201T110000Z\r\nSUMMARY:Phone\r\n'
           'BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Reminder\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\n'
           'BEGIN:VALARM\r\nACTION:EMAIL\r\nTRIGGER:-PT5M\r\nEND:VALARM\r\nDESCRIPTION:Real notes\r\nEND:VEVENT\r\n'
           'BEGIN:VEVENT\r\nUID:b\r\nDTSTART:20261201T120000Z\r\nDTEND:20261201T130000Z\r\nSUMMARY:Plain\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n')
    feed = ical_feed.parse_ical(ics.encode(), calendar_id='c', calendar_name='C', now='2026-12-01T00:00:00Z')['events']
    check(feed[0]['reminders'] == [15] and feed[0]['description'] == 'Real notes', 'iCal VALARM read (an email alarm is not a phone reminder)')
    check('reminders' not in feed[1], 'an iCal event without VALARM has no reminders key')

    store = {'schemaVersion': 1, 'events': [], 'agentAccess': 'read_only'}
    lc = local_cal.Local(lambda: store, lambda d: store.update(d), 'UTC')
    lc.import_ics(ics)
    win = lc.window('2026-12-01', '2026-12-02')['events']
    check([e.get('reminders') for e in win] == [[15], None], "this Wizard's calendar keeps a phone's reminder")
    out = lc.export_ics()
    check(out.count('BEGIN:VALARM') == 1 and 'TRIGGER:-PT15M' in out, 'exported again with its reminder (an edit here keeps the phone alarm)')
    store2 = {'schemaVersion': 1, 'events': [], 'agentAccess': 'read_only'}
    lc2 = local_cal.Local(lambda: store2, lambda d: store2.update(d), 'UTC')
    lc2.import_ics(out)
    check([e.get('reminders') for e in lc2.window('2026-12-01', '2026-12-02')['events']] == [[15], None], 'round trip keeps it')


# ---------- 3. the real server ----------
def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


class FakeNotifications(BaseHTTPRequestHandler):
    posts = []

    def log_message(self, *a):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))))
        FakeNotifications.posts.append((self.server.server_port, body))
        out = json.dumps({'jsonrpc': '2.0', 'id': 1, 'result': {'content': [{'type': 'text', 'text': '{"sent": true}'}], 'isError': False}}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(out)))
        self.end_headers()
        self.wfile.write(out)


class Box:
    def __init__(self, switch_on, notify_port):
        self.data = Path(tempfile.mkdtemp(prefix='cal1198-box-'))
        (self.data / 'switches.json').write_text(json.dumps({'reminders': True} if switch_on else {}))
        self.port = free_port()
        self.base = f'http://127.0.0.1:{self.port}'
        env = dict(os.environ, DATA_DIR=str(self.data), PORT=str(self.port), CALENDAR_LIVE='off', CALENDAR_CONNECTED_ACCOUNTS='off',
                   CALENDAR_DEV_MODE='loopback-single-owner', CALENDAR_TIMEZONE='UTC', ICAL_SYNC_INTERVAL='0',
                   CALENDAR_RADICALE_URL='http://127.0.0.1:9', CALENDAR_REMINDER_TICK='5',
                   CALENDAR_NOTIFICATIONS_URL=f'http://127.0.0.1:{notify_port}/mcp', WIZARD_GRANTS_FILE=str(self.data / 'none.json'))
        self.proc = subprocess.Popen([sys.executable, str(ROOT / 'app' / 'server.py')], env=env, cwd=ROOT,
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            try:
                urllib.request.urlopen(self.base + '/healthz', timeout=1).read()
                return
            except OSError:
                time.sleep(0.1)
        raise SystemExit('server did not start')

    def call(self, method, path, body=None):
        h = {'Content-Type': 'application/json', 'X-Wizard-Request': 'calendar', 'Origin': self.base, 'Sec-Fetch-Site': 'same-origin'}
        req = urllib.request.Request(self.base + path, data=json.dumps(body).encode() if body is not None else None, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b'{}')

    def stop(self):
        self.proc.terminate()
        self.proc.wait(5)


def server():
    fakes = []
    for _ in range(2):
        srv = ThreadingHTTPServer(('127.0.0.1', 0), FakeNotifications)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        fakes.append(srv)
    on, off = Box(True, fakes[0].server_port), Box(False, fakes[1].server_port)
    try:
        now = dt.datetime.now(dt.timezone.utc)
        start = (now + dt.timedelta(minutes=11)).replace(second=0, microsecond=0)  # its 10-minute reminder is due within a minute
        for box in (on, off):
            status, out = box.call('POST', '/api/live/create', {'account': 'local', 'title': 'Dentist', 'location': 'Main St 4',
                                                                'start': start.strftime('%Y-%m-%dT%H:%M'), 'time_zone': 'UTC'})
            check(status == 200, 'event created')
            box.call('POST', '/api/live/create', {'account': 'local', 'title': 'Holiday', 'start': start.date().isoformat(), 'time_zone': 'UTC'})
        status, settings = on.call('GET', '/api/reminders')
        check(status == 200 and settings['switch'] is True and settings['minutes'] == 10 and settings['on'] is True, 'Settings > Reminders: on, 10 minutes')
        check(off.call('GET', '/api/reminders')[1]['switch'] is False, 'the switch-off box says the switch is off')
        check(off.call('POST', '/api/reminders/test', {})[0] == 409, 'switch off: no test reminder')
        deadline = time.time() + 90
        while time.time() < deadline and not [p for p in FakeNotifications.posts if p[0] == fakes[0].server_port]:
            time.sleep(1)
        got = [b for port, b in FakeNotifications.posts if port == fakes[0].server_port]
        check(len(got) == 1, f'switch on: one notification posted ({len(got)})')
        args = got[0]['params']['arguments']
        check(got[0]['method'] == 'tools/call' and got[0]['params']['name'] == 'notify', 'posted to the Notifications notify tool')
        check(args['app'] == 'wizard-calendar' and args['title'] == 'Dentist' and 'Where: Main St 4' in args['message'], 'tagged Calendar, with the place')
        time.sleep(12)
        check(len([1 for port, _ in FakeNotifications.posts if port == fakes[0].server_port]) == 1, 'no duplicate on later passes')
        check([1 for port, _ in FakeNotifications.posts if port == fakes[1].server_port] == [], 'switch off: nothing posted')
        check(not (off.data / 'reminders-sent.json').exists(), 'switch off: no reminder state written')
        status, out = on.call('POST', '/api/reminders', {'minutes': 30, 'morning': True})
        check(status == 200 and out['minutes'] == 30 and out['morning'] is True, 'owner changes the default and the morning line')
        check(on.call('POST', '/api/reminders', {'minutes': 7})[0] == 400, 'a default outside the list is refused')
        status, out = on.call('POST', '/api/reminders/test', {})
        check(status == 200 and out['sent'] is True, 'Send a test reminder works')
        req = urllib.request.Request(on.base + '/api/reminders', method='GET')
        try:
            urllib.request.urlopen(req, timeout=5)
            check(False, 'agent refused')
        except urllib.error.HTTPError as e:
            check(e.code == 403, 'an agent (no owner page) cannot read or change reminders')
    finally:
        on.stop()
        off.stop()


if __name__ == '__main__':
    rules()
    sources()
    if '--no-server' not in sys.argv:
        server()
    print(json.dumps({'ok': True, 'checks': len(checks), 'names': checks}, indent=1))
