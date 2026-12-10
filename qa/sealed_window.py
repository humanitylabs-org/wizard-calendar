"""Calendar opens in Wizard's sealed app windows (browser boundary, wizard-os#133).

The sandboxed page asks for its own files cross-site with no Origin; they must load. The page itself, the API and any
request with an Origin stay on the same-site rule.  Usage: python3 qa/sealed_window.py --url http://127.0.0.1:<port>
"""
import argparse
import urllib.error
import urllib.request

ap = argparse.ArgumentParser()
ap.add_argument('--url', required=True)
base = ap.parse_args().url.rstrip('/')


def status(path, **headers):
    req = urllib.request.Request(base + path, headers={'Sec-Fetch-Site': 'cross-site', **headers})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code


for f in ('/app.js', '/app.css', '/connect.js', '/settings.js', '/icon.svg', '/wizard-calendar/app.js'):
    assert status(f) == 200, f'{f} must load in a sealed window'
    assert status(f, Origin='null') == 200, f'{f} must load with Origin: null (Chromium, sandboxed frame)'
for f in ('/', '/index.html', '/api/sources', '/api/events'):
    assert status(f) == 403, f'{f} must stay same-site only'
    assert status(f, Origin='null') == 403, f'{f} must stay same-site only (Origin: null)'
assert status('/app.js', Origin='https://evil.example') == 403, 'a cross-site fetch() with an Origin stays refused'
assert status('/app.js', Host='evil.example') == 403, 'an untrusted Host stays refused'
print('sealed window: ok')
