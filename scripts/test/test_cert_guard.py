"""Tests for scripts/cert-guard.py. Run: python -m unittest discover -s scripts/test -v"""
import importlib.util
import os
import unittest
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('cert_guard', os.path.join(HERE, '..', 'cert-guard.py'))
cg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cg)

UTC = timezone.utc
HELP = 'see "A certificate cannot renew" in docs/10-public-relay.md'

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
        self.assertEqual(cg.failures([LOG_OK_NPM3, LOG_FAIL]), {})
        self.assertIn('Connection reset by peer', cg.failures([LOG_FAIL, LOG_OK_NPM3])['npm-3'])

    def test_failure_without_detail_uses_error_text(self):
        log = '2026-12-09 19:41:41,223:ERROR:certbot._internal.renewal:Failed to renew certificate npm-2 with error: Boom.\n'
        self.assertEqual(cg.failures([log]), {'npm-2': 'Boom.'})

    def test_skipped_counts_as_fine(self):
        log = '  /etc/letsencrypt/live/npm-3/fullchain.pem expires on 2027-03-13 (skipped)\n'
        self.assertEqual(cg.failures([log, LOG_FAIL]), {})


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
        action, state = cg.assess(certs, {}, {'alerted': ['npm-3'], 'failed_on': {'npm-3': YESTERDAY}}, NOW)
        self.assertEqual(action['kind'], 'fixed')
        self.assertEqual([c.name for c in action['certs']], ['npm-3'])
        again, _ = cg.assess(certs, {}, state, NOW)
        self.assertIsNone(again)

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
            'What to do: see "A certificate cannot renew" in docs/10-public-relay.md\n'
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


if __name__ == '__main__':
    unittest.main()
