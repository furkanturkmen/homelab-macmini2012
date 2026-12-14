#!/usr/bin/env python3
"""
Say so, in plain words and every day, when npm cannot renew a certificate.

Written after three public certificates expired on the same evening. npm had
tried to renew them every hour for weeks and failed every time: its Force SSL
sent Let's Encrypt's check to port 443, where the relay's country filter closed
the connection. Nothing was down, so nothing looked wrong. Uptime Kuma did send
its countdown warnings, nine of them, in the same wording and on the same
channel as every other message, three times per name and then silence. Nobody
read them as "act now".

Every run asks npm, through docker exec:

- which certificates it keeps renewing (one renewal file each), with their
  names and their start and end dates;
- what its newest renewal logs say about each of them.

A certificate is reported when:

- the newest log that mentions it says the renewal failed, and it already said
  so on an earlier day. One bad day stays silent: Let's Encrypt has outages
  too, and npm tries again every hour;
- or less than a quarter of its lifetime is left, whatever the log says. npm
  renews with a third left, so that far in means it is not renewing, or not
  even trying. A share of the lifetime, not a number of days, because Let's
  Encrypt is shortening its certificates.

The message says what runs out and when, what happens if nothing is done, what
to do, and why it failed. One message for all names, once a day until it is
fixed, louder in the last week, and one "Fixed" afterwards. Silence otherwise.

What it leaves alone:

- the renewal itself. It reports; it does not retry or change npm;
- a certificate folder npm no longer renews (a deleted host): it has no
  renewal file, so it is not looked at;
- an npm that is stopped or restarting: no verdict, no message, nothing
  remembered. Uptime Kuma reports a proxy that is down.

--dry-run prints what it sees and what it would send, and sends nothing.
--example prints the alert as it would read if today's certificates were
failing; with --send it is also delivered once, marked TEST.
"""
import base64
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from collections import namedtuple
from datetime import datetime, timezone

COMPOSE_DIR = os.path.expanduser(os.environ.get('HOMELAB_DIR', '~/homelab'))
STATE_DIR = os.path.expanduser(os.environ.get('HOMELAB_STATE_DIR', '~/homelab-scripts'))
ENV_FILE = os.path.join(COMPOSE_DIR, '.env')
STATE_FILE = os.path.join(STATE_DIR, '.cert-guard-state.json')
NPM = 'npm'
NTFY = 'http://localhost:8095'
# The "What to do" sentence is the household's own (ALERT_HELP in .env, shared
# with the other alerts); {say} in it becomes what this alert is called.
HELP_DEFAULT = 'look up "{say}" in docs/06-push-notifications.md'
SAY = 'certificate renewal is failing'

# One block per certificate npm still renews: its name, when its file was
# written, then what openssl says. It ends in true so that one unreadable
# certificate cannot pass for an npm that does not answer.
LIST_CERTS = r"""
for conf in /etc/letsencrypt/renewal/*.conf; do
  [ -e "$conf" ] || continue
  name=$(basename "$conf" .conf)
  echo "== $name"
  echo "issued=$(stat -L -c %Y "/etc/letsencrypt/live/$name/cert.pem" 2>/dev/null)"
  openssl x509 -in "/etc/letsencrypt/live/$name/cert.pem" -noout -startdate -enddate -ext subjectAltName 2>&1
done
true
"""

# npm runs certbot once per certificate that is due, every hour, and each run
# is its own log file. Newest first, each headed by when it was written, and
# only the lines failures() reads.
LIST_LOGS = r"""
for log in $(ls -t /data/logs/letsencrypt.log* 2>/dev/null | head -40); do
  echo "@@ $(stat -c %Y "$log")"
  grep -E 'Detail: |Failed to renew certificate|fullchain\.pem .*\((success|skipped)\)' "$log"
done
true
"""

URGENT_DAYS = 7          # the last week is sent at ntfy's loudest priority
BACKSTOP_SHARE = 4       # report with less than 1/4 of the lifetime left

# issued is when the certificate file was written: the moment it was really
# made. Let's Encrypt dates not_before an hour earlier than that.
Cert = namedtuple('Cert', 'name domains not_before not_after issued', defaults=(None,))

REASONS = (
    (('dns problem', 'nxdomain', 'no valid ip'),
     'The name does not point at this server (DNS).'),
    (('too many', 'ratelimit', 'rate limit'),
     "Let's Encrypt is refusing for now: too many attempts."),
    (('connection reset', 'connection refused', 'timeout', 'timed out', 'error getting validation data'),
     "Let's Encrypt could not reach the site."),
    (('unauthorized', 'invalid response'),
     "Let's Encrypt reached a server, but got the wrong answer."),
)

FAILED_RE = re.compile(r'Failed to renew certificate (\S+) with error: (.*)')
FINE_RE = re.compile(r'/live/([^/\s]+)/fullchain\.pem .*\((?:success|skipped)\)')
DETAIL_RE = re.compile(r'^\s*Detail: (.*)')


def openssl_date(text):
    """'Dec 13 22:15:20 2026 GMT' as openssl prints it, always UTC."""
    return datetime.strptime(text.strip(), '%b %d %H:%M:%S %Y %Z').replace(tzinfo=timezone.utc)


def parse_certs(text):
    """The listing read_certs() asks npm for: '== name', two dates, the names."""
    certs = []
    for block in text.split('== ')[1:]:
        lines = block.splitlines()
        dates, domains, issued = {}, [], None
        for line in lines[1:]:
            key, _, value = line.partition('=')
            if key in ('notBefore', 'notAfter'):
                dates[key] = openssl_date(value)
            elif key == 'issued' and value.strip().isdigit():
                issued = datetime.fromtimestamp(int(value), timezone.utc)
            domains += re.findall(r'DNS:([^,\s]+)', line)
        if len(dates) == 2 and domains:
            certs.append(Cert(lines[0].strip(), domains, dates['notBefore'], dates['notAfter'],
                              issued or dates['notBefore']))
    return certs


def unreadable(text, certs):
    """Names npm renews whose certificate could not be read."""
    listed = [block.splitlines()[0].strip() for block in text.split('== ')[1:] if block.strip()]
    return sorted(set(listed) - {c.name for c in certs})


def parse_logs(text):
    """What LIST_LOGS prints -> [(when written, its lines)], newest first."""
    logs = []
    for block in text.split('@@ ')[1:]:
        stamp, _, lines = block.partition('\n')
        try:
            when = datetime.fromtimestamp(int(stamp), timezone.utc)
        except ValueError:
            continue
        logs.append((when, lines.strip()))
    return logs


def failures(logs, issued=None):
    """Certificate name -> why, for each whose newest mention is a failure.

    logs are (when written, text) pairs, newest first. Within one file the
    last word on a certificate counts, and the reason is the Detail line Let's
    Encrypt gave for that attempt.

    issued says when each certificate on disk was made. A failure logged
    before that is history: the certificate has been replaced since, perhaps
    by hand, where npm's log never heard of it.
    """
    issued = issued or {}
    verdict = {}
    for when, log in logs:
        seen, detail = {}, None
        for line in log.splitlines():
            found = DETAIL_RE.match(line)
            if found:
                detail = found.group(1).strip()
                continue
            failed = FAILED_RE.search(line)
            if failed:
                seen[failed.group(1)] = detail or failed.group(2).strip()
                detail = None
                continue
            fine = FINE_RE.search(line)
            if fine:
                seen[fine.group(1)] = None
        for name, why in seen.items():
            if why is not None and name in issued and when < issued[name]:
                why = None
            verdict.setdefault(name, why)
    return {name: why for name, why in verdict.items() if why is not None}


def plain_reason(detail):
    low = detail.lower()
    for needles, text in REASONS:
        if any(n in low for n in needles):
            return text
    return detail[:200]


def join_names(domains):
    if len(domains) < 2:
        return ''.join(domains)
    return f"{', '.join(domains[:-1])} and {domains[-1]}"


def nearly_out(cert, now):
    return (cert.not_after - now) * BACKSTOP_SHARE < cert.not_after - cert.not_before


def assess(certs, fails, state, now):
    """Decide what to say today. Returns (action or None, the state to keep).

    last_sent is left to the caller: only a message that really went out
    should close the day.
    """
    today = now.date().isoformat()
    known = {c.name: c for c in certs}
    first_seen = state.get('failed_on') if isinstance(state.get('failed_on'), dict) else {}
    told = state.get('alerted') if isinstance(state.get('alerted'), dict) else {}
    failed_on = {name: first_seen.get(name, today) for name in fails if name in known}

    bad = [c for c in certs if failed_on.get(c.name, today) < today or nearly_out(c, now)]
    bad.sort(key=lambda c: (c.not_after, c.name))
    bad_names = {c.name for c in bad}
    # Mended means replaced: a new certificate with a new end date. A failure
    # that merely dropped out of the logs proves nothing, so it stays "told"
    # and nothing is said.
    mended = [known[n] for n, end in told.items()
              if n in known and n not in bad_names and n not in fails
              and known[n].not_after.isoformat() != end]

    new_state = {'failed_on': failed_on, 'alerted': {n: end for n, end in told.items() if n in known}}
    if isinstance(state.get('last_sent'), str):
        new_state['last_sent'] = state['last_sent']

    if bad:
        if state.get('last_sent') == today:
            return None, new_state
        new_state['alerted'].update({c.name: c.not_after.isoformat() for c in bad})
        why = next((fails[c.name] for c in bad if c.name in fails), None)
        return {'kind': 'alert', 'certs': bad, 'why': why}, new_state
    if mended:
        for cert in mended:
            del new_state['alerted'][cert.name]
        return {'kind': 'fixed', 'certs': sorted(mended, key=lambda c: (c.not_after, c.name))}, new_state
    return None, new_state


def day_month(moment):
    local = moment.astimezone()
    return f'{local.day} {local:%B}'


def message(action, now, help_text):
    """(title, body, priority, tags) for ntfy."""
    certs = sorted(action['certs'], key=lambda c: (c.not_after, c.name))
    names = join_names([d for c in certs for d in c.domains])
    first = certs[0]
    date = day_month(first.not_after)

    if action['kind'] == 'fixed':
        return ('Fixed: website certificates renew again',
                f'{names}: renewed, valid until {date}. Nothing to do.',
                'default', 'white_check_mark')

    days = (first.not_after - now).days
    if first.not_after <= now:
        what = f'{names}: the security certificate ran out on {date}.'
        then = 'Right now everyone gets a "not secure" error and the apps do not connect.'
    else:
        left = 'less than a day' if days < 1 else '1 day' if days == 1 else f'{days} days'
        what = f'{names}: the security certificate runs out in {left}, on {date}.'
        then = (f'If nothing is done: from {date} everyone gets a "not secure" error '
                'and the apps stop connecting.')
    tried = ('The homelab tried to renew it by itself and failed.' if action['why']
             else 'The homelab has not renewed it, and its log does not say why.')
    parts = [what, tried, then, f'What to do: {help_text}']
    if action['why']:
        parts.append(f"Why it failed: {plain_reason(action['why'])}")
    loud = days <= URGENT_DAYS
    return ('Action needed: website certificate cannot renew', '\n\n'.join(parts),
            'urgent' if loud else 'default', 'rotating_light' if loud else 'warning')


def log(msg):
    print(f"{time.strftime('%F %T')}  {msg}", flush=True)


def env(name):
    try:
        with open(ENV_FILE) as f:
            for line in f:
                if line.startswith(f'{name}='):
                    value = line.split('=', 1)[1].strip()
                    if len(value) > 1 and value[0] == value[-1] and value[0] in '"\'':
                        value = value[1:-1]
                    return value
    except OSError:
        pass
    return ''


def help_text():
    return (env('ALERT_HELP') or HELP_DEFAULT).replace('{say}', SAY)


def in_npm(script):
    """Output of a shell script inside npm, or None when npm cannot be asked."""
    try:
        r = subprocess.run(['docker', 'exec', NPM, 'sh', '-c', script],
                           capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return r.stdout if r.returncode == 0 else None


def read_certs():
    return in_npm(LIST_CERTS)


def read_logs():
    out = in_npm(LIST_LOGS)
    return None if out is None else parse_logs(out)


def load_state():
    try:
        with open(STATE_FILE) as f:
            state = json.load(f)
    except (OSError, ValueError):
        return {}
    return state if isinstance(state, dict) else {}


def save_state(state):
    tmp = f'{STATE_FILE}.tmp'
    with open(tmp, 'w') as f:
        json.dump(state, f)
    os.replace(tmp, STATE_FILE)


def notify(title, body, priority, tags):
    """True only when ntfy took the message."""
    topic, user, pw = env('NTFY_TOPIC'), env('NTFY_USER'), env('NTFY_PASSWORD')
    if not topic:
        log('no NTFY_TOPIC in .env, nothing sent')
        return False
    req = urllib.request.Request(f'{NTFY}/{topic}', data=body.encode(),
                                 headers={'Title': title, 'Priority': priority, 'Tags': tags})
    if user:
        req.add_header('Authorization', 'Basic ' + base64.b64encode(f'{user}:{pw}'.encode()).decode())
    try:
        urllib.request.urlopen(req, timeout=15).read()
        return True
    except Exception as e:
        log(f'ntfy failed: {e}')
        return False


def look(read_certs, read_logs):
    """(certificates, failures) as npm has them now, or None without a verdict."""
    text = read_certs()
    if text is None:
        log('npm cannot be asked (stopped or restarting?), no verdict')
        return None
    certs = parse_certs(text)
    for name in unreadable(text, certs):
        log(f'{name}: has a renewal file but no readable certificate, not watched')
    if not certs:
        log('npm renews no certificates, nothing to watch')
        return None
    logs = read_logs()
    if logs is None:
        log('npm stopped answering halfway, no verdict')
        return None
    return certs, failures(logs, issued={c.name: c.issued for c in certs})


def describe(cert, fails, new_state, now):
    days = (cert.not_after - now).days
    if cert.name in fails:
        status = f"failing since {new_state['failed_on'][cert.name]}"
    else:
        status = 'not renewed' if nearly_out(cert, now) else 'ok'
    return f"{join_names(cert.domains)}: {days} days left, {status}"


def run(now, read_certs=read_certs, read_logs=read_logs, notify=notify,
        load_state=load_state, save_state=save_state, dry=False):
    seen = look(read_certs, read_logs)
    if seen is None:
        return
    certs, fails = seen
    state = load_state()
    action, new_state = assess(certs, fails, state, now)
    text = message(action, now, help_text()) if action else None

    if dry:
        for cert in certs:
            print(describe(cert, fails, new_state, now))
        print('\n'.join(('', 'Would send:', text[0], '', text[1])) if text else 'Nothing to send.')
        return

    if text:
        if notify(*text):
            log(f"sent: {text[0]} ({join_names([c.name for c in action['certs']])})")
            if action['kind'] == 'alert':
                new_state['last_sent'] = now.date().isoformat()
        else:
            # Not delivered, so nothing was said: keep who has been told as it was.
            new_state['alerted'] = state['alerted'] if isinstance(state.get('alerted'), dict) else {}
    save_state(new_state)


def example(now, send):
    """The alert as it would read if every certificate were failing today."""
    seen = look(read_certs, read_logs)
    if seen is None:
        return
    action = {'kind': 'alert', 'certs': seen[0], 'why': 'Connection reset by peer'}
    title, body, priority, tags = message(action, now, help_text())
    print(title, '', body, sep='\n')
    if send:
        print('\nsent' if notify(f'TEST - {title}', body, priority, tags) else '\nnot sent')


def main():
    now = datetime.now(timezone.utc)
    if '--example' in sys.argv:
        example(now, send='--send' in sys.argv)
    else:
        run(now, dry='--dry-run' in sys.argv)


if __name__ == '__main__':
    main()
