/**
 * What an Uptime Kuma alert becomes: which service it is about, what that
 * means for the people in the house, and when anything is said at all.
 *
 * The monitors below are shaped like the ones Kuma really sends, and the
 * cases are the ones that made the old messages useless: a hiccup that took
 * seven services "down" for three minutes, and a text like
 * "connect ENETUNREACH 192.168.1.10:9696".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  service, reason, howLong, helpLine, downMessage, stillMessage, backMessage,
} from '../kuma.mjs';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const NOW = Date.parse('2026-12-14T12:00:00Z');
const HELP = 'look up "{say}" in docs/06-push-notifications.md';

const http = (name, url) => ({ id: name, name, type: 'http', url, hostname: null, port: null });
const JELLYFIN = http('Jellyfin', 'http://192.168.1.10:8096');
const PROWLARR = http('Prowlarr', 'http://prowlarr:9696');
const SONARR = http('Sonarr - shows', 'http://192.168.1.10:8989');
const RADARR = http('Radarr - films', 'http://192.168.1.10:7878');
const BAZARR = http('Bazarr', 'http://192.168.1.10:6767');
const NEXTCLOUD = http('Nextcloud', 'http://192.168.1.10:8081');
const PORTAINER = http('Portainer', 'http://192.168.1.10:9000');
const PROXY = http('NPM', 'http://192.168.1.10:81');

const item = (monitor, minutes = 15, why = 'connect ENETUNREACH 192.168.1.10:8096') =>
  ({ id: monitor.id, service: service(monitor), since: NOW - minutes * MIN, why });

test('each service of the stack is recognised by its address, not by the name of its monitor', () => {
  const cases = [
    [JELLYFIN, 'jellyfin', 'Jellyfin', true],
    [http('watch', 'http://jellyfin:8096/health'), 'jellyfin', 'Jellyfin', true],
    [{ name: 'x', type: 'keyword', url: 'https://jellyfin.yourdomain.tld/health' }, 'public', 'jellyfin.yourdomain.tld', true],
    [{ name: 'Backup', type: 'push', url: 'https://' }, 'backup', 'The nightly backup', false],
    [{ name: 'dns', type: 'dns', url: null, hostname: 'example.com', port: 53 }, 'dns', 'Pi-hole', true],
    [{ name: 'dns', type: 'dns', url: null, hostname: 'example.com', port: 5053 }, 'dns-upstream', "Pi-hole's protected line to the internet", true],
    [{ name: 'c', type: 'keyword', url: 'http://seerr-guard:5055/__guard/canary' }, 'filter-canary', 'The content filter check', true],
    [http('g', 'http://seerr-guard:5055/__guard/health'), 'seerr', 'The request app', false],
    [http('s', 'http://jellyseerr:5055'), 'seerr', 'The request app', false],
    [NEXTCLOUD, 'nextcloud', 'Nextcloud', false],
    [PROXY, 'proxy', 'The proxy', false],
    [SONARR, 'sonarr', 'Sonarr', false],
    [RADARR, 'radarr', 'Radarr', false],
    [PROWLARR, 'prowlarr', 'Prowlarr', false],
    [http('f', 'http://flaresolverr:8191'), 'flaresolverr', 'FlareSolverr', false],
    [BAZARR, 'bazarr', 'Bazarr', false],
    [http('q', 'http://gluetun:8083'), 'qbittorrent', 'qBittorrent', false],
    [http('p', 'http://192.168.1.10:8080/admin'), 'pihole-page', "Pi-hole's settings page", false],
    [PORTAINER, 'portainer', 'Portainer', false],
  ];
  for (const [monitor, key, name, loud] of cases) {
    const s = service(monitor);
    assert.deepEqual([s.key, s.name, s.loud], [key, name, loud], monitor.url ?? monitor.type);
    assert.ok(s.means.endsWith('.'), key);
  }
  assert.equal(service(JELLYFIN).means, 'nobody can watch films or series.');
  assert.equal(service(PROWLARR).means, 'new downloads cannot be found. Watching still works.');
});

test('a monitor of something else keeps its own name', () => {
  const s = service(http('Garden camera', 'http://192.168.1.40:1234'));
  assert.deepEqual(s, { key: 'other', name: 'Garden camera', means: 'it does not answer.', loud: false });
  assert.equal(service({ name: 'Odd', type: 'http', url: 'not a url' }).name, 'Odd');
  assert.equal(service({ type: 'ping' }).name, 'A monitor without a name');
});

test('https on a bare address is not a public name', () => {
  assert.equal(service(http('j', 'https://192.168.1.10:8096')).key, 'jellyfin');
  assert.equal(service(http('j', 'https://jellyfin:8096')).key, 'jellyfin');
});

test('the reason Kuma gives, in plain words', () => {
  const cases = {
    'certificate has expired': 'its security certificate has run out.',
    'No heartbeat in the time window': 'it did not report in when it should have.',
    'connect ENETUNREACH 192.168.1.10:9696': 'it does not answer at all (stopped, restarting, or the network is down).',
    'connect ECONNREFUSED 172.18.0.9:8989': 'it does not answer at all (stopped, restarting, or the network is down).',
    'getaddrinfo ENOTFOUND prowlarr': 'it does not answer at all (stopped, restarting, or the network is down).',
    'getaddrinfo EAI_AGAIN prowlarr': 'it does not answer at all (stopped, restarting, or the network is down).',
    'queryA ETIMEOUT example.com': 'it is too slow to answer.',
    'timeout of 48000ms exceeded': 'it is too slow to answer.',
    '200 - OK, but keyword is not in [{"ok":false}]': 'it answers, but not with what it should.',
    'Request failed with status code 502': 'it answers with an error.',
  };
  for (const [msg, text] of Object.entries(cases)) assert.equal(reason(msg), text, msg);
  assert.equal(reason('z'.repeat(300)).length, 200);
  assert.equal(reason(''), 'Uptime Kuma did not say.');
  assert.equal(reason(undefined), 'Uptime Kuma did not say.');
});

test('how long, in whole units', () => {
  const cases = [[1 * MIN, '1 minute'], [15 * MIN, '15 minutes'], [59 * MIN, '59 minutes'], [60 * MIN, '1 hour'],
    [150 * MIN, '2 hours'], [24 * HOUR, '1 day'], [50 * HOUR, '2 days'], [10 * 1000, '1 minute']];
  for (const [ms, text] of cases) assert.equal(howLong(ms), text);
});

test('the help sentence carries what to say', () => {
  assert.equal(helpLine('Jellyfin is down', 'open the manual and find "{say}"'), 'open the manual and find "Jellyfin is down"');
  assert.equal(helpLine('Jellyfin is down', HELP), 'look up "Jellyfin is down" in docs/06-push-notifications.md');
  assert.equal(helpLine('Jellyfin is down', 'call the neighbour'), 'call the neighbour');
});

test('one thing down', () => {
  const m = downMessage([item(JELLYFIN)], { now: NOW, help: HELP });
  assert.equal(m.title, 'Jellyfin is down');
  assert.equal(m.body, [
    'Jellyfin has not answered for 15 minutes.',
    'What it means: nobody can watch films or series.',
    'What to do: nothing yet, it often comes back by itself. Still down in an hour? Then look up "Jellyfin is down" in docs/06-push-notifications.md',
    'Why: it does not answer at all (stopped, restarting, or the network is down).',
  ].join('\n\n'));
  assert.deepEqual([m.priority, m.tags], ['high', 'red_circle']);
});

test('a helper in the background arrives quietly', () => {
  const m = downMessage([item(PROWLARR)], { now: NOW, help: HELP });
  assert.equal(m.title, 'Prowlarr is down');
  assert.equal(m.priority, 'default');
});

test('two things down, each with its own reason', () => {
  const m = downMessage([item(PROWLARR, 15, 'timeout of 48000ms exceeded'), item(JELLYFIN, 17)], { now: NOW, help: HELP });
  assert.equal(m.title, '2 things on the homelab are down');
  assert.equal(m.body, [
    'Not answering for 17 minutes: Jellyfin and Prowlarr.',
    'What it means:\n- Jellyfin: nobody can watch films or series.\nProwlarr is a helper in the background; watching still works.',
    'What to do: nothing yet, they often come back by themselves. Still down in an hour? Then look up "several things are down" in docs/06-push-notifications.md',
    'Why:\n- Jellyfin: it does not answer at all (stopped, restarting, or the network is down).\n- Prowlarr: it is too slow to answer.',
  ].join('\n\n'));
  assert.equal(m.priority, 'high');
});

test('seven at once is one message with one likely cause', () => {
  const m = downMessage([SONARR, RADARR, JELLYFIN, BAZARR, NEXTCLOUD, PORTAINER, PROXY].map((x) => item(x)), { now: NOW, help: HELP });
  assert.equal(m.title, '7 things on the homelab are down');
  assert.equal(m.body, [
    'Not answering for 15 minutes: Jellyfin, Bazarr, Nextcloud, Portainer, Radarr, Sonarr and The proxy.',
    'What it means:\n- Jellyfin: nobody can watch films or series.\nThe others are helpers in the background; watching still works.',
    'What to do: nothing yet, they often come back by themselves. Still down in an hour? Then look up "several things are down" in docs/06-push-notifications.md',
    "Why: they stopped at the same moment, so the cause is probably shared: the homelab's network, or the homelab itself.",
  ].join('\n\n'));
});

test('only helpers down', () => {
  const m = downMessage([item(SONARR), item(RADARR), item(BAZARR)], { now: NOW, help: HELP });
  assert.match(m.body, /\n\nWhat it means: only helpers in the background\. Watching still works\.\n\n/);
  assert.equal(m.priority, 'default');
});

test('what was already down is named last', () => {
  const m = downMessage([item(PROWLARR)], { now: NOW, help: HELP, stillDownBefore: ['Nextcloud', 'Jellyfin'] });
  assert.ok(m.body.endsWith('\n\nStill down from before: Nextcloud and Jellyfin.'));
});

test('still down, a day later', () => {
  const one = stillMessage([item(JELLYFIN, 24 * 60 + 15)], { now: NOW, help: HELP });
  assert.equal(one.title, 'Still down: Jellyfin');
  assert.equal(one.body, [
    'Down for 1 day now.',
    'What it means: nobody can watch films or series.',
    'What to do: look up "Jellyfin is down" in docs/06-push-notifications.md',
  ].join('\n\n'));
  assert.deepEqual([one.priority, one.tags], ['high', 'red_circle']);

  const two = stillMessage([item(PROWLARR, 26 * 60), item(SONARR, 30 * 60)], { now: NOW, help: HELP });
  assert.equal(two.title, 'Still down: Prowlarr and Sonarr');
  assert.equal(two.body, [
    'Down for 1 day now.',
    'What it means: only helpers in the background. Watching still works.',
    'What to do: look up "several things are down" in docs/06-push-notifications.md',
  ].join('\n\n'));
});

test('back to normal', () => {
  const one = backMessage([item(JELLYFIN, 125)], { now: NOW });
  assert.equal(one.title, 'Back to normal: Jellyfin');
  assert.equal(one.body, 'Jellyfin answered again after 2 hours. Nothing to do.');
  assert.deepEqual([one.priority, one.tags], ['default', 'green_circle']);

  const two = backMessage([item(PROWLARR, 40), item(JELLYFIN, 38)], { now: NOW });
  assert.equal(two.title, 'Back to normal: everything answers again');
  assert.equal(two.body, 'Jellyfin and Prowlarr answered again after 40 minutes. Nothing to do.');
});
