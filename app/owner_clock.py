"""The owner's one time zone for the whole Wizard (wizard-os#1948).

The App Manager keeps it in /wizard/owner-clock.json ({"schema": "wizard.owner-clock/1", "time_zone": ...}), beside this
app's grants, and rewrites it when the owner changes zone. Read on every use, so a change counts without a restart.
Without the file (an older box, or nobody ever chose) the caller's own fallback counts.
"""
import json
import os
from zoneinfo import ZoneInfo

SCHEMA = 'wizard.owner-clock/1'


def path():
    return os.path.join(os.path.dirname(os.environ.get('WIZARD_GRANTS_FILE', '/wizard/grants.json')), 'owner-clock.json')


def chosen():
    """The owner's zone, or '' when this box has none or the file can't be used."""
    try:
        with open(path()) as f:
            doc = json.load(f)
        name = doc['time_zone'] if doc['schema'] == SCHEMA else ''
        ZoneInfo(name)
        return name
    except (OSError, ValueError, KeyError, TypeError):
        return ''
