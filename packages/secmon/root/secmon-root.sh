#!/bin/bash
# secmon-root — the root half of the security monitor. Installed by install-root.sh as
# /usr/local/sbin/secmon-root (root:wheel 755) and run by /Library/LaunchDaemons/so.chia.secmon.root.plist.
#
# It does only two things, both need root on macOS:
#  1. Logs every inbound TCP SYN on the LAN interface (source MAC + IP, destination port) to
#     /var/log/secmon/syn.log via tcpdump. The user-level monitor reads that file.
#  2. Applies block / unblock requests the user-level monitor drops into ~/.secmon/spool, with a pf table
#     in the anchor com.apple/secmon (evaluated by the stock /etc/pf.conf through `anchor "com.apple/*"`,
#     so /etc/pf.conf is never edited). pf is enabled (with a reference token) only while something is
#     blocked, and released when the table is empty. Blocks expire (default 24 h).
#
# Requests are untrusted input (the spool is user-writable): one line "op ip hours force id", strictly
# validated. Loopback and the Mac's own addresses are never blocked; the gateway only with force=1
# (the user monitor sets it after the second confirmation tap in Telegram). Every action is logged in
# /var/log/secmon/actions.log.
set -u
export PATH=/usr/bin:/bin:/usr/sbin:/sbin

USER_HOME="${1:?usage: secmon-root <user home>}"
SPOOL="$USER_HOME/.secmon/spool"
OUT=/var/log/secmon
ANCHOR=com.apple/secmon
TABLE=secmon_block
BLOCKS="$OUT/blocked.txt"      # "<ip> <until epoch>" per line
TOKEN_FILE="$OUT/pf.token"
MAX_LOG=$((5 * 1024 * 1024))

umask 022
mkdir -p "$OUT/results"
chmod 755 "$OUT" "$OUT/results"
touch "$BLOCKS" "$OUT/actions.log"
USER_UID=$(stat -f %u "$USER_HOME")

log() { echo "$(date '+%F %T') $*" >> "$OUT/actions.log"; }

TCPDUMP_PID=""
CUR_IF=""

lan_if() { route -n get default 2>/dev/null | awk '/interface:/{print $2; exit}'; }
if_mac() { ifconfig "$1" 2>/dev/null | awk '/ether /{print $2; exit}'; }

start_tcpdump() {
  CUR_IF=$(lan_if)
  [ -n "$CUR_IF" ] || return 0
  local mac; mac=$(if_mac "$CUR_IF")
  local filter='(ip and tcp and tcp[13] & 0x12 == 0x02) or (ip6 and ip6[6] == 6 and ip6[53] & 0x12 == 0x02)'
  [ -n "$mac" ] && filter="not ether src $mac and ($filter)"
  tcpdump -i "$CUR_IF" -n -e -tt -l -s 128 "$filter" >> "$OUT/syn.log" 2>> "$OUT/tcpdump.err" &
  TCPDUMP_PID=$!
  log "tcpdump started on $CUR_IF (pid $TCPDUMP_PID)"
}

stop_tcpdump() {
  [ -n "$TCPDUMP_PID" ] && kill "$TCPDUMP_PID" 2>/dev/null
  wait "$TCPDUMP_PID" 2>/dev/null
  TCPDUMP_PID=""
}

rotate_if_big() {
  local size; size=$(stat -f %z "$OUT/syn.log" 2>/dev/null || echo 0)
  if [ "$size" -gt "$MAX_LOG" ]; then
    stop_tcpdump
    mv -f "$OUT/syn.log" "$OUT/syn.log.1"
    start_tcpdump
  fi
  size=$(stat -f %z "$OUT/actions.log" 2>/dev/null || echo 0)
  [ "$size" -gt "$MAX_LOG" ] && mv -f "$OUT/actions.log" "$OUT/actions.log.1"
  size=$(stat -f %z "$OUT/tcpdump.err" 2>/dev/null || echo 0)
  [ "$size" -gt 1048576 ] && : > "$OUT/tcpdump.err"
}

own_addrs() { ifconfig 2>/dev/null | awk '$1=="inet"||$1=="inet6"{split($2,a,"%"); print tolower(a[1])}'; }
gateways() {
  route -n get default 2>/dev/null | awk '/gateway:/{print tolower($2)}'
  route -n get -inet6 default 2>/dev/null | awk '/gateway:/{split($2,a,"%"); print tolower(a[1])}'
}

valid_ip() {
  local ip=$1
  [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] && return 0
  [[ "$ip" =~ ^[0-9a-f:]{2,39}$ && "$ip" == *:* ]] && return 0
  return 1
}

is_loopback() { [[ "$1" == 127.* || "$1" == "::1" || "$1" == "::" || "$1" == "0.0.0.0" ]]; }

pf_load_anchor() {
  printf 'table <%s> persist\nblock drop in quick on ! lo0 from <%s> to any\nblock drop out quick on ! lo0 from any to <%s>\n' \
    "$TABLE" "$TABLE" "$TABLE" | pfctl -q -a "$ANCHOR" -f - 2>> "$OUT/actions.log"
}

pf_enable() {
  if [ ! -s "$TOKEN_FILE" ]; then
    pfctl -E 2>&1 | awk '/Token/{print $NF}' > "$TOKEN_FILE"
    log "pf enabled (token $(cat "$TOKEN_FILE"))"
  fi
}

pf_release_if_empty() {
  if [ ! -s "$BLOCKS" ] && [ -s "$TOKEN_FILE" ]; then
    pfctl -q -a "$ANCHOR" -F all 2>/dev/null
    pfctl -X "$(cat "$TOKEN_FILE")" >/dev/null 2>&1
    : > "$TOKEN_FILE"
    log "nothing blocked: anchor flushed, pf reference released"
  fi
}

kill_ssh_from() {
  local ip=$1 pids
  pids=$(lsof -nP -iTCP -sTCP:ESTABLISHED -a -c sshd 2>/dev/null | awk -v ip="$ip" 'NR>1 && index(tolower($9), "->" ip) {print $2}' | sort -u)
  # IPv6 shows as [addr]:port or addr%scope; match loosely
  [ -z "$pids" ] && pids=$(lsof -nP -iTCP -sTCP:ESTABLISHED -a -c sshd 2>/dev/null | awk -v ip="$ip" 'NR>1 && index(tolower($9), ip) {print $2}' | sort -u)
  for p in $pids; do kill -TERM "$p" 2>/dev/null && log "killed sshd pid $p (connection from $ip)"; done
  echo "$pids" | grep -c .
}

do_block() { # ip hours force id
  local ip=$1 hours=$2 force=$3 id=$4 until protected=0
  if is_loopback "$ip"; then log "REFUSED block $ip (loopback)"; echo "refused loopback" > "$OUT/results/$id"; return; fi
  if own_addrs | grep -qx "$ip"; then
    if [ "$force" != 1 ]; then log "REFUSED block $ip (this Mac)"; echo "refused self" > "$OUT/results/$id"; return; fi
    protected=1
  fi
  if gateways | grep -qx "$ip"; then
    if [ "$force" != 1 ]; then log "REFUSED block $ip (gateway)"; echo "refused gateway" > "$OUT/results/$id"; return; fi
    protected=1
  fi
  until=$(( $(date +%s) + hours * 3600 ))
  pf_load_anchor
  pf_enable
  pfctl -q -a "$ANCHOR" -t "$TABLE" -T add "$ip" 2>> "$OUT/actions.log"
  pfctl -k "$ip" >/dev/null 2>&1
  pfctl -k 0.0.0.0/0 -k "$ip" >/dev/null 2>&1
  grep -v "^$ip " "$BLOCKS" > "$BLOCKS.tmp"; echo "$ip $until" >> "$BLOCKS.tmp"; mv -f "$BLOCKS.tmp" "$BLOCKS"
  local killed; killed=$(kill_ssh_from "$ip")
  log "BLOCKED $ip for ${hours}h (until $(date -r "$until" '+%F %T'), force=$force protected=$protected, ssh sessions killed: $killed) req $id"
  echo "ok blocked $ip $until $killed" > "$OUT/results/$id"
}

do_unblock() { # ip id
  local ip=$1 id=$2
  pfctl -q -a "$ANCHOR" -t "$TABLE" -T delete "$ip" >/dev/null 2>&1
  grep -v "^$ip " "$BLOCKS" > "$BLOCKS.tmp"; mv -f "$BLOCKS.tmp" "$BLOCKS"
  log "UNBLOCKED $ip req $id"
  echo "ok unblocked $ip" > "$OUT/results/$id"
  pf_release_if_empty
}

expire_blocks() {
  local now; now=$(date +%s)
  [ -s "$BLOCKS" ] || return 0
  local changed=0
  while read -r ip until; do
    if [ -n "$ip" ] && [ "${until:-0}" -le "$now" ]; then
      pfctl -q -a "$ANCHOR" -t "$TABLE" -T delete "$ip" >/dev/null 2>&1
      log "EXPIRED block $ip"
      changed=1
    fi
  done < "$BLOCKS"
  if [ $changed = 1 ]; then
    awk -v now="$now" '$2 > now' "$BLOCKS" > "$BLOCKS.tmp"; mv -f "$BLOCKS.tmp" "$BLOCKS"
    pf_release_if_empty
  fi
}

reapply_blocks() { # after a reboot / restart pf has forgotten the table
  [ -s "$BLOCKS" ] || { : > "$TOKEN_FILE"; return 0; }
  : > "$TOKEN_FILE"
  pf_load_anchor
  pf_enable
  while read -r ip until; do
    [ -n "$ip" ] && pfctl -q -a "$ANCHOR" -t "$TABLE" -T add "$ip" 2>/dev/null
  done < "$BLOCKS"
  log "re-applied $(grep -c . "$BLOCKS") block(s) after start"
  expire_blocks
}

process_spool() {
  [ -d "$SPOOL" ] && [ ! -L "$SPOOL" ] || return 0
  # The spool must belong to the user and must not be writable by anyone else.
  [ "$(stat -f %u "$SPOOL")" = "$USER_UID" ] || return 0
  [ $(( 0$(stat -f %Lp "$SPOOL") & 022 )) -eq 0 ] || return 0
  local f op ip hours force id extra
  for f in "$SPOOL"/*.req; do
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    [ "$(stat -f %u "$f")" = "$USER_UID" ] || { rm -f "$f"; continue; }
    op=""; ip=""; hours=""; force=""; id=""; extra=""
    read -r op ip hours force id extra < "$f"
    rm -f "$f"
    ip=$(echo "$ip" | tr 'A-F' 'a-f' | sed 's/%.*//')
    if ! [[ "$id" =~ ^[a-z0-9]{6,40}$ ]]; then log "bad request id, ignored"; continue; fi
    if ! valid_ip "$ip"; then log "bad ip in request $id, ignored"; echo "error bad ip" > "$OUT/results/$id"; continue; fi
    [[ "$hours" =~ ^[0-9]{1,3}$ ]] && [ "$hours" -ge 1 ] && [ "$hours" -le 168 ] || hours=24
    [ "$force" = 1 ] || force=0
    case "$op" in
      block) do_block "$ip" "$hours" "$force" "$id" ;;
      unblock) do_unblock "$ip" "$id" ;;
      *) log "unknown op in request $id"; echo "error bad op" > "$OUT/results/$id" ;;
    esac
  done
  # results older than a day
  find "$OUT/results" -type f -mtime +1 -delete 2>/dev/null
}

on_exit() { stop_tcpdump; log "secmon-root stopping (blocks stay until expiry; re-applied on next start)"; exit 0; }
trap on_exit TERM INT

log "secmon-root starting (user home $USER_HOME)"
reapply_blocks
start_tcpdump
i=0
while true; do
  process_spool
  if [ $((i % 12)) -eq 0 ]; then   # every ~60 s
    date +%s > "$OUT/heartbeat"
    expire_blocks
    rotate_if_big
    if [ "$(lan_if)" != "$CUR_IF" ] || { [ -n "$TCPDUMP_PID" ] && ! kill -0 "$TCPDUMP_PID" 2>/dev/null; } || [ -z "$TCPDUMP_PID" ]; then
      stop_tcpdump; start_tcpdump
    fi
  fi
  i=$((i + 1))
  sleep 5 &
  wait $!
done
