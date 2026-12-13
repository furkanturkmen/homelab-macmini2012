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
import re
from collections import namedtuple
from datetime import datetime, timezone

URGENT_DAYS = 7          # the last week is sent at ntfy's loudest priority
BACKSTOP_SHARE = 4       # report with less than 1/4 of the lifetime left

Cert = namedtuple('Cert', 'name domains not_before not_after')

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
        dates, domains = {}, []
        for line in lines[1:]:
            key, _, value = line.partition('=')
            if key in ('notBefore', 'notAfter'):
                dates[key] = openssl_date(value)
            domains += re.findall(r'DNS:([^,\s]+)', line)
        if len(dates) == 2 and domains:
            certs.append(Cert(lines[0].strip(), domains, dates['notBefore'], dates['notAfter']))
    return certs


def failures(logs):
    """Certificate name -> why, for each whose newest mention is a failure.

    logs are whole log files, newest first. Within one file the last word on
    a certificate counts, and the reason is the Detail line Let's Encrypt gave
    for that attempt.
    """
    verdict = {}
    for log in logs:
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
    first_seen = state.get('failed_on', {})
    failed_on = {name: first_seen.get(name, today) for name in fails if name in known}

    bad = [c for c in certs if failed_on.get(c.name, today) < today or nearly_out(c, now)]
    bad.sort(key=lambda c: (c.not_after, c.name))
    bad_names = {c.name for c in bad}
    mended = [known[n] for n in state.get('alerted', [])
              if n in known and n not in bad_names and n not in fails]

    new_state = {'failed_on': failed_on, 'alerted': sorted(n for n in state.get('alerted', []) if n in known)}
    if state.get('last_sent'):
        new_state['last_sent'] = state['last_sent']

    if bad:
        if state.get('last_sent') == today:
            return None, new_state
        new_state['alerted'] = sorted(set(new_state['alerted']) | bad_names)
        why = next((fails[c.name] for c in bad if c.name in fails), None)
        return {'kind': 'alert', 'certs': bad, 'why': why}, new_state
    if mended:
        new_state['alerted'] = []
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
