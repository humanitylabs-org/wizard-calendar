#!/usr/bin/env python3
"""The kept reads behind a quick open (issue 108, app/fresh.py): a fresh answer is reused, an older one answers at once
while one background read replaces it, wait joins that read, and the owner's change (clear) drops what was kept,
including a read that started before the change. Also: Calendar's owner page gets the last read at once and the new
read on its follow-up, while agents always wait for a full read.

python3 qa/quick_open.py
"""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'app'))
sys.path.insert(0, str(ROOT / 'qa'))
from fresh import Fresh  # noqa: E402

CHECKS = []


def check(name, condition):
    assert condition, name
    CHECKS.append(name)


def unit():
    now = [1000.0]
    kept = Fresh(60, stale=3600, clock=lambda: now[0])
    reads = []

    def read(value, gate=None):
        def go():
            reads.append(value)
            if gate:
                gate.wait(5)
            return value
        return go

    check('first read waits for the source', kept.get('k', read('a'), wait=False) == ('a', False) and reads == ['a'])
    now[0] += 30
    check('a fresh answer is reused', kept.get('k', read('b'), wait=False) == ('a', False) and reads == ['a'])
    now[0] += 60
    gate = threading.Event()
    check('an older answer comes at once, marked stale', kept.get('k', read('b', gate), wait=False) == ('a', True))
    check('while it is read again once', kept.get('k', read('c'), wait=False) == ('a', True))
    done = []
    joiner = threading.Thread(target=lambda: done.append(kept.get('k', read('d'), wait=True)))
    joiner.start()
    time.sleep(.1)
    check('wait joins the read under way', not done)
    gate.set()
    joiner.join(5)
    check('and gets the new read', done == [('b', False)] and reads == ['a', 'b'])
    check('the new read is kept', kept.get('k', read('e'), wait=False) == ('b', False))
    now[0] += 7200
    check('too old: read again before answering', kept.get('k', read('f'), wait=False) == ('f', False))

    # The owner changed something while a read was under way: that read is not kept, and the next caller reads anew.
    now[0] += 120
    gate = threading.Event()
    check('stale while re-reading', kept.get('k', read('old', gate), wait=False) == ('f', True))
    kept.clear()
    check('after a change: a new read, never the kept one', kept.get('k', read('new'), wait=False) == ('new', False))
    gate.set()
    time.sleep(.2)
    check('the read from before the change is not kept', kept.get('k', read('x'), wait=False) == ('new', False))

    def boom():
        raise OSError('down')
    try:
        kept.get('other', boom)
        check('a failed read raises', False)
    except OSError:
        check('a failed read raises', True)
    check('and is not kept', kept.get('other', read('ok')) == ('ok', False))


def served():
    """Calendar with slow fake sources: the owner's page answers at once from the last read; agents wait."""
    import live  # noqa: E402  (the fake source apps)
    os.environ['FAKE_SOURCE_DELAY'] = '1'
    g, m = live.Fake('google', 'me@gmail.com'), live.Fake('microsoft', 'me@outlook.com')
    port, data = live.free_port(), tempfile.mkdtemp()
    grants = Path(data) / 'grants.json'
    grants.write_text(json.dumps({'outgoing': {'wizard-google': 'grant-google-0123456789', 'wizard-microsoft': 'grant-microsoft-0123456789'}}))
    env = dict(os.environ, PORT=str(port), DATA_DIR=data, ICAL_SYNC_INTERVAL='0', CALENDAR_TIMEZONE='Asia/Bangkok',
               CALENDAR_SOURCES=f'google={g.base},microsoft={m.base}', CALENDAR_DEV_MODE='loopback-single-owner',
               WIZARD_GRANTS_FILE=str(grants), CALENDAR_REMINDER_TICK='3600', CALENDAR_LIVE_TTL='2')
    proc = subprocess.Popen([sys.executable, str(ROOT / 'app/server.py')], env=env, cwd=ROOT / 'app', stderr=subprocess.DEVNULL)
    owner = {'X-Wizard-Request': 'calendar'}

    def get(path, headers=None):
        t = time.time()
        with urllib.request.urlopen(urllib.request.Request(f'http://127.0.0.1:{port}{path}', headers=headers or {}), timeout=30) as r:
            return json.loads(r.read()), time.time() - t
    try:
        for _ in range(100):
            try:
                urllib.request.urlopen(f'http://127.0.0.1:{port}/healthz', timeout=1)
                break
            except OSError:
                time.sleep(.1)
        win = '/api/events?from=2026-10-12&to=2026-12-21'
        first, took = get(win, owner)
        check('first open of a window reads the sources', not first['stale'] and took >= 1.5 and any(e['title'] == 'Standup' for e in first['events']))
        _, took = get(win, owner)
        check('a re-open within the minute answers at once', took < .5)
        time.sleep(2.2)  # CALENDAR_LIVE_TTL=2: the kept read is now old
        lists = len([c for c in g.calls if c[0] == 'calendar_list_events'])
        again, took = get(win, owner)
        check('an older read answers at once, marked stale', took < .5 and again['stale'] and again['events'] == first['events'])
        g.events = g.events + [dict(g.events[0], id='google-9', title='Added on the phone')]
        after, took = get(win + '&wait=1', owner)
        check('the follow-up brings the new read', not after['stale'] and any(e['title'] == 'Added on the phone' for e in after['events']))
        check('one background read, not two', len([c for c in g.calls if c[0] == 'calendar_list_events']) == lists + 1)
        mcp = json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {'name': 'calendar_events'}}).encode()

        def agent():
            t = time.time()
            with urllib.request.urlopen(urllib.request.Request(f'http://127.0.0.1:{port}/mcp', data=mcp, headers={'Content-Type': 'application/json'}), timeout=30) as r:
                return json.loads(r.read())['result']['content'][0]['text'], time.time() - t
        agent()
        time.sleep(2.2)
        text, took = agent()
        check('agents always wait for a full read', took >= 1 and '"stale": true' not in text and 'Standup' in text)
        fresh, took = get(win + '&fresh=1', owner)
        check('fresh=1 (an account connected) reads the sources again', not fresh['stale'] and took >= 1.5)
    finally:
        proc.kill()


if __name__ == '__main__':
    unit()
    served()
    print(json.dumps({'ok': True, 'checks': len(CHECKS)}))
