"""What vpn-guard says, in words for someone who does not run servers."""
import importlib.util
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('vpn_guard', os.path.join(HERE, '..', 'vpn-guard.py'))
vg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vg)

HELP = 'open the manual and find "{say}"'


class Words(unittest.TestCase):
    def test_leak(self):
        title, body, priority, tags = vg.words('leak', help_text=HELP)
        self.assertEqual(title, 'Action needed: downloads stopped to protect your address')
        self.assertEqual(body, '\n\n'.join([
            'Downloads went out through your own internet address instead of the VPN, '
            'so downloading was switched off straight away.',
            'If ignored: nothing gets worse. Nothing downloads until this is checked. Watching still works.',
            'What to do: do not switch qBittorrent back on yourself. '
            'open the manual and find "downloads stopped to protect my address"',
            'Why: the VPN was running, but traffic did not go through it.',
        ]))
        self.assertEqual((priority, tags), ('urgent', 'rotating_light'))

    def test_server_died(self):
        title, body, priority, _ = vg.words('silent', endpoint='203.0.113.7', help_text=HELP)
        self.assertEqual(title, 'Downloads are paused: the VPN server died')
        self.assertEqual(body, '\n\n'.join([
            'The VPN server the homelab uses (203.0.113.7) stopped answering.',
            'What it means: nothing new downloads and searches fail. Nothing leaks. Watching still works.',
            'What to do: open the manual and find "the VPN server died"',
            'Why: the VPN company took that server away. The homelab cannot pick another one by itself: '
            'it needs a new settings file for another server (docs/07-qbittorrent-vpn.md).',
        ]))
        self.assertEqual(priority, 'high')
        self.assertIn('uses stopped answering', vg.words('silent', endpoint='', help_text=HELP)[1])

    def test_gave_up(self):
        title, body, priority, _ = vg.words('gave_up', tries=4, problems=['no forwarded port'], help_text=HELP)
        self.assertEqual(title, 'Downloads are still broken after 4 repair tries')
        self.assertEqual(body, '\n\n'.join([
            'The homelab restarted the VPN 4 times in a day and downloading still does not work.',
            'What it means: nothing new downloads. Watching still works.',
            'What to do: open the manual and find "downloads are still broken"',
            'Why: no forwarded port.',
        ]))
        self.assertEqual(priority, 'high')

    def test_repaired_is_quiet(self):
        title, body, priority, tags = vg.words('repaired', problems=['gluetun is exited', 'no forwarded port'])
        self.assertEqual(title, 'Downloads fixed themselves')
        self.assertEqual(body, 'The VPN had a problem and the homelab restarted it. It works again. Nothing to do.'
                               '\n\nWhat was wrong: gluetun is exited, no forwarded port.')
        self.assertEqual((priority, tags), ('low', 'shield'))

    def test_repair_did_not_help(self):
        title, body, priority, _ = vg.words('not_repaired', problems=['no forwarded port'])
        self.assertEqual(title, 'Downloads are not working')
        self.assertEqual(body, '\n\n'.join([
            'The VPN has a problem and restarting it did not help. The homelab tries again later.',
            'What it means: nothing new downloads. Watching still works.',
            'What to do: nothing yet. You get another message if it gives up.',
            'Why: no forwarded port.',
        ]))
        self.assertEqual(priority, 'default')

    def test_default_help_points_at_the_guide(self):
        body = vg.words('gave_up', tries=4, problems=['x'])[1]
        self.assertIn('What to do: look up "downloads are still broken" in docs/06-push-notifications.md', body)


class Env(unittest.TestCase):
    def read(self, text):
        import tempfile
        with tempfile.NamedTemporaryFile('w', suffix='.env', delete=False) as f:
            f.write(text + '\n')
        old, vg.ENV_FILE = vg.ENV_FILE, f.name
        try:
            return vg.env('ALERT_HELP')
        finally:
            vg.ENV_FILE = old
            os.unlink(f.name)

    def test_a_quote_that_belongs_to_the_sentence_stays(self):
        self.assertEqual(self.read('ALERT_HELP=open the manual and find "{say}"'), 'open the manual and find "{say}"')

    def test_quotes_around_the_whole_value_go(self):
        self.assertEqual(self.read('ALERT_HELP="call Sam"'), 'call Sam')
        self.assertEqual(self.read("ALERT_HELP='call Sam'"), 'call Sam')


if __name__ == '__main__':
    unittest.main()
