#!/usr/bin/env python3
"""Connected-calendar QA: fake Google and Microsoft source apps (synthetic, labelled) speaking wizard.mail-calendar/1,
and a real Calendar server process pointed at them. Nothing talks to Google, Microsoft or Composio.

python3 qa/live.py
"""
import hashlib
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
results = []


def check(name, condition):
    assert condition, name
    results.append(name)


class Fake:
    def __init__(self, sid, email):
        self.sid, self.email, self.calls = sid, email, []
        self.level = 'suggest_only'
        # FAKE_SOURCE_DELAY=<seconds>: each read answers that much later, like a source app reading Google through
        # Composio (issue 108 measures Calendar's open time against it).
        self.delay = float(os.environ.get('FAKE_SOURCE_DELAY') or 0)
        self.suggestions = [{'id': f'sg_{"a" if sid == "google" else "b"}000000000000001', 'tool': 'calendar_create_event', 'action': 'create',
                             'account': email, 'agent': 'agent:main', 'created': '2026-10-31T09:00:00+00:00',
                             'args': {'title': 'Gym', 'start': '2026-11-04T07:00:00+07:00', 'end': '2026-11-04T08:00:00+07:00'}}]
        self.events = [
            {'id': f'{sid}-1', 'calendar_id': 'primary', 'title': 'Standup', 'all_day': False,
             'start': {'date_time': '2026-11-02T09:00:00+07:00', 'time_zone': 'Asia/Bangkok'}, 'end': {'date_time': '2026-11-02T09:15:00+07:00', 'time_zone': 'Asia/Bangkok'},
             # Guests with every answer (issue 111: the sheet lists each one's answer).
             'attendees': [{'email': email, 'self': True, 'organizer': True, 'response': 'accepted'},
                           {'email': 'bob@example.com', 'name': 'Bob', 'response': 'accepted'},
                           {'email': 'cara@example.com', 'name': 'Cara', 'response': 'declined'},
                           {'email': 'dev@example.com', 'response': 'tentative'}, {'email': 'eve@example.com', 'response': 'none'}],
             'is_organizer': True, 'my_response': 'organizer', 'link': 'https://calendar.example/1', 'recurring': True,
             # Contract 1.5 names the series; the Microsoft fake plays a source from before 1.5 (no series_id).
             **({'series_id': 'google-standup'} if sid == 'google' else {})},
            {'id': f'{sid}-2', 'calendar_id': 'primary', 'title': 'Lunch <b>invite</b>', 'all_day': False,
             'start': {'date_time': '2026-11-03T12:00:00', 'time_zone': 'Asia/Bangkok'}, 'end': {'date_time': '2026-11-03T13:00:00', 'time_zone': 'Asia/Bangkok'},
             'attendees': [{'email': email, 'self': True, 'response': 'none'}, {'email': 'anna@example.com', 'name': 'Anna', 'organizer': True, 'response': 'accepted'}],
             'is_organizer': False, 'my_response': 'none', 'link': 'javascript:alert(1)', 'online_meeting': {'url': 'https://meet.example/x'}},
            {'id': f'{sid}-3', 'calendar_id': 'primary', 'title': 'Trip', 'all_day': True, 'start': {'date': '2026-11-06'}, 'end': {'date': '2026-11-08'},
             'by_agent': True,
             # Contract 1.9 (issue 111): the Google fake's trip has its own colour (Tomato), shows Free and is private.
             **({'color': '11', 'busy': False, 'visibility': 'private'} if sid == 'google' else {})},
        ] + ([
            # Contract 1.9 (issue 111): a flight that starts in Bangkok and lands in Tokyo (end in its own zone).
            {'id': 'google-4', 'calendar_id': 'primary', 'title': 'Flight TG 642', 'all_day': False, 'is_organizer': True,
             'start': {'date_time': '2026-11-12T10:00:00+07:00', 'time_zone': 'Asia/Bangkok'},
             'end': {'date_time': '2026-11-12T17:30:00+09:00', 'time_zone': 'Asia/Tokyo'}}] if sid == 'google' else [])
        fake = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def reply(self, status, value):
                raw = json.dumps(value).encode()
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                time.sleep(fake.delay)
                assert not self.headers.get('Origin') and not self.headers.get('Cookie')
                # FAKE_SIGNIN_DIR=<dir> (issue 119): the app is installed but has no account until <dir>/<sid> exists,
                # like James's box, where calendars came only through Connected accounts until he connected Google.
                gate = os.environ.get('FAKE_SIGNIN_DIR')
                if gate and not (Path(gate) / sid).exists():
                    return self.reply(200, {'accounts': [], 'calendar_access': {'level': fake.level, 'label': fake.level},
                                            'mail_calendar': {'contract': 'wizard.mail-calendar/1', 'features': []}})
                self.reply(200, {'accounts': [{'email': fake.email, 'status': 'active', 'services': ['gmail' if sid == 'google' else 'mail', 'calendar'], 'via': 'composio'}],
                                 'calendar_access': {'level': fake.level, 'label': fake.level},
                                 # Contract 1.8 (issue 111): the Google fake can save without mailing guests; Outlook can't.
                                 'mail_calendar': {'contract': 'wizard.mail-calendar/1', 'features': ['send_updates', 'color', 'busy', 'visibility', 'reminders', 'meet', 'end_time_zone', 'recurrence', 'series_move_day', 'following'] if sid == 'google'
                                                  # Outlook (wizard-microsoft 1.9): one reminder, no colour, no zones.
                                                  else ['busy', 'visibility', 'reminders', 'reminders_one', 'meet']}})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                tool = self.path.rsplit('/', 1)[1]
                if tool in ('calendar_list_events', 'calendar_suggestions'):
                    time.sleep(fake.delay)
                grant = self.headers.get('X-Wizard-Grant')
                fake.calls.append((tool, body, self.headers.get('X-Wizard-Agent'), grant))
                owner = grant == f'grant-{sid}-0123456789'
                if tool == 'calendar_suggestions':
                    return self.reply(200, {'suggestions': fake.suggestions}) if owner else self.reply(403, {'error': {'code': 'agent_access_denied', 'message': 'no'}})
                if tool in ('calendar_suggestion_approve', 'calendar_suggestion_dismiss'):
                    if not owner:
                        return self.reply(403, {'error': {'code': 'agent_approve_refused', 'message': 'Only the owner approves.'}})
                    fake.suggestions = [x for x in fake.suggestions if x['id'] != body.get('id')]
                    return self.reply(200, {'approved' if tool.endswith('approve') else 'dismissed': True})
                if tool == 'calendar_list_events' and fake.level == 'no_access' and not owner:
                    return self.reply(403, {'error': {'code': 'agent_access_denied', 'message': 'Agent access to the calendar is No access.'}})
                if tool == 'calendar_list_events':
                    return self.reply(200, {'events': fake.events, 'next_page_token': None})
                if tool == 'calendar_create_event':
                    return self.reply(200, {'created': True, 'event': {'id': 'new-1'}})
                if tool in ('calendar_update_event', 'calendar_delete_event', 'calendar_respond'):
                    if body.get('id') == 'missing':
                        return self.reply(404, {'error': {'code': 'not_found', 'message': 'That event is gone.'}})
                    return self.reply(200, {'ok': True})
                self.reply(404, {'error': {'code': 'not_found', 'message': 'no'}})

        self.srv = ThreadingHTTPServer(('127.0.0.1', 0), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.base = f'http://127.0.0.1:{self.srv.server_address[1]}'


def free_port():
    s = socket.socket(); s.bind(('127.0.0.1', 0)); port = s.getsockname()[1]; s.close(); return port


def main():
    g, m = Fake('google', 'me@gmail.com'), Fake('microsoft', 'me@outlook.com')
    port, data = free_port(), tempfile.mkdtemp()
    host = f'127.0.0.1:{port}'
    grants = Path(data).parent / f'grants-{port}.json'
    env = dict(os.environ, PORT=str(port), DATA_DIR=data, ICAL_SYNC_INTERVAL='0', CALENDAR_TIMEZONE='Asia/Bangkok',
               CALENDAR_SOURCES=f'google={g.base},microsoft={m.base}', CALENDAR_DEV_MODE='loopback-single-owner',
               WIZARD_GRANTS_FILE=str(grants))
    proc = subprocess.Popen([sys.executable, str(ROOT / 'app/server.py')], env=env, cwd=ROOT / 'app')
    try:
        for _ in range(50):
            try:
                urllib.request.urlopen(f'http://{host}/healthz', timeout=1); break
            except OSError:
                time.sleep(.1)

        def req(path, body=None, headers=None):
            h = {'Content-Type': 'application/json', **(headers or {})}
            r = urllib.request.Request(f'http://{host}{path}', data=json.dumps(body).encode() if body is not None else None, headers=h)
            try:
                with urllib.request.urlopen(r, timeout=15) as response:
                    return response.status, json.loads(response.read())
            except urllib.error.HTTPError as exc:
                return exc.code, json.loads(exc.read())

        owner = {'Origin': f'http://{host}', 'Sec-Fetch-Site': 'same-origin', 'X-Wizard-Request': 'calendar'}
        status, health = req('/healthz')
        version = next(l.split("'")[1] for l in (ROOT / 'app/server.py').read_text().splitlines() if l.startswith('VERSION = '))
        check('health reports the version', status == 200 and health['version'] == version)
        status, live = req('/api/live')
        check('both sources connected', status == 200 and live['connected'] and len(live['sources']) == 2)
        status, view = req('/api/events?from=2026-10-12&to=2026-12-21')
        check('events load', status == 200, )
        cals = [c for c in view['calendars'] if c.get('live') and not c.get('local')]
        check('one live calendar per account', sorted(c['id'] for c in cals) == ['live:google:me@gmail.com', 'live:microsoft:me@outlook.com'])
        check('mode is live', view['mode'] == 'live' and view['liveRange'] == ['2026-10-12', '2026-12-21'])
        ev = {e['live']['id']: e for e in view['events'] if e['cal'] == 'live:google:me@gmail.com'}
        check('timed event keeps its offset', ev['google-1']['start'] == '2026-11-02T09:00:00+07:00' and not ev['google-1']['allDay'])
        check('local time gets the zone', ev['google-2']['start'] == '2026-11-03T12:00:00+07:00')
        check('all-day stays dates', ev['google-3']['allDay'] and ev['google-3']['start'] == '2026-11-06' and ev['google-3']['end'] == '2026-11-08')
        check('invite flags', ev['google-2']['live']['invited'] and ev['google-2']['live']['my_response'] == 'none' and ev['google-1']['live']['is_organizer'])
        check('unsafe link dropped, meeting kept', ev['google-2']['link'] == '' and ev['google-2']['meet'] == 'https://meet.example/x')
        check('guests are plain text', ev['google-2']['guests'] == 'Anna')
        check('an agent-made event says so (issue 29)', ev['google-3']['live']['by_agent'] is True and ev['google-1']['live']['by_agent'] is False)
        listed = [c for c in g.calls if c[0] == 'calendar_list_events'][-1]
        check('asks the source for the window', listed[1]['time_min'] == '2026-10-12T00:00:00Z' and listed[1]['time_max'] == '2026-12-21T00:00:00Z' and listed[2] == 'main')
        status, _ = req('/api/events?from=2026-12-21&to=2026-10-12')
        check('bad range refused', status == 400)
        status, mcp = req('/mcp', {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {'name': 'calendar_events'}})
        check('agent reads live events (read only)', 'Standup' in mcp['result']['content'][0]['text'])
        status, tools = req('/mcp', {'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list'})
        check('agent has no write tool for Google/Microsoft (only this Wizard\'s calendar and time zone tools)', [t['name'] for t in tools['result']['tools'] if not t['name'].startswith('local_calendar_')] == ['calendar_events', 'calendar_time_zone'])

        grants.write_text(json.dumps({'incoming': [{'from': 'host:agent-service', 'sha256': hashlib.sha256(b'gateway-key-0123456789').hexdigest()}]}))
        status, mcp = req('/mcp', {'jsonrpc': '2.0', 'id': 3, 'method': 'tools/call', 'params': {'name': 'calendar_events'}}, {'X-Wizard-Agent': 'helper', 'X-Wizard-Grant': 'gateway-key-0123456789'})
        check('agent name passed on, without a grant for the source no claim to one', [c for c in g.calls if c[0] == 'calendar_list_events'][-1][2:] == ('helper', None))
        check('agents see no suggestions', json.loads(mcp['result']['content'][0]['text'])['suggestions'] == [])

        body = {'account': 'live:microsoft:me@outlook.com', 'title': 'Dentist', 'start': '2026-11-05T10:00', 'end': '2026-11-05T11:00', 'time_zone': 'Asia/Bangkok', 'location': 'Soi 24'}
        # Without its App Manager grant Calendar refuses the owner's change (it would only become a suggestion).
        status, value = req('/api/live/create', body, owner)
        check('no grant: owner change refused clearly', status == 403 and value['code'] == 'owner_not_recognised')
        grants.write_text(json.dumps({'outgoing': {'wizard-google': 'grant-google-0123456789', 'wizard-microsoft': 'grant-microsoft-0123456789'}}))
        status, view = req('/api/events?from=2026-10-12&to=2026-12-21', None, {'X-Wizard-Request': 'calendar'})
        check('owner page reads with the grant', [c for c in g.calls if c[0] == 'calendar_list_events'][-1][3] == 'grant-google-0123456789')
        check('owner sees both suggestions', sorted(x['source'] for x in view['suggestions']) == ['google', 'microsoft']
              and view['suggestions'][0]['title'] == 'Gym' and view['suggestions'][0]['account'].startswith('live:'))
        reads = len([c for c in g.calls + m.calls if c[0] == 'calendar_list_events'])
        status, value = req('/api/live/suggestions', None, {'X-Wizard-Request': 'calendar'})
        check('open page polls suggestions alone', status == 200 and sorted(x['source'] for x in value['suggestions']) == ['google', 'microsoft']
              and value['suggestions'] == view['suggestions'])
        check('polling reads no calendars', len([c for c in g.calls + m.calls if c[0] == 'calendar_list_events']) == reads)
        check('polling reads with the grant', [c for c in g.calls if c[0] == 'calendar_suggestions'][-1][3] == 'grant-google-0123456789')
        for name, headers in (('agents', {}), ('bearer', {'X-Wizard-Request': 'calendar', 'Authorization': 'Bearer x'}),
                              ('cross-site', {'X-Wizard-Request': 'calendar', 'Sec-Fetch-Site': 'cross-site'})):
            status, value = req('/api/live/suggestions', None, headers)
            check(f'suggestion poll refused: {name}', status == 403 and (value.get('code') == 'owner_only' or value.get('error') == 'untrusted_host_or_site'))
        check('agent levels shown', {a['source']: a['level'] for a in view['agentAccess']} == {'google': 'suggest_only', 'microsoft': 'suggest_only'})
        sg = [x for x in view['suggestions'] if x['source'] == 'google'][0]
        status, value = req('/api/live/suggestions/approve', {'source': 'google', 'id': sg['id']}, {k: v for k, v in owner.items() if k != 'Origin'})
        check('approve needs the owner page', status == 403)
        status, value = req('/api/live/suggestions/approve', {'source': 'google', 'id': sg['id']}, {**owner, 'Authorization': 'Bearer x'})
        check('approve refuses bearer callers', status == 403)
        status, value = req('/api/live/suggestions/approve', {'source': 'google', 'id': 'sg_nope'}, owner)
        check('bad suggestion id refused', status == 400)
        status, value = req('/api/live/suggestions/approve', {'source': 'google', 'id': sg['id']}, owner)
        check('approve goes to Google with the grant', status == 200 and value['approved']
              and [c for c in g.calls if c[0] == 'calendar_suggestion_approve'][-1][1:] == ({'id': sg['id']}, None, 'grant-google-0123456789'))
        sm = [x for x in view['suggestions'] if x['source'] == 'microsoft'][0]
        status, value = req('/api/live/suggestions/dismiss', {'source': 'microsoft', 'id': sm['id']}, owner)
        check('dismiss goes to Microsoft with the grant', status == 200 and value['dismissed'] and not m.suggestions)
        status, view = req('/api/events?from=2026-10-12&to=2026-12-21', None, {'X-Wizard-Request': 'calendar'})
        check('handled suggestions are gone', view['suggestions'] == [])
        g.level = 'no_access'
        status, mcp = req('/mcp', {'jsonrpc': '2.0', 'id': 4, 'method': 'tools/call', 'params': {'name': 'calendar_events'}})
        check('No access: the agent gets nothing, snapshot included', mcp['result']['isError'] and 'No access' in mcp['result']['content'][0]['text'])
        g.level = 'suggest_only'
        for name, headers in (('no origin', {}), ('other origin', {**owner, 'Origin': 'https://evil.example'}), ('cross-site', {**owner, 'Sec-Fetch-Site': 'cross-site'}),
                              ('no app header', {k: v for k, v in owner.items() if k != 'X-Wizard-Request'})):
            status, value = req('/api/live/create', body, headers)
            check(f'write refused: {name}', status == 403)
        check('nothing written yet', not [c for c in m.calls if c[0] == 'calendar_create_event'])
        status, value = req('/api/live/create', body, owner)
        check('create goes to Microsoft', status == 200 and value['created'])
        check('the owner change carries the grant', [c for c in m.calls if c[0] == 'calendar_create_event'][-1][3] == 'grant-microsoft-0123456789')
        sent = [c for c in m.calls if c[0] == 'calendar_create_event'][-1][1]
        check('create arguments', sent == {'account': 'me@outlook.com', 'title': 'Dentist', 'start': '2026-11-05T10:00:00', 'end': '2026-11-05T11:00:00', 'location': 'Soi 24', 'time_zone': 'Asia/Bangkok'})
        for bad in ({**body, 'title': ' '}, {**body, 'end': '2026-11-05'}, {**body, 'end': '2026-11-04T10:00'}, {**body, 'account': 'live:yahoo:me@yahoo.com'},
                    {**body, 'start': 'tomorrow'}, {**body, 'attendees': ['nope']}):
            status, value = req('/api/live/create', bad, owner)
            check(f'invalid create refused: {value.get("code")}', status == 400)
        target = {'account': 'live:google:me@gmail.com', 'calendar_id': 'primary', 'id': 'google-1'}
        status, value = req('/api/live/update', {**target, 'title': 'Standup (moved)', 'start': '2026-11-02T09:30', 'end': '2026-11-02T09:45', 'time_zone': 'Asia/Bangkok'}, owner)
        check('update', status == 200 and [c for c in g.calls if c[0] == 'calendar_update_event'][-1][1]['title'] == 'Standup (moved)')
        status, value = req('/api/live/update', target, owner)
        check('empty update refused', status == 400)
        status, view = req('/api/events?from=2026-10-13&to=2026-12-21')
        standup = {e['id']: e for e in view['events']}
        check('a repeat carries its series (1.5)', standup['live:google:me@gmail.com|primary|google-1']['live']['series_id'] == 'google-standup'
              and standup['live:microsoft:me@outlook.com|primary|microsoft-1']['live']['series_id'] == '')
        series = {**target, 'id': 'google-standup', 'scope': 'series', 'shift_start_minutes': 60, 'shift_end_minutes': 60}
        status, value = req('/api/live/update', series, owner)
        sent = [c for c in g.calls if c[0] == 'calendar_update_event'][-1]
        check('All events: every repeat moves through the source', status == 200 and value == {'updated': True, 'scope': 'series'} and sent[1] == {
            'account': 'me@gmail.com', 'calendar_id': 'primary', 'id': 'google-standup', 'scope': 'series', 'shift_start_minutes': 60, 'shift_end_minutes': 60}
            and sent[3] == 'grant-google-0123456789')
        status, value = req('/api/live/update', {**series, 'shift_start_minutes': 0, 'shift_end_minutes': 30, 'title': 'ignored'}, owner)
        sent = [c for c in g.calls if c[0] == 'calendar_update_event'][-1][1]
        check('series resize sends only the end shift, nothing else', status == 200 and sent == {
            'account': 'me@gmail.com', 'calendar_id': 'primary', 'id': 'google-standup', 'scope': 'series', 'shift_end_minutes': 30})
        n = len([c for c in g.calls if c[0] == 'calendar_update_event'])
        for bad in ({**series, 'shift_start_minutes': 10081}, {**series, 'shift_start_minutes': '60'}, {**series, 'shift_end_minutes': True},
                    {**series, 'shift_start_minutes': 0, 'shift_end_minutes': 0}):
            status, value = req('/api/live/update', bad, owner)
            check(f'bad series shift refused: {value.get("code")}', status == 400)
        check('refused series shifts reach no source', len([c for c in g.calls if c[0] == 'calendar_update_event']) == n)
        status, value = req('/api/live/respond', {**target, 'id': 'google-2', 'response': 'accepted'}, owner)
        check('answer an invite', status == 200 and [c for c in g.calls if c[0] == 'calendar_respond'][-1][1]['response'] == 'accepted')
        status, value = req('/api/live/respond', {**target, 'response': 'maybe'}, owner)
        check('bad answer refused', status == 400)
        status, value = req('/api/live/delete', {**target, 'id': 'missing'}, owner)
        check('source errors pass through', status == 404 and value['error'] == 'That event is gone.')
        status, value = req('/api/live/delete', target, owner)
        check('delete', status == 200 and value['deleted'])

        g.srv.shutdown(); g.srv.server_close()
        status, view = req('/api/events?from=2026-10-13&to=2026-12-21')
        check('one source down: the other still shows', status == 200 and [c['id'] for c in view['calendars'] if c.get('live') and not c.get('local')] == ['live:microsoft:me@outlook.com'])
        status, live = req('/api/live')
        check('down source reported', not [s for s in live['sources'] if s['id'] == 'google'][0]['available'])
        status, page = 200, urllib.request.urlopen(f'http://{host}/connect.js').read().decode()
        check('connect sheet served', 'WizardConnect' in page)
    finally:
        proc.terminate(); proc.wait(5)
    print(json.dumps({'ok': True, 'checks': len(results)}))


if __name__ == '__main__':
    main()
