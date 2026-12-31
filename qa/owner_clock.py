#!/usr/bin/env python3
"""Calendar follows the owner's one time zone (wizard-os#1948).

python3 qa/owner_clock.py

The real server with the App Manager's owner-clock.json beside its grants: the page, the agent's list and "today" use
that zone, a change counts without a restart, and without a usable file the install's own zone counts.
"""
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'app'))
import local_cal  # noqa: E402
import reminders  # noqa: E402

checks = []


def check(cond, name):
    if not cond:
        raise SystemExit(f'FAIL {name}')
    checks.append(name)


with socket.socket() as s:
    s.bind(('127.0.0.1', 0))
    port = s.getsockname()[1]
with tempfile.TemporaryDirectory() as tmp:
    clock = Path(tmp) / 'wizard' / 'owner-clock.json'
    clock.parent.mkdir()
    env = {**os.environ, 'PORT': str(port), 'DATA_DIR': tmp + '/data', 'CALENDAR_LIVE': 'off', 'CALENDAR_TIMEZONE': 'Asia/Bangkok',
           'WIZARD_GRANTS_FILE': str(clock.parent / 'grants.json')}
    server = subprocess.Popen([sys.executable, str(ROOT / 'app/server.py')], env=env, stderr=subprocess.DEVNULL)

    def zone():
        with urllib.request.urlopen(f'http://127.0.0.1:{port}/api/events', timeout=5) as r:
            return json.load(r)['timezone']

    def put(zone_name, schema='wizard.owner-clock/1'):
        clock.write_text(json.dumps({'schema': schema, 'time_zone': zone_name}))

    try:
        for _ in range(50):
            try:
                check(zone() == 'Asia/Bangkok', 'without a file the install zone counts')
                break
            except OSError:
                time.sleep(0.1)
        put('America/New_York')
        check(zone() == 'America/New_York', "the owner's zone counts at once")
        body = {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {'name': 'local_calendar_list', 'arguments': {}}}
        req = urllib.request.Request(f'http://127.0.0.1:{port}/mcp', json.dumps(body).encode(), {'Content-Type': 'application/json'})
        with urllib.request.urlopen(req, timeout=5) as r:
            text = r.read().decode()
        check('America/New_York' in text and 'Bangkok' not in text, 'the agent reads the same zone')
        put('Europe/Lisbon')
        check(zone() == 'Europe/Lisbon', 'a change counts without a restart')
        for bad in (('Not/AZone',), ('',), (7,), ('Asia/Tokyo', 'other/1')):
            put(*bad)
            check(zone() == 'Asia/Bangkok', f'unusable file {bad} falls back')
    finally:
        server.terminate()
        server.wait(5)

now = ['Asia/Bangkok']
for thing in (local_cal.Local(dict, None, lambda: now[0]), reminders.Reminders('/nonexistent', None, lambda: now[0])):
    now[0] = 'Asia/Bangkok'
    check(thing.tz == 'Asia/Bangkok', f'{type(thing).__name__} takes a changing zone')
    now[0] = 'America/New_York'
    check(thing.tz == 'America/New_York', f'{type(thing).__name__} follows it')
print(f'{len(checks)} checks passed')
