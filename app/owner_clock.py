"""The owner's one time zone for the whole Wizard (wizard-os#1948).

The App Manager keeps it in /wizard/owner-clock.json ({"schema": "wizard.owner-clock/1", "time_zone": ...}), beside this
app's grants, and rewrites it when the owner changes zone. Read on every use, so a change counts without a restart.
Without the file (an older box, or nobody ever chose) the caller's own fallback counts.

Calendar can change it too (issue 139): save() hands the owner's pick to the Agent Service with Calendar's own app token,
and picked() uses it here at once, until the App Manager's copy above arrives (up to a minute).
"""
import json
import os
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo, available_timezones

from live import LiveError

SCHEMA = 'wizard.owner-clock/1'
SERVICE = os.environ.get('CALENDAR_AGENT_SERVICE', 'http://wizard-agent-service:8787')
TOKEN = os.environ.get('CALENDAR_AGENT_INBOX_TOKEN', '').strip()
PICK_S = 300                # a pick the App Manager never passed on stops counting after this long
_pick = None                # (zone, the zones the file may still say meanwhile, until)


def path():
    return os.path.join(os.path.dirname(os.environ.get('WIZARD_GRANTS_FILE', '/wizard/grants.json')), 'owner-clock.json')


def chosen():
    """The owner's zone, or '' when this box has none."""
    global _pick
    given, pick = _given(), _pick
    if pick and given in pick[1] and time.monotonic() < pick[2]:
        return pick[0]
    if pick and _pick is pick:
        _pick = None
    return given


def picked(zone):
    global _pick
    _pick = (zone, {_given(), chosen()} - {zone}, time.monotonic() + PICK_S)


def zone_name(value):
    """The usual spelling of a zone every browser knows too ('america/new york' -> 'America/New_York'), or ''."""
    wanted = str(value).strip().replace(' ', '_').lower()[:64]
    return next((z for z in available_timezones() if z.lower() == wanted and ('/' in z or z == 'UTC')), '')


def save(zone, agent=None):
    """Save the whole Wizard's zone; returns its name. agent: the agent that asked, None for the owner's own screen.
    A Calendar without a Wizard around it has nobody to tell."""
    if not TOKEN:
        if _given():
            raise LiveError(409, 'wizard_update_needed', NEEDS_UPDATE)
        return zone
    body = {'time_zone': zone} if agent is None else {'time_zone': zone, 'agent': agent}
    request = Request(SERVICE + '/wizard/v1/owner-clock', json.dumps(body).encode(), method='PUT',
                      headers={'Content-Type': 'application/json', 'Authorization': 'Bearer ' + TOKEN})
    try:
        with urlopen(request, timeout=10) as r:  # noqa: S310 - fixed box-internal URL
            return json.loads(r.read(4096))['time_zone']
    except HTTPError as exc:
        try:
            code = json.loads(exc.read(4096)).get('error')
        except (OSError, ValueError, AttributeError):
            code = ''
        if code == 'agent_not_allowed':
            raise LiveError(403, code, "Only the owner's main or default agent changes the time zone. Ask the owner to tell that agent, "
                                       'or to change it in Calendar > Settings > Time zone.') from None
        if code == 'invalid_time_zone':
            raise LiveError(400, code, 'Unknown time zone.') from None
        if exc.code in (401, 403, 404):
            raise LiveError(409, 'wizard_update_needed', NEEDS_UPDATE) from None
        raise LiveError(502, 'not_saved', NOT_SAVED) from None
    except (OSError, ValueError, KeyError, TypeError):
        raise LiveError(502, 'not_saved', NOT_SAVED) from None


NEEDS_UPDATE = 'Update your Wizard first: this version can\'t change the time zone from Calendar yet.'
NOT_SAVED = 'Your Wizard could not save the time zone. Try again.'


def _given():
    """What the App Manager's file says, or '' without a usable one."""
    try:
        with open(path()) as f:
            doc = json.load(f)
        name = doc['time_zone'] if doc['schema'] == SCHEMA else ''
        ZoneInfo(name)
        return name
    except (OSError, ValueError, KeyError, TypeError):
        return ''
