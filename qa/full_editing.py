#!/usr/bin/env python3
"""Edit like Google Calendar (issue 111, switch full-editing), the box half: each guest's answer in the events, search
(GET api/search: off while the switch is off; every word in title, place, notes or guests), and guests forwarded on
create and update. Synthetic fakes only (qa/live.py's Fake), no network.

python3 qa/full_editing.py
"""
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'qa'))
from live import Fake, check, free_port  # noqa: E402


def main():
    g, m = Fake('google', 'me@gmail.com'), Fake('microsoft', 'me@outlook.com')
    g.events.append({'id': 'google-9', 'calendar_id': 'primary', 'title': 'Dentist', 'all_day': False, 'location': 'Sukhumvit 24',
                     'description': 'Bring the x-ray', 'start': {'date_time': '2026-06-30T10:00:00+07:00'},
                     'end': {'date_time': '2026-06-30T11:00:00+07:00'}, 'attendees': [], 'is_organizer': True})
    port, data = free_port(), tempfile.mkdtemp()
    host = f'127.0.0.1:{port}'
    grants = Path(data) / 'grants.json'
    grants.write_text(json.dumps({'outgoing': {'wizard-google': 'grant-google-0123456789', 'wizard-microsoft': 'grant-microsoft-0123456789'}}))
    env = dict(os.environ, PORT=str(port), DATA_DIR=data, ICAL_SYNC_INTERVAL='0', CALENDAR_TIMEZONE='Asia/Bangkok',
               CALENDAR_SOURCES=f'google={g.base},microsoft={m.base}', CALENDAR_DEV_MODE='loopback-single-owner',
               WIZARD_GRANTS_FILE=str(grants), CALENDAR_CONNECTED_ACCOUNTS='off')
    proc = subprocess.Popen([sys.executable, str(ROOT / 'app/server.py')], env=env, cwd=ROOT / 'app')
    try:
        for _ in range(50):
            try:
                urllib.request.urlopen(f'http://{host}/healthz', timeout=1); break
            except OSError:
                time.sleep(.1)
        owner = {'Origin': f'http://{host}', 'Sec-Fetch-Site': 'same-origin', 'X-Wizard-Request': 'calendar'}

        def req(path, body=None, headers=owner):
            h = {'Content-Type': 'application/json', **(headers or {})}
            r = urllib.request.Request(f'http://{host}{path}', data=json.dumps(body).encode() if body is not None else None, headers=h)
            try:
                with urllib.request.urlopen(r, timeout=15) as response:
                    return response.status, json.loads(response.read())
            except urllib.error.HTTPError as exc:
                return exc.code, json.loads(exc.read())

        status, view = req('/api/events?from=2026-10-12&to=2026-12-21&wait=1')
        ev = {e['live']['id']: e for e in view['events'] if e['cal'] == 'live:google:me@gmail.com'}
        people = ev['google-1']['people']
        check('each guest has an answer', [(p['email'], p['response']) for p in people] == [
            ('me@gmail.com', 'accepted'), ('bob@example.com', 'accepted'), ('cara@example.com', 'declined'),
            ('dev@example.com', 'tentative'), ('eve@example.com', 'none')])
        check('the owner and the organiser are marked', people[0]['self'] and people[0]['organizer'] and not people[1]['self'])
        check('an invite names its organiser', [p['email'] for p in ev['google-2']['people'] if p['organizer']] == ['anna@example.com'])
        check('the old guests text stays', ev['google-2']['guests'] == 'Anna')

        status, off = req('/api/search?q=lunch')
        check('search is off while the switch is off', status == 404 and off['code'] == 'switch_off')
        (Path(data) / 'switches.json').write_text(json.dumps({'full-editing': True}))
        status, sw = req('/api/switches', headers={**owner, 'X-Wizard-Switch': '1'})
        entry = next((s for s in sw.get('switches', []) if s['id'] == 'full-editing'), {})
        check('the switch is listed, on, linked to issue 111', entry.get('on') is True and entry.get('issues') == ['humanitylabs-org/wizard-calendar#111']
              and entry.get('default') is False and entry.get('reason') == 'experimental')

        status, found = req('/api/search?q=LUNCH')
        check('title search finds both calendars', status == 200 and sorted(e['id'].split('|')[-1] for e in found['events']) == ['google-2', 'microsoft-2'])
        status, found = req('/api/search?q=cara')
        check('guest search finds the event', sorted(e['id'].split('|')[-1] for e in found['events']) == ['google-1', 'microsoft-1'])
        status, found = req('/api/search?q=sukhumvit%20x-ray')
        check('place + notes words find an event half a year back', [e['id'].split('|')[-1] for e in found['events']] == ['google-9']
              and found['events'][0]['title'] == 'Dentist')
        ids = [e['id'] for e in view['events']]
        status, found = req('/api/search?q=standup')
        check('a hit opens the same event as the grid', all(e['id'] in ids for e in found['events']) and found['events'])
        status, found = req('/api/search?q=nothing-like-this')
        check('no match is an empty list', status == 200 and found['events'] == [])
        status, found = req('/api/search?q=' + 'a' * 201)
        check('a too long search is refused', status == 400)
        status, found = req('/api/search?q=lunch', headers={})
        check('agents cannot search the owner page', status == 403)

        g.calls.clear()
        status, made = req('/api/live/create', {'account': 'live:google:me@gmail.com', 'title': 'Plan', 'start': '2026-12-01T10:00',
                                                'end': '2026-12-01T11:00', 'time_zone': 'Asia/Bangkok', 'attendees': ['bob@example.com', 'zed@example.com']})
        sent = [c[1] for c in g.calls if c[0] == 'calendar_create_event']
        check('guests go with a new event', status == 200 and sent and sent[0]['attendees'] == ['bob@example.com', 'zed@example.com'])
        status, _ = req('/api/live/update', {'account': 'live:google:me@gmail.com', 'calendar_id': 'primary', 'id': 'google-1', 'attendees': ['me@gmail.com', 'bob@example.com']})
        sent = [c[1] for c in g.calls if c[0] == 'calendar_update_event']
        check('removing a guest sends the shorter list', status == 200 and sent and sent[-1]['attendees'] == ['me@gmail.com', 'bob@example.com'])
        status, _ = req('/api/live/update', {'account': 'live:google:me@gmail.com', 'calendar_id': 'primary', 'id': 'google-1', 'attendees': []})
        check('removing every guest is allowed', status == 200 and [c[1] for c in g.calls if c[0] == 'calendar_update_event'][-1]['attendees'] == [])
        status, bad = req('/api/live/update', {'account': 'live:google:me@gmail.com', 'calendar_id': 'primary', 'id': 'google-1', 'attendees': ['not an email']})
        check('a guest must be an email address', status == 400)
    finally:
        proc.kill()
    print('full editing: all checks passed')


if __name__ == '__main__':
    main()
