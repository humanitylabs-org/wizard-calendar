#!/usr/bin/env python3
"""The one event a link names (wizard-os#2017, GET api/event): found in its own source although the kept calendar does not
have it yet; "gone" only when that source answered; a source that is down never empties what Calendar had.

python3 qa/event_link.py
"""
import json
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'qa'))
import live as fakes  # noqa: E402  (qa/live.py's synthetic Google and Microsoft)
del sys.modules['live']  # app/live.py has the same name
data = tempfile.mkdtemp()
g, m = fakes.Fake('google', 'me@gmail.com'), fakes.Fake('microsoft', 'me@outlook.com')
(Path(data) / 'grants.json').write_text(json.dumps({'outgoing': {'wizard-google': 'grant-google-0123456789', 'wizard-microsoft': 'grant-microsoft-0123456789'}}))
os.environ.update(DATA_DIR=data, ICAL_SYNC_INTERVAL='0', CALENDAR_TIMEZONE='Asia/Bangkok', CALENDAR_SOURCES=f'google={g.base},microsoft={m.base}',
                  WIZARD_GRANTS_FILE=str(Path(data) / 'grants.json'))
sys.path.insert(0, str(ROOT / 'app'))
import server  # noqa: E402

CHECKS = []


def check(name, condition):
    assert condition, name
    CHECKS.append(name)


def titles():
    return {e['title'] for e in server.view('2026-11-01', '2026-11-30', server.live.OWNER)['events'] if e['cal'].startswith('live:google')}


def later(seconds=120):
    clock = server.LIVE.clock() + seconds
    server.LIVE.clock = server.LIVE.kept.clock = lambda: clock


had = titles()
old = next(e for e in server.view('2026-11-01', '2026-11-30', server.live.OWNER)['events'] if e['title'] == 'Trip' and e['cal'].startswith('live:google'))
g.events.append({'id': 'just-added', 'calendar_id': 'primary', 'title': 'Google dinner', 'all_day': False,
                 'start': {'date_time': '2026-11-10T19:00:00+07:00', 'time_zone': 'Asia/Bangkok'}, 'end': {'date_time': '2026-11-10T20:00:00+07:00', 'time_zone': 'Asia/Bangkok'}})
new = old['id'].replace('google-3', 'just-added')
check('the kept calendar does not have it yet', 'Google dinner' not in titles())
events, g.events = g.events, []
check('gone: the source answered without it', server.find_event(new, '2026-11-10')['gone'] is True)
check('looking up changes nothing on screen', titles() == had)
g.events = events

calls = g.srv.RequestHandlerClass.do_POST
g.srv.RequestHandlerClass.do_POST = lambda h: h.reply(502, {'error': {'code': 'upstream', 'message': 'Google is down'}})
seen = server.find_event(new, '2026-11-10')
check('a source that fails: neither found nor gone', seen['event'] is None and seen['gone'] is False)
check('another source is not in doubt', server.find_event(new.replace('live:google:me@gmail.com', 'live:microsoft:me@outlook.com'), '2026-11-10')['gone'] is True)
later()
check('events stay while the source fails', titles() == had and server.view('2026-11-01', '2026-11-30', server.live.OWNER)['errors'])
check('an agent never gets kept events', not [e for e in server.view('2026-11-01', '2026-11-30', 'agent:main')['events'] if e['cal'].startswith('live:google')])
later(3600)
check('nor the owner after an hour', not titles())
g.srv.RequestHandlerClass.do_POST = calls
later()
check('back when the source is', 'Google dinner' in titles() and had < titles())
g.srv.RequestHandlerClass.do_POST = lambda h: h.reply(403, {'error': {'code': 'agent_access_denied', 'message': 'No access'}})
later()
check('an account that refuses keeps nothing', not titles())
g.srv.RequestHandlerClass.do_POST = calls
status = g.srv.RequestHandlerClass.do_GET
g.srv.RequestHandlerClass.do_GET = lambda h: h.reply(503, {})
check('the whole app does not answer: not gone', server.find_event(new, '2026-11-10')['gone'] is False)
g.srv.RequestHandlerClass.do_GET = status
later()

seen = server.find_event(new, '2026-11-10')
check('found in its source, with its calendar', seen['event']['title'] == 'Google dinner' and seen['calendar']['id'] == seen['event']['cal'] and not seen['gone'])
check('and the calendar has it on the next read', 'Google dinner' in titles())
g.events = [e for e in g.events if e['id'] != 'google-3']
later()
check('an event deleted at the source goes', 'Trip' not in titles())
made = server.LOCAL.create({'title': 'Dentist', 'start': '2026-11-11T09:00'})
mine = server.LOCAL.where(made['id'])
check('an event on this Wizard', server.find_event(*mine)['event']['title'] == 'Dentist' and server.find_event('local:nope', '2026-11-11')['gone'] is True)
print('PASS ' + '\nPASS '.join(CHECKS), flush=True)
os._exit(0)
