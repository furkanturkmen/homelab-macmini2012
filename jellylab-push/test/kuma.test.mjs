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

/* --------------------------------------------- remembering, waiting, grouping */

import { note, due, normalise } from '../kuma.mjs';

const DAY = 24 * HOUR;
const OPTS = { holdMs: 15 * MIN, remindMs: DAY, forgetMs: 7 * DAY, help: HELP };
const beat = (monitor, status, msg = 'connect ENETUNREACH 192.168.1.10:8096') =>
  ({ monitor: { ...monitor }, heartbeat: { monitorID: monitor.id, status, msg }, msg: `[${monitor.name}] ${msg}` });
const DOWN = 0;
const UP = 1;

/** Plays events and ticks against one state; times are minutes after NOW. */
function story() {
  let state = normalise(null);
  const said = [];
  return {
    said,
    get state() { return state; },
    kuma(minute, monitor, status, msg) {
      const out = note(state, beat(monitor, status, msg), NOW + minute * MIN);
      state = out.state;
      return out;
    },
    tick(minute) {
      const out = due(state, NOW + minute * MIN, OPTS);
      state = out.state;
      said.push(...out.messages.map((m) => m.title));
      return out.messages;
    },
  };
}

test('nothing is said until it has been down for the whole wait', () => {
  const s = story();
  s.kuma(0, JELLYFIN, DOWN);
  assert.deepEqual(s.tick(14), []);
  const [m] = s.tick(15);
  assert.equal(m.title, 'Jellyfin is down');
  assert.match(m.body, /^Jellyfin has not answered for 15 minutes\./);
  assert.deepEqual(s.tick(16), []);
});

test('a blip is never mentioned, however often it happens', () => {
  const s = story();
  for (let round = 0; round < 6; round++) {
    const t = round * 10;
    s.kuma(t, JELLYFIN, DOWN);
    s.tick(t + 4);
    s.kuma(t + 5, JELLYFIN, UP);
    s.tick(t + 6);
  }
  s.tick(120);
  assert.deepEqual(s.said, []);
  assert.deepEqual(s.state, normalise(null));
});

test('seven that fail together are one message', () => {
  const s = story();
  [SONARR, RADARR, JELLYFIN, BAZARR, NEXTCLOUD, PORTAINER, PROXY].forEach((m) => s.kuma(0, m, DOWN));
  s.tick(15);
  assert.deepEqual(s.said, ['7 things on the homelab are down']);
});

test("Kuma repeating itself does not restart the wait", () => {
  const s = story();
  s.kuma(0, JELLYFIN, DOWN);
  s.kuma(10, JELLYFIN, DOWN);
  assert.equal(s.state.down[JELLYFIN.id].since, NOW);
  assert.equal(s.state.down[JELLYFIN.id].seen, NOW + 10 * MIN);
  s.tick(15);
  assert.deepEqual(s.said, ['Jellyfin is down']);
});

test('what joins later gets its own message, naming what is still down', () => {
  const s = story();
  s.kuma(0, JELLYFIN, DOWN);
  s.tick(15);
  s.kuma(60, PROWLARR, DOWN);
  assert.deepEqual(s.tick(74), []);
  const [m] = s.tick(75);
  assert.equal(m.title, 'Prowlarr is down');
  assert.ok(m.body.endsWith('\n\nStill down from before: Jellyfin.'));
});

test('back to normal waits for the last one', () => {
  const s = story();
  s.kuma(0, JELLYFIN, DOWN);
  s.kuma(0, PROWLARR, DOWN);
  s.tick(15);
  s.kuma(30, PROWLARR, UP);
  assert.deepEqual(s.tick(31), []);
  s.kuma(45, JELLYFIN, UP);
  const [m] = s.tick(46);
  assert.equal(m.title, 'Back to normal: everything answers again');
  assert.equal(m.body, 'Jellyfin and Prowlarr answered again after 46 minutes. Nothing to do.');
  assert.deepEqual(s.tick(47), []);
  assert.deepEqual(s.state, normalise(null));
});

test('one reminder a day while it lasts', () => {
  const s = story();
  s.kuma(0, JELLYFIN, DOWN);
  s.tick(15);
  assert.deepEqual(s.tick(15 + 23 * 60), []);
  assert.equal(s.tick(15 + 24 * 60)[0].title, 'Still down: Jellyfin');
  assert.deepEqual(s.tick(15 + 25 * 60), []);
  assert.equal(s.tick(15 + 48 * 60)[0].title, 'Still down: Jellyfin');
});

test('"up" for something never reported changes nothing', () => {
  const s = story();
  const before = JSON.stringify(s.state);
  assert.equal(s.kuma(0, JELLYFIN, UP).passthrough, null);
  s.tick(1);
  assert.equal(JSON.stringify(s.state), before);
  assert.deepEqual(s.said, []);
});

test('pending and maintenance are not down', () => {
  const s = story();
  s.kuma(0, JELLYFIN, 2);
  s.kuma(1, JELLYFIN, 3);
  s.tick(30);
  assert.deepEqual(s.said, []);
});

test('a monitor Kuma stopped talking about is let go, and the rest can close', () => {
  const s = story();
  s.kuma(0, JELLYFIN, DOWN);
  s.kuma(0, PROWLARR, DOWN);
  s.tick(15);
  // Kuma keeps repeating Prowlarr (resend) but Jellyfin's monitor was deleted.
  for (let day = 1; day <= 7; day++) s.kuma(day * 24 * 60, PROWLARR, DOWN);
  const week = 7 * 24 * 60;
  s.tick(week + 1);
  assert.equal(s.state.down[JELLYFIN.id], undefined);
  s.kuma(week + 2, PROWLARR, UP);
  const [m] = s.tick(week + 3);
  assert.equal(m.title, 'Back to normal: Prowlarr');
});

test('something that flaps after it was reported is not counted twice', () => {
  const s = story();
  s.kuma(0, JELLYFIN, DOWN);
  s.kuma(0, PROWLARR, DOWN);
  s.tick(15);
  s.kuma(20, PROWLARR, UP);
  s.kuma(25, PROWLARR, DOWN);
  s.kuma(30, PROWLARR, UP);
  s.kuma(40, JELLYFIN, UP);
  const [m] = s.tick(41);
  assert.equal(m.body, 'Jellyfin and Prowlarr answered again after 41 minutes. Nothing to do.');
});

test("what Kuma says without a monitor", () => {
  const empty = normalise(null);
  const cert = note(empty, { monitor: null, heartbeat: null, msg: '[x][https://a.tld] server certificate a.tld will be expired in 21 days' }, NOW);
  assert.equal(cert.passthrough, null);
  const probe = note(empty, { monitor: null, heartbeat: null, msg: 'ntfy (phone) Testing' }, NOW);
  assert.deepEqual(probe.passthrough, { title: 'Uptime Kuma', body: 'ntfy (phone) Testing' });
  assert.deepEqual(probe.state, empty);
  assert.equal(note(empty, {}, NOW).passthrough, null);
  assert.equal(note(empty, null, NOW).passthrough, null);
});

test('a state file that is not one starts empty', () => {
  const empty = { down: {}, recovered: [], reminded: null };
  for (const junk of [null, [], 'x', { down: 5 }, { down: { 7: 'x' } }, { down: { 7: { monitor: {}, since: 'then' } } }]) {
    assert.deepEqual(normalise(junk), empty);
  }
  const s = story();
  s.kuma(0, JELLYFIN, DOWN);
  s.tick(15);
  assert.deepEqual(normalise(JSON.parse(JSON.stringify(s.state))), s.state);
});

/* ------------------------------------------------------- sending and keeping */

import { createKuma } from '../kuma.mjs';

/** A push service with a fake ntfy, a fake disk and a clock that is set by hand. */
function service_(disk = { doc: undefined }) {
  const box = { disk, sent: [], ok: true, at: NOW };
  box.kuma = createKuma({
    publish: async (m) => { box.sent.push(m.title); return box.ok; },
    read: async () => box.disk.doc,
    write: async (doc) => { box.disk.doc = JSON.parse(JSON.stringify(doc)); },
    now: () => box.at,
    options: OPTS,
  });
  return box;
}

test('a message ntfy did not take is sent again, once', async () => {
  const s = service_();
  await s.kuma.handle(beat(JELLYFIN, DOWN));
  s.at = NOW + 15 * MIN;
  s.ok = false;
  await s.kuma.tick();
  assert.deepEqual(s.sent, ['Jellyfin is down']);
  assert.equal(s.disk.doc.down[JELLYFIN.id].told, null);
  s.ok = true;
  s.at += MIN;
  await s.kuma.tick();
  await s.kuma.tick();
  assert.deepEqual(s.sent, ['Jellyfin is down', 'Jellyfin is down']);
  assert.equal(s.disk.doc.down[JELLYFIN.id].told, s.at);
});

test('a restart forgets nothing and repeats nothing', async () => {
  const first = service_();
  await first.kuma.handle(beat(JELLYFIN, DOWN));
  first.at = NOW + 15 * MIN;
  await first.kuma.tick();
  assert.deepEqual(first.sent, ['Jellyfin is down']);

  const second = service_(first.disk);
  second.at = NOW + 16 * MIN;
  await second.kuma.tick();
  assert.deepEqual(second.sent, []);
  second.at = NOW + 20 * MIN;
  await second.kuma.handle(beat(JELLYFIN, UP));
  await second.kuma.tick();
  assert.deepEqual(second.sent, ['Back to normal: Jellyfin']);
  assert.deepEqual(second.disk.doc, normalise(null));
});

test('an unreadable state file is an empty one', async () => {
  const s = service_({ doc: 'not a state' });
  await s.kuma.tick();
  await s.kuma.handle(beat(JELLYFIN, DOWN));
  assert.equal(s.disk.doc.down[JELLYFIN.id].since, NOW);
});

test("Kuma's own test message is passed on, its certificate countdown is not", async () => {
  const s = service_();
  assert.deepEqual(await s.kuma.handle({ monitor: null, heartbeat: null, msg: 'My webhook Testing' }), { ok: true });
  await s.kuma.handle({ monitor: null, heartbeat: null, msg: '[a][https://a.tld] server certificate a.tld will be expired in 7 days' });
  assert.deepEqual(s.sent, ['Uptime Kuma']);
});

/* -------------------------------------------- what the review turned up */

import { readFile as readRepoFile } from 'node:fs/promises';
import { optionsFromEnv } from '../kuma.mjs';

test('monitors that fail a minute or two apart are still one event', () => {
  const s = story();
  s.kuma(0, JELLYFIN, DOWN);
  s.kuma(0.6, SONARR, DOWN);
  s.kuma(1.3, RADARR, DOWN);
  const [m] = s.tick(15);
  assert.equal(m.title, '3 things on the homelab are down');
  assert.match(m.body, /cause is probably shared/);
  assert.deepEqual(s.tick(16), []);
  assert.deepEqual(s.tick(17), []);
  assert.deepEqual(s.said, ['3 things on the homelab are down']);
});

test('something that went down much later is not pulled into the message early', () => {
  const s = story();
  s.kuma(0, JELLYFIN, DOWN);
  s.kuma(9, PROWLARR, DOWN);
  assert.equal(s.tick(15)[0].title, 'Jellyfin is down');
  assert.equal(s.tick(24)[0].title, 'Prowlarr is down');
});

test('a monitor Kuma should be repeating, and is not, is let go within hours', () => {
  const s = story();
  const watched = { ...JELLYFIN, interval: 60, resendInterval: 10 };
  s.kuma(0, watched, DOWN);
  s.tick(15);
  s.kuma(25, watched, DOWN);
  assert.ok(s.state.down[JELLYFIN.id]);
  s.tick(80);
  assert.ok(s.state.down[JELLYFIN.id], 'an hour of silence is not yet proof');
  s.tick(90);
  assert.equal(s.state.down[JELLYFIN.id], undefined);
  s.tick(15 + 24 * 60);
  assert.deepEqual(s.said, ['Jellyfin is down']);
});

test('a slow monitor is given the time its own repeats take', () => {
  const s = story();
  const backup = { id: 'b', name: 'Backup', type: 'push', url: 'https://', interval: 93600, resendInterval: 1 };
  s.kuma(0, backup, DOWN);
  s.tick(15);
  assert.equal(s.tick(15 + 24 * 60)[0].title, 'Still down: The nightly backup');
  s.tick(3 * 26 * 60 + 1);
  assert.equal(s.state.down.b, undefined);
});

test('two monitors on one service are one thing', () => {
  const guard = http('g', 'http://seerr-guard:5055/__guard/health');
  const seerr = http('s', 'http://jellyseerr:5055');
  const m = downMessage([item(guard, 15), item(seerr, 16)], { now: NOW, help: HELP });
  assert.equal(m.title, 'The request app is down');
  assert.match(m.body, /^The request app has not answered for 16 minutes\./);
  assert.equal(backMessage([item(guard), item(seerr)], { now: NOW }).title, 'Back to normal: The request app');
  const later = downMessage([item(PROWLARR)], { now: NOW, help: HELP, stillDownBefore: ['The request app', 'The request app', 'Prowlarr'] });
  assert.ok(later.body.endsWith('\n\nStill down from before: The request app.'));
});

test('a port only names a service on the homelab itself', () => {
  const own = '192.168.1.10';
  assert.equal(service(http('Router', 'http://192.168.1.1:8080'), own).name, 'Router');
  assert.equal(service(http('NAS', 'http://192.168.1.30:9000'), own).name, 'NAS');
  assert.equal(service(http('p', 'http://192.168.1.10:8080/admin'), own).key, 'pihole-page');
  assert.equal(service(http('j', 'http://localhost:8096'), own).key, 'jellyfin');
  assert.equal(service(http('j', 'http://jellyfin:8096'), own).key, 'jellyfin');
  const dns = (server) => ({ name: 'Other DNS', type: 'dns', hostname: 'example.com', port: 53, dns_resolve_server: server });
  assert.equal(service(dns('1.1.1.1'), own).name, 'Other DNS');
  assert.equal(service(dns('192.168.1.10'), own).key, 'dns');
  assert.equal(service(dns('pihole'), own).key, 'dns');
});

test('a private https name is not "people outside the house"', () => {
  for (const host of ['nas.homelab.internal', 'printer.local', 'box.lan', 'x.home.arpa']) {
    assert.equal(service(http('Private thing', `https://${host}`)).name, 'Private thing', host);
  }
});

test('the filter check keeps its meaning when it is watched through a public name', () => {
  const s = service({ name: 'c', type: 'keyword', url: 'https://requests.yourdomain.tld/__guard/canary' });
  assert.equal(s.key, 'filter-canary');
});

test('the waits can really be set', async () => {
  assert.equal(optionsFromEnv({ KUMA_HOLD_MS: '120000' }).holdMs, 120000);
  assert.equal(optionsFromEnv({ KUMA_HOLD_MS: '' }).holdMs, 15 * MIN);
  assert.equal(optionsFromEnv({ KUMA_REMIND_MS: '3600000' }).remindMs, HOUR);
  const compose = await readRepoFile(new URL('../../docker-compose.yml', import.meta.url), 'utf8');
  for (const name of ['KUMA_HOLD_MS', 'KUMA_REMIND_MS', 'HOST_LAN_IP', 'ALERT_HELP']) {
    assert.match(compose, new RegExp(`^      ${name}: `, 'm'), name);
  }
});

/* ------------------------------------------------- the backup's two voices */

const BACKUP = { id: 22, name: 'Backup', type: 'push', url: 'https://', interval: 93600, resendInterval: 1 };

test('a backup that never ran is said in its own words', () => {
  const m = downMessage([item(BACKUP, 15, 'No heartbeat in the time window')], { now: NOW, help: HELP });
  assert.equal(m.title, 'The nightly backup did not run');
  assert.equal(m.body, [
    'No backup has reported in since the last one was due.',
    'What it means: the copy of your data outside the house is getting older. Nothing is lost at home.',
    'What to do: nothing yet, it often comes back by itself. Still down in an hour? Then look up "The nightly backup did not run" in docs/06-push-notifications.md',
    'Why: it did not report in when it should have.',
  ].join('\n\n'));
});

test('a backup that failed has already said so itself', () => {
  const s = story();
  s.kuma(0, BACKUP, DOWN, 'backup failed');
  assert.deepEqual(s.state, normalise(null));
  s.tick(20);
  assert.deepEqual(s.said, []);
});
