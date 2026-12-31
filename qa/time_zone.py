#!/usr/bin/env python3
"""Changing the owner's time zone from Calendar (issue 139, switch time-zone).

python3 qa/time_zone.py

The real server beside a stand-in Agent Service and the App Manager's owner-clock.json: the owner's page and his agent
change the zone, it counts at once, the file catches up later, and refusals leave everything as it was.
"""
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

ROOT = Path(__file__).resolve().parents[1]
BKK, NYC, LON = 'Asia/Bangkok', 'America/New_York', 'Europe/London'
checks, asked, refuse = [], [], []


def check(got, want, name):
    if got != want:
        raise SystemExit(f'FAIL {name}: got {got!r}, want {want!r}')
    checks.append(name)


class Service(BaseHTTPRequestHandler):
    """PUT /wizard/v1/owner-clock as wizard-agent-service answers it."""
    def do_PUT(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        asked.append((self.path, self.headers.get('Authorization'), body))
        status, answer = refuse[0] if refuse else (403, {'error': 'agent_not_allowed'}) if body.get('agent', 'hermes') != 'hermes' else (200, {'time_zone': body['time_zone']})
        raw = json.dumps(answer).encode()
        self.send_response(status)
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, *args):
        pass


class Calendar:
    def __init__(self, tmp, token='', on=True):
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            self.base = f'http://127.0.0.1:{s.getsockname()[1]}'
        self.data = Path(tmp) / 'data'
        self.data.mkdir(parents=True, exist_ok=True)
        (self.data / 'switches.json').write_text(json.dumps({'time-zone': on}))
        self.clock = Path(tmp) / 'wizard' / 'owner-clock.json'
        self.clock.parent.mkdir(exist_ok=True)
        env = {**os.environ, 'PORT': self.base.rsplit(':', 1)[1], 'DATA_DIR': str(self.data), 'CALENDAR_LIVE': 'off', 'CALENDAR_TIMEZONE': BKK,
               'CALENDAR_DEV_MODE': 'loopback-single-owner', 'ICAL_SYNC_INTERVAL': '0', 'WIZARD_GRANTS_FILE': str(self.clock.parent / 'grants.json'),
               'CALENDAR_AGENT_INBOX_TOKEN': token, 'CALENDAR_AGENT_SERVICE': service}
        self.proc = subprocess.Popen([sys.executable, str(ROOT / 'app/server.py')], env=env, stderr=subprocess.DEVNULL)
        for _ in range(100):
            try:
                self.zone()
                break
            except OSError:
                time.sleep(0.1)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.proc.terminate()
        self.proc.wait(5)

    def call(self, path, body=None, **headers):
        head = {'Content-Type': 'application/json', 'Origin': self.base, 'X-Wizard-Request': 'calendar', **{k.replace('_', '-'): v for k, v in headers.items()}}
        req = urllib.request.Request(self.base + path, None if body is None else json.dumps(body).encode(), {k: v for k, v in head.items() if v})
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, json.load(r)
        except urllib.error.HTTPError as exc:
            return exc.code, json.load(exc)

    def zone(self):
        return self.call('/api/events')[1]['timezone']

    def pick(self, zone, **headers):
        status, answer = self.call('/api/time-zone', {'timeZone': zone}, **headers)
        return status, answer.get('time_zone') or answer.get('code')

    def rpc(self, method, params, agent='hermes'):
        return self.call('/mcp', {'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params}, X_Wizard_Agent=agent)[1]

    def tool(self, args, agent='hermes'):
        answer = json.loads(self.rpc('tools/call', {'name': 'calendar_time_zone', 'arguments': args}, agent)['result']['content'][0]['text'])
        return answer.get('time_zone') or answer['error']['code']

    def file(self, zone):
        self.clock.write_text(json.dumps({'schema': 'wizard.owner-clock/1', 'time_zone': zone}))


httpd = ThreadingHTTPServer(('127.0.0.1', 0), Service)
threading.Thread(target=httpd.serve_forever, daemon=True).start()
service = f'http://127.0.0.1:{httpd.server_port}'

with tempfile.TemporaryDirectory() as tmp, Calendar(tmp, 'calendar-token') as cal:
    cal.file(BKK)
    check(cal.pick(NYC), (200, NYC), 'the owner picks a zone')
    check(asked[-1], ('/wizard/v1/owner-clock', 'Bearer calendar-token', {'time_zone': NYC}), "the Wizard saves it, with Calendar's own token")
    check(cal.zone(), NYC, 'it counts at once, while the file still has the old zone')
    check(json.loads(cal.rpc('tools/call', {'name': 'local_calendar_list', 'arguments': {}})['result']['content'][0]['text'])['timezone'], NYC, 'also for the calendar on this Wizard')
    check(cal.pick(LON), (200, LON), 'a second pick')
    cal.file(NYC)
    check(cal.zone(), LON, 'the first pick arriving late does not undo the second')
    cal.file(LON)
    check(cal.zone(), LON, 'the file caught up')
    cal.file(BKK)
    check(cal.zone(), BKK, 'a later change elsewhere in the Wizard counts')
    check(cal.tool({}), BKK, 'an agent reads it')
    check(cal.tool({'time_zone': 'america/new york'}), NYC, 'and changes it')
    check((asked[-1][2], cal.zone()), ({'time_zone': NYC, 'agent': 'hermes'}, NYC), 'the Wizard is told which agent asked')
    count = len(asked)
    check([cal.tool({'time_zone': LON}, agent) for agent in ('helper', '')], ['agent_not_allowed'] * 2, 'another agent, or one without a name, may not')
    check([a[2]['agent'] for a in asked[count:]], ['helper', ''], 'which the Wizard decides')
    count = len(asked)
    check([cal.pick(z) for z in ('Miami', '', None, 5, '../etc/passwd', 'posixrules')], [(400, 'invalid_time_zone')] * 6, 'an unknown zone is refused')
    check(cal.pick(LON, Origin='https://example.com', Sec_Fetch_Site='cross-site')[0], 403, 'another site may not change it')
    check(len(asked), count, 'and the Wizard is not asked')
    for answer, want in (((404, {'error': 'not_found'}), (409, 'wizard_update_needed')), ((500, {'error': 'settings_not_saved'}), (502, 'not_saved'))):
        refuse[:] = [answer]
        check(cal.pick(LON), want, f'the Wizard answers {answer[0]}: {want[1]}')
    refuse.clear()
    check(cal.zone(), NYC, 'and the zone stays')
    (cal.data / 'switches.json').write_text('{}')
    check((cal.pick(LON), 'calendar_time_zone' in json.dumps(cal.rpc('tools/list', {})), 'error' in cal.rpc('tools/call', {'name': 'calendar_time_zone', 'arguments': {}})),
          ((404, 'switch_off'), False, True), 'switch off: no picker route and no tool')

with tempfile.TemporaryDirectory() as tmp:
    with Calendar(tmp) as cal:
        check((cal.zone(), cal.pick(LON), cal.pick(NYC), cal.zone()), (BKK, (200, LON), (200, NYC), NYC), 'a Calendar without a Wizard keeps its own')
    with Calendar(tmp) as cal:
        check(cal.zone(), NYC, 'also after a restart')
        cal.file(LON)
        check((cal.zone(), cal.pick(BKK)), (LON, (409, 'wizard_update_needed')), "a Wizard's zone wins, and is never changed for Calendar alone")
httpd.shutdown()
print(f'{len(checks)} checks passed')
