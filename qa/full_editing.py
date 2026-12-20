#!/usr/bin/env python3
"""Edit like Google Calendar (issue 111, switch full-editing), the box half: each guest's answer in the events, search
(GET api/search: off while the switch is off; every word in title, place, notes or guests), and the owner's Send /
Don't send (contract 1.8 send_updates) passed to the source app, and event details (contract 1.9: colour, Busy / Free,
visibility, reminders, Google Meet) read and written. Synthetic fakes only (qa/live.py's Fake), no network.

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
        status, off = req('/api/live/move', {'from': {'account': 'live:google:me@gmail.com', 'calendar_id': 'primary', 'id': 'google-9'},
                                             'account': 'live:microsoft:me@outlook.com', 'title': 'x', 'start': '2026-06-30', 'end': '2026-07-01'})
        check('moving is off while the switch is off', status == 404 and off['code'] == 'switch_off' and not [c for c in g.calls + m.calls if c[0] not in ('calendar_list_events', 'calendar_suggestions')])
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

        cals = {c['id']: c for c in view['calendars']}
        check('Google can skip guest mail, Outlook cannot', cals['live:google:me@gmail.com']['sendUpdates'] is True
              and cals['live:microsoft:me@outlook.com']['sendUpdates'] is False)
        g.calls.clear()
        G = {'account': 'live:google:me@gmail.com', 'calendar_id': 'primary'}
        status, _ = req('/api/live/create', {'account': G['account'], 'title': 'Plan', 'start': '2026-12-01T10:00', 'end': '2026-12-01T11:00',
                                             'time_zone': 'Asia/Bangkok', 'attendees': ['bob@example.com'], 'send_updates': 'none'})
        status2, _ = req('/api/live/update', {**G, 'id': 'google-1', 'attendees': ['me@gmail.com', 'zed@example.com'], 'send_updates': 'all'})
        status3, _ = req('/api/live/update', {**G, 'id': 'google-1', 'scope': 'series', 'shift_start_minutes': 30, 'shift_end_minutes': 30, 'send_updates': 'none'})
        status4, _ = req('/api/live/delete', {**G, 'id': 'google-1', 'send_updates': 'none'})
        sent = [(c[0], c[1].get('send_updates'), c[1].get('attendees')) for c in g.calls if c[0] != 'calendar_list_events']
        check('Send / Don\'t send reaches the source on create, edit, series move and delete',
              (status, status2, status3, status4) == (200, 200, 200, 200) and sent == [
                  ('calendar_create_event', 'none', ['bob@example.com']), ('calendar_update_event', 'all', ['me@gmail.com', 'zed@example.com']),
                  ('calendar_update_event', 'none', None), ('calendar_delete_event', 'none', None)])
        g.calls.clear()
        status, _ = req('/api/live/delete', {**G, 'id': 'google-1'})
        check('without a choice nothing extra is sent (the source default)', status == 200 and 'send_updates' not in g.calls[-1][1])
        status, bad = req('/api/live/update', {**G, 'id': 'google-1', 'title': 'x', 'send_updates': 'some'})
        check('an unknown choice is refused', status == 400 and bad['code'] == 'invalid_send_updates')
        status, bad = req('/api/live/update', {**G, 'id': 'google-1', 'send_updates': 'none'})
        check('a choice alone is not a change', status == 400 and bad['code'] == 'nothing_to_change')

        # Contract 1.9: event details read and written.
        check('Google lists the details it can write, Outlook its own', cals['live:google:me@gmail.com']['features'] == ['busy', 'color', 'end_time_zone', 'following', 'meet', 'recurrence', 'reminders', 'series_move_day', 'visibility']
              and cals['live:microsoft:me@outlook.com']['features'] == ['busy', 'meet', 'reminders', 'reminders_one', 'visibility'])
        trip = ev['google-3']
        check('an event carries its colour, Free and Private', (trip['color_id'], trip['busy'], trip['visibility']) == ('11', False, 'private')
              and (ev['google-1']['color_id'], ev['google-1']['busy'], ev['google-1']['visibility']) == ('', True, 'default'))
        g.calls.clear()
        status, _ = req('/api/live/create', {'account': G['account'], 'title': 'Call', 'start': '2026-12-02T10:00', 'end': '2026-12-02T11:00',
                                             'time_zone': 'Asia/Bangkok', 'color': '5', 'busy': False, 'visibility': 'public',
                                             'reminders': [30, 1440], 'add_meet': True})
        status2, _ = req('/api/live/update', {**G, 'id': 'google-1', 'reminders': []})
        status3, _ = req('/api/live/update', {**G, 'id': 'google-1', 'color': '', 'reminders': 'default'})
        sent = [c[1] for c in g.calls if c[0] != 'calendar_list_events']
        check('details reach the source on create and edit', (status, status2, status3) == (200, 200, 200)
              and {k: sent[0].get(k) for k in ('color', 'busy', 'visibility', 'reminders', 'add_meet')}
              == {'color': '5', 'busy': False, 'visibility': 'public', 'reminders': [30, 1440], 'add_meet': True}
              and sent[1]['reminders'] == [] and 'color' not in sent[1] and (sent[2]['color'], sent[2]['reminders']) == ('', 'default'))
        for bad_body, code in (({'color': '12'}, 'invalid_color'), ({'busy': 'no'}, 'invalid_busy'), ({'visibility': 'secret'}, 'invalid_visibility'),
                               ({'reminders': [1, 2, 3, 4, 5, 6]}, 'invalid_reminders'), ({'reminders': [-1]}, 'invalid_reminders'),
                               ({'add_meet': 'yes'}, 'invalid_add_meet')):
            status, bad = req('/api/live/update', {**G, 'id': 'google-1', **bad_body})
            check(f'refused: {bad_body}', status == 400 and bad['code'] == code)

        # Part 12: a flight from Bangkok to Tokyo; the end is compared as a moment, not as wall-clock text.
        flight = ev['google-4']
        check('the end keeps its own zone', (flight['live']['time_zone'], flight['live']['end_time_zone']) == ('Asia/Bangkok', 'Asia/Tokyo'))
        g.calls.clear()
        base = {'account': G['account'], 'title': 'Flight', 'start': '2026-12-03T10:00', 'time_zone': 'Asia/Bangkok'}
        status, _ = req('/api/live/create', {**base, 'end': '2026-12-03T17:30', 'end_time_zone': 'Asia/Tokyo'})
        check('an end in another zone reaches the source', status == 200 and (g.calls[-1][1]['time_zone'], g.calls[-1][1]['end_time_zone']) == ('Asia/Bangkok', 'Asia/Tokyo'))
        status, bad = req('/api/live/create', {**base, 'end': '2026-12-03T11:30', 'end_time_zone': 'Asia/Tokyo'})
        check('11:30 Tokyo is before 10:00 Bangkok: refused', status == 400 and bad['code'] == 'invalid_time')
        status, _ = req('/api/live/create', {**base, 'time_zone': 'Asia/Tokyo', 'end': '2026-12-03T09:30', 'end_time_zone': 'Asia/Bangkok'})
        check('10:00 Tokyo to 09:30 Bangkok is 90 minutes: allowed', status == 200)
        status, bad = req('/api/live/create', {**base, 'end': '2026-12-03T17:30', 'end_time_zone': 'Mars/Olympus'})
        check('an unknown end zone is refused', status == 400 and bad['code'] == 'invalid_time_zone')
        status, bad = req('/api/live/create', {**base, 'time_zone': 'Mars/Olympus', 'end': '2026-12-03T11:00'})
        check('an unknown start zone alone is refused too', status == 400 and bad['code'] == 'invalid_time_zone')

        # Part 1 (contract 1.10): repeats on Google: a new weekly event, a series' rule changed, a bad rule refused.
        g.calls.clear()
        status, _ = req('/api/live/create', {**base, 'end': '2026-12-03T11:00', 'recurrence': ['RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR;UNTIL=20270131T165900Z']})
        check('a repeat reaches the source on create', status == 200 and g.calls[-1][1]['recurrence'] == ['RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR;UNTIL=20270131T165900Z'])
        status, _ = req('/api/live/update', {**G, 'id': 'google-1', 'scope': 'series', 'title': 'Standup', 'recurrence': ['RRULE:FREQ=DAILY']})
        last = g.calls[-1][1]
        check('a series rule change goes to the series, with no time shift', status == 200 and last['scope'] == 'series'
              and last['recurrence'] == ['RRULE:FREQ=DAILY'] and last['title'] == 'Standup' and 'shift_start_minutes' not in last)
        status, _ = req('/api/live/update', {**G, 'id': 'google-1', 'scope': 'series', 'recurrence': []})
        check('[] stops a series repeating', status == 200 and g.calls[-1][1]['recurrence'] == [])
        status, bad = req('/api/live/create', {**base, 'end': '2026-12-03T11:00', 'recurrence': ['RRULE:FREQ=WEEKLY<script>']})
        check('a bad rule is refused', status == 400 and bad['code'] == 'invalid_recurrence')
        status, bad = req('/api/live/update', {**G, 'id': 'google-1', 'scope': 'series'})
        check('a series save with nothing to change is refused', status == 400 and bad['code'] == 'nothing_to_change')

        # Part 3 (contract 1.12): This and following, and Edit > All events with details only.
        g.calls.clear()
        status, _ = req('/api/live/update', {**G, 'id': 'google-1', 'scope': 'series', 'title': 'Standup', 'color': '3', 'busy': False, 'send_updates': 'none'})
        last = g.calls[-1][1]
        check('every repeat\'s details go to the series', status == 200 and (last['scope'], last['title'], last['color'], last['busy'], last['send_updates'])
              == ('series', 'Standup', '3', False, 'none') and 'shift_start_minutes' not in last)
        status, value = req('/api/live/update', {**G, 'id': 'google-1', 'scope': 'following', 'title': 'Standup (new room)',
                                                 'start': '2026-11-10T10:00', 'end': '2026-11-10T10:15', 'time_zone': 'Asia/Bangkok'})
        last = g.calls[-1][1]
        check('This and following reaches the source with this repeat\'s new times', status == 200 and value.get('scope') == 'following'
              and (last['scope'], last['id'], last['title'], last['start'], last['time_zone']) == ('following', 'google-1', 'Standup (new room)', '2026-11-10T10:00:00', 'Asia/Bangkok'))
        status, _ = req('/api/live/update', {**G, 'id': 'google-1', 'scope': 'following', 'recurrence': ['RRULE:FREQ=DAILY;COUNT=3']})
        check('a new rule from here on', status == 200 and (g.calls[-1][1]['scope'], g.calls[-1][1]['recurrence']) == ('following', ['RRULE:FREQ=DAILY;COUNT=3']))
        sent = []
        for scope in ('following', 'series', None):
            status, value = req('/api/live/delete', {**G, 'id': 'google-1', **({'scope': scope} if scope else {}), 'send_updates': 'none'})
            sent.append((status, g.calls[-1][1].get('scope'), g.calls[-1][1].get('send_updates')))
        check('delete this and following, every repeat, or only this one', sent == [(200, 'following', 'none'), (200, 'series', 'none'), (200, None, 'none')])
        status, bad = req('/api/live/delete', {**G, 'id': 'google-1', 'scope': 'later'})
        check('an unknown delete scope is refused', status == 400 and bad['code'] == 'invalid_scope')

        # Part 8: move an event to another calendar (another account): added there, then removed here.
        WRITES = ('calendar_create_event', 'calendar_update_event', 'calendar_delete_event')
        g.calls.clear(); m.calls.clear()
        dentist = {'title': 'Dentist', 'start': '2026-06-30T10:00', 'end': '2026-06-30T11:00', 'time_zone': 'Asia/Bangkok',
                   'location': 'Sukhumvit 24', 'description': 'Bring the x-ray'}
        status, value = req('/api/live/move', {'from': {**G, 'id': 'google-9'}, 'account': 'live:microsoft:me@outlook.com', **dentist,
                                               'attendees': ['bob@example.com'], 'busy': False, 'send_updates': 'none'})
        made, gone = [c for c in m.calls if c[0] in WRITES], [c for c in g.calls if c[0] in WRITES]
        check('Google -> Outlook: created on Outlook with the fields, then deleted on Google', status == 200 and value['moved'] is True
              and [c[0] for c in made] == ['calendar_create_event'] and made[0][1]['title'] == 'Dentist' and made[0][1]['attendees'] == ['bob@example.com']
              and made[0][1]['busy'] is False and made[0][1]['location'] == 'Sukhumvit 24'
              and [(c[0], c[1]['id'], c[1].get('send_updates')) for c in gone] == [('calendar_delete_event', 'google-9', 'none')])
        g.calls.clear()
        status, value = req('/api/live/move', {'from': {**G, 'id': 'google-9'}, 'account': 'local', **dentist, 'attendees': ['bob@example.com']})
        status2, view = req('/api/events?from=2026-06-29&to=2026-07-02&wait=1')
        here = [e for e in view['events'] if e['cal'] == 'local' and e['title'] == 'Dentist']
        check('Google -> this Wizard: kept here, removed on Google', status == 200 and len(here) == 1 and here[0]['location'] == 'Sukhumvit 24'
              and [(c[0], c[1]['id']) for c in g.calls if c[0] in WRITES] == [('calendar_delete_event', 'google-9')])
        g.calls.clear()
        status, value = req('/api/live/move', {'from': {'account': 'local', 'id': here[0]['live']['id']}, 'account': G['account'], **dentist})
        status2, view = req('/api/events?from=2026-06-29&to=2026-07-02&wait=1')
        check('this Wizard -> Google: created on Google, gone from here', status == 200
              and [c[0] for c in g.calls if c[0] in WRITES] == ['calendar_create_event']
              and not [e for e in view['events'] if e['cal'] == 'local' and e['title'] == 'Dentist'])
        g.calls.clear(); m.calls.clear()
        status, bad = req('/api/live/move', {'from': {**G, 'id': 'missing'}, 'account': 'live:microsoft:me@outlook.com', **dentist})
        made = [c for c in m.calls if c[0] in WRITES]
        check('a failed removal takes the new copy away again', status == 404 and bad['code'] == 'not_found'
              and [(c[0], c[1].get('id')) for c in made] == [('calendar_create_event', None), ('calendar_delete_event', 'new-1')])
        for bad_body in ({'account': G['account']}, {'account': 'live:microsoft:me@outlook.com', 'from': 'x'}):
            status, bad = req('/api/live/move', {'from': {**G, 'id': 'google-9'}, **dentist, **bad_body})
            check(f'refused: {bad_body}', status == 400 and bad['code'] == 'invalid_move')
    finally:
        proc.kill()
    print('full editing: all checks passed')


if __name__ == '__main__':
    main()
