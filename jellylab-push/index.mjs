/**
 * jellylab-push — answers the questions about the homelab that the Jellylab
 * app needs and Jellyfin cannot.
 *
 * Four questions so far.
 *
 * How much room is left on the media drive: Jellyfin has no API for it — it
 * reports what is in the library, never what is left to put there — and this
 * container already has the media mount visible, so a single statfs answers it.
 *
 * And what is actually downloading. Jellyseerr reports that already, but it
 * asks Sonarr for its queue without raising the page size, so it only ever sees
 * the first twenty rows. Sonarr queues one row per *episode*, so a single
 * 23-episode season pack fills the page on its own and everything behind it
 * looks idle - including, absurdly, whichever download is actually moving while
 * a stalled one sits at the top. This reads the whole queue.
 *
 * And what is not being looked for at all. A film still in cinemas sits at
 * "Processing" indefinitely and reads as a search finding nothing, when Radarr
 * has simply not started one and should not: isAvailable is false until the
 * film reaches its minimumAvailability.
 *
 * And, asked by hand rather than polled, what could actually be grabbed for a
 * title that is going nowhere. "Searching" covers both a release being chosen
 * badly and no permitted release existing at all, and those need opposite
 * fixes.
 *
 * It used to also bridge ntfy to Expo Push, so notifications would arrive
 * inside the app rather than in ntfy's own app. That is gone. Native iOS push
 * needs the `aps-environment` entitlement, Apple only issues it to a paid
 * Developer Program account, and this build deliberately strips it (see
 * plugins/withoutPushEntitlement.js). Notifications go to the ntfy app, which
 * works and costs nothing. The name is kept because the container, the port and
 * the app's configured URL all refer to it; the bridge is recoverable from git
 * if a paid account ever makes it worth having.
 *
 * What it does do for notifications is word them: Sonarr and Radarr hand their
 * import events here and notify.mjs turns thirty "Episode added" pushes into
 * one, and a stuck import into a sentence saying why.
 *
 * No npm dependencies on purpose — this is a stock node image with the file
 * mounted in. Nothing to build, nothing to keep patched.
 */

import { createServer } from 'node:http';
import { statfs, readFile, writeFile, mkdir, rename } from 'node:fs/promises';

import * as filters from './filters.mjs';
import * as notify from './notify.mjs';
import * as kuma from './kuma.mjs';
import * as stale from './stale.mjs';
import * as subtitles from './subtitles.mjs';
import * as animeSubs from './anime-subs.mjs';

const {
  PUSH_PORT = '8099',
  MEDIA_PATH = '/media',
  // The API keys stay here, on the server. The app asks this service instead,
  // so a phone never holds a credential that can rewrite the library.
  SONARR_URL = 'http://sonarr:8989',
  SONARR_API_KEY = '',
  RADARR_URL = 'http://radarr:7878',
  RADARR_API_KEY = '',
  // qBittorrent, for the numbers the *arrs only refresh once a minute.
  // Optional: without a password everything below is skipped and the app gets
  // exactly what it got before.
  QBIT_URL = 'http://gluetun:8083',
  QBIT_USER = '',
  QBIT_PASSWORD = '',
  // Prowlarr records every query it ran and how many results came back, which
  // is the difference between "still looking" and "looked, found nothing".
  // Optional, like qBittorrent.
  PROWLARR_URL = 'http://prowlarr:9696',
  PROWLARR_API_KEY = '',
  // Shared with seerr-guard, which sends filter changes made through Seerr's
  // settings API here instead of writing the store itself.
  FILTER_STORE_SECRET = '',
  // Where the filter page may be opened and signed into from. Home networks
  // only: an administrator account that may only sign in at home must not be
  // reachable from the mesh VPN through this page.
  ADMIN_NETWORKS = '192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,127.0.0.1/32',
  // The optional public relay (docs/10-public-relay.md). A visitor who came in
  // through it reaches this service via npm, which appends the hop it received
  // the request from to X-Forwarded-For. That hop is believed only when npm
  // itself - a peer inside INTERNAL_NETWORKS - is the one saying it, and it
  // marks a relay visitor when it lies inside RELAY_NETWORKS. Empty = no relay.
  INTERNAL_NETWORKS = '172.18.0.0/16,127.0.0.1/32',
  RELAY_NETWORKS = '',
} = process.env;

const log = (...a) => console.log(new Date().toISOString(), ...a);

/** `192.168.0.0/16,10.0.0.0/8` into ranges; IPv4 only, bad entries dropped. */
function parseCidrs(text) {
  const toNum = (ip) => {
    const parts = String(ip).replace(/^::ffff:/, '').split('.');
    if (parts.length !== 4 || parts.some(p => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return null;
    return parts.reduce((n, p) => n * 256 + Number(p), 0);
  };
  const ranges = [];
  for (const raw of String(text).split(',')) {
    const [base, bits = '32'] = raw.trim().split('/');
    const start = toNum(base);
    if (start === null || !(Number(bits) >= 0 && Number(bits) <= 32)) continue;
    const size = 2 ** (32 - Number(bits));
    ranges.push({ first: start - (start % size), last: start - (start % size) + size - 1 });
  }
  return { ranges, toNum };
}
const inside = (nets, ip) => {
  const n = nets.toNum(ip ?? '');
  return n !== null && nets.ranges.some(r => n >= r.first && n <= r.last);
};
const adminNets = parseCidrs(ADMIN_NETWORKS);
const internalNets = parseCidrs(INTERNAL_NETWORKS);
const relayNets = parseCidrs(RELAY_NETWORKS);

/**
 * Whether a request arrived through the public relay.
 *
 * Only the last X-Forwarded-For entry counts, because that is the one npm
 * appended; anything to its left is whatever the visitor chose to send. And it
 * counts only when the peer is npm, on the Docker network - a device on the LAN
 * talking to port 8099 directly cannot claim to be relayed, or not.
 */
const viaRelay = (req) => {
  if (!relayNets.ranges.length) return false;
  const xff = String(req.headers['x-forwarded-for'] ?? '').trim();
  if (!xff || !inside(internalNets, req.socket.remoteAddress)) return false;
  return inside(relayNets, xff.split(',').pop().trim());
};

// npm's own address is in the home ranges, so without the relay check every
// relay visitor would look like they were at home.
const fromHomeNetwork = (req) => inside(adminNets, req.socket.remoteAddress) && !viaRelay(req);

/*
 * Who is asking, for a relay visitor. A Jellyfin token, checked against
 * Jellyfin and remembered for a minute: the app polls /downloads every few
 * seconds, and each of those should not be a round trip to Jellyfin.
 */
const SIGNED_IN = new Map();
async function signedIn(token) {
  if (!token) throw Object.assign(new Error('sign in to Jellyfin first'), { status: 401 });
  const hit = SIGNED_IN.get(token);
  if (hit && hit.until > Date.now()) return hit.name;
  const name = await filters.whoAmI(token);
  if (SIGNED_IN.size > 500) SIGNED_IN.clear();
  SIGNED_IN.set(token, { name, until: Date.now() + 60_000 });
  return name;
}

/** What a relay visitor may do: look, never change anything. */
const RELAY_READS = new Set(['/storage', '/downloads', '/filters', '/filters/for']);

/** npm serves this service under the public Jellyfin name at this path. */
const PUBLIC_PREFIX = '/jellylab-push';

const send = (res, code, obj) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
};

/**
 * The JSON body of a small POST.
 *
 * Nothing this service accepts is large, so a body that grows past the cap is
 * refused rather than buffered. Throws carrying the status to answer with.
 */
/**
 * A plain text body, for the app's own log.
 *
 * Separate from readJson because a log is text and forcing it through JSON to
 * be read is how logs become unreadable. The limit is generous by the
 * standards of this file and small by the standards of a log: a thousand lines
 * of the app's output is around a hundred kilobytes.
 */
async function readText(req, limit = 1_000_000) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw Object.assign(new Error('too large'), { status: 413 });
  }
  return body;
}

async function readJson(req, limit = 4096) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw Object.assign(new Error('too large'), { status: 413 });
  }
  try {
    return JSON.parse(body || '{}');
  } catch {
    throw Object.assign(new Error('invalid json'), { status: 400 });
  }
}

/**
 * One page of a Sonarr or Radarr queue.
 *
 * Both are the same API with a different noun, so one function serves both.
 * The timeout matters: a wedged *arr should make this endpoint answer without
 * progress, not hang the app waiting for it.
 */
async function queuePage(base, key, page, extra) {
  const url = `${base}/api/v3/queue?page=${page}&pageSize=200&${extra}&apikey=${key}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}

/**
 * The whole queue, not the first page of it.
 *
 * Paging until the records run out is the entire point of this endpoint - the
 * bug being worked around is precisely an assumption that page one is
 * everything. Capped at ten pages so a runaway queue cannot spin here forever.
 */
async function wholeQueue(base, key, extra) {
  const records = [];
  for (let page = 1; page <= 10; page++) {
    const body = await queuePage(base, key, page, extra);
    const batch = body.records ?? [];
    records.push(...batch);
    if (records.length >= (body.totalRecords ?? 0) || batch.length === 0) break;
  }
  return records;
}

/**
 * Queue rows collapsed to one entry per title, keyed by TMDB id.
 *
 * A season pack appears once per episode - 23 rows describing one torrent, each
 * carrying the size of the whole thing. Summing them would report 23 times the
 * real size, so the largest row wins instead: they all describe the same
 * download, so the largest is the download.
 *
 * TMDB rather than TVDB because that is what Jellyseerr keys a request on, and
 * matching them up is the only reason this exists.
 */
function byTmdbId(records, pick, live = {}) {
  /*
   * Group by download first, series second.
   *
   * The old rule was "largest row wins", which is right for a season pack -
   * one torrent reported once per episode, every row carrying the whole size -
   * and wrong for the other shape. Eight episodes grabbed as eight separate
   * torrents are eight real downloads, and reporting the largest of them as
   * the series' progress says 50% while seven are finished.
   *
   * downloadId is what tells the two apart: rows of one pack share a hash,
   * separate torrents do not. So dedupe by hash, then add up what is left.
   */
  const byId = {};
  // The seasons each download covers. Gathered from every row before the
  // dedupe below keeps one per hash, because a two-season pack is one hash
  // across rows of both seasons.
  const seasonsOf = {};
  for (const r of records) {
    const tmdbId = pick(r)?.tmdbId;
    if (!tmdbId) continue;
    // A row with no downloadId cannot be grouped with anything, so it counts
    // as its own download rather than silently merging with another.
    const hash = (r.downloadId ?? '').toLowerCase() || `row:${r.id ?? Math.random()}`;
    if (typeof r.seasonNumber === 'number') (seasonsOf[hash] ??= new Set()).add(r.seasonNumber);
    const m = byId[tmdbId] ?? (byId[tmdbId] = new Map());
    const prev = m.get(hash);
    if (!prev || (r.size ?? 0) > (prev.size ?? 0)) m.set(hash, r);
  }

  const out = {};
  for (const [tmdbId, m] of Object.entries(byId)) {
    const entries = [...m.entries()];
    out[tmdbId] = summarise(entries.map(([, r]) => r), live);

    /*
     * And each download on its own, with the seasons it covers.
     *
     * A series is one entry however many seasons are coming down, and the app
     * files a request per season selection - so two requests for one series
     * drew the same bar. A show's seasons three and four arrived as a pack
     * and four single episodes, and a request for either could only show both.
     * These let the app add up just the downloads a request is about. The
     * series total above stays, for anything that wants the whole picture.
     */
    if (entries.some(([hash]) => seasonsOf[hash])) {
      out[tmdbId].grabs = entries.map(([hash, r]) => ({
        seasons: [...(seasonsOf[hash] ?? [])].sort((a, b) => a - b),
        ...summarise([r], live),
      }));
    }
  }
  return out;
}

/**
 * One title's downloads added up: sizes summed, everything descriptive taken
 * from the download still going.
 */
function summarise(rows, live) {
  const left = rows.reduce((a, x) => a + (x.sizeleft ?? x.sizeLeft ?? 0), 0);
  const size = rows.reduce((a, x) => a + (x.size ?? 0), 0);
  /*
   * The one still going, because that is what the title, the ETA and the
   * stall reason should describe - the download you are waiting on, not
   * whichever happens to be biggest. With everything finished it falls back
   * to the largest, which is the one that mattered.
   */
  const r = rows.reduce((a, x) =>
    ((x.sizeleft ?? x.sizeLeft ?? 0) > (a.sizeleft ?? a.sizeLeft ?? 0) ? x : a), rows[0]);
  const hash = (r.downloadId ?? '').toLowerCase();

  return {
    size,
    sizeLeft: left,
    percent: size > 0 ? Math.max(0, Math.min(1, (size - left) / size)) : null,
    // How many separate downloads this series is arriving as. One for a
    // season pack or a single episode; the app can say "8 files" rather
    // than implying the bar describes one thing.
    parts: rows.length,
    // Sonarr says "warning" for a stalled torrent and puts the reason in
    // errorMessage; that is worth showing, because a stalled download and a
    // slow one look identical from a percentage alone.
    status: r.trackedDownloadState ?? r.status ?? null,
    stalled: /stalled|no connections/i.test(r.errorMessage ?? ''),
    title: r.title ?? null,
    /*
     * Enough to answer "how is it going" without a second service.
     *
     * qBittorrent has the live speed and the seed count, but reading it
     * would mean either a password in another place or opening its web UI to
     * every container on the docker network. Average speed is derivable from
     * what is already here - bytes done over time elapsed - and that is the
     * number worth knowing anyway: a torrent that has averaged 2MB/s over
     * ten hours is a different situation from one that briefly touched 20.
     */
    added: r.added ?? null,
    timeLeft: r.timeleft ?? null,
    indexer: r.indexer ?? null,
    client: r.downloadClient ?? null,
    /*
     * What was actually chosen, so the app can show it rather than only how
     * far along it is.
     *
     * The score is the interesting one. A release carrying PROPER in its
     * title outranks everything on revision alone, ahead of any custom
     * format score, so a negative score on a download in progress means the
     * ranking picked something the profile actively did not want.
     */
    quality: r.quality?.quality?.name ?? null,
    score: r.customFormatScore ?? null,
    languages: (r.languages ?? []).map(l => l?.name).filter(Boolean),
    // Sonarr's own words for why it is stuck. "The download is stalled with
    // no connections" is the seed count expressed as a symptom, and unlike a
    // seed count it needs no second credential to read.
    error: r.errorMessage ?? null,
    /*
     * Straight from qBittorrent, when it could be reached.
     *
     * Kept beside the *arr figures rather than replacing them: the app has
     * to render when this service has no qBittorrent password, and a screen
     * that works only when every credential is present is worse than one
     * that degrades.
     */
    ...(hash && live[hash]
      ? {
          livePercent: live[hash].percent,
          liveSpeed: live[hash].speed,
          seeders: live[hash].seeders,
          seedersTotal: live[hash].seedersTotal,
          peers: live[hash].peers,
          clientState: live[hash].state,
          // Seconds. qBittorrent uses 8640000 - a hundred days - to mean it
          // has no idea, which the app treats as no answer rather than as a
          // very long wait.
          eta: live[hash].eta,
        }
      : {}),
  };
}

/** What a dead Radarr or Sonarr returns, so the shape never varies. */
const EMPTY_MOVIE_STATE = { unreleased: {}, onDisk: {} };
const EMPTY_SERIES_STATE = { airing: {}, onDisk: {} };

/**
 * The films Radarr is deliberately not looking for yet.
 *
 * A request for something still in cinemas sits at "Processing" forever and
 * reads as a search finding nothing - when in fact no search is running and
 * none should be. Radarr knows: isAvailable stays false until the film reaches
 * whatever minimumAvailability was set to, and digitalRelease is the date that
 * will happen, when anyone has announced one.
 *
 * Only the unavailable ones are returned. The library is hundreds of films and
 * the app only needs the handful that are waiting on the world.
 *
 * The same pass reports what is already on disk, since it has every film in
 * hand and the app has no other way to know. See onDiskSeries for why that
 * matters.
 */
async function unreleasedMovies(base, key) {
  const res = await fetch(`${base}/api/v3/movie?apikey=${key}`, {
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`${res.status}`);
  const out = {};
  const disk = {};
  for (const m of await res.json()) {
    if (!m.tmdbId) continue;
    if (m.hasFile) disk[m.tmdbId] = { file: true };
    if (m.isAvailable || m.hasFile) continue;
    out[m.tmdbId] = {
      // announced | inCinemas | released | deleted
      status: m.status ?? null,
      inCinemas: m.inCinemas ?? null,
      digitalRelease: m.digitalRelease ?? null,
      physicalRelease: m.physicalRelease ?? null,
    };
  }
  return { unreleased: out, onDisk: disk };
}

/**
 * The seasons Sonarr is still waiting on.
 *
 * The television half of the same problem as unreleasedMovies. A request for a
 * season currently airing sits at "Processing" week after week and reads as a
 * search finding nothing, when eight episodes simply do not exist yet.
 *
 * Sonarr counts them per season: episodeCount is how many have aired,
 * totalEpisodeCount how many there will be, and nextAiring when the following
 * one is due. Only seasons with something still to come are returned - a
 * finished series has nothing to say here.
 *
 * The same pass reports what is already on disk, which a finished season very
 * much does have something to say about. Between Sonarr importing a season and
 * Jellyseerr noticing there is a window of up to two scan cycles where the
 * request still reads "Processing" and the app, having nothing better, said it
 * was still looking for something already downloaded. An anime missed
 * a sweep by thirty-nine seconds and spent six minutes claiming exactly that.
 *
 * episodeFileCount against episodeCount is the comparison - both count
 * monitored episodes, so they agree with each other even where episodeCount
 * disagrees with the total.
 */
async function airingSeries(base, key) {
  const res = await fetch(`${base}/api/v3/series?apikey=${key}`, {
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`${res.status}`);
  const out = {};
  const disk = {};
  for (const show of await res.json()) {
    if (!show.tmdbId) continue;
    const seasons = {};
    const onDisk = {};
    for (const season of show.seasons ?? []) {
      // Season 0 is specials, which air on no schedule and are not what
      // anyone means by "has it aired yet".
      if (season.seasonNumber === 0) continue;
      const st = season.statistics ?? {};
      /*
       * nextAiring is the only unambiguous field here. episodeCount counts
       * *monitored* episodes, so a season nobody asked for reads as zero of
       * twenty-three and looks unaired - a show's later seasons finished
       * in 2012 and reported exactly that. A nextAiring date means there is
       * genuinely more to come; its absence means there is not.
       */
      /*
       * Recorded before the nextAiring gate, because this half is about the
       * seasons that gate throws away: a season with nothing left to air is
       * exactly the one that can be sitting complete on disk.
       */
      if ((st.episodeCount ?? 0) > 0) {
        onDisk[season.seasonNumber] = {
          files: st.episodeFileCount ?? 0,
          episodes: st.episodeCount ?? 0,
        };
      }
      if (!st.nextAiring) continue;
      seasons[season.seasonNumber] = {
        aired: st.episodeCount ?? 0,
        total: st.totalEpisodeCount ?? 0,
        nextAiring: st.nextAiring,
      };
    }
    if (Object.keys(seasons).length > 0) {
      out[show.tmdbId] = { status: show.status ?? null, seasons };
    }
    if (Object.keys(onDisk).length > 0) disk[show.tmdbId] = { seasons: onDisk };
  }
  return { airing: out, onDisk: disk };
}

/**
 * Live figures straight from the torrent client.
 *
 * Sonarr and Radarr refresh their queues from qBittorrent once a minute, so
 * everything derived from them is up to a minute stale - which at 20MB/s is
 * over a gigabyte. A download would show 0% and "< 1 MB/s" in the app while
 * qBittorrent had it at 22% and 20MB/s, because Radarr had not looked again
 * since the moment it was grabbed.
 *
 * This reads qBittorrent directly and merges by torrent hash. It is also the
 * only place a seed count exists: the *arr queue record has no such field.
 *
 * Entirely optional. With no password configured this returns an empty map and
 * every caller carries on with the *arr figures, exactly as before.
 *
 * One session is kept and reused. qBittorrent holds a limited number of
 * sessions (web_ui_sessions_count_limit) and drops the oldest when a new login
 * goes over it, so logging in on every call - every few seconds while the
 * downloads screen is open - signed the browser out of the web UI within
 * seconds. A session that has expired or been dropped answers 403; that clears
 * it and the call logs in once more.
 */
let qbitCookie = null;
let qbitLoggingIn = null;

function qbitSession() {
  if (qbitCookie) return Promise.resolve(qbitCookie);
  // Calls that arrive together share one login instead of each starting one.
  qbitLoggingIn ??= qbitLogin()
    .then((cookie) => (qbitCookie = cookie))
    .finally(() => { qbitLoggingIn = null; });
  return qbitLoggingIn;
}

async function qbitTorrents() {
  for (let attempt = 0; attempt < 2; attempt++) {
    const cookie = await qbitSession();
    const res = await fetch(`${QBIT_URL}/api/v2/torrents/info`, {
      headers: { Cookie: cookie },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) return res.json();
    if (res.status !== 401 && res.status !== 403) throw new Error(`${res.status}`);
    if (qbitCookie === cookie) qbitCookie = null;
  }
  throw new Error('session rejected');
}

async function qbitLogin() {
  const body = new URLSearchParams({ username: QBIT_USER, password: QBIT_PASSWORD });
  const auth = await fetch(`${QBIT_URL}/api/v2/auth/login`, {
    method: 'POST',
    body,
    // qBittorrent rejects a login whose Referer is not its own origin.
    headers: { Referer: QBIT_URL },
    signal: AbortSignal.timeout(8000),
  });
  if (!auth.ok) throw new Error(`login ${auth.status}`);

  /*
   * Whatever the cookie is called.
   *
   * qBittorrent has named this SID historically and names it QBT_SID_<port>
   * now - this install returns QBT_SID_8083. Matching the old name exactly
   * meant a login that succeeded with a 204 and a perfectly good cookie was
   * reported as "no session cookie", which reads like bad credentials and is
   * not.
   *
   * A rejected login is a 200 carrying the word "Fails." rather than an error
   * status, so an empty cookie is the only signal that it did not work.
   */
  const cookie = (auth.headers.get('set-cookie') ?? '').split(';')[0];
  if (!/^[^=]*SID[^=]*=./i.test(cookie)) {
    throw new Error(cookie ? `unexpected cookie ${cookie.split('=')[0]}` : 'login rejected');
  }
  return cookie;
}

async function qbitLive() {
  if (!QBIT_PASSWORD) return {};

  const out = {};
  for (const t of await qbitTorrents()) {
    // The *arrs record the hash uppercase in downloadId; qBittorrent reports
    // it lowercase. Lowercase is the key everywhere here.
    out[String(t.hash).toLowerCase()] = {
      percent: typeof t.progress === 'number' ? t.progress : null,
      speed: t.dlspeed ?? null,
      up: t.upspeed ?? null,
      // num_seeds is what we are connected to; num_complete is what the
      // tracker claims exists. The gap is the whole story on a dead swarm -
      // a film showed 0 of 14 for hours.
      seeders: t.num_seeds ?? null,
      seedersTotal: t.num_complete ?? null,
      peers: t.num_leechs ?? null,
      // downloading | stalledDL | metaDL | pausedDL | uploading | ...
      state: t.state ?? null,
      eta: t.eta ?? null,
    };
  }
  return out;
}

/**
 * What a real search says about the titles that have not arrived.
 *
 * The app was counting days: "looking for it - 15d". That claims a search is
 * ongoing when what actually happens is the same query returning the same
 * nothing on a schedule.
 *
 * Prowlarr's history looked like the cheap answer and is not. It records how
 * many results an indexer returned, not how many were usable, so a show reads as twenty results when every one is a different season and
 * Sonarr accepted none. Only the *arr acceptance check knows the difference,
 * and that is a live sweep across every indexer.
 *
 * So it is run here, slowly, in the background: one title a minute, oldest
 * answer first. Fifteen unfulfilled titles are covered in fifteen minutes, the
 * app reads a cached answer instantly, and nothing is searched on a poll.
 */
const VERDICTS = new Map();
let sweeping = false;

/*
 * Verdicts survive a restart.
 *
 * A verdict costs a full sweep across every indexer and takes a minute per
 * title, so losing them all is an hour of the Requests tab being less certain
 * than it was: without one, "we looked and there is nothing" quietly becomes
 * "still looking", which is a weaker statement about the same title. That is
 * exactly what happened twice while this service was being restarted.
 */
const VERDICTS_PATH = process.env.VERDICTS_PATH || '/data/verdicts.json';
// Where this service keeps what it is given, the app's logs included. Same
// volume as everything else here, so it survives a recreate.
const DATA_DIR = process.env.DATA_DIR || '/data';

// What Uptime Kuma has reported as down, kept across restarts (kuma.mjs).
const KUMA_STATE_PATH = `${DATA_DIR}/kuma-state.json`;
const kumaAlerts = kuma.createKuma({
  publish: notify.publish,
  log,
  read: async () => {
    try {
      return JSON.parse(await readFile(KUMA_STATE_PATH, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return undefined;
      throw err;
    }
  },
  write: async (doc) => {
    await mkdir(DATA_DIR, { recursive: true });
    await writeFile(`${KUMA_STATE_PATH}.tmp`, JSON.stringify(doc, null, 1), 'utf8');
    await rename(`${KUMA_STATE_PATH}.tmp`, KUMA_STATE_PATH);
  },
});

async function loadVerdicts() {
  try {
    const raw = JSON.parse(await readFile(VERDICTS_PATH, 'utf8'));
    for (const [key, v] of Object.entries(raw)) VERDICTS.set(key, v);
    log(`verdicts restored: ${VERDICTS.size}`);
  } catch (err) {
    // A missing file is the normal first run.
    if (err.code !== 'ENOENT') log(`verdicts not restored: ${err.message}`);
  }
}

let saving = false;
async function saveVerdicts() {
  if (saving) return;
  saving = true;
  try {
    await mkdir(VERDICTS_PATH.replace(/\/[^/]+$/, ''), { recursive: true });
    const tmp = `${VERDICTS_PATH}.tmp`;
    await writeFile(tmp, JSON.stringify(Object.fromEntries(VERDICTS)), 'utf8');
    await rename(tmp, VERDICTS_PATH);
  } catch (err) {
    // Losing the cache costs accuracy, never correctness, so a failed write is
    // logged and shrugged off rather than allowed to break a sweep.
    log(`verdicts not saved: ${err.message}`);
  } finally {
    saving = false;
  }
}

/** Monitored, still missing, and therefore worth asking about. */
async function unfulfilled() {
  const out = [];
  if (RADARR_API_KEY) {
    const res = await fetch(`${RADARR_URL}/api/v3/movie?apikey=${RADARR_API_KEY}`,
      { signal: AbortSignal.timeout(20000) });
    if (res.ok) {
      for (const m of await res.json()) {
        // isAvailable false means Radarr is deliberately not searching yet -
        // a film still in cinemas has nothing to find and nothing to report.
        if (m.monitored && !m.hasFile && m.tmdbId && m.isAvailable) {
          out.push({ tmdbId: m.tmdbId, type: 'movie', id: m.id });
        }
      }
    }
  }
  if (SONARR_API_KEY) {
    const res = await fetch(`${SONARR_URL}/api/v3/series?apikey=${SONARR_API_KEY}`,
      { signal: AbortSignal.timeout(20000) });
    if (res.ok) {
      for (const x of await res.json()) {
        const st = x.statistics ?? {};
        if (!x.monitored || !x.tmdbId) continue;
        if ((st.episodeFileCount ?? 0) >= (st.episodeCount ?? 0)) continue;
        // The lowest monitored season still missing something is the one the
        // request is about.
        const season = (x.seasons ?? [])
          .filter(se => se.monitored && (se.statistics?.percentOfEpisodes ?? 100) < 100)
          .map(se => se.seasonNumber)
          .sort((a, b) => a - b)[0];
        if (season != null) out.push({ tmdbId: x.tmdbId, type: 'tv', id: x.id, season });
      }
    }
  }
  return out;
}

/**
 * Refresh one title's verdict - the one whose answer is oldest.
 *
 * One at a time on purpose. A sweep across eight indexers is seconds of work
 * for them, and doing fifteen at once is a burst that looks like abuse and
 * earns a rate limit.
 */
async function sweepOne() {
  if (sweeping) return;
  sweeping = true;
  try {
    let titles = await unfulfilled();

    /*
     * Skip anything already in a queue.
     *
     * "Is there anything to grab" is a question about a title nothing is
     * fetching. Asking it mid-download wastes a sweep across every indexer to
     * be told, correctly, that the release in the queue already meets the
     * cutoff - and produces a verdict that reads like a dead end.
     */
    const downloading = new Set([
      ...Object.keys(await wholeQueue(SONARR_URL, SONARR_API_KEY, 'includeSeries=true')
        .then(r => byTmdbId(r, x => x.series)).catch(() => ({}))),
      ...Object.keys(await wholeQueue(RADARR_URL, RADARR_API_KEY, 'includeMovie=true')
        .then(r => byTmdbId(r, x => x.movie)).catch(() => ({}))),
    ]);
    titles = titles.filter(t => !downloading.has(String(t.tmdbId)));

    const live = new Set(titles.map(t => `${t.type}:${t.tmdbId}`));
    for (const key of VERDICTS.keys()) {
      if (!live.has(key)) VERDICTS.delete(key);  // arrived, or was removed
    }
    if (titles.length === 0) return;

    const stalest = titles
      .map(t => ({ t, at: VERDICTS.get(`${t.type}:${t.tmdbId}`)?.at ?? 0 }))
      .sort((a, b) => a.at - b.at)[0].t;

    const tv = stalest.type === 'tv';
    const key = tv ? SONARR_API_KEY : RADARR_API_KEY;
    const svc = tv ? SONARR_URL : RADARR_URL;
    let query;
    if (tv) {
      const episodeId = await episodeToSearch(svc, key, stalest.id, stalest.season);
      if (episodeId == null) return;
      query = `episodeId=${episodeId}`;
    } else {
      query = `movieId=${stalest.id}`;
    }

    const out = await candidates(svc, key, query, 1);
    /*
     * The whole rejection set, not one key of it.
     *
     * Collapsing to `Object.keys(rejections)[0]` picked whatever was inserted
     * first, which for an anime was "Unknown Series" - rejections about
     * entirely different shows - while the answer that mattered, "release in
     * queue already meets cutoff", sat below it. A download 37% complete and
     * moving was cached as a dead end.
     *
     * The app already knows how to read this: lib/candidates.ts ranks noise
     * last and lets "we already have it" win outright. Sending the counts lets
     * the same tested function interpret a swept answer and a live one, rather
     * than this file growing a second opinion.
     */
    VERDICTS.set(`${stalest.type}:${stalest.tmdbId}`, {
      at: Date.now(),
      found: out.found,
      accepted: out.accepted,
      bestSeeders: out.bestSeeders,
      rejections: out.rejections,
    });
    log(`swept ${stalest.type}:${stalest.tmdbId} found=${out.found} accepted=${out.accepted}`);
    await saveVerdicts();
  } catch (err) {
    log(`sweep failed: ${err.message}`);
  } finally {
    sweeping = false;
  }
}

/** Keyed by TMDB id, for the app to read without waiting on anything. */
function verdicts() {
  const out = {};
  for (const [key, v] of VERDICTS) {
    const tmdbId = key.split(':')[1];
    out[tmdbId] = {
      found: v.found,
      accepted: v.accepted,
      rejections: v.rejections,
      at: v.at,
    };
  }
  return out;
}

/**
 * Resolve a TMDB id to the id Radarr or Sonarr uses internally.
 *
 * The app only ever knows a TMDB id, because that is what Jellyseerr keys a
 * request on. Radarr indexes movies by it directly; Sonarr carries it on the
 * series alongside the TVDB id it actually prefers, so both are a lookup.
 */
async function localId(base, key, path, tmdbId) {
  const res = await fetch(`${base}/api/v3/${path}?apikey=${key}`, {
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`${res.status}`);
  const hit = (await res.json()).find(x => String(x.tmdbId) === String(tmdbId));
  return hit ? { id: hit.id, title: hit.title } : null;
}

/**
 * One episode to search for, standing in for the season.
 *
 * Sonarr's season search queries every indexer for the season *and* for each
 * episode, so a twelve-episode season is roughly twelve times the work. Across
 * eight indexers that took over 400 seconds and the request timed out, which
 * the app could only render as a failure - for a question that is answerable
 * in a couple of seconds.
 *
 * One episode answers it. The releases that exist for episode one are the same
 * releases that exist for the season - batches included, because a batch
 * matches every episode in it - and the question being asked is "is anything
 * grabbable at all", not "what exactly will be grabbed".
 *
 * Prefers an episode that is actually wanted: monitored, and without a file.
 * Asking about one already on disk returns "existing file meets cutoff" and
 * says nothing about whether the rest can be found.
 */
async function episodeToSearch(base, key, seriesId, season) {
  const res = await fetch(
    `${base}/api/v3/episode?seriesId=${seriesId}&seasonNumber=${encodeURIComponent(season)}&apikey=${key}`,
    { signal: AbortSignal.timeout(15000) },
  );
  if (!res.ok) throw new Error(`${res.status}`);
  const episodes = await res.json();
  if (episodes.length === 0) return null;
  const wanted = episodes.find(e => e.monitored && !e.hasFile);
  return (wanted ?? episodes[0]).id;
}

/**
 * What could be grabbed for one title, and what was refused.
 *
 * The app says "searching" for two situations that are nothing alike. One film
 * found 269 releases and accepted 42, then grabbed a PROPER that turned out to
 * be an .exe - the choosing was wrong. A film found seven and accepted none,
 * every one a DVDRip against a profile that starts at 720p - so no amount of
 * searching will ever succeed. Both looked identical from the phone.
 *
 * Only accepted releases are listed. A list of things that cannot be grabbed
 * is noise, and the ones that can be are what a person is choosing between.
 * But when nothing is accepted that empty list is the diagnosis rather than a
 * blank screen, so the count and the reasons come back regardless - they are
 * the entire answer in that case.
 *
 * This runs a live search across every indexer and takes tens of seconds. It
 * is asked for by hand from one card, never polled.
 */
async function candidates(base, key, query, limit = 10) {
  const res = await fetch(`${base}/api/v3/release?${query}&apikey=${key}`, {
    // Three minutes. A season search across eight indexers measured 110
    // seconds, and the old two-minute ceiling turned a slow-but-working
    // answer into a 502 just as it was about to succeed.
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok) throw new Error(`${res.status}`);
  const all = await res.json();

  const accepted = all.filter(r => !r.rejected);

  // Why the refused ones were refused, commonest first. Counted rather than
  // listed: seven rejections reading "DVD is not wanted in profile" is one
  // fact, not seven.
  const rejections = {};
  for (const r of all) {
    for (const reason of r.rejections ?? []) {
      rejections[reason] = (rejections[reason] ?? 0) + 1;
    }
  }

  return {
    found: all.length,
    accepted: accepted.length,
    // Tracker-reported, so it can be stale, but it is the difference between
    // "copies exist and nothing grabbed one" and "nobody is sharing it".
    bestSeeders: Math.max(0, ...accepted.map(r => r.seeders ?? 0)),
    releases: accepted
      // Score first because that is what the profile actually wants, seeders
      // second because between two equally wanted releases the one people are
      // still sharing is the one that will finish.
      .sort((a, b) =>
        (b.customFormatScore ?? 0) - (a.customFormatScore ?? 0) ||
        (b.seeders ?? 0) - (a.seeders ?? 0))
      .slice(0, limit)
      .map(r => ({
        title: r.title ?? null,
        quality: r.quality?.quality?.name ?? null,
        // A PROPER or REPACK. Worth showing plainly: it is the flag that wins
        // a ranking outright, and the flag a hostile release forges.
        proper: (r.quality?.revision?.version ?? 1) > 1,
        score: r.customFormatScore ?? 0,
        seeders: r.seeders ?? null,
        leechers: r.leechers ?? null,
        size: r.size ?? null,
        indexer: r.indexer ?? null,
        languages: (r.languages ?? []).map(l => l?.name).filter(Boolean),
        age: r.ageDays ?? null,
      })),
    rejections: Object.fromEntries(
      Object.entries(rejections).sort((a, b) => b[1] - a[1]).slice(0, 6)),
  };
}

/**
 * Stop, or resume, looking for a title.
 *
 * The only write this service does, and deliberately the smallest one that
 * makes rejecting mean anything. Declining a request in Jellyseerr closes the
 * record and nothing else: Sonarr kept all ten episodes of a show with no
 * releases anywhere monitored, and went on querying eight indexers for it
 * every thirty minutes, forever. The red pill said stopped and nothing had.
 *
 * It sets `monitored` and touches nothing else. It cannot grab, delete, blocklist
 * or move a file, and every effect it has is undone by calling it again with
 * the opposite value - which is what un-rejecting does.
 *
 * For television the season is what matters. A request is filed per season, so
 * unmonitoring the whole series would stop searches for seasons nobody
 * rejected; the episodes go with their season because Sonarr searches those
 * individually.
 */
async function setMonitored({ tmdbId, type, monitored, season }) {
  const tv = type === 'tv';
  const key = tv ? SONARR_API_KEY : RADARR_API_KEY;
  const base = tv ? SONARR_URL : RADARR_URL;
  if (!key) throw new Error(`${tv ? 'sonarr' : 'radarr'} not configured`);

  const found = await localId(base, key, tv ? 'series' : 'movie', tmdbId);
  if (!found) return { changed: false, reason: 'not tracked' };

  const get = async (path) => {
    const res = await fetch(`${base}/api/v3/${path}?apikey=${key}`,
      { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`${res.status}`);
    return res.json();
  };
  const put = async (path, body) => {
    const res = await fetch(`${base}/api/v3/${path}?apikey=${key}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`${res.status}`);
  };

  if (!tv) {
    const movie = await get(`movie/${found.id}`);
    if (movie.monitored === monitored) return { changed: false, reason: 'already' };
    movie.monitored = monitored;
    await put(`movie/${found.id}`, movie);
    return { changed: true, title: found.title };
  }

  const series = await get(`series/${found.id}`);
  let touched = 0;
  for (const se of series.seasons ?? []) {
    if (season != null && se.seasonNumber !== Number(season)) continue;
    if (se.monitored === monitored) continue;
    se.monitored = monitored;
    touched += 1;
  }
  if (touched) await put(`series/${found.id}`, series);

  // No separate pass over the episodes: Sonarr cascades a season's monitored
  // flag down to them. Verified - unmonitoring season 15 took all ten episodes
  // with it and dropped the wanted list from 124 to 114.

  return { changed: touched > 0, title: found.title, touched };
}

/**
 * Stop a download, and stop it coming back.
 *
 * Deleting a request in Jellyseerr does neither. The torrent goes on running
 * in qBittorrent, the *arr imports it when it finishes, and a film lands in
 * the library with no request explaining it - which is how Bio-Broly arrived.
 *
 * Removing the film from Radarr instead is worse, not better: Radarr forgets
 * the queue row along with the film, and the torrent is left running with
 * nothing tracking it at all. One orphaned JoJo download held 21 of 23 MB/s
 * of the line that way, and was only found by looking in qBittorrent.
 *
 * So the queue goes first and explicitly, with:
 *
 *   removeFromClient  because a queue row disappearing is not the torrent
 *                     stopping, and stopping it is the entire point;
 *   skipRedownload    because otherwise the *arr reads the removal as a
 *                     failed grab and immediately searches for a replacement,
 *                     which is the cancel undoing itself;
 *   blocklist=false   because the user is cancelling their own request, not
 *                     reporting a bad release. A blocklisted release is
 *                     invisible to everyone's later requests too.
 *
 * Then the season - or the film - is unmonitored, because an empty queue is
 * not the same as nobody looking: RSS sync would grab it again within the
 * hour. That is the half that makes this hold rather than merely pause.
 */
async function cancel({ tmdbId, type, season }) {
  const tv = type === 'tv';
  const key = tv ? SONARR_API_KEY : RADARR_API_KEY;
  const base = tv ? SONARR_URL : RADARR_URL;
  if (!key) throw new Error(`${tv ? 'sonarr' : 'radarr'} not configured`);

  const found = await localId(base, key, tv ? 'series' : 'movie', tmdbId);
  // Never tracked is a success, not a failure: there is nothing to stop.
  if (!found) return { tracked: false, removed: 0, releases: [], unmonitored: false };

  // Unmonitor FIRST. Clearing the queue before this leaves a window in which
  // the *arr grabs something else, and that grab survives the cancel: the app
  // removes the title from the *arr straight afterwards, so the new torrent is
  // left running with nothing tracking it - the exact orphan this endpoint
  // exists to prevent. Found in testing: eight Futurama rows were removed and
  // episode nine, grabbed moments later, kept downloading after the series was
  // gone from Sonarr.
  const stopped = await setMonitored({ tmdbId, type, monitored: false, season });

  const wanted = (r) => {
    if ((tv ? r.seriesId : r.movieId) !== found.id) return false;
    if (!tv || season == null) return true;
    return (r.seasonNumber ?? r.episode?.seasonNumber) === Number(season);
  };

  const kill = async (rows) => {
    if (!rows.length) return;
    const q = 'removeFromClient=true&blocklist=false&skipRedownload=true';
    const res = await fetch(`${base}/api/v3/queue/bulk?${q}&apikey=${key}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: rows.map(r => r.id) }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`queue delete ${res.status}`);
  };

  const extra = tv ? 'includeEpisode=true' : '';
  const mine = (await wholeQueue(base, key, extra)).filter(wanted);
  await kill(mine);

  // Then sweep once more. Unmonitoring stops new searches, but a grab already
  // in flight when it landed still reaches the queue a second or two later,
  // and by then nothing is looking for it again to clean it up.
  await new Promise(r => setTimeout(r, 3000));
  const stragglers = (await wholeQueue(base, key, extra)).filter(wanted);
  await kill(stragglers);

  const all = [...mine, ...stragglers];
  // A season pack is one torrent and twenty-three queue rows. Every row id has
  // to go, but the releases are named once, because one is what was cancelled.
  const releases = [...new Set(all.map(r => r.title).filter(Boolean))];

  return {
    tracked: true,
    title: found.title,
    removed: all.length,
    straggled: stragglers.length,
    releases,
    unmonitored: stopped.changed,
  };
}

/** Routes that belong to the filter page and answer only on the home network. */
const FILTER_PAGE_ROUTES = new Set(['/filters/admin', '/filters/login', '/filters/logout', '/filters/titles', '/filters/content', '/filters/keywords', '/filters/keyword-names']);

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === PUBLIC_PREFIX || url.pathname.startsWith(`${PUBLIC_PREFIX}/`)) {
    url.pathname = url.pathname.slice(PUBLIC_PREFIX.length) || '/';
  }

  if (url.pathname === '/health') {
    return send(res, 200, { ok: true });
  }

  /*
   * Through the public relay this service only shows: free space, download
   * progress and filter names, to someone signed in to Jellyfin. Everything
   * that changes something - cancelling a download, stopping a search, running
   * one across every indexer, the filter page - stays on the home network,
   * where the rest of this file's "reachable only from the LAN" reasoning
   * still holds.
   */
  if (viaRelay(req)) {
    if (req.method !== 'GET' || !RELAY_READS.has(url.pathname)) {
      return send(res, 403, { error: 'only available at home' });
    }
    try {
      await signedIn(req.headers['x-emby-token']);
    } catch (err) {
      return send(res, err.status === 403 ? 401 : (err.status ?? 401), { error: err.message });
    }
  }

  /**
   * Free space on the volume holding the media library.
   *
   * Unauthenticated on purpose: it is three numbers about disk space, on a
   * service reachable only over the LAN or the mesh VPN. Putting a secret in
   * front of it would mean the app shows nothing until that secret is
   * configured, for no gain worth having.
   */
  if (url.pathname === '/storage') {
    try {
      const s = await statfs(MEDIA_PATH);
      const total = s.blocks * s.bsize;
      const free = s.bavail * s.bsize;
      return send(res, 200, { total, free, used: total - free, path: MEDIA_PATH });
    } catch (err) {
      return send(res, 500, { error: `cannot read ${MEDIA_PATH}: ${err.message}` });
    }
  }

  /**
   * What is downloading, keyed by TMDB id so the app can line it up with a
   * Jellyseerr request.
   *
   * Unauthenticated for the same reason as /storage: it is progress numbers on
   * a service reachable only over the LAN or the mesh, and the mesh policy lets
   * guests reach 8096 and nothing else. It holds the API keys but never returns
   * them.
   *
   * A dead *arr costs its own half of the answer and nothing more - the other
   * half still comes back, with the failure named.
   */
  /**
   * Content filters: named bundles of TMDB keywords, assigned to people.
   *
   * Reading is open like the rest of this service - the app needs the list to
   * know what to leave out of discover, and the list is names of keywords, not
   * anything about anyone. Writing is not: it changes what other members of
   * the household can see, so it asks Jellyfin whether the caller's own token
   * belongs to an administrator. The token is forwarded, never stored.
   */
  if (url.pathname === '/filters' && req.method === 'GET') {
    try {
      return send(res, 200, await filters.load());
    } catch (err) {
      return send(res, 500, { error: err.message });
    }
  }

  /**
   * What applies to one person, flattened.
   *
   * The app asks for itself, so a wrong id costs the caller their own filters
   * and reveals nothing about anyone else.
   */
  if (url.pathname === '/filters/for' && req.method === 'GET') {
    try {
      const doc = await filters.load();
      return send(res, 200, filters.resolveFor(doc, url.searchParams.get('user') || ''));
    } catch (err) {
      return send(res, 500, { error: err.message });
    }
  }

  if (url.pathname === '/filters' && req.method === 'PUT') {
    try {
      await filters.requireAdmin(req.headers['x-emby-token']);
    } catch (err) {
      return send(res, err.status ?? 500, { error: err.message });
    }
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 262144) return send(res, 413, { error: 'too large' });
    }
    let parsed;
    try {
      parsed = JSON.parse(body || '{}');
    } catch {
      return send(res, 400, { error: 'invalid json' });
    }
    try {
      const saved = await filters.replace(parsed);
      log(`filters saved: ${saved.filters.length} filter(s)`);
      return send(res, 200, saved);
    } catch (err) {
      return send(res, err.status ?? 500, { error: err.message });
    }
  }

  /*
   * Take the app's own log and keep it where it can be read.
   *
   * A release build has no bundler, so everything the app prints goes to a
   * console nothing is attached to. That is not a small gap: "subtitles
   * stopped working" had to be diagnosed from nginx access logs and guesswork,
   * because the lines saying which track was picked existed only on the phone.
   *
   * Any signed-in Jellyfin user may send one - it is their own diagnostics,
   * and refusing everyone but administrators would mean the people most likely
   * to hit a problem cannot report it. The token is checked against Jellyfin
   * rather than trusted, and names the file, so a log says who it came from.
   */
  if (url.pathname === '/logs' && req.method === 'POST') {
    const token = req.headers['x-emby-token'];
    try {
      if (!token) throw Object.assign(new Error('missing X-Emby-Token'), { status: 401 });
      const me = await filters.whoAmI(token);
      const text = await readText(req);
      if (!text.trim()) return send(res, 400, { error: 'empty log' });

      const dir = `${DATA_DIR}/app-logs`;
      await mkdir(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const who = String(me).replace(/[^A-Za-z0-9._-]/g, '_') || 'unknown';
      const file = `${who}-${stamp}.log`;
      await writeFile(`${dir}/${file}`, text, 'utf8');

      log(`log from ${who}: ${text.length} bytes -> app-logs/${file}`);
      return send(res, 200, { file, bytes: text.length });
    } catch (err) {
      return send(res, err.status ?? 500, { error: err.message });
    }
  }

  /**
   * An event from Sonarr's or Radarr's Custom Script (their config/ntfy.sh),
   * turned into a readable push by notify.mjs.
   *
   * Only from the Docker network, where both apps live. Anything that can post
   * here can put words on everyone's phone, so a device on the LAN cannot,
   * and a relay visitor never gets this far (POST is refused above).
   */
  /*
   * "Is this anime sexual content?", for seerr-guard, about an anime that is
   * not in the library yet. Same rules and cache as the sync, so Seerr and
   * Jellyfin judge a title alike. Docker network only.
   */
  if (url.pathname === '/filters/sexual' && req.method === 'GET') {
    if (!inside(internalNets, req.socket.remoteAddress)) {
      return send(res, 403, { error: 'only from the docker network' });
    }
    try {
      const year = Number(url.searchParams.get('year')) || null;
      return send(res, 200, await filters.sexualVerdictFor({
        title: url.searchParams.get('title') || '',
        originalTitle: url.searchParams.get('original') || '',
        year,
      }));
    } catch (err) {
      return send(res, 502, { error: err.message });
    }
  }

  if (url.pathname === '/notify/arr' && req.method === 'POST') {
    if (!inside(internalNets, req.socket.remoteAddress)) {
      return send(res, 403, { error: 'only from the docker network' });
    }
    try {
      const form = new URLSearchParams(await readText(req, 64_000));
      const vars = Object.fromEntries([...form].map(([k, v]) => [k.toLowerCase(), v]));
      const out = await notify.handleArrEvent(vars);
      // Jellyfin needs a moment to pick the new file up before its subtitles
      // can be prepared; the timer below catches it otherwise.
      if ((vars.sonarr_eventtype || vars.radarr_eventtype) === 'Download') {
        setTimeout(subtitlesTick, SUBTITLES_AFTER_IMPORT_MS, true).unref();
      }
      if (vars.sonarr_eventtype === 'Download') animeSubs.noteImport(vars);
      return send(res, 200, out);
    } catch (err) {
      log(`notify failed: ${err.message}`);
      return send(res, err.status ?? 500, { error: err.message });
    }
  }

  /**
   * Uptime Kuma's alerts (a Webhook notification there). Kuma only reports;
   * kuma.mjs decides whether and when anything is said, and in which words.
   */
  if (url.pathname === '/notify/kuma' && req.method === 'POST') {
    if (!inside(internalNets, req.socket.remoteAddress)) {
      return send(res, 403, { error: 'only from the docker network' });
    }
    let payload;
    try {
      payload = JSON.parse(await readText(req, 64_000));
    } catch (err) {
      return send(res, err.status ?? 400, { error: 'expected JSON' });
    }
    try {
      return send(res, 200, await kumaAlerts.handle(payload));
    } catch (err) {
      log(`kuma report failed: ${err.message}`);
      return send(res, 500, { error: err.message });
    }
  }

  /**
   * Make Jellyfin match the filter store now, rather than at the next tick.
   *
   * The store (content-filters.json) is the only place a filter is decided.
   * seerr-guard reads it to filter Seerr; this makes Jellyfin hide the same
   * titles. Administrator only, checked against Jellyfin with the caller's own
   * token, which is forwarded and never stored.
   */
  if (url.pathname === '/filters/apply' && req.method === 'POST') {
    const token = req.headers['x-emby-token'];
    try {
      await filters.requireAdmin(token);
      const out = await runFilterSync(token, 'requested', false);
      return send(res, 200, out);
    } catch (err) {
      return send(res, err.status ?? 500, { error: err.message });
    }
  }

  /*
   * The filter page: pick a person, choose which keywords are hidden from them.
   *
   * It replaces the picker the Seerr fork added to Seerr's own user settings,
   * which stock Seerr does not have. Home networks only, and every change needs
   * an administrator signed in with their Jellyfin password.
   */
  if (FILTER_PAGE_ROUTES.has(url.pathname) && !fromHomeNetwork(req)) {
    return send(res, 403, { error: 'the filter page is only available on the home network' });
  }

  if (url.pathname === '/filters/admin' && req.method === 'GET') {
    try {
      const page = await readFile(new URL('./filters-admin.html', import.meta.url));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(page);
    } catch (err) {
      return send(res, 500, { error: `filter page missing: ${err.message}` });
    }
  }

  if (url.pathname === '/filters/logout' && req.method === 'POST') {
    await filters.signOutAdmin(req.headers['x-emby-token']);
    return send(res, 200, { ok: true });
  }

  if (url.pathname === '/filters/login' && req.method === 'POST') {
    try {
      const { username, password } = JSON.parse((await readText(req)) || '{}');
      const out = await filters.signInAdmin(username, password);
      log(`filter page: ${out.name} signed in`);
      return send(res, 200, out);
    } catch (err) {
      return send(res, err.status ?? 400, { error: err.message });
    }
  }

  if (url.pathname === '/filters/content' && req.method === 'GET') {
    const token = req.headers['x-emby-token'];
    try {
      await filters.requireAdmin(token);
      const [doc, people] = await Promise.all([filters.loadContent(), filters.jellyfinPeople(token)]);
      return send(res, 200, { doc, people });
    } catch (err) {
      return send(res, err.status ?? 500, { error: err.message });
    }
  }

  if (url.pathname === '/filters/titles' && req.method === 'GET') {
    try {
      await filters.requireAdmin(req.headers['x-emby-token']);
      return send(res, 200, await filters.searchTitles(url.searchParams.get('query')));
    } catch (err) {
      return send(res, err.status ?? 500, { error: err.message });
    }
  }

  if (url.pathname === '/filters/keywords' && req.method === 'GET') {
    try {
      await filters.requireAdmin(req.headers['x-emby-token']);
      return send(res, 200, await filters.searchKeywords(url.searchParams.get('query')));
    } catch (err) {
      return send(res, err.status ?? 500, { error: err.message });
    }
  }

  if (url.pathname === '/filters/keyword-names' && req.method === 'GET') {
    try {
      await filters.requireAdmin(req.headers['x-emby-token']);
      return send(res, 200, await filters.keywordNames(url.searchParams.get('ids')));
    } catch (err) {
      return send(res, err.status ?? 500, { error: err.message });
    }
  }

  /**
   * Change one person's filter.
   *
   * Two callers. The filter page, as a signed-in administrator on the home
   * network. And seerr-guard, which forwards what somebody saved through Seerr's
   * settings API (the JellyLab app's adult switch) after applying the fork's
   * permission rules - it proves itself with the shared secret instead.
   */
  /*
   * Which keywords are broad: their word also hides every keyword and tag
   * containing it ("harem" also "Female Harem"). One list for everyone, saved
   * like a person's filter, and applied by a sync straight away.
   */
  if (url.pathname === '/filters/broad' && req.method === 'PUT') {
    const secret = req.headers['x-filter-store-secret'];
    try {
      if (!(FILTER_STORE_SECRET && secret === FILTER_STORE_SECRET)) {
        if (!fromHomeNetwork(req)) throw Object.assign(new Error('home network only'), { status: 403 });
        await filters.requireAdmin(req.headers['x-emby-token']);
      }
      const { ids } = JSON.parse((await readText(req)) || '{}');
      const doc = await filters.setBroadTags(ids);
      log(`filter store: ${doc.broadTags.length} broad keyword(s)`);
      if (JELLYFIN_API_KEY) {
        runFilterSync(JELLYFIN_API_KEY, 'changed', false).catch(e => log(`filter sync failed: ${e.message}`));
      }
      return send(res, 200, { broadTags: doc.broadTags });
    } catch (err) {
      return send(res, err.status ?? (err instanceof SyntaxError ? 400 : 500), { error: err.message });
    }
  }

  /* What broad keywords must not reach after all, for everyone. */
  if (url.pathname === '/filters/broad-except' && req.method === 'PUT') {
    const secret = req.headers['x-filter-store-secret'];
    try {
      if (!(FILTER_STORE_SECRET && secret === FILTER_STORE_SECRET)) {
        if (!fromHomeNetwork(req)) throw Object.assign(new Error('home network only'), { status: 403 });
        await filters.requireAdmin(req.headers['x-emby-token']);
      }
      const doc = await filters.setBroadExcept(JSON.parse((await readText(req)) || '{}'));
      log(`filter store: broad keywords skip ${doc.broadExcept.ids.length} keyword(s), ${doc.broadExcept.words.length} tag(s)`);
      if (JELLYFIN_API_KEY) {
        runFilterSync(JELLYFIN_API_KEY, 'changed', false).catch(e => log(`filter sync failed: ${e.message}`));
      }
      return send(res, 200, { broadExcept: doc.broadExcept });
    } catch (err) {
      return send(res, err.status ?? (err instanceof SyntaxError ? 400 : 500), { error: err.message });
    }
  }

  /* Whose filter a new account gets ({ from: jellyfin id | null }). */
  if (url.pathname === '/filters/new-people' && req.method === 'PUT') {
    try {
      if (!fromHomeNetwork(req)) throw Object.assign(new Error('home network only'), { status: 403 });
      await filters.requireAdmin(req.headers['x-emby-token']);
      const { from } = JSON.parse((await readText(req)) || '{}');
      const doc = await filters.setNewPeopleFrom(from);
      log(`filter store: new accounts start ${doc.newPeopleFrom ? `like ${doc.users[doc.newPeopleFrom]?.name ?? doc.newPeopleFrom}` : 'unfiltered'}`);
      return send(res, 200, { newPeopleFrom: doc.newPeopleFrom });
    } catch (err) {
      return send(res, err.status ?? (err instanceof SyntaxError ? 400 : 500), { error: err.message });
    }
  }

  const personMatch = /^\/filters\/content\/([^/]+)$/.exec(url.pathname);
  if (personMatch && req.method === 'PUT') {
    const secret = req.headers['x-filter-store-secret'];
    try {
      if (!(FILTER_STORE_SECRET && secret === FILTER_STORE_SECRET)) {
        if (!fromHomeNetwork(req)) throw Object.assign(new Error('home network only'), { status: 403 });
        await filters.requireAdmin(req.headers['x-emby-token']);
      }
      const changes = JSON.parse((await readText(req)) || '{}');
      const entry = await filters.setPersonFilters(decodeURIComponent(personMatch[1]), changes);
      log(`filter store: ${entry.name ?? personMatch[1]} -> ${entry.blockedTags.length} keyword(s), adult switch ${entry.hideAdult ? 'on' : 'off'}`);
      if (JELLYFIN_API_KEY) {
        runFilterSync(JELLYFIN_API_KEY, 'changed', false).catch(e => log(`filter sync failed: ${e.message}`));
      }
      return send(res, 200, entry);
    } catch (err) {
      return send(res, err.status ?? (err instanceof SyntaxError ? 400 : 500), { error: err.message });
    }
  }

  if (url.pathname === '/downloads') {
    const errors = {};
    // Fetched first, because both queues want to merge against it. A failure
    // here costs the live figures and nothing else.
    const live = await qbitLive().catch(e => { errors.qbittorrent = e.message; return {}; });
    const [tv, movies, radarrState, sonarrState] = await Promise.all([
      SONARR_API_KEY
        ? wholeQueue(SONARR_URL, SONARR_API_KEY, 'includeSeries=true')
            .then(r => byTmdbId(r, x => x.series, live))
            .catch(e => { errors.sonarr = e.message; return {}; })
        : Promise.resolve({}),
      RADARR_API_KEY
        ? wholeQueue(RADARR_URL, RADARR_API_KEY, 'includeMovie=true')
            .then(r => byTmdbId(r, x => x.movie, live))
            .catch(e => { errors.radarr = e.message; return {}; })
        : Promise.resolve({}),
      RADARR_API_KEY
        ? unreleasedMovies(RADARR_URL, RADARR_API_KEY)
            .catch(e => { errors.radarrMovies = e.message; return EMPTY_MOVIE_STATE; })
        : Promise.resolve(EMPTY_MOVIE_STATE),
      SONARR_API_KEY
        ? airingSeries(SONARR_URL, SONARR_API_KEY)
            .catch(e => { errors.sonarrSeries = e.message; return EMPTY_SERIES_STATE; })
        : Promise.resolve(EMPTY_SERIES_STATE),
    ]);
    return send(res, 200, {
      tv,
      movies,
      unreleased: radarrState.unreleased,
      airing: sonarrState.airing,
      // Films and seasons Sonarr and Radarr have already imported. One TMDB id
      // cannot be both, so the two maps merge without colliding.
      onDisk: { ...radarrState.onDisk, ...sonarrState.onDisk },
      // Cached answers from the background sweep - never computed on this
      // request, which is polled every few seconds.
      verdicts: verdicts(),
      ...(Object.keys(errors).length ? { errors } : {}),
    });
  }

  /**
   * The releases that could be grabbed for one title.
   *
   * Asked for from a single card when a request has sat still long enough to
   * be worth asking about, never polled: it runs a live search across every
   * indexer and takes tens of seconds.
   *
   * Movies need only a TMDB id. Television needs a season too - Sonarr
   * searches a season or an episode, never a whole series - and the app has
   * one, because a Jellyseerr request is made per season.
   */
  /**
   * The late requests and what their push says, without sending anything.
   * For checking the wording, and for the day the app wants to show it.
   */
  if (url.pathname === '/stale' && req.method === 'GET') {
    try {
      return send(res, 200, await stale.check({ ...(await staleInputs()), send: false }));
    } catch (err) {
      return send(res, 502, { error: err.message });
    }
  }

  if (url.pathname === '/candidates') {
    const tmdbId = url.searchParams.get('tmdbId');
    const type = url.searchParams.get('type') === 'tv' ? 'tv' : 'movie';
    const season = url.searchParams.get('season');
    if (!tmdbId) return send(res, 400, { error: 'tmdbId required' });

    const tv = type === 'tv';
    const key = tv ? SONARR_API_KEY : RADARR_API_KEY;
    const svc = tv ? SONARR_URL : RADARR_URL;
    if (!key) return send(res, 503, { error: `${tv ? 'sonarr' : 'radarr'} not configured` });
    if (tv && season === null) return send(res, 400, { error: 'season required for tv' });

    try {
      const found = await localId(svc, key, tv ? 'series' : 'movie', tmdbId);
      // Not tracked at all is a real answer, and a different one from finding
      // nothing to grab: nobody is searching because nothing was ever added.
      if (!found) return send(res, 200, { tracked: false, found: 0, accepted: 0, releases: [], rejections: {} });

      let query;
      if (tv) {
        // One episode rather than the whole season - see episodeToSearch.
        const episodeId = await episodeToSearch(svc, key, found.id, season);
        if (episodeId == null) {
          return send(res, 200, {
            tracked: true, title: found.title,
            found: 0, accepted: 0, releases: [], rejections: {},
          });
        }
        query = `episodeId=${episodeId}`;
      } else {
        query = `movieId=${found.id}`;
      }
      const out = await candidates(svc, key, query);
      return send(res, 200, { tracked: true, title: found.title, ...out });
    } catch (err) {
      return send(res, 502, { error: err.message });
    }
  }

  /**
   * The one write. POST /monitor {tmdbId, type, monitored, season?}
   *
   * Unauthenticated like the rest of this service, which is a deliberate
   * choice worth naming: it is reachable only from the LAN or the mesh, and
   * the worst it can do is stop or resume a search - no file is touched, and
   * every call is reversed by the opposite call. The *arr API keys stay here.
   */
  if (url.pathname === '/monitor' && req.method === 'POST') {
    let parsed;
    try {
      parsed = await readJson(req);
    } catch (err) {
      return send(res, err.status ?? 400, { error: err.message });
    }

    const { tmdbId, type, monitored, season } = parsed;
    if (!tmdbId) return send(res, 400, { error: 'tmdbId required' });
    if (typeof monitored !== 'boolean') return send(res, 400, { error: 'monitored must be a boolean' });

    try {
      const out = await setMonitored({
        tmdbId,
        type: type === 'tv' ? 'tv' : 'movie',
        monitored,
        season,
      });
      log(`monitor ${type}:${tmdbId}${season != null ? ` S${season}` : ''} -> ${monitored}`
        + ` (${out.changed ? `changed${out.touched ? `, ${out.touched} item(s)` : ''}` : out.reason})`);
      // A verdict for a title nobody is looking for any more is meaningless.
      VERDICTS.delete(`${type === 'tv' ? 'tv' : 'movie'}:${tmdbId}`);
      return send(res, 200, out);
    } catch (err) {
      return send(res, 502, { error: err.message });
    }
  }

  /**
   * The second write. POST /cancel {tmdbId, type, season?}
   *
   * Unauthenticated like the rest of this service, and this one deserves the
   * sentence the others get: it can delete a running download and its data
   * from the client. It is reachable only from the LAN or the mesh, it can
   * only touch a title the *arr already tracks, and it takes no path or id
   * from the caller - just a TMDB id, which it resolves itself. It cannot
   * grab, cannot blocklist, and cannot touch anything already imported.
   */
  if (url.pathname === '/cancel' && req.method === 'POST') {
    let parsed;
    try {
      parsed = await readJson(req);
    } catch (err) {
      return send(res, err.status ?? 400, { error: err.message });
    }

    const { tmdbId, type, season } = parsed;
    if (!tmdbId) return send(res, 400, { error: 'tmdbId required' });
    const kind = type === 'tv' ? 'tv' : 'movie';

    try {
      const out = await cancel({ tmdbId, type: kind, season });
      log(`cancel ${kind}:${tmdbId}${season != null ? ` S${season}` : ''} ->`
        + (out.tracked
          ? ` removed ${out.removed} queue row(s)${out.releases.length ? `: ${out.releases.join(', ')}` : ''}`
            + `${out.unmonitored ? ', unmonitored' : ''}`
          : ' not tracked'));
      // Nothing anyone is still looking for, so the cached verdict is stale.
      VERDICTS.delete(`${kind}:${tmdbId}`);
      return send(res, 200, out);
    } catch (err) {
      return send(res, 502, { error: err.message });
    }
  }

  return send(res, 404, { error: 'not found' });
});

await loadVerdicts();
server.listen(Number(PUSH_PORT), () => log(`listening on :${PUSH_PORT}`));

// Episodes still being gathered into one push would otherwise vanish with the
// container. Docker sends SIGTERM and waits ten seconds; that is plenty.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.once(sig, () => {
    notify.flushAll().finally(() => process.exit(0));
  });
}

/*
 * One title every five minutes, forever.
 *
 * Deliberately unhurried: the answers change on the timescale of the release
 * scene, not of a screen refresh, and a burst of sweeps across every indexer
 * is what a rate limit is for. unref so this never holds the process open.
 *
 * It was a minute until 2026-09-22, when Sonarr went red with "All indexers
 * are unavailable due to failures". A stretch of timeouts through the VPN
 * proxy started it, but a sweep a minute across five indexers - on top of RSS
 * sync pulling ~350 releases every 15 minutes - kept the failures coming
 * faster than Prowlarr's backoff could clear them. Five minutes is a fifth of
 * the queries and still far fresher than the answers themselves change.
 */
const SWEEP_MS = Number(process.env.SWEEP_MS) || 5 * 60 * 1000;
setInterval(sweepOne, SWEEP_MS).unref();
setTimeout(sweepOne, 10000).unref();

/*
 * Requests going nowhere (stale.mjs), told once each. It reads what the sweep
 * above already learned rather than searching anything itself, so it adds no
 * load on the indexers at all.
 */
async function staleInputs() {
  const live = await qbitLive().catch(() => ({}));
  const downloads = {};
  const add = (type, map) => {
    for (const [tmdbId, d] of Object.entries(map)) downloads[`${type}:${tmdbId}`] = d;
  };
  add('movie', await wholeQueue(RADARR_URL, RADARR_API_KEY, 'includeMovie=true')
    .then(r => byTmdbId(r, x => x.movie, live)).catch(() => ({})));
  add('tv', await wholeQueue(SONARR_URL, SONARR_API_KEY, 'includeSeries=true')
    .then(r => byTmdbId(r, x => x.series, live)).catch(() => ({})));
  return { downloads, verdictFor: (key) => VERDICTS.get(key) ?? null };
}

async function staleTick() {
  try {
    await stale.check({ ...(await staleInputs()), send: true });
  } catch (err) {
    log(`stale check failed: ${err.message}`);
  }
}

// Often enough that "down for 15 minutes" is said within the minute.
setInterval(() => kumaAlerts.tick().catch((err) => log(`kuma tick failed: ${err.message}`)), 30 * 1000).unref();

const STALE_MS = Number(process.env.STALE_MS) || 60 * 60 * 1000;
setInterval(staleTick, STALE_MS).unref();
// After the first sweep has had a chance to refresh a verdict or two.
setTimeout(staleTick, 3 * 60 * 1000).unref();

/*
 * Apply the content filters on a timer.
 *
 * A change saved through the filter page or seerr-guard triggers a sync
 * straight away. The timer catches everything else: titles newly added to the
 * library carry no markers until a sync has looked at their keywords, and a
 * filter that only applies when somebody remembers to run it is not a filter.
 *
 * The service holds its own Jellyfin key for this, the way it already holds
 * the *arr keys: the trigger cannot be a signed-in administrator, because the
 * person whose setting changed usually is not one. Without the key it does
 * nothing at all and the manual route still works, which is exactly the
 * behaviour before this existed.
 */
const FILTER_SYNC_MS = Number(process.env.FILTER_SYNC_MS) || 10 * 60 * 1000;
const JELLYFIN_API_KEY = process.env.JELLYFIN_API_KEY || '';
let filterSyncBusy = false;
let filterSyncAgain = false;

/*
 * One sync at a time, whoever asked for it.
 *
 * Two overlapping runs have gone wrong before - the older one finished last
 * and wrote its stale tag list over the newer one's. It is worse now: a run
 * lifts the reading administrator's own filter while it stamps and restores
 * it at the end, so a second run starting in that window sees them unfiltered
 * and would record that as the truth.
 *
 * A request that arrives mid-run is queued rather than refused. Refusing it
 * loses the change: the run in flight read everyone's settings before the flip
 * happened, so it cannot carry it, and the caller would be told the sync
 * "already ran" while the library kept the old answer until the next tick.
 * Going round once more costs one pass and is always correct.
 */
async function runFilterSync(token, why, quiet) {
  if (filterSyncBusy) {
    filterSyncAgain = true;
    return { queued: true };
  }
  filterSyncBusy = true;
  try {
    let out;
    do {
      filterSyncAgain = false;
      out = await filters.syncContentFilters(token);
      const changed = out.stamped.length + out.cleared.length + out.applied.length;
      // On the timer, say nothing when there was nothing to do. Ten minutes of
      // "no change" forever buries the lines that matter.
      const failed = out.writeFailures ?? [];
      if (!quiet || changed || out.lookupFailures || failed.length) {
        log(`filter sync (${why}): ${out.people.length} people, ${out.tags.length} tag(s)`
          + `, library ${out.library} title(s) +${out.stamped.length} -${out.cleared.length}`
          + `, ${out.applied.length} jellyfin policy change(s)`
          + `${out.lookupFailures ? `, ${out.lookupFailures} keyword lookup(s) failed` : ''}`
          + `${failed.length ? `, could not tag: ${failed.map(f => `${f.item} (${f.error})`).join('; ')}` : ''}`);
      }
    } while (filterSyncAgain);
    return out;
  } finally {
    filterSyncBusy = false;
  }
}

async function filterSyncTick() {
  if (!JELLYFIN_API_KEY) return;
  try {
    await runFilterSync(JELLYFIN_API_KEY, 'timer', true);
  } catch (err) {
    log(`filter sync failed: ${err.message}`);
  }
}

if (JELLYFIN_API_KEY) {
  setInterval(filterSyncTick, FILTER_SYNC_MS).unref();
  // Not immediately: on a compose restart Jellyfin and Jellyseerr are coming
  // up alongside this, and a sync that cannot read them just logs a failure.
  setTimeout(filterSyncTick, 20000).unref();
  log(`filter sync every ${Math.round(FILTER_SYNC_MS / 60000)} min`);

  // New accounts get their starting filter within a minute of being made,
  // before they are likely to have signed in anywhere.
  const newPeopleTick = async () => {
    try {
      const given = await filters.welcomeNewPeople(JELLYFIN_API_KEY);
      if (!given.length) return;
      log(`filter store: new account(s) given the starting filter: ${given.join(', ')}`);
      await runFilterSync(JELLYFIN_API_KEY, 'new account', false);
    } catch (err) {
      log(`new account check failed: ${err.message}`);
    }
  };
  setInterval(newPeopleTick, 60 * 1000).unref();
  setTimeout(newPeopleTick, 15000).unref();
} else {
  log('filter sync idle: no JELLYFIN_API_KEY');
}

/* Subtitles pulled out of new files before anyone plays them (subtitles.mjs). */
const SUBTITLES_MS = Number(process.env.SUBTITLES_MS) || 5 * 60 * 1000;
const SUBTITLES_AFTER_IMPORT_MS = 60 * 1000;

async function subtitlesTick(newFile = false) {
  if (!JELLYFIN_API_KEY) return;
  try {
    await subtitles.prepareSubtitles(JELLYFIN_API_KEY, { newFile });
  } catch (err) {
    log(`subtitles failed: ${err.message}`);
  }
}

if (JELLYFIN_API_KEY) {
  setInterval(subtitlesTick, SUBTITLES_MS).unref();
  setTimeout(subtitlesTick, 30000).unref();
}

/* Anime: English ASS preferred (anime-subs.mjs). */
const ANIME_SUBS_MS = 5 * 60 * 1000;

async function animeSubsTick() {
  try {
    await animeSubs.importStuckSwaps();
  } catch (err) {
    log(`anime subs: import check failed: ${err.message}`);
  }
}

if (JELLYFIN_API_KEY && process.env.SONARR_API_KEY) {
  setInterval(animeSubsTick, ANIME_SUBS_MS).unref();
  // Start the group list from the library as it is; later imports add to it.
  setTimeout(() => animeSubs.learnFromLibrary()
    .then(r => r.counted && log(`anime subs: learned from ${r.counted} file(s), ${r.groups.length} group(s) with English ASS`))
    .catch(err => log(`anime subs: learning failed: ${err.message}`)), 60000).unref();
}
