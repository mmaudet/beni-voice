#!/usr/bin/env bash
# Starts, stops and reports nebi-cockpit, the daemon through which beni-voice drives the robot.
# By default it starts in simulator mode, so no real robot is contacted, which is what the tests
# use. Set BENI_COCKPIT_SIM=off to start it against a real robot, which you then connect from the
# cockpit's own UI (see Robot output in the README).
#
# Usage: scripts/robot-cockpit.sh start|stop|status
#   start   starts nebi-cockpit, unless it runs already, and waits for it to listen
#   stop    stops the nebi-cockpit this script started
#   status  exits 0 when nebi-cockpit runs, 3 when it does not
#
# nebi-cockpit listens on robot.cockpitUrl, which must be on 127.0.0.1. BENI_COCKPIT_URL overrides
# it, as it does for beni-voice.
#
# NEBI_COCKPIT_BIN      the nebi-cockpit command (default: the one of the robot/ uv project, which this
#                       script installs first with uv sync --locked --project robot)
# BENI_COCKPIT_SIM      "on" (default) starts the simulator; "off" starts against a real robot
# BENI_COCKPIT_INTERCOM_ECHO
#                       "on" (default): the simulator's microphone hears what is said through its
#                       intercom, 360 ms later and at 0.6 of its level; "off" starts nebi-cockpit with
#                       --no-intercom-echo, so that it does not. The real robot's microphone gave back
#                       nothing of a short phrase in 11 tries of 12 (mmaudet/nebi#94). "off" holds for a
#                       simulator that is connected from the cockpit's page later too, as with
#                       BENI_COCKPIT_SIM=off. start refuses any other value, even where nebi-cockpit
#                       runs already, which keeps the echo that it started with
# BENI_COCKPIT_RUN_DIR  its working directory, where it keeps its log and this script's pid file
#                       (default: .robot-cockpit)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONFIG="$ROOT/beni-voice.config.json"
ROBOT_PROJECT="$ROOT/robot"
COCKPIT_BIN="${NEBI_COCKPIT_BIN:-$ROBOT_PROJECT/.venv/bin/nebi-cockpit}"
RUN_DIR="${BENI_COCKPIT_RUN_DIR:-$ROOT/.robot-cockpit}"
PID_FILE="$RUN_DIR/cockpit.pid"
LOG_FILE="$RUN_DIR/cockpit.log"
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
  local cockpit_url
  cockpit_url="${BENI_COCKPIT_URL:-$(jq -r '.robot.cockpitUrl // empty' "$CONFIG")}"
  if [[ ! "$cockpit_url" =~ ^http://127\.0\.0\.1:([0-9]+)/?$ ]]; then
    die "nebi-cockpit runs on this Mac: robot.cockpitUrl must be http://127.0.0.1:<port>, not ${cockpit_url:-empty}"
  fi
  COCKPIT_PORT="${BASH_REMATCH[1]}"
  BASE="http://127.0.0.1:$COCKPIT_PORT"
  SIM="${BENI_COCKPIT_SIM:-on}"
  INTERCOM_ECHO="${BENI_COCKPIT_INTERCOM_ECHO:-on}"
}

# Usage: is_alive <pid>. A process that exited but was not reaped yet does not count.
is_alive() {
  local stat
  stat="$(ps -p "$1" -o stat= 2>/dev/null || true)"
  [ -n "$stat" ] && [[ "$stat" != Z* ]]
}

# Prints the pid of the nebi-cockpit this script started. This script never signals another
# process: a pid file whose process is no longer nebi-cockpit is stale.
find_cockpit_pid() {
  local pid
  [ -f "$PID_FILE" ] || return 1
  pid="$(cat "$PID_FILE")"
  [[ "$pid" =~ ^[0-9]+$ ]] && is_alive "$pid" || return 1
  case "$(ps -p "$pid" -o command= 2>/dev/null || true)" in
    *nebi-cockpit\ serve*) printf '%s\n' "$pid" ;;
    *nebi_cockpit*serve*) printf '%s\n' "$pid" ;;
    *) return 1 ;;
  esac
}

# Whether nebi-cockpit answers on its port.
is_up() {
  curl -fsS --max-time 2 -o /dev/null "$BASE/api/status" 2>/dev/null
}

# Whether anything accepts connections on the cockpit's port: curl exits with 7 when nothing does.
is_port_taken() {
  local code=0
  curl -s -o /dev/null --max-time 2 "$BASE/" || code=$?
  [ "$code" -ne 7 ]
}

die_with_log() {
  log "$1; the end of its log, $LOG_FILE, follows" >&2
  tail -n 5 "$LOG_FILE" >&2 || true
  exit 1
}

start() {
  # Strict, unlike BENI_COCKPIT_SIM: a value that this script took for "on" would start a cockpit that
  # echoes, and a test that asked for none would hear its own tone back. It comes before anything
  # that returns, so that a typo never passes silently, whatever runs on the port already.
  case "$INTERCOM_ECHO" in
    on | off) ;;
    *) die "BENI_COCKPIT_INTERCOM_ECHO must be on or off, not $INTERCOM_ECHO" ;;
  esac
  local pid
  if pid="$(find_cockpit_pid)"; then
    log "nebi-cockpit already runs on $BASE (pid $pid)"
    return 0
  fi
  if is_port_taken; then
    die "something that this script did not start already listens on $BASE: stop it, or choose another robot.cockpitUrl"
  fi
  if [ -z "${NEBI_COCKPIT_BIN:-}" ]; then
    require uv
    # Quick when the robot/ project is installed already; it pins nebi's versions.
    uv sync --locked --project "$ROBOT_PROJECT" --quiet ||
      die "the robot/ uv project could not be installed: run uv sync --locked --project robot"
  fi
  command -v "$COCKPIT_BIN" >/dev/null ||
    die "no nebi-cockpit command ($COCKPIT_BIN). Install it with: uv sync --locked --project robot"
  mkdir -p "$RUN_DIR"
  rm -f "$PID_FILE"
  local sim_flag=()
  [ "$SIM" = off ] || sim_flag=(--sim)
  # The echo is nebi-cockpit's option, on its own line, not nebi's setting and not tied to --sim: the
  # simulator that a cockpit started without a robot connects later has none either. A setting of this
  # script's own would not get through the clean environment below, which lets only PYNEBI_* and
  # NEBI_* pass.
  local echo_flag=()
  [ "$INTERCOM_ECHO" = on ] || echo_flag=(--no-intercom-echo)
  # A clean environment, so that no key of this shell reaches nebi-cockpit, which loads
  # extensions: only what it needs to run, and nebi's own settings, PYNEBI_* and NEBI_*.
  local environment=(HOME="$HOME" USER="${USER:-$(id -un)}" PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}")
  [ -z "${LANG:-}" ] || environment+=(LANG="$LANG")
  local setting
  while IFS= read -r setting; do
    environment+=("$setting")
  done < <(env | grep -E '^(PYNEBI|NEBI)_[A-Za-z0-9_]*=' || true)
  # env runs nebi-cockpit in its own place, so $! is nebi-cockpit's pid. The guarded expansions
  # pass nothing for an empty array, which macOS's bash 3.2 would otherwise refuse under set -u,
  # as it does when BENI_COCKPIT_SIM is off, or the echo is on.
  env -i "${environment[@]}" "$COCKPIT_BIN" serve ${sim_flag[@]+"${sim_flag[@]}"} \
    ${echo_flag[@]+"${echo_flag[@]}"} \
    --host 127.0.0.1 --port "$COCKPIT_PORT" </dev/null >"$LOG_FILE" 2>&1 &
  pid=$!
  printf '%s\n' "$pid" >"$PID_FILE"
  local deadline=$((SECONDS + READY_TIMEOUT_SECONDS))
  until is_up; do
    if ! is_alive "$pid"; then
      rm -f "$PID_FILE"
      die_with_log "nebi-cockpit exited"
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      stop >/dev/null
      die_with_log "nebi-cockpit did not start listening within ${READY_TIMEOUT_SECONDS}s"
    fi
    sleep 0.2
  done
  if [ "$SIM" = off ]; then
    log "nebi-cockpit is ready on $BASE (pid $pid); connect your robot from its UI at $BASE"
    [ "$INTERCOM_ECHO" = on ] || log "a simulator that you connect there has no echo of its intercom"
  else
    log "nebi-cockpit is ready on $BASE (pid $pid), in simulator mode"
    [ "$INTERCOM_ECHO" = on ] || log "the simulator has no echo of its intercom"
  fi
}

stop() {
  local pid
  if ! pid="$(find_cockpit_pid)"; then
    rm -f "$PID_FILE"
    log "nebi-cockpit is not running"
    return 0
  fi
  kill "$pid"
  local deadline=$((SECONDS + STOP_TIMEOUT_SECONDS))
  while is_alive "$pid"; do
    [ "$SECONDS" -lt "$deadline" ] || die "nebi-cockpit (pid $pid) did not stop within ${STOP_TIMEOUT_SECONDS}s"
    sleep 0.2
  done
  rm -f "$PID_FILE"
  log "nebi-cockpit is stopped"
}

status() {
  local pid
  if ! pid="$(find_cockpit_pid)"; then
    log "nebi-cockpit is not running"
    return 3
  fi
  log "nebi-cockpit runs on $BASE (pid $pid)"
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
