#!/usr/bin/env bash
# Watch the house from outside it.
#
# Every alert the homelab can raise travels through Uptime Kuma and ntfy, both
# of which run on the machine being watched. When that machine dies - power
# cut, kernel panic - the alarm dies with it and you find out from a family
# member. This runs on the relay VPS instead, which fails independently.
#
# It reports through ntfy.sh (the public service) rather than the ntfy at home,
# for the same reason. Only a short status message leaves; the topic name is
# the secret, so keep it random.
set -uo pipefail

TOPIC="${HOME_WATCH_TOPIC:-CHANGE_ME}"
PEER_IP="${HOME_WATCH_PEER:-10.77.0.2}"  # the homelab end of the relay tunnel
STALE_AFTER=300                      # seconds without a handshake = down
STATE=/var/lib/home-watch.state
REMIND_EVERY=3600                    # while down, repeat at most this often
# Your own "What to do" sentence, for whoever reads the message; {say} in it
# becomes what the alert is called.
HELP="${ALERT_HELP:-look up \"{say\}\" in docs/06-push-notifications.md}"
HELP="${HELP//\{say\}/the homelab is unreachable from outside}"

now=$(date +%s)
mkdir -p "$(dirname "$STATE")"
prev_state=$(cut -d' ' -f1 "$STATE" 2>/dev/null || echo unknown)
prev_alert=$(cut -d' ' -f2 "$STATE" 2>/dev/null || echo 0)

# 1. is the tunnel alive? (a handshake older than STALE_AFTER means it is not)
handshake=$(wg show wg0 latest-handshakes 2>/dev/null | awk '{print $2}' | sort -rn | head -1)
handshake=${handshake:-0}
age=$(( now - handshake ))
[ "$handshake" -eq 0 ] && age=999999

# 2. does the reverse proxy at home actually answer through it?
tcp_ok=no
timeout 8 bash -c "echo > /dev/tcp/$PEER_IP/443" 2>/dev/null && tcp_ok=yes

if [ "$age" -lt "$STALE_AFTER" ] && [ "$tcp_ok" = yes ]; then
  state=up
  detail="tunnel ${age}s ago, npm answering"
else
  state=down
  detail="handshake ${age}s ago, npm tcp=${tcp_ok}"
fi

if [ "$age" -ge "$STALE_AFTER" ]; then
  why="the homelab stopped talking to the relay: no power, no internet at home, or the homelab itself is stuck."
else
  why="the homelab is on and connected, but its front door (the proxy) does not answer."
fi

notify() {  # notify <title> <message> <priority> <tags>
  curl -s -o /dev/null --max-time 20 \
    -H "Title: $1" -H "Priority: $3" -H "Tags: $4" \
    -d "$2" "https://ntfy.sh/$TOPIC" || true
}

if [ "$state" = down ]; then
  if [ "$prev_state" != down ] || [ $(( now - prev_alert )) -ge "$REMIND_EVERY" ]; then
    notify "Nobody outside the house can reach the homelab" "From outside, the homelab has not answered for a few minutes.

What it means: watching and requesting do not work away from home. If the homelab is on, everything still works at home.

What to do: check that the internet at home works and that the homelab is switched on. Both fine? Then $HELP

Why: $why" 5 rotating_light
    prev_alert=$now
  fi
elif [ "$prev_state" = down ]; then
  notify "The homelab can be reached from outside again" "Nothing to do." 3 white_check_mark
  prev_alert=0
fi

echo "$state $prev_alert $(date -Is) $detail" > "$STATE"
