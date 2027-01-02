"""Agents reach Calendar only with the gateway's key, and no other container reads it without one (wizard-os#2076).

Run: python3 qa/agent_keys.py (the real server over two fake sources: an older one and one with a level per agent)."""
import hashlib
import json
import os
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
sys.path.insert(0, str(ROOT / 'qa'))
from live import free_port  # noqa: E402

KEY, COUNT = 'gateway-key-0123456789abcdef', [0]
EVENTS = {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {'name': 'calendar_events'}}


def check(name, good):
    assert good, name
    COUNT[0] += 1


class Source:
    def __init__(self, sid, per_agent):
        self.calls, self.per_agent = [], per_agent
        source = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def answer(self):
                self.rfile.read(int(self.headers.get('Content-Length') or 0))
                who = (self.headers.get('X-Wizard-Agent'), self.headers.get('X-Wizard-Grant'), self.headers.get('X-Wizard-Agent-Since'))
                source.calls.append((self.path.rsplit('/', 1)[1], *who))
                status, value = 200, {'accounts': [{'email': f'me@{sid}.example', 'services': ['calendar']}], 'events': [],
                                      'calendar_access': {'level': 'read_only', 'label': 'Read-only'}, 'per_agent_callers': source.per_agent}
                if source.per_agent and not who[1]:
                    status, value = 401, {'error': {'code': 'gateway_grant_required', 'message': 'Not directly.'}}
                raw = json.dumps(value).encode()
                self.send_response(status)
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            do_GET = do_POST = answer

        self.srv = ThreadingHTTPServer(('127.0.0.1', 0), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.base = f'http://127.0.0.1:{self.srv.server_address[1]}'


def main():
    old, new = Source('google', False), Source('microsoft', True)
    port, folder = free_port(), Path(tempfile.mkdtemp())
    file = folder / 'grants.json'

    def grants(row=True):
        rows = [{'from': 'host:agent-service', 'sha256': hashlib.sha256(KEY.encode()).hexdigest()}] if row else []
        file.write_text(json.dumps({'incoming': rows, 'outgoing': {'wizard-google': 'grant-google-0123456789', 'wizard-microsoft': 'grant-microsoft-0123456789'}}))
    grants()
    env = {**os.environ, 'PORT': str(port), 'DATA_DIR': str(folder / 'data'), 'ICAL_SYNC_INTERVAL': '0', 'PYTHONDONTWRITEBYTECODE': '1',
           'CALENDAR_SOURCES': f'google={old.base},microsoft={new.base}', 'WIZARD_GRANTS_FILE': str(file)}
    server = subprocess.Popen([sys.executable, str(ROOT / 'app/server.py')], env=env, cwd=ROOT / 'app', stderr=subprocess.DEVNULL)

    def send(path, body=None, **headers):
        request = urllib.request.Request(f'http://127.0.0.1:{port}{path}', data=None if body is None else json.dumps(body).encode(),
                                         headers={'Content-Type': 'application/json', **{'X-Wizard-' + k.replace('_', '-'): v for k, v in headers.items()}})
        try:
            with urllib.request.urlopen(request, timeout=15) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())
    try:
        for _ in range(100):
            try:
                send('/healthz')
                break
            except OSError:
                time.sleep(.1)
        for headers in ({}, {'Agent': 'hermes'}, {'Agent': 'hermes', 'Grant': 'wrong-key-0123456789abcdef'}):
            for body in (EVENTS, {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/list'}):
                status, value = send('/mcp', body, **headers)
                check('no key, no answer', (status, value.get('code')) == (401, 'gateway_grant_required'))
        status, value = send('/mcp', EVENTS, Grant=KEY, Agent='helper', Agent_Since='12')
        check('the gateway gets an answer', status == 200 and not value['result']['isError'])
        check('an older source never gets the grant with an agent', {c[1:] for c in old.calls if c[1]} == {('helper', None, '12')})
        check('a newer one gets the agent vouched for', {c[1:] for c in new.calls if c[1]} == {('helper', 'grant-microsoft-0123456789', '12')})
        check('live status is asked for that agent too', send('/api/live', Grant=KEY, Agent='second')[0] == 200 and {c[1] for s in (old, new) for c in s.calls[-1:]} == {'second'})
        check('the page on the box itself still loads', send('/api/events?from=2026-11-01&to=2026-11-30')[0] == 200)
        grants(row=False)
        check('a box whose gateway row is not written yet keeps its tools', send('/mcp', EVENTS, Agent='anything')[0] == 200)
        check('whatever name it gives', old.calls[-1][1] == 'main')
    finally:
        server.terminate()

    os.environ.update(DATA_DIR=str(folder / 'unit'), WIZARD_GRANTS_FILE=str(file))
    sys.path.insert(0, str(ROOT / 'app'))
    sys.modules.pop('live')  # qa/live.py, not the app's
    import server as calendar
    calendar.socket.gethostbyname_ex = lambda name: (name, [], ['172.30.0.9'])
    calendar.Path = lambda p, real=Path: real(folder / 'route') if str(p) == '/proc/net/route' else real(p)
    (folder / 'route').write_text('Iface Destination Gateway Flags RefCnt Use Metric Mask\n'
                                  'eth0 00000000 01001EAC 0003 0 0 0 00000000\neth0 00001EAC 00000000 0001 0 0 0 0000FFFF\n'
                                  'eth1 00001FAC 00000000 0001 0 0 0 0000FFFF\n')
    for peer, good in (('127.0.0.1', True), ('172.30.0.1', True), ('172.31.0.1', True), ('172.30.0.9', True), ('172.30.0.7', False), ('172.31.0.2', False), ('?', False)):
        check(f'{peer} is the box: {good}', calendar.from_the_box(peer) is good)
    print(json.dumps({'ok': True, 'checks': COUNT[0]}))


if __name__ == '__main__':
    main()
