/**
 * Uptime Kuma's alerts, said so that they mean something.
 *
 * Kuma used to post to ntfy itself. In sixty days that was about two hundred
 * messages, a "Down" and an "Up" for each of about a hundred events, worded
 * like `Prowlarr Down [Uptime-Kuma]` with the text `connect ENETUNREACH
 * 192.168.1.10:9696`. Most were blips: one short network hiccup made seven
 * services report down in the same minute and up again three minutes later,
 * fourteen messages about nothing anyone could do anything about. The few
 * that mattered looked exactly like the rest, so none of them were read.
 *
 * Kuma's wording cannot be changed inside Kuma. So Kuma hands every change
 * here instead (a Webhook notification, POST /notify/kuma), the way Sonarr
 * and Radarr hand theirs to notify.mjs, and this decides what to say:
 *
 * - Nothing, for a while. A service has to stay down for HOLD_MS before
 *   anyone hears of it. Back sooner, and it never happened.
 * - One message for everything that is down together, not one each.
 * - What it means for the people in the house ("nobody can watch films or
 *   series"), what to do, and why, in that order. A helper in the background
 *   arrives quietly; something people notice arrives loudly.
 * - One reminder a day while it lasts, and one "Back to normal" when all of
 *   it is over.
 *
 * Services are recognised by what the stack itself fixes - a container name
 * or a published port - never by the name someone typed for a monitor.
 */
import { isIP } from 'node:net';

const HELP_DEFAULT = 'look up "{say}" in docs/06-push-notifications.md';

/* ------------------------------------------------------------ the services */

// A container name is enough. A port only counts on the homelab itself:
// port 8080 on the router is the router, not Pi-hole's settings page.
const on = (hosts, ports) => (m, at) => hosts.includes(at.host) || (at.own && ports.includes(at.port));

// Names that end like this never leave the house, https or not.
const PRIVATE_NAME = /\.(internal|local|lan|localhost|home\.arpa)$/;

// First match wins, so the particular comes before the general: the filter
// canary before the request app it lives in and before the public name it
// may be watched through, a public name before the service behind it.
const SERVICES = [
  { key: 'filter-canary', match: (m, at) => at.path.endsWith('/__guard/canary'),
    name: 'The content filter check', means: 'titles that should be hidden may be visible in the request app.', loud: true },
  { key: 'public',
    match: (m, at) => at.https && at.host.includes('.') && !isIP(at.host) && !PRIVATE_NAME.test(at.host),
    name: (m, at) => at.host, means: 'people outside the house cannot reach it.', loud: true },
  { key: 'backup', match: (m) => m.type === 'push',
    name: 'The nightly backup', means: 'the copy of your data outside the house is getting older. Nothing is lost at home.', loud: false,
    // A backup does not "answer"; it reports in once a night, or it did not.
    title: 'The nightly backup did not run', first: 'No backup has reported in since the last one was due.' },
  { key: 'jellyfin', match: on(['jellyfin'], [8096]),
    name: 'Jellyfin', means: 'nobody can watch films or series.', loud: true },
  { key: 'dns', match: (m, at) => m.type === 'dns' && at.port === 53 && (at.own || at.host === 'pihole'),
    name: 'Pi-hole', means: 'websites may not open on devices at home.', loud: true },
  { key: 'dns-upstream', match: (m, at) => m.type === 'dns' && at.port === 5053 && at.own,
    name: "Pi-hole's protected line to the internet", means: 'websites may not open on devices at home.', loud: true },
  { key: 'seerr', match: on(['jellyseerr', 'seerr-guard'], [5055]),
    name: 'The request app', means: 'nobody can request films or series.', loud: false },
  { key: 'nextcloud', match: on(['nextcloud'], [8081]),
    name: 'Nextcloud', means: 'files and photos in Nextcloud cannot be reached.', loud: false },
  { key: 'proxy', match: on(['npm'], [81]),
    name: 'The proxy', means: "the homelab's own web addresses may not open.", loud: false },
  { key: 'sonarr', match: on(['sonarr'], [8989]),
    name: 'Sonarr', means: 'new episodes are not picked up. Watching still works.', loud: false },
  { key: 'radarr', match: on(['radarr'], [7878]),
    name: 'Radarr', means: 'new films are not picked up. Watching still works.', loud: false },
  { key: 'prowlarr', match: on(['prowlarr'], [9696]),
    name: 'Prowlarr', means: 'new downloads cannot be found. Watching still works.', loud: false },
  { key: 'flaresolverr', match: on(['flaresolverr'], [8191]),
    name: 'FlareSolverr', means: 'some download sites cannot be searched. Watching still works.', loud: false },
  { key: 'bazarr', match: on(['bazarr'], [6767]),
    name: 'Bazarr', means: 'new subtitles are not fetched. Watching still works.', loud: false },
  { key: 'qbittorrent', match: on(['qbittorrent', 'gluetun'], [8083]),
    name: 'qBittorrent', means: 'nothing downloads. Watching still works.', loud: false },
  { key: 'pihole-page', match: on([], [8080]),
    name: "Pi-hole's settings page", means: 'only the settings page. Internet at home still works.', loud: false },
  { key: 'portainer', match: on(['portainer'], [9000]),
    name: 'Portainer', means: 'only the container control page. Nothing else is affected.', loud: false },
];

const LOCAL = ['localhost', '127.0.0.1', 'host.docker.internal'];

/**
 * Where a monitor points: host, port, path, whether it is https, and whether
 * that host is the homelab itself. `own` is the homelab's address on the home
 * network (HOST_LAN_IP); without it any bare address is taken to be it.
 */
function address(monitor, own) {
  let url = null;
  try {
    url = new URL(monitor.url);
  } catch {
    // A push monitor's url is "https://", a DNS monitor has none.
  }
  // A DNS monitor's target is the resolver it asks, not the name it looks up.
  const asked = monitor.type === 'dns'
    ? String(monitor.dns_resolve_server || 'localhost').split(',')[0].trim()
    : url?.hostname || '';
  const host = asked.toLowerCase();
  return {
    host,
    port: Number(url?.port) || Number(monitor.port) || null,
    path: url?.pathname || '',
    https: url?.protocol === 'https:',
    own: LOCAL.includes(host) || (own ? host === own : isIP(host) !== 0),
  };
}

/** Which service a Kuma monitor watches, and what its absence means. */
export function service(monitor = {}, own = process.env.HOST_LAN_IP) {
  const at = address(monitor, own);
  const found = SERVICES.find((s) => s.match(monitor, at));
  if (!found) {
    return { key: 'other', name: monitor.name || 'A monitor without a name', means: 'it does not answer.', loud: false };
  }
  const name = typeof found.name === 'function' ? found.name(monitor, at) : found.name;
  const own_ = found.title ? { title: found.title, first: found.first } : {};
  return { key: found.key, name, means: found.means, loud: found.loud, ...own_ };
}

/* -------------------------------------------------------------- the wording */

const REASONS = [
  [['certificate has expired'], 'its security certificate has run out.'],
  [['no heartbeat'], 'it did not report in when it should have.'],
  [['enetunreach', 'ehostunreach', 'econnrefused', 'enotfound', 'eai_again'],
    'it does not answer at all (stopped, restarting, or the network is down).'],
  [['timeout', 'etimedout'], 'it is too slow to answer.'],
  [['keyword'], 'it answers, but not with what it should.'],
  [['status code 5'], 'it answers with an error.'],
];

/** Kuma's own reason, in words for someone who does not run servers. */
export function reason(msg) {
  const text = String(msg ?? '').trim();
  if (!text) return 'Uptime Kuma did not say.';
  const low = text.toLowerCase();
  const known = REASONS.find(([needles]) => needles.some((n) => low.includes(n)));
  return known ? known[1] : text.slice(0, 200);
}

const count = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;

/** "15 minutes", "2 hours", "1 day": whole units, never zero. */
export function howLong(ms) {
  const minutes = Math.max(1, Math.floor(ms / 60000));
  if (minutes < 60) return count(minutes, 'minute');
  if (minutes < 24 * 60) return count(Math.floor(minutes / 60), 'hour');
  return count(Math.floor(minutes / (24 * 60)), 'day');
}

const joinNames = (names) => (names.length < 2
  ? names.join('')
  : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** The "what to do" sentence of the household, told what this alert is called. */
export function helpLine(say, template = process.env.ALERT_HELP || HELP_DEFAULT) {
  return template.replaceAll('{say}', say);
}

// Two monitors on one service (by address and by name, or the app and its
// guard) are one thing to the reader: the one down longest speaks for both.
function distinct(items) {
  const byName = new Map();
  for (const i of items) {
    const had = byName.get(i.service.name);
    if (!had || i.since < had.since) byName.set(i.service.name, i);
  }
  return [...byName.values()];
}

// What people notice first, then by name, so the same event always reads the same.
const inOrder = (items) => distinct(items).sort((a, b) =>
  Number(b.service.loud) - Number(a.service.loud) || a.service.name.localeCompare(b.service.name));

const longest = (items, now) => howLong(now - Math.min(...items.map((i) => i.since)));

const titleFor = (item) => item.service.title ?? `${item.service.name} is down`;
const sayFor = (items) => (items.length === 1 ? titleFor(items[0]) : 'several things are down');

function meaning(items) {
  if (items.length === 1) return `What it means: ${items[0].service.means}`;
  const loud = items.filter((i) => i.service.loud);
  const quiet = items.filter((i) => !i.service.loud);
  if (!loud.length) return 'What it means: only helpers in the background. Watching still works.';
  const lines = ['What it means:', ...loud.map((i) => `- ${i.service.name}: ${i.service.means}`)];
  if (quiet.length === 1) lines.push(`${quiet[0].service.name} is a helper in the background; watching still works.`);
  if (quiet.length > 1) lines.push('The others are helpers in the background; watching still works.');
  return lines.join('\n');
}

const loudness = (items) => (items.some((i) => i.service.loud) ? 'high' : 'default');

/** Something has been down long enough to say so. items: [{ service, since, why }]. */
export function downMessage(items, { now, help, stillDownBefore = [] }) {
  const list = inOrder(items);
  const one = list.length === 1;
  const then = helpLine(sayFor(list), help);
  const parts = one
    ? [
      list[0].service.first ?? `${list[0].service.name} has not answered for ${longest(list, now)}.`,
      meaning(list),
      `What to do: nothing yet, it often comes back by itself. Still down in an hour? Then ${then}`,
      `Why: ${reason(list[0].why)}`,
    ]
    : [
      `Not answering for ${longest(list, now)}: ${joinNames(list.map((i) => i.service.name))}.`,
      meaning(list),
      `What to do: nothing yet, they often come back by themselves. Still down in an hour? Then ${then}`,
      list.length === 2
        ? ['Why:', ...list.map((i) => `- ${i.service.name}: ${reason(i.why)}`)].join('\n')
        : "Why: they stopped at the same moment, so the cause is probably shared: the homelab's network, or the homelab itself.",
    ];
  const now_ = new Set(list.map((i) => i.service.name));
  const before = [...new Set(stillDownBefore)].filter((name) => !now_.has(name));
  if (before.length) parts.push(`Still down from before: ${joinNames(before)}.`);
  return {
    title: one ? titleFor(list[0]) : `${list.length} things on the homelab are down`,
    body: parts.join('\n\n'),
    priority: loudness(list),
    tags: 'red_circle',
  };
}

/** The daily reminder while it lasts. */
export function stillMessage(items, { now, help }) {
  const list = inOrder(items);
  return {
    title: `Still down: ${joinNames(list.map((i) => i.service.name))}`,
    body: [
      `Down for ${longest(list, now)} now.`,
      meaning(list),
      `What to do: ${helpLine(sayFor(list), help)}`,
    ].join('\n\n'),
    priority: loudness(list),
    tags: 'red_circle',
  };
}

/** Everything that was reported answers again. */
export function backMessage(items, { now }) {
  const list = inOrder(items);
  const names = joinNames(list.map((i) => i.service.name));
  return {
    title: list.length === 1 ? `Back to normal: ${names}` : 'Back to normal: everything answers again',
    body: `${names} answered again after ${longest(list, now)}. Nothing to do.`,
    priority: 'default',
    tags: 'green_circle',
  };
}

/* ------------------------------------------- remembering, waiting, grouping */

/*
 * The state, small enough to read in the file it is kept in:
 *
 *   down       what Kuma says is down now, by monitor id:
 *              { monitor, since, why, told, seen }
 *              since  when it went down (the first time Kuma said so)
 *              told   when a message about it went out, or null if not yet
 *              seen   the last time Kuma mentioned it as down
 *   recovered  reported, and answering again, while others of the same
 *              event are still down; they wait here for "Back to normal"
 *   reminded   when the last message about the open event went out
 *
 * Times are epoch milliseconds. Nothing here reads a clock or sends
 * anything: note() and due() take the time and return what follows from it.
 */

const empty = () => ({ down: {}, recovered: [], reminded: null });

const isEntry = (e) => e && typeof e === 'object' && e.monitor && typeof e.monitor === 'object'
  && Number.isFinite(e.since);

/** Whatever was read from disk, as a state. Anything unrecognisable is dropped. */
export function normalise(doc) {
  const state = empty();
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return state;
  if (doc.down && typeof doc.down === 'object' && !Array.isArray(doc.down)) {
    for (const [id, e] of Object.entries(doc.down)) {
      if (isEntry(e)) state.down[id] = entry(e);
    }
  }
  if (Array.isArray(doc.recovered)) state.recovered = doc.recovered.filter(isEntry).map(entry);
  if (Number.isFinite(doc.reminded)) state.reminded = doc.reminded;
  return state;
}

function entry(e) {
  return {
    monitor: slim(e.monitor),
    since: e.since,
    why: typeof e.why === 'string' ? e.why : '',
    told: Number.isFinite(e.told) ? e.told : null,
    seen: Number.isFinite(e.seen) ? e.seen : e.since,
  };
}

// Only what service() and a human reading the state file need.
const slim = (m) => ({
  id: m.id ?? null, name: m.name ?? null, type: m.type ?? null,
  url: m.url ?? null, hostname: m.hostname ?? null, port: m.port ?? null,
  dns_resolve_server: m.dns_resolve_server ?? null,
  interval: m.interval ?? null, resendInterval: m.resendInterval ?? null,
});

const HOUR_MS = 60 * 60 * 1000;
const GROUP_MS = 5 * 60 * 1000;

/**
 * How long Kuma may be silent about a monitor that is down before it is
 * clear Kuma has stopped watching it (deleted, paused, in maintenance) or its
 * "up" got lost. A monitor set to repeat "down" tells us its own rhythm:
 * three missed repeats, and never less than an hour. One that never repeats
 * can only be given a long time.
 */
function patience(monitor, forgetMs) {
  const repeat = Number(monitor.interval) * Number(monitor.resendInterval) * 1000;
  return repeat > 0 ? Math.max(3 * repeat, HOUR_MS) : forgetMs;
}

const DOWN = 0;
const UP = 1;

/**
 * Take in one thing Kuma said: { heartbeat, monitor, msg }.
 *
 * Returns the new state and, for the rare message that is not about a
 * monitor, what to pass on as it is. Kuma's certificate countdown is one of
 * those and is dropped: scripts/cert-guard.py reports a certificate that
 * will not renew, with a date and a reason, and Kuma's "will be expired in 21
 * days" said neither.
 */
export function note(state, payload, now) {
  const { monitor, heartbeat, msg } = payload ?? {};
  if (!monitor) {
    const text = typeof msg === 'string' ? msg.trim() : '';
    const passthrough = text && !/will be expired in/i.test(text) ? { title: 'Uptime Kuma', body: text } : null;
    return { state, passthrough };
  }
  const id = String(monitor.id ?? heartbeat?.monitorID ?? monitor.name);
  const next = structuredClone(state);

  // backup.sh reports "down" itself when it fails, and has by then sent its
  // own message saying where it stopped. Kuma's part is the other failure:
  // the backup that never ran, which shows as a missing heartbeat.
  if (heartbeat?.status === DOWN && service(monitor).key === 'backup' && /backup failed/i.test(String(heartbeat.msg ?? ''))) {
    return { state, passthrough: null };
  }

  if (heartbeat?.status === DOWN) {
    const waiting = next.recovered.findIndex((e) => String(e.monitor.id ?? e.monitor.name) === id);
    if (next.down[id]) {
      next.down[id].seen = now;
    } else if (waiting >= 0) {
      // Reported, came back, and is gone again before the event closed: it
      // is the same outage, not a new one.
      const [back] = next.recovered.splice(waiting, 1);
      next.down[id] = { ...back, seen: now };
    } else {
      next.down[id] = { monitor: slim(monitor), since: now, why: String(heartbeat.msg ?? msg ?? ''), told: null, seen: now };
    }
  } else if (heartbeat?.status === UP && next.down[id]) {
    if (next.down[id].told) next.recovered.push(next.down[id]);
    delete next.down[id];
  } else {
    return { state, passthrough: null };
  }
  return { state: next, passthrough: null };
}

const asItem = (e) => ({ id: e.monitor.id, service: service(e.monitor), since: e.since, why: e.why });

/**
 * What has to be said at this moment, and the state once it has been said.
 *
 * The caller keeps the returned state only if the messages really went out;
 * otherwise it keeps the old one and the same messages come up again.
 */
export function due(state, now, { holdMs, remindMs, forgetMs, help, groupMs = GROUP_MS }) {
  const next = structuredClone(state);
  const messages = [];

  // Kuma repeats "down" while a monitor is down. One it has stopped
  // mentioning was deleted or paused there and will never come "up".
  for (const [id, e] of Object.entries(next.down)) {
    if (now - e.seen >= patience(e.monitor, forgetMs)) delete next.down[id];
  }

  const entries = Object.values(next.down);
  const waited = entries.filter((e) => !e.told && now - e.since >= holdMs);
  // Monitors run on their own clocks, so one cause shows up as reports a
  // minute or two apart. What went down close to the first one is the same
  // event and goes into the same message, a little before its own wait is up.
  const first = Math.min(...waited.map((e) => e.since));
  const fresh = waited.length ? entries.filter((e) => !e.told && e.since - first <= groupMs) : [];
  const open = entries.filter((e) => e.told);

  if (fresh.length) {
    messages.push(downMessage(fresh.map(asItem), {
      now, help, stillDownBefore: inOrder(open.map(asItem)).map((i) => i.service.name),
    }));
    for (const e of fresh) e.told = now;
    next.reminded = now;
  } else if (open.length && next.reminded !== null && now - next.reminded >= remindMs) {
    messages.push(stillMessage(open.map(asItem), { now, help }));
    next.reminded = now;
  }

  if (!Object.values(next.down).some((e) => e.told)) {
    if (next.recovered.length) messages.push(backMessage(next.recovered.map(asItem), { now }));
    next.recovered = [];
    next.reminded = null;
  }
  return { state: next, messages };
}

/* ------------------------------------------------------ sending and keeping */

const MINUTE = 60 * 1000;

/** The waits, from the environment; a missing or silly value is the default. */
export function optionsFromEnv(env = process.env) {
  const ms = (name, fallback) => (Number(env[name]) > 0 ? Number(env[name]) : fallback);
  return {
    holdMs: ms('KUMA_HOLD_MS', 15 * MINUTE),
    remindMs: ms('KUMA_REMIND_MS', 24 * 60 * MINUTE),
    forgetMs: ms('KUMA_FORGET_MS', 7 * 24 * 60 * MINUTE),
    help: env.ALERT_HELP || undefined,
  };
}

/**
 * The part with a memory: takes what Kuma says, and on every tick sends what
 * has become due.
 *
 * publish(message) answers true when the message really went out. read() and
 * write(doc) keep the state somewhere that survives a restart, so a service
 * that was down before one is not announced twice and is not forgotten.
 */
export function createKuma({ publish, read, write, now = Date.now, options = optionsFromEnv(), log = () => {} }) {
  let state = null;
  // One thing at a time: a report from Kuma and a tick both read and write
  // the state, and neither may work from the other's stale copy.
  let queue = Promise.resolve();
  const inTurn = (work) => {
    const run = queue.then(work);
    queue = run.catch(() => {});
    return run;
  };

  async function loaded() {
    if (state) return state;
    let doc;
    try {
      doc = await read();
    } catch (err) {
      log(`kuma: state unreadable, starting empty: ${err.message}`);
    }
    state = normalise(doc);
    return state;
  }

  async function keep(next) {
    if (JSON.stringify(next) === JSON.stringify(state)) return;
    state = next;
    await write(state);
  }

  return {
    /** One report from Kuma. */
    handle: (payload) => inTurn(async () => {
      const out = note(await loaded(), payload, now());
      await keep(out.state);
      if (out.passthrough) await publish({ ...out.passthrough, tags: 'information_source', priority: 'default' });
      else if (!payload?.monitor) log(`kuma: dropped "${String(payload?.msg ?? '').slice(0, 120)}"`);
      return { ok: true };
    }),

    /** Send what is due. Anything ntfy did not take stays due. */
    tick: () => inTurn(async () => {
      const out = due(await loaded(), now(), options);
      for (const message of out.messages) {
        if (!(await publish(message))) {
          log(`kuma: "${message.title}" not sent, trying again at the next tick`);
          return;
        }
      }
      await keep(out.state);
    }),
  };
}
