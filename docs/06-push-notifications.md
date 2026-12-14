# Phase 6 — Push notifications when a download finishes

Get a push on your phone the moment Radarr or Sonarr imports something, plus
Seerr request events. Runs entirely on your own server; nothing is exposed to
the internet.

## Why ntfy and not the *arr apps' own notifiers

Radarr and Sonarr can post to Discord, Telegram and friends directly, but all
of those mean handing a third party your library activity. ntfy is a tiny
self-hosted push server with an iOS and Android app, and Seerr speaks it
natively.

## The one iOS catch

An iPhone cannot hold a background connection, so a self-hosted ntfy cannot
reach it on its own. The server config sets:

```
NTFY_UPSTREAM_BASE_URL: "https://ntfy.sh"
```

That forwards a **wake-up ping** through ntfy.sh so APNS can reach the phone.
Only a hash of the topic leaves your network — the message body is still
fetched from your own server. Without this, notifications only arrive while
the app is open.

Android does not need it.

## Step 6.1 — Start ntfy

Already in `docker-compose.yml`. Add three values to your `.env`:

```bash
# the topic name doubles as a shared secret - generate, do not pick
head -c 12 /dev/urandom | base64 | tr -dc 'a-z0-9' | head -c 16
head -c 18 /dev/urandom | base64 | tr -d '/+=' | head -c 20
```

```
NTFY_TOPIC=<first command's output, prefixed however you like>
NTFY_USER=homelab
NTFY_PASSWORD=<second command's output>
```

```bash
cd ~/homelab && docker compose up -d ntfy
```

## Step 6.2 — Lock the topic down

```bash
set -a; . ./.env; set +a
docker exec -e NTFY_PASSWORD="$NTFY_PASSWORD" ntfy ntfy user add --role=user "$NTFY_USER"
docker exec ntfy ntfy access "$NTFY_USER" "$NTFY_TOPIC" rw
docker exec ntfy ntfy access '*' "$NTFY_TOPIC" write-only
```

The last line is deliberate. Radarr, Sonarr and Seerr publish **without**
credentials, which keeps their configs free of secrets, but reading requires a
login — so nobody who stumbles on the topic can see your activity. The topic
name is the write secret, which is why it must be random.

Verify:

```bash
curl -s -o /dev/null -w "publish %{http_code}\n" -d test "http://localhost:8095/$NTFY_TOPIC"   # 200
curl -s -o /dev/null -w "read    %{http_code}\n" "http://localhost:8095/$NTFY_TOPIC/json?poll=1" # 403
```

## Step 6.3 — Radarr and Sonarr

Both run a small script on import. It lives in the app's own config directory,
which is gitignored because it holds the ntfy password — see
`radarr/config/ntfy.sh` and `sonarr/config/ntfy.sh` on the server.

The script does not word the message itself. It hands the event to
`jellylab-push` (`POST /notify/arr`, Docker network only), and
`jellylab-push/notify.mjs` decides what to say:

- **Episodes are bundled per series.** One push once the series has been quiet
  for 5 minutes (at most 30 minutes after the first), with the numbers as
  ranges: *an anime: 31 new episodes — Season 1: episodes 30–43, 54–76*.
  One per episode meant 115 pushes for one anime in a day.
- **An episode that may be filed wrong** gets its own push next to the
  batch: *Check this: an anime — S01E02: the file is 3 min, the episode should
  be about 24 min*. jellylab-push looks the file up in Sonarr and questions it
  when the file is under half or over double the episode's length (an extra
  or a film filed as an episode), or when the release numbers episodes
  straight through past a bonus episode Sonarr counts in between (everything
  after it lands one place too early). This needs the script to pass
  `sonarr_series_id`, `sonarr_episodefile_id`,
  `sonarr_episodefile_sourcepath` and `sonarr_episodefile_scenename`.
- **A film** goes out at once: *New film: a film (2021)*.
- **A stuck import** says why. The script is not told the reason, so
  jellylab-push reads it off the queue row and translates it: *Needs a hand:
  a film (2010) — the release has a different name than
  the title it was grabbed for*. It also says not to delete the torrent yet,
  because deleting it removes the queue entry and the file is then left
  stranded in `downloads/`.

If jellylab-push does not answer, the script posts a plain message to ntfy
itself, so a broken jellylab-push costs wording, never the message.

Wire it up in each app: **Settings → Connect → + → Custom Script**

- **Path:** `/config/ntfy.sh`
- Tick **On Import**, **On Upgrade**, **On Health Issue** and **On Manual
  Interaction Required**, leave the rest off. The last one is the "import
  stuck" alert. Radarr went without it until 2026-10-11, which is how a film
  sat unimported for two days without anyone hearing.
- **Test**, then Save

Custom Script rather than the Webhook connection on purpose: webhook posts raw
JSON, which arrives as a wall of braces.

## Step 6.4 — Seerr

**Settings → Notifications → ntfy**

- **Server URL:** `http://ntfy` (container name; no port needed)
- **Topic:** your `NTFY_TOPIC`
- Leave username and password empty — anonymous publish is allowed

Enable **Request Approved**, **Request Declined** and **Request Failed** only.

Deliberately leave **Media Available** off: Radarr and Sonarr already fire on
import, so enabling it here double-notifies every single download.

While you are in Seerr, check **Settings → General → Application URL** is set.
Empty means every notification it sends has a dead link in it.

## Uptime Kuma alerts (same topic)

Uptime Kuma shows red and green on its own page but alerts nobody until a
notification exists. Its own messages are not worth having, though: a "Down"
and an "Up" for every blip, each worded like `Prowlarr Down` with the text
`connect ENETUNREACH 192.168.1.10:9696`. One short network hiccup is fourteen
of those, and the one alert that matters looks like all the others.

So Kuma only reports, and `jellylab-push` (`kuma.mjs`) decides what reaches
the phone, the way it already does for Radarr and Sonarr.
Settings → Notifications → **Setup Notification**:

- **Notification Type:** Webhook
- **Friendly Name:** anything, e.g. `homelab alerts`
- **Post URL:** `http://jellylab-push:8099/notify/kuma`. Kuma is on the same
  Docker network, so the container name works and nothing leaves the host
- **Request Body:** Preset - `application/json`
- Tick **Default enabled** and **Apply on all existing monitors**, then
  **Test**: a message titled `Uptime Kuma` arrives

On each monitor, set **Resend Notification if Down X times consecutively**
to 10 (to 1 on a monitor that checks less often than every five minutes, like
the backup's). Kuma then keeps saying "still down", which is how a monitor you
later delete, pause or put in maintenance is told apart from one that is
really still down: after three missed repeats it is quietly let go. Without
this setting that takes a week, with a daily "Still down" about something
that may be fine.

What arrives:

```
Jellyfin is down

Jellyfin has not answered for 15 minutes.

What it means: nobody can watch films or series.

What to do: nothing yet, it often comes back by itself. Still down in an
hour? Then look up "Jellyfin is down" in docs/06-push-notifications.md

Why: it does not answer at all (stopped, restarting, or the network is down).
```

- **Nothing for 15 minutes** (`KUMA_HOLD_MS`). Back sooner, and you never hear
  of it.
- **One message for everything that is down together**, with the likely shared
  cause when it is three or more.
- **Loud only when people notice:** Jellyfin, a public name, DNS at home, the
  content-filter check. Helpers in the background (Sonarr, Prowlarr, Bazarr…)
  arrive at normal priority.
- **One reminder a day** while it lasts (`KUMA_REMIND_MS`), and one
  `Back to normal: Jellyfin` when everything that was reported answers again.
- Services are recognised by container name, or by their port on the
  homelab's own address (`HOST_LAN_IP`), so it does not matter what you call a
  monitor. A monitor of something else (the router, a NAS) is reported under
  its own name. Two monitors on the same service count as one thing.
- Kuma's own certificate countdown is dropped: cert-guard
  ([Phase 10](10-public-relay.md#a-certificate-cannot-renew)) reports a
  certificate that will not renew, with the date and the reason.

`ALERT_HELP` in `.env` replaces the "What to do" sentence with your own, for
whoever reads the message in your household; `{say}` in it becomes what the
alert is called. The default points at
[When an alert comes](#when-an-alert-comes) below.

**One monitor keeps Kuma's own wording.** The translator cannot report its own
death. Add a second notification of type **ntfy** (Server URL `http://ntfy`,
your `NTFY_TOPIC`, priority 4, no authentication: the topic is write-only for
anonymous clients, Step 6.2), leave **Default enabled** off, and switch it on
for the `jellylab-push` monitor only. On that monitor, switch the webhook off.

### What is worth a monitor, and what a monitor cannot tell you

A web check on each service is the obvious half. The useful half is monitoring
the things whose failure is **silent** — nothing errors, nothing appears, you
simply stop being told:

| Monitor | Type | Catches |
|---|---|---|
| each service's URL | HTTP | the ordinary case: it stopped answering |
| Pi-hole `:53` and the encrypted upstream `:5053` | DNS | the resolver dying while Pi-hole still answers from cache |
| a public name, e.g. `https://jellyfin.yourdomain.tld/health` | Keyword | the whole relay chain from outside, not just the service |
| the content-filter canary ([Phase 12](12-content-filters.md)) | Keyword | filtering broken by an update, before a child notices |
| `jellylab-push` `/health` | Keyword `"ok":true` | filter syncing stopped while the process still listens |
| the nightly backup ([Phase 13](13-backups.md)) | **Push** | a backup that quietly never ran |

Prefer a **Keyword** check over a plain status check wherever the service
returns something meaningful: a process can answer 200 while being useless, and
`"ok":true` is the difference between "listening" and "working".

Set **Retries** to 2 on every HTTP monitor (Kuma's default is 0). With 0, one
failed check turns the status page red and starts the 15 minutes; with 2, a
service has to fail three checks in a row first, and the page stays honest
about blips too.

> **The blind spot:** these alerts travel through ntfy. If ntfy itself dies, the
> alarm about ntfy cannot reach you — a monitor on it turns the status page red
> and nothing else. Two mitigations, both optional: a second notification
> channel in Kuma (email is free and independent), or treating the backup's push
> monitor as your canary, since it exercises Kuma, the schedule and the whole
> chain every night.

## Step 6.5 — The phone

> **Native notifications inside your own iOS app need a paid Apple Developer
> account.** Apple gates the `aps-environment` entitlement behind Developer
> Program membership, and every background push to an iOS app goes through
> APNS. A free personal team cannot build with it, which is why the ntfy app
> exists: they paid for the entitlement so you do not have to. `jellylab-push`
> is built and working server-side either way, ready for the day you join.

1. Install **ntfy** from the App Store or Play Store
2. Settings → **Manage users** → add your server URL, `NTFY_USER`, `NTFY_PASSWORD`
3. **Subscribe to topic** → tick *Use another server* → enter the server URL and topic

Off-LAN this needs Netbird up, since the server is only reachable inside your
network. The wake-up still arrives via ntfy.sh, but fetching the message body
needs a route to the mini. [Step 6.7](#step-67--optional-reach-ntfy-without-the-vpn)
removes that requirement.

## What you end up with

| Event | Source | Example |
|-------|--------|---------|
| Movie imported | Radarr | `New film: a film (2024)` · Bluray-1080p |
| Episodes imported | Sonarr | `An anime: 12 new episodes` · Season 1: episodes 1–12 |
| Quality upgrade | either | `Better copy: …` |
| Import stuck | either | `Needs a hand: …` with the reason and what to do |
| Fake download removed | torrent guard ([Phase 9](09-torrent-guard.md)) | `Fake download removed: a show S4E10` |
| Request approved / declined / failed | Seerr | request title |
| Request still not here | jellylab-push (`stale.mjs`) | `Still not here after 18 days: a film (2015)` with why |
| Something is down for 15 minutes | Uptime Kuma, worded by jellylab-push (`kuma.mjs`) | `Jellyfin is down` with what it means, what to do and why |
| It answers again | same | `Back to normal: Jellyfin` |
| VPN broke / fixed itself | vpn-guard ([Phase 7](07-qbittorrent-vpn.md)) | `Downloads are paused: the VPN server died` · `Downloads fixed themselves` (quiet) |
| Backup failed or never ran | backup.sh / Uptime Kuma ([Phase 13](13-backups.md)) | `Last night's backup did not finish` · `The nightly backup did not run` |
| House unreachable from outside | the relay's home-watch ([Phase 13](13-backups.md)) | `Nobody outside the house can reach the homelab` |
| Certificate cannot renew | cert-guard ([Phase 10](10-public-relay.md#a-certificate-cannot-renew)) | `Action needed: website certificate cannot renew` with the date, what happens, what to do and why |

"Still not here" is sent once per request, when a title has been downloadable for
14 days (`STALE_DAYS`) and still has not arrived: counted from the later of the
request and the release (digital or disc for a film, the oldest missing
episode's air date for a series), so a film still in cinemas is never "late".
Seerr cannot decline a request once it is approved, so the request stays open,
nothing is unmonitored or blocklisted, and Radarr or Sonarr go on looking. The
reason comes from the background release check: no copy at all, only worse
qualities, copies nobody shares, a download stuck at 0%, or good copies that
simply were never grabbed (a search fixes that one). `GET /stale` on port 8099
shows the list and the wording without sending anything.

### When an alert comes

Alerts that need you say which words to look up here.

**"… is down"** (one service). It has been 15 minutes, so a restart of its own
did not fix it.

1. Open Uptime Kuma or Portainer: is the container running, restarting over
   and over, or stopped?
2. `docker compose logs --tail 50 <service>` shows why it stops.
3. `docker compose up -d <service>` starts it again. A full disk
   (`df -h`) is the usual reason a healthy service suddenly will not start.

**"several things are down"**. Things that stop in the same minute share a
cause; do not chase them one by one.

1. Can you reach the homelab at all (its address in a browser, or `ssh`)? If
   not: power, the network cable, the router.
2. If you can: `docker ps` and `uptime`. Everything restarting means the
   machine rebooted or Docker did; give it ten minutes.
3. Only the monitors that use the homelab's own address fail, while the ones
   by container name are fine: the machine's network dropped for a while. It
   usually returns by itself; a cable or switch port if it keeps happening.

**"The nightly backup did not run"** / **"the backup keeps failing"**
([Phase 13](13-backups.md)). `tail -40 ~/homelab-scripts/backup.log` shows where
it stopped. The usual causes: the VPN is down (the backup only goes out through
it), the disk it stages on is full, or the storage key expired. Run
`~/homelab-scripts/backup.sh` by hand to see it happen.

**"the backup found a damaged database"**. The message names the file. Stop
that app, run `sqlite3 <file> "REINDEX; PRAGMA integrity_check;"`, start it
again. Still damaged: restore that one file from the backup of a few days ago.

**"the VPN server died"** / **"downloads are still broken"**
([Phase 7](07-qbittorrent-vpn.md)). `python3 ~/homelab-scripts/vpn-guard.py
--dry-run` says what is wrong. A server that answers nothing needs a new
WireGuard config for another server and `scripts/vpn-swap-config.sh`.

**"downloads stopped to protect my address"**. Leave qBittorrent off. Check
that it still runs inside the VPN container (`network_mode: "service:gluetun"`
in the compose file) and what `vpn-guard.py --dry-run` reports, and only start
it again when the address it shows is the VPN's.

**"the homelab is unreachable from outside"** (sent by the relay, Phase 13).
Home internet and the homelab's power first. Then `sudo wg show` on the
homelab: no recent handshake with the relay means the tunnel, a recent one
means the proxy (`docker compose up -d npm`).

**"certificate renewal is failing"**: see
[A certificate cannot renew](10-public-relay.md#a-certificate-cannot-renew).

**Subtitles ready on import.** The same import event also has jellylab-push
(`subtitles.mjs`) ask Jellyfin for the new file's subtitles a minute later.
Subtitles inside a video file are spread through all of it, so the first time
someone turns them on Jellyfin has to read the whole file, which takes 20–35
seconds per episode. Done ahead of time, they appear straight away. It works one
file at a time, newest first, and on its first run catches up on the whole
library in the background (hours, once). It needs `JELLYFIN_API_KEY`.

---

## Step 6.6 — Native notifications in your own app (optional, needs a paid Apple account)

`jellylab-push` subscribes to the ntfy topic and forwards each event to Expo
Push, so notifications land in the jellylab app itself instead of the ntfy app.
It is running and tested end to end. It is also **parked**, for a reason worth
recording:

> Apple only issues the `aps-environment` entitlement to a **paid Developer
> Program** membership. Every background push to an iOS app goes through APNS,
> APNS requires that entitlement, and a free personal team cannot have it.
> `xcodebuild` refuses outright:
>
> ```
> Personal development teams do not support the Push Notifications capability
> Entitlements file defines "aps-environment" which is not registered
> ```
>
> This is exactly why the ntfy app exists: they hold the entitlement so you do
> not have to buy one. Nothing in this repo can work around it.

Because the app must still build on a free team, `jellylab` carries a local
config plugin (`plugins/withoutPushEntitlement.js`) that removes the
entitlement after `expo-notifications` adds it. Dropping the package from
`app.json` plugins is not enough — it applies its own plugin whenever
installed — and uninstalling it breaks the Metro bundle, since the `require`
is resolved statically.

**To turn it on later:** join the Developer Program, delete that plugin from
`app.json`, run `npx expo prebuild --clean`, rebuild. Then in the app:
Profile → Notifications → the `jellylab-push` address and
`PUSH_REGISTER_SECRET` → Test connection → toggle on. No code changes.

### How the bridge works

```
Radarr ─┐
Sonarr ─┼─▶ ntfy ─▶ jellylab-push ─▶ Expo Push ─▶ APNS ─▶ app
Seerr  ─┘
```

It subscribes to ntfy rather than taking webhooks directly, so the Radarr,
Sonarr and Seerr connections from Steps 6.3 and 6.4 stay untouched, and any
source added later reaches the app just by publishing to the same topic. ntfy
also keeps a browsable history that push notifications do not.

No npm dependencies: Node's global `fetch` covers both the ntfy stream and the
Expo API, so it runs on a stock `node:22-alpine` with `jellylab-push/index.mjs`
mounted in. Nothing to build, nothing to keep patched.

Health check, which needs no auth:

```bash
curl http://<ip>:8099/health     # {"ok":true,"devices":0}
```

`devices` is how many phones have registered. It stays 0 until the entitlement
exists.


---

## Step 6.7 — Optional: reach ntfy without the VPN

Needs [Phase 10](10-public-relay.md). Skip it if you always have the mesh VPN on.

**The symptom that sends you here:** pushes arrive, but instead of the message
you get a placeholder — a notification titled *ntfy* saying *message*. Nothing
is broken. ntfy.sh only relays a **wake-up ping**; the phone then fetches the
body from `NTFY_BASE_URL`, and if that address is only reachable over the VPN,
the fetch fails and iOS shows the placeholder. Turning the VPN on fills the
text in instantly, which is the quickest way to confirm the diagnosis.

Publishing it through the relay makes the body reachable from anywhere.

1. **DNS.** An A record for `push.yourdomain.tld` → your VPS. Some registrars
   point a new subdomain at their own hosting by default; change it to the
   VPS address, or Let's Encrypt cannot validate.
2. **VPS.** Add the name to the SNI allowlist and the port-80 acme
   `server_name` ([Step 10.4](10-public-relay.md), [Step 10.6](10-public-relay.md)).
3. **npm.** A proxy host → `ntfy`:`80`, **Websockets Support on** (ntfy
   subscribes over a long-lived stream), then request the certificate, then in
   a **second save** switch on HTTP/2. Leave Force SSL off
   ([Step 10.6](10-public-relay.md) explains both).
4. **Refuse writes from outside.** In the host's **Advanced** tab:

   ```nginx
   if ($request_method !~ ^(GET|HEAD)$) {
       return 403;
   }
   ```

   Subscribing and fetching are `GET`; publishing is `POST`/`PUT`. Your own
   services publish over the Docker network and never through this host, so
   they are unaffected — while the anonymous write access from
   [Step 6.2](#step-62--lock-the-topic-down), which is safe on a private
   address, never becomes an open spam endpoint on a public one.

   > `limit_except GET { deny all; }` looks like the right tool and is not:
   > npm puts the Advanced block in `server` context, and `limit_except` is
   > only valid inside a `location`. nginx's config test rejects it.

5. **Point ntfy at the public name** and recreate it:

   ```
   NTFY_BASE_URL=https://push.yourdomain.tld
   ```
   ```bash
   docker compose up -d ntfy
   ```

6. **Re-subscribe on the phone.** ntfy derives the ntfy.sh wake-up topic from
   the base URL, so changing it **silently orphans the old subscription**. Add
   the new server under Manage users, set it as the default server, unsubscribe
   the old topic and subscribe again. Same topic name — no need to rotate it,
   because reads were already behind a login.

Verify, from a machine that is *not* on your LAN:

```bash
curl -s -o /dev/null -w "health      %{http_code}\n" https://push.yourdomain.tld/v1/health          # 200
curl -s -o /dev/null -w "publish     %{http_code}\n" -d x https://push.yourdomain.tld/$NTFY_TOPIC   # 403
curl -s -o /dev/null -w "read noauth %{http_code}\n" "https://push.yourdomain.tld/$NTFY_TOPIC/json?poll=1"  # 403
curl -s -u "$NTFY_USER:$NTFY_PASSWORD" "https://push.yourdomain.tld/$NTFY_TOPIC/json?poll=1" | tail -2      # the messages
```

> **Testing from the VPS itself will fail with `000`** if you added the country
> filter in [Step 10.4](10-public-relay.md) — the VPS drops its own request for
> being outside the allowed country. Test from a machine on the LAN instead,
> forcing the public path:
> `curl --resolve push.yourdomain.tld:443:<vps-ip> https://push.yourdomain.tld/v1/health`

Two limits to accept: with a country filter you are back to placeholders when
travelling abroad, and the anonymous write rule still exists inside ntfy — it
is only unreachable because npm refuses the method. Exposing ntfy by any other
route reopens it.
---

[← Phase 5: Remote access with Netbird](05-netbird.md) · [All phases](README.md) · [Phase 7: Route qBittorrent through a VPN →](07-qbittorrent-vpn.md)
