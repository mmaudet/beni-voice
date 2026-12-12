#!/usr/bin/env bash
# Starts, stops and reports the oh-my-beni daemon in mock mode, for beni-voice's robot output.
# In mock mode the daemon drives a robot it simulates itself: no real robot is contacted.
#
# Usage: scripts/robot-daemon.sh start|stop|status
#   start   starts the mock daemon, unless it runs already, and waits for its mock robot
#   stop    stops the mock daemon this script started
#   status  exits 0 when the mock daemon runs, 3 when it does not
#
# The daemon listens on robot.daemonUrl, which must be on 127.0.0.1, and fetches the audio of
# what Beni says from beni-voice's TTS endpoint on robot.ttsPort. BENI_DAEMON_URL and
# BENI_TTS_PORT override them, as they do for beni-voice.
#
# BENI_DAEMON_BIN      the daemon binary (default: ../oh-my-beni/target/release/beni-daemon)
# BENI_DAEMON_RUN_DIR  its working directory, where it keeps its settings, its log, its socket
#                      and this script's pid file (default: .robot-daemon)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONFIG="$ROOT/beni-voice.config.json"
DAEMON_BIN="${BENI_DAEMON_BIN:-$ROOT/../oh-my-beni/target/release/beni-daemon}"
RUN_DIR="${BENI_DAEMON_RUN_DIR:-$ROOT/.robot-daemon}"
PID_FILE="$RUN_DIR/daemon.pid"
# The TTS URL the running daemon was given: it reads it only when it starts.
TTS_URL_FILE="$RUN_DIR/daemon.tts-url"
LOG_FILE="$RUN_DIR/daemon.log"
READY_TIMEOUT_SECONDS=30
STOP_TIMEOUT_SECONDS=10

log() { printf '%s %s\n' "$(date +%H:%M:%S)" "$*"; }
die() {
  log "$*" >&2
  exit 1
}

require() {
  for tool in "$@"; do
    command -v "$tool" >/dev/null || die "missing prerequisite: $tool"
  done
}

read_settings() {
  local daemon_url tts_port
  daemon_url="${BENI_DAEMON_URL:-$(jq -r '.robot.daemonUrl // empty' "$CONFIG")}"
  tts_port="${BENI_TTS_PORT:-$(jq -r '.robot.ttsPort // empty' "$CONFIG")}"
  if [[ ! "$daemon_url" =~ ^http://127\.0\.0\.1:([0-9]+)/?$ ]]; then
    die "the mock daemon runs on this Mac: robot.daemonUrl must be http://127.0.0.1:<port>, not ${daemon_url:-empty}"
  fi
  DAEMON_PORT="${BASH_REMATCH[1]}"
  if [[ ! "$tts_port" =~ ^[0-9]+$ ]] || [ "$tts_port" -lt 1 ] || [ "$tts_port" -gt 65535 ]; then
    die "robot.ttsPort must be a port from 1 to 65535, not ${tts_port:-empty}"
  fi
  BASE="http://127.0.0.1:$DAEMON_PORT"
  TTS_URL="http://127.0.0.1:$tts_port/v1/audio/speech"
}

# Usage: is_alive <pid>. A process that exited but was not reaped yet does not count.
is_alive() {
  local stat
  stat="$(ps -p "$1" -o stat= 2>/dev/null || true)"
  [ -n "$stat" ] && [[ "$stat" != Z* ]]
}

# Prints the pid of the mock daemon this script started. This script never signals another
# process: a pid file whose process is no longer that daemon is stale.
find_daemon_pid() {
  local pid
  [ -f "$PID_FILE" ] || return 1
  pid="$(cat "$PID_FILE")"
  [[ "$pid" =~ ^[0-9]+$ ]] && is_alive "$pid" || return 1
  case "$(ps -p "$pid" -o command= 2>/dev/null || true)" in
    *beni-daemon\ daemon\ --mock*) printf '%s\n' "$pid" ;;
    *) return 1 ;;
  esac
}

is_connected() {
  curl -fsS --max-time 2 "$BASE/api/health" 2>/dev/null | jq -e '.connected == true' >/dev/null 2>&1
}

# Whether anything accepts connections on the daemon's port: curl exits with 7 when nothing does.
is_port_taken() {
  local code=0
  curl -s -o /dev/null --max-time 2 "$BASE/" || code=$?
  [ "$code" -ne 7 ]
}

# Usage: die_with_log <message>
die_with_log() {
  log "$1; the end of its log, $LOG_FILE, follows" >&2
  tail -n 5 "$LOG_FILE" >&2 || true
  exit 1
}

start() {
  local pid
  if pid="$(find_daemon_pid)"; then
    if [ "$(cat "$TTS_URL_FILE" 2>/dev/null || true)" != "$TTS_URL" ]; then
      die "the mock daemon (pid $pid) fetches audio from $(cat "$TTS_URL_FILE" 2>/dev/null || echo 'an unknown URL'), not $TTS_URL: stop it, then start it again"
    fi
    log "the mock daemon already runs on $BASE (pid $pid)"
    return 0
  fi
  if is_port_taken; then
    die "something that this script did not start already listens on $BASE: stop it, or choose another robot.daemonUrl"
  fi
  [ -x "$DAEMON_BIN" ] || die "no daemon binary at $DAEMON_BIN. Build it in oh-my-beni with: cargo build --release -p beni-daemon"
  mkdir -p "$RUN_DIR"
  rm -f "$PID_FILE" "$TTS_URL_FILE"
  # A clean environment, so that no key of this shell reaches the daemon: it would send
  # OPENAI_API_KEY to the TTS endpoint.
  (
    cd "$RUN_DIR"
    exec env -i HOME="$HOME" USER="${USER:-$(id -un)}" PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" \
      BENI_TTS_PROVIDER=http BENI_TTS_URL="$TTS_URL" \
      "$DAEMON_BIN" daemon --mock --host 127.0.0.1 --port "$DAEMON_PORT" --uds "$RUN_DIR/beni.sock"
  ) </dev/null >"$LOG_FILE" 2>&1 &
  pid=$!
  printf '%s\n' "$pid" >"$PID_FILE"
  printf '%s\n' "$TTS_URL" >"$TTS_URL_FILE"
  local deadline=$((SECONDS + READY_TIMEOUT_SECONDS))
  until is_connected; do
    if ! is_alive "$pid"; then
      rm -f "$PID_FILE" "$TTS_URL_FILE"
      die_with_log "the mock daemon exited"
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      stop >/dev/null
      die_with_log "the mock daemon did not connect to its mock robot within ${READY_TIMEOUT_SECONDS}s"
    fi
    sleep 0.2
  done
  log "the mock daemon is ready on $BASE (pid $pid); it fetches Beni's audio from $TTS_URL"
}

stop() {
  local pid
  if ! pid="$(find_daemon_pid)"; then
    rm -f "$PID_FILE" "$TTS_URL_FILE"
    log "the mock daemon is not running"
    return 0
  fi
  kill "$pid"
  local deadline=$((SECONDS + STOP_TIMEOUT_SECONDS))
  while is_alive "$pid"; do
    [ "$SECONDS" -lt "$deadline" ] || die "the mock daemon (pid $pid) did not stop within ${STOP_TIMEOUT_SECONDS}s"
    sleep 0.2
  done
  rm -f "$PID_FILE" "$TTS_URL_FILE"
  log "the mock daemon is stopped"
}

status() {
  local pid
  if ! pid="$(find_daemon_pid)"; then
    log "the mock daemon is not running"
    return 3
  fi
  if is_connected; then
    log "the mock daemon runs on $BASE (pid $pid), connected to its mock robot; it fetches Beni's audio from $(cat "$TTS_URL_FILE")"
  else
    log "the mock daemon runs on $BASE (pid $pid), but is not connected to its mock robot; its log is $LOG_FILE"
  fi
}

main() {
  require jq curl ps
  read_settings
  case "${1:-}" in
    start) start ;;
    stop) stop ;;
    status) status ;;
    *) die "usage: $0 start|stop|status" ;;
  esac
}

main "$@"
