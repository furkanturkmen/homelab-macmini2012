"""Tests for scripts/cert-guard.py. Run: python -m unittest discover -s scripts/test -v"""
import contextlib
import importlib.util
import io
import os
import shutil
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('cert_guard', os.path.join(HERE, '..', 'cert-guard.py'))
cg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cg)

UTC = timezone.utc
HELP = 'look up "certificate renewal is failing" in docs/06-push-notifications.md'

CERTS_TEXT = """== npm-1
notBefore=Sep 14 22:59:58 2026 GMT
notAfter=Dec 13 22:59:57 2026 GMT
X509v3 Subject Alternative Name:
    DNS:jellyfin.yourdomain.tld
== npm-2
notBefore=Sep 14 22:59:58 2026 GMT
notAfter=Dec 13 22:59:57 2026 GMT
X509v3 Subject Alternative Name:
    DNS:seerr.yourdomain.tld
== npm-3
notBefore=Sep 14 22:59:58 2026 GMT
notAfter=Dec 13 22:59:57 2026 GMT
X509v3 Subject Alternative Name:
    DNS:push.yourdomain.tld
"""

LOG_FAIL = """2026-12-09 19:41:36,144:DEBUG:certbot._internal.display.obj:Notifying user: Renewing an existing certificate for push.yourdomain.tld
  Type:   connection
  Detail: 203.0.113.5: Fetching https://push.yourdomain.tld/.well-known/acme-challenge/x: Connection reset by peer
2026-12-09 19:41:41,223:ERROR:certbot._internal.renewal:Failed to renew certificate npm-3 with error: Some challenges have failed.
2026-12-09 19:41:41,235:ERROR:certbot._internal.renewal:All renewals failed. The following certificates could not be renewed:
2026-12-09 19:41:41,235:ERROR:certbot._internal.renewal:  /etc/letsencrypt/live/npm-3/fullchain.pem (failure)
"""

LOG_OK_NPM3 = """2026-12-13 22:13:05,000:DEBUG:certbot._internal.display.obj:Notifying user: Congratulations, all renewals succeeded:
  /etc/letsencrypt/live/npm-3/fullchain.pem (success)
"""


def cert(name, domain, days_left, now, lifetime=90):
    end = now + timedelta(days=days_left, hours=1)
    return cg.Cert(name, [domain], end - timedelta(days=lifetime), end)


NOW = datetime(2026, 12, 14, 9, 0, tzinfo=UTC)
T1 = datetime(2026, 12, 9, 19, 41, tzinfo=UTC)   # a log written then
T2 = datetime(2026, 12, 13, 22, 13, tzinfo=UTC)  # and a newer one
OLD_END = '2026-12-13T22:59:57+00:00'            # end date of a certificate since replaced
TODAY = '2026-12-14'
YESTERDAY = '2026-12-13'


class ParseCerts(unittest.TestCase):
    def test_parse_certs(self):
        certs = cg.parse_certs(CERTS_TEXT)
        self.assertEqual(len(certs), 3)
        self.assertEqual(certs[0].name, 'npm-1')
        self.assertEqual(certs[0].domains, ['jellyfin.yourdomain.tld'])
        self.assertEqual(certs[0].not_after, datetime(2026, 12, 13, 22, 59, 57, tzinfo=UTC))
        self.assertEqual(certs[0].not_before, datetime(2026, 9, 14, 22, 59, 58, tzinfo=UTC))

    def test_parse_certs_skips_unreadable(self):
        self.assertEqual(cg.parse_certs('== npm-9\nCould not open file\n'), [])


class Failures(unittest.TestCase):
    def test_failures_newest_log_wins(self):
        self.assertEqual(cg.failures([(T2, LOG_OK_NPM3), (T1, LOG_FAIL)]), {})
        self.assertIn('Connection reset by peer', cg.failures([(T2, LOG_FAIL), (T1, LOG_OK_NPM3)])['npm-3'])

    def test_failure_older_than_certificate_is_ignored(self):
        # Renewed by hand since, so npm's log never heard of the success.
        self.assertEqual(cg.failures([(T1, LOG_FAIL)], issued={'npm-3': T2}), {})
        self.assertIn('npm-3', cg.failures([(T2, LOG_FAIL)], issued={'npm-3': T1}))

    def test_parse_logs(self):
        text = '@@ 1797203641\nfirst\nsecond\n@@ 1797200041\n@@ not-a-time\nlost\n'
        self.assertEqual(cg.parse_logs(text), [
            (datetime.fromtimestamp(1797203641, UTC), 'first\nsecond'),
            (datetime.fromtimestamp(1797200041, UTC), '')])
        self.assertEqual(cg.parse_logs(''), [])

    def test_failure_without_detail_uses_error_text(self):
        log = '2026-12-09 19:41:41,223:ERROR:certbot._internal.renewal:Failed to renew certificate npm-2 with error: Boom.\n'
        self.assertEqual(cg.failures([(T1, log)]), {'npm-2': 'Boom.'})

    def test_skipped_counts_as_fine(self):
        log = '  /etc/letsencrypt/live/npm-3/fullchain.pem expires on 2027-03-13 (skipped)\n'
        self.assertEqual(cg.failures([(T2, log), (T1, LOG_FAIL)]), {})


class Wording(unittest.TestCase):
    def test_plain_reason(self):
        cases = {
            'DNS problem: NXDOMAIN looking up A for x': 'The name does not point at this server (DNS).',
            'no valid IP addresses found for x': 'The name does not point at this server (DNS).',
            'too many failed authorizations recently': "Let's Encrypt is refusing for now: too many attempts.",
            'urn:ietf:params:acme:error:rateLimited rate limit': "Let's Encrypt is refusing for now: too many attempts.",
            '203.0.113.5: Fetching https://x/y: Connection reset by peer': "Let's Encrypt could not reach the site.",
            'Fetching http://x/y: Connection refused': "Let's Encrypt could not reach the site.",
            'Fetching http://x/y: Timeout during connect': "Let's Encrypt could not reach the site.",
            'Fetching https://x/y: Error getting validation data': "Let's Encrypt could not reach the site.",
            'The client lacks sufficient authorization :: unauthorized': "Let's Encrypt reached a server, but got the wrong answer.",
            'Invalid response from http://x/y: 404': "Let's Encrypt reached a server, but got the wrong answer.",
        }
        for detail, text in cases.items():
            self.assertEqual(cg.plain_reason(detail), text, detail)
        self.assertEqual(len(cg.plain_reason('z' * 300)), 200)

    def test_join_names(self):
        self.assertEqual(cg.join_names(['a']), 'a')
        self.assertEqual(cg.join_names(['a', 'b']), 'a and b')
        self.assertEqual(cg.join_names(['a', 'b', 'c']), 'a, b and c')


class Assess(unittest.TestCase):
    def test_one_bad_day_is_silent(self):
        certs = [cert('npm-3', 'push.yourdomain.tld', 40, NOW)]
        action, state = cg.assess(certs, {'npm-3': 'x'}, {}, NOW)
        self.assertIsNone(action)
        self.assertEqual(state['failed_on'], {'npm-3': TODAY})

    def test_second_day_alerts(self):
        certs = [cert('npm-3', 'push.yourdomain.tld', 40, NOW)]
        action, state = cg.assess(certs, {'npm-3': 'Connection reset by peer'}, {'failed_on': {'npm-3': YESTERDAY}}, NOW)
        self.assertEqual(action['kind'], 'alert')
        self.assertEqual([c.name for c in action['certs']], ['npm-3'])
        self.assertEqual(action['why'], 'Connection reset by peer')
        self.assertIn('npm-3', state['alerted'])
        self.assertEqual(state['failed_on'], {'npm-3': YESTERDAY})

    def test_backstop_without_logged_failure(self):
        certs = [cert('npm-1', 'jellyfin.yourdomain.tld', 20, NOW)]
        action, _ = cg.assess(certs, {}, {}, NOW)
        self.assertEqual(action['kind'], 'alert')
        self.assertIsNone(action['why'])

    def test_healthy_is_silent(self):
        certs = [cert('npm-1', 'jellyfin.yourdomain.tld', 60, NOW)]
        action, state = cg.assess(certs, {}, {}, NOW)
        self.assertIsNone(action)
        self.assertEqual(state.get('failed_on'), {})

    def test_once_a_day(self):
        certs = [cert('npm-3', 'push.yourdomain.tld', 40, NOW)]
        state = {'failed_on': {'npm-3': YESTERDAY}, 'last_sent': TODAY}
        action, _ = cg.assess(certs, {'npm-3': 'x'}, state, NOW)
        self.assertIsNone(action)

    def test_fixed_once(self):
        certs = [cert('npm-3', 'push.yourdomain.tld', 89, NOW)]
        action, state = cg.assess(certs, {}, {'alerted': {'npm-3': OLD_END}, 'failed_on': {'npm-3': YESTERDAY}}, NOW)
        self.assertEqual(action['kind'], 'fixed')
        self.assertEqual([c.name for c in action['certs']], ['npm-3'])
        again, _ = cg.assess(certs, {}, state, NOW)
        self.assertIsNone(again)

    def test_no_fixed_without_a_new_certificate(self):
        # The failure dropped out of the logs, but the certificate is the same one.
        certs = [cert('npm-3', 'push.yourdomain.tld', 40, NOW)]
        told = {'npm-3': certs[0].not_after.isoformat()}
        action, state = cg.assess(certs, {}, {'alerted': told}, NOW)
        self.assertIsNone(action)
        self.assertEqual(state['alerted'], told)

    def test_alert_remembers_the_end_date_it_warned_about(self):
        certs = [cert('npm-3', 'push.yourdomain.tld', 40, NOW)]
        _, state = cg.assess(certs, {'npm-3': 'x'}, {'failed_on': {'npm-3': YESTERDAY}}, NOW)
        self.assertEqual(state['alerted'], {'npm-3': certs[0].not_after.isoformat()})

    def test_odd_state_does_not_crash(self):
        certs = [cert('npm-3', 'push.yourdomain.tld', 40, NOW)]
        for odd in ({'failed_on': None}, {'failed_on': []}, {'alerted': None}, {'alerted': ['npm-3']}, {'last_sent': 5}):
            action, state = cg.assess(certs, {'npm-3': 'x'}, odd, NOW)
            self.assertIsNone(action)
            self.assertEqual(state['failed_on'], {'npm-3': TODAY})

    def test_recovered_failure_forgets_first_day(self):
        certs = [cert('npm-3', 'push.yourdomain.tld', 40, NOW)]
        _, state = cg.assess(certs, {}, {'failed_on': {'npm-3': YESTERDAY}}, NOW)
        self.assertEqual(state['failed_on'], {})


class Message(unittest.TestCase):
    def alert(self, certs, why="Let's Encrypt could not reach the site."):
        return {'kind': 'alert', 'certs': certs, 'why': why}

    def test_message_alert_copy(self):
        now = datetime(2027, 2, 17, 9, 0, tzinfo=UTC)
        end = datetime(2027, 3, 13, 22, 15, 19, tzinfo=UTC)
        certs = [cg.Cert('npm-1', ['jellyfin.yourdomain.tld'], end - timedelta(days=90), end),
                 cg.Cert('npm-2', ['seerr.yourdomain.tld'], end - timedelta(days=90), end)]
        title, body, priority, tags = cg.message(self.alert(certs), now, HELP)
        self.assertEqual(title, 'Action needed: website certificate cannot renew')
        self.assertEqual(body, (
            'jellyfin.yourdomain.tld and seerr.yourdomain.tld: the security certificate runs out in 24 days, on 13 March.\n'
            '\n'
            'The homelab tried to renew it by itself and failed.\n'
            '\n'
            'If nothing is done: from 13 March everyone gets a "not secure" error and the apps stop connecting.\n'
            '\n'
            'What to do: look up "certificate renewal is failing" in docs/06-push-notifications.md\n'
            '\n'
            "Why it failed: Let's Encrypt could not reach the site."))
        self.assertEqual((priority, tags), ('default', 'warning'))

    def test_message_last_week_is_urgent(self):
        _, body, priority, tags = cg.message(self.alert([cert('npm-1', 'a.tld', 7, NOW)]), NOW, HELP)
        self.assertIn('runs out in 7 days,', body)
        self.assertEqual((priority, tags), ('urgent', 'rotating_light'))
        _, body, _, _ = cg.message(self.alert([cert('npm-1', 'a.tld', 1, NOW)]), NOW, HELP)
        self.assertIn('runs out in 1 day,', body)
        _, _, priority, _ = cg.message(self.alert([cert('npm-1', 'a.tld', 8, NOW)]), NOW, HELP)
        self.assertEqual(priority, 'default')

    def test_message_expired(self):
        end = NOW - timedelta(days=1)
        certs = [cg.Cert('npm-1', ['a.tld'], end - timedelta(days=90), end)]
        _, body, priority, _ = cg.message(self.alert(certs), NOW, HELP)
        self.assertTrue(body.startswith('a.tld: the security certificate ran out on 13 December.'))
        self.assertIn('Right now everyone gets a "not secure" error and the apps do not connect.', body)
        self.assertNotRegex(body, r'-\d')
        self.assertEqual(priority, 'urgent')

    def test_message_two_certs_earliest_date(self):
        certs = [cert('npm-1', 'late.tld', 20, NOW), cert('npm-2', 'soon.tld', 3, NOW)]
        _, body, priority, _ = cg.message(self.alert(certs), NOW, HELP)
        self.assertIn('soon.tld and late.tld:', body)
        self.assertIn('runs out in 3 days, on 17 December.', body)
        self.assertEqual(priority, 'urgent')

    def test_message_backstop_has_no_why(self):
        _, body, _, _ = cg.message(self.alert([cert('npm-1', 'a.tld', 20, NOW)], why=None), NOW, HELP)
        self.assertIn('The homelab has not renewed it, and its log does not say why.', body)
        self.assertNotIn('Why it failed', body)
        self.assertNotIn('tried to renew', body)

    def test_message_fixed_copy(self):
        end = datetime(2027, 3, 13, 22, 15, 19, tzinfo=UTC)
        certs = [cg.Cert('npm-1', ['jellyfin.yourdomain.tld'], end - timedelta(days=90), end)]
        title, body, priority, tags = cg.message({'kind': 'fixed', 'certs': certs}, NOW, HELP)
        self.assertEqual(title, 'Fixed: website certificates renew again')
        self.assertEqual(body, 'jellyfin.yourdomain.tld: renewed, valid until 13 March. Nothing to do.')
        self.assertEqual((priority, tags), ('default', 'white_check_mark'))


FAILING_CERTS = CERTS_TEXT.replace('notAfter=Dec 13 22:59:57 2026 GMT', 'notAfter=Jan 23 22:59:57 2027 GMT') \
                          .replace('notBefore=Sep 14 22:59:58 2026 GMT', 'notBefore=Oct 25 22:59:58 2026 GMT')


class Box:
    """Stands in for npm, ntfy and the state file."""

    def __init__(self, certs=FAILING_CERTS, logs=((T1, LOG_FAIL),), state=None, send_ok=True):
        self.certs, self.logs, self.state, self.send_ok = certs, logs, state or {}, send_ok
        self.sent, self.saved = [], []

    def run(self, dry=False):
        self.printed = io.StringIO()
        with contextlib.redirect_stdout(self.printed):
            self._run(dry)

    def _run(self, dry):
        cg.run(NOW, read_certs=lambda: self.certs,
               read_logs=lambda: None if self.logs is None else list(self.logs),
               notify=self.notify, load_state=lambda: dict(self.state), save_state=self.save, dry=dry)

    def notify(self, title, body, priority, tags):
        self.sent.append(title)
        return self.send_ok

    def save(self, state):
        self.saved.append(state)
        self.state = state


class Run(unittest.TestCase):
    SECOND_DAY = {'failed_on': {'npm-3': YESTERDAY}}

    def test_npm_down_changes_nothing(self):
        for certs, logs in ((None, ((T1, LOG_FAIL),)), (FAILING_CERTS, None)):
            box = Box(certs=certs, logs=logs, state={'alerted': {'npm-3': OLD_END}})
            box.run()
            self.assertEqual((box.sent, box.saved), ([], []))

    def test_no_certificates_is_silent(self):
        box = Box(certs='', state={'alerted': {'npm-3': OLD_END}})
        box.run()
        self.assertEqual((box.sent, box.saved), ([], []))

    def test_bad_state_file_is_empty(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            old, cg.STATE_FILE = cg.STATE_FILE, os.path.join(tmp, 'state.json')
            try:
                self.assertEqual(cg.load_state(), {})
                for junk in ('', 'not json', '[1, 2]'):
                    with open(cg.STATE_FILE, 'w') as f:
                        f.write(junk)
                    self.assertEqual(cg.load_state(), {})
                cg.save_state({'last_sent': TODAY})
                self.assertEqual(cg.load_state(), {'last_sent': TODAY})
            finally:
                cg.STATE_FILE = old

    def test_failed_send_is_retried(self):
        box = Box(state=self.SECOND_DAY, send_ok=False)
        box.run()
        self.assertEqual(len(box.sent), 1)
        self.assertNotEqual(box.saved[-1].get('last_sent'), TODAY)
        self.assertEqual(box.saved[-1].get('alerted'), {})
        box.run()
        self.assertEqual(len(box.sent), 2)

    def test_successful_send_marks_day(self):
        box = Box(state=self.SECOND_DAY)
        box.run()
        self.assertEqual(box.sent, ['Action needed: website certificate cannot renew'])
        self.assertEqual(box.saved[-1]['last_sent'], TODAY)
        self.assertEqual(box.saved[-1]['alerted'], {'npm-3': '2027-01-23T22:59:57+00:00'})
        box.run()
        self.assertEqual(len(box.sent), 1)

    def test_fixed_goes_out_after_an_alert(self):
        box = Box(logs=((T2, LOG_OK_NPM3), (T1, LOG_FAIL)), state={'alerted': {'npm-3': OLD_END}, 'last_sent': TODAY})
        box.run()
        self.assertEqual(box.sent, ['Fixed: website certificates renew again'])
        self.assertEqual(box.saved[-1]['alerted'], {})

    def test_renewed_by_hand_counts_as_fixed(self):
        # Same failing log, but the certificate on disk is newer than it.
        fresh = CERTS_TEXT.replace('notBefore=Sep 14 22:59:58 2026 GMT', 'notBefore=Dec 13 22:15:20 2026 GMT') \
                          .replace('notAfter=Dec 13 22:59:57 2026 GMT', 'notAfter=Mar 13 22:15:19 2027 GMT')
        box = Box(certs=fresh, state={'alerted': {'npm-3': OLD_END}, 'failed_on': {'npm-3': YESTERDAY}})
        box.run()
        self.assertEqual(box.sent, ['Fixed: website certificates renew again'])

    def test_renewed_by_hand_within_the_hour(self):
        # Let's Encrypt dates a certificate an hour back, so a failure half an
        # hour before a hand renewal is later than notBefore. The file's own
        # write time is what says the certificate came after it.
        failed_at = datetime(2026, 12, 13, 21, 41, tzinfo=UTC)
        written = int(datetime(2026, 12, 13, 22, 10, tzinfo=UTC).timestamp())
        fresh = CERTS_TEXT.replace('notBefore=Sep 14 22:59:58 2026 GMT', f'issued={written}\nnotBefore=Dec 13 21:10:00 2026 GMT') \
                          .replace('notAfter=Dec 13 22:59:57 2026 GMT', 'notAfter=Mar 13 21:09:59 2027 GMT')
        self.assertEqual(cg.parse_certs(fresh)[2].issued, datetime(2026, 12, 13, 22, 10, tzinfo=UTC))
        box = Box(certs=fresh, logs=((failed_at, LOG_FAIL),), state={'failed_on': {'npm-3': '2026-12-01'}})
        box.run()
        self.assertEqual(box.sent, [])
        self.assertEqual(box.saved[-1]['failed_on'], {})

    def test_unreadable_certificate_is_logged(self):
        box = Box(certs=FAILING_CERTS + '== npm-9\nCould not open file\n', state=self.SECOND_DAY)
        box.run()
        self.assertIn('npm-9: has a renewal file but no readable certificate', box.printed.getvalue())
        self.assertEqual(len(box.sent), 1)

    def test_dry_run_sends_and_saves_nothing(self):
        box = Box(state=self.SECOND_DAY)
        box.run(dry=True)
        self.assertEqual((box.sent, box.saved), ([], []))
        shown = box.printed.getvalue()
        self.assertIn('push.yourdomain.tld: 40 days left, failing since 2026-12-13', shown)
        self.assertIn('jellyfin.yourdomain.tld: 40 days left, ok', shown)
        self.assertIn('Would send:\nAction needed: website certificate cannot renew', shown)


class Env(unittest.TestCase):
    def read(self, line):
        with tempfile.TemporaryDirectory() as tmp:
            old, cg.ENV_FILE = cg.ENV_FILE, os.path.join(tmp, '.env')
            try:
                with open(cg.ENV_FILE, 'w') as f:
                    f.write(f'OTHER=1\n{line}\n')
                return cg.env('ALERT_HELP'), cg.help_text()
            finally:
                cg.ENV_FILE = old

    def test_env_keeps_quotes_inside_a_value(self):
        self.assertEqual(self.read('ALERT_HELP=say "renewal is failing"')[0], 'say "renewal is failing"')

    def test_env_drops_quotes_around_a_value(self):
        self.assertEqual(self.read('ALERT_HELP="call me"')[0], 'call me')
        self.assertEqual(self.read("ALERT_HELP='call me'")[0], 'call me')

    def test_help_sentence_is_told_what_this_alert_is_called(self):
        self.assertEqual(self.read('ALERT_HELP=open the manual and find "{say}"')[1],
                         'open the manual and find "certificate renewal is failing"')
        self.assertEqual(self.read('SOMETHING_ELSE=1')[1], HELP)


@unittest.skipUnless(shutil.which('sh') and shutil.which('openssl'), 'needs sh and openssl')
class ListCerts(unittest.TestCase):
    """The shell that runs inside npm, against a folder laid out like npm's."""

    def test_a_missing_certificate_does_not_hide_the_others(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = tmp.replace('\\', '/')
            for name in ('npm-1', 'npm-2'):
                open(os.path.join(tmp, f'{name}.conf'), 'w').close()
            os.makedirs(os.path.join(tmp, 'live', 'npm-1'))
            subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '90',
                            '-subj', '/CN=a.yourdomain.tld', '-addext', 'subjectAltName=DNS:a.yourdomain.tld',
                            '-keyout', f'{root}/key.pem', '-out', f'{root}/live/npm-1/cert.pem'],
                           check=True, capture_output=True, env={**os.environ, 'MSYS_NO_PATHCONV': '1'})
            script = cg.LIST_CERTS.replace('/etc/letsencrypt/renewal', root).replace('/etc/letsencrypt/live', f'{root}/live')
            done = subprocess.run(['sh', '-c', script], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        certs = cg.parse_certs(done.stdout)
        self.assertEqual([(c.name, c.domains) for c in certs], [('npm-1', ['a.yourdomain.tld'])])
        self.assertLess(abs((certs[0].issued - datetime.now(UTC)).total_seconds()), 300)
        self.assertEqual(cg.unreadable(done.stdout, certs), ['npm-2'])


if __name__ == '__main__':
    unittest.main()
