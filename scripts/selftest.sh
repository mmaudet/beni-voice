#!/usr/bin/env bash
# Integration self-test of beni-voice against real local services, the language model's and
# Gradium's APIs, and the MCP servers of Twake Calendar, Mail and Chat. It needs no robot, but it
# needs both keys in the Keychain, and mcp-twake-ai logged in to Twake and connected to Twake Chat.
#
# Checks so far, on the transcription service:
#   - it starts, listens on 127.0.0.1 only and transcribes two French questions, one as short
#     as "Qui es-tu ?", and an English one, spoken by macOS `say`;
#   - once warm, it transcribes the French question well under a second;
#   - its warm route opens a warm period, which a transcription ends;
#   - after 15 s of idle, the French question asked during a warm period takes at most 0.2 s
#     more than the same question asked again at once;
#   - it then holds at most 3.5 GiB of memory;
#   - it rejects unusable requests with a clear error;
#   - its log carries no transcript text.
# The service runs with its defaults, so it runs an idle inference about every 30 s outside a warm
# period. These checks leave it no 30 s without a request, so none of them meets one, but the
# end-to-end tests may. A line near the end of the output says how many idle inferences the service
# ran and how long the longest lasted. It is a line to read and not a check.
# Checks on scripts/robot-cockpit.sh, which runs nebi-cockpit, here with its simulator:
#   - it starts nebi-cockpit, which listens on 127.0.0.1 only;
#   - no key of the shell reaches nebi-cockpit;
#   - it stops nebi-cockpit.
# Checks on scripts/phonon.sh, which runs Phonon's server in Docker, once its setup is done:
#   - it starts the server, which listens on 127.0.0.1 only;
#   - no key of the shell reaches the server;
#   - it stops the server.
# Then the assistant's end-to-end tests (npm run e2e) run against this service, the robot ones
# against nebi-cockpit's simulator: the phases on the LEDs, a French question said back over the
# robot's intercom, the phrase said while Beni reads the agenda, the stops with Enter and with
# "Hé Beni", and the follow-ups. The answer ones call the language
# model's real API: Beni's persona, a follow-up in one session, and the startup checks of the key
# and the model. The wake word ones replay "Hé Beni", a question and silence through the trained
# model, Silero VAD and the transcription service, and Beni answers without a key press; they are
# skipped, with a notice, when the model is not trained.
# The Gradium ones call Gradium's real API: a French and an English sentence heard
# back, and the command with Gradium first, without its key, and with Gradium refusing. The Phonon
# ones run against a server that the end-to-end setup starts with scripts/phonon.sh. The Twake
# ones only read Twake Calendar, Mail and Chat, through their live MCP servers: each allowed tool
# listed as read-only, the newest unread mail and the unread chat rooms left unread once read
# directly, today's agenda, "Et demain ?" as a follow-up, the important unread mail, which stays
# unread, the chat mentions and the unread chat messages, which leave the rooms unread (the test
# of the mentions is skipped, with a notice, when there is none in the last three days), and
# requests to add an event, to reply to, send or forward a mail, and to write or send a message in
# the chat, which Beni declines.
# While the end-to-end tests run, it probes the services that they call every 5 s, without a key,
# and samples the Mac's 1-minute load (src/selftest/probe-command.ts). At the end it prints the
# rounds, each outage with its service, start and end, and the load's peak and mean, next to the
# verdict. The probes explain a failure, they do not excuse it: its exit status follows the checks
# alone.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${BENI_SELFTEST_TRANSCRIPTION_PORT:-18765}"
URL="http://127.0.0.1:${PORT}"
COCKPIT_PORT="${BENI_SELFTEST_COCKPIT_PORT:-18770}"
PHONON_PORT="${BENI_SELFTEST_PHONON_PORT:-18880}"
PHONON_CONTAINER="beni-phonon-selftest"
WORK="$(mktemp -d)"
# A stand-in key, given to the cockpit script and to Phonon's, that must reach neither server.
KEY_CANARY="beni-voice-selftest-canary-$$"
SERVICE_PID=""
# The process that probes the services of the end-to-end tests, and whether it was started at all.
PROBES_PID=""
PROBES_STARTED=0
FAILURES=0

# Spoken questions, with the words their transcript must contain and the service log must not.
FRENCH_QUESTION="Qu'est-ce que j'ai à l'agenda aujourd'hui ?"
FRENCH_KEY_WORDS=(agenda aujourd)
SHORT_FRENCH_QUESTION="Qui es-tu ?"
SHORT_FRENCH_KEY_WORDS=("qui es-tu")
ENGLISH_QUESTION="What is on my calendar today?"
ENGLISH_KEY_WORDS=(calendar today)
WARM_BUDGET_SECONDS=0.5
# After this long without requests, the first inference is slow again (about 0.8 s on an M4 Pro).
IDLE_SECONDS=15
# How long the presenter speaks, while the warm period runs, before the question is sent.
SPEAKING_SECONDS=3
# How much longer than the same question asked again at once the question after idle may take. In 12
# self-tests from 2026-12-17 to 2026-12-19, it took from 0.108 s less to 0.242 s more than the same
# question asked again at once; only the 0.242 s went past this margin, at a load average of 94. The
# first request after idle takes 0.4 to 1.1 s without a warm period, against 0.1 to 0.2 s when
# requests follow each other (on an M4 Pro). The keep-warm end-to-end test measures the same two
# times through beni-voice, and judges them on the median of three turns (#142).
AFTER_IDLE_MARGIN_SECONDS=0.2
# The most memory that the service may hold between requests, in GiB, as vmmap counts it: the
# model's weights, 1.2 GiB, MLX's cache, at most 2 GiB, and Python's own. The limit holds for these
# checks' questions of a few seconds, after which the service held 2.4 GiB in each self-test of
# 2026-12-18, and it still held after questions of growing length up to one of 27 s: 3.4 GiB.
# With MLX's default cache, the service held 2.9 to 5.2 GiB after four questions of 2 to 9 s, in
# five runs: two stayed under the limit, so this check does not always find a lost cap.
FOOTPRINT_LIMIT_GIB=3.5
# Less memory than this, in GiB, is less than the model's weights: vmmap read another process.
FOOTPRINT_FLOOR_GIB=1

log() { printf '%s %s\n' "$(date +%H:%M:%S)" "$*"; }
pass() { log "PASS $*"; }
fail() {
  log "FAIL $*"
  FAILURES=$((FAILURES + 1))
}

cleanup() {
  stop_probes
  if [ -n "$SERVICE_PID" ]; then
    kill "$SERVICE_PID" 2>/dev/null || true
    wait "$SERVICE_PID" 2>/dev/null || true
  fi
  if [ -d "$WORK/robot-cockpit" ]; then
    robot_cockpit stop >/dev/null 2>&1 || true
  fi
  if [ -f "$WORK/phonon-script.log" ]; then
    phonon stop >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

require() {
  for tool in "$@"; do
    command -v "$tool" >/dev/null || {
      log "missing prerequisite: $tool"
      exit 1
    }
  done
  # The cockpit checks and the robot tests start nebi-cockpit from the robot/ uv project.
  uv sync --locked --project "$ROOT/robot" --quiet || {
    log "missing prerequisite: nebi-cockpit, from the robot/ uv project; install it with: uv sync --locked --project robot"
    exit 1
  }
}

make_question_audio() {
  say -v Thomas --data-format=LEI16@16000 -o "$WORK/french.wav" "$FRENCH_QUESTION"
  say -v Thomas --data-format=LEI16@16000 -o "$WORK/short-french.wav" "$SHORT_FRENCH_QUESTION"
  say -v Samantha --data-format=LEI16@16000 -o "$WORK/english.wav" "$ENGLISH_QUESTION"
}

start_transcription_service() {
  uv run --locked --project "$ROOT/transcription" beni-transcription serve --port "$PORT" \
    >"$WORK/transcription.log" 2>&1 &
  SERVICE_PID=$!
  local deadline=$((SECONDS + 120))
  until curl -fsS "$URL/health" >/dev/null 2>&1; do
    if ! kill -0 "$SERVICE_PID" 2>/dev/null || [ "$SECONDS" -ge "$deadline" ]; then
      fail "the transcription service did not become ready; its log follows"
      cat "$WORK/transcription.log"
      return 1
    fi
    sleep 0.5
  done
  pass "the transcription service is ready on $URL"
}

# Posts to the transcription endpoint with the given curl arguments.
# Prints "<HTTP status> <seconds>" and leaves the body in $WORK/response.json.
post_transcription() {
  curl -sS -o "$WORK/response.json" -w '%{http_code} %{time_total}\n' \
    "$@" "$URL/v1/audio/transcriptions" || true
}

# Posts the French question, like post_transcription.
post_french_question() {
  post_transcription -F "file=@$WORK/french.wav" -F language=fr
}

# Usage: is_under <number> <bound>
# Succeeds when the number is less than the bound, such as seconds under a budget.
is_under() {
  awk -v n="$1" -v bound="$2" 'BEGIN { exit !(n < bound) }'
}

# Usage: is_within_margin <seconds> <reference in seconds> <margin in seconds>
# Succeeds when the seconds are at most the reference plus the margin.
is_within_margin() {
  awk -v s="$1" -v reference="$2" -v margin="$3" 'BEGIN { exit !(s <= reference + margin) }'
}

# Prints the physical footprint of the process that serves the transcriptions, in GiB with two
# decimals, or nothing when vmmap gives none in K, M or G. uv runs the service in a child process
# of its own.
service_footprint_gib() {
  local pid footprint
  pid="$(pgrep -P "$SERVICE_PID" | head -n 1 || true)"
  footprint="$(vmmap -summary "${pid:-$SERVICE_PID}" 2>/dev/null |
    sed -n 's/^Physical footprint: *//p' | head -n 1 || true)"
  # vmmap counts in binary units, such as 2.4G, with a point before the decimals. In a locale
  # with a decimal comma, such as fr_FR, awk would read 1.4G as 1, and write a comma before them.
  LC_ALL=C awk -v f="$footprint" 'BEGIN {
    n = f + 0; unit = substr(f, length(f))
    if (unit == "G") { gib = n } else if (unit == "M") { gib = n / 1024 }
    else if (unit == "K") { gib = n / 1048576 } else { exit }
    printf "%.2f\n", gib
  }'
}

# Usage: list_listening_addresses <lsof selection, all of which must match>
# Prints each TCP address that the selected sockets listen on, once.
list_listening_addresses() {
  lsof -nP -a "$@" -sTCP:LISTEN -Fn 2>/dev/null | sed -n 's/^n//p' | sort -u
}

check_listens_on_loopback_only() {
  local addresses
  addresses="$(list_listening_addresses -iTCP:"$PORT")"
  if [ "$addresses" = "127.0.0.1:$PORT" ]; then
    pass "the service listens on 127.0.0.1 only"
  else
    fail "the service listens on: ${addresses:-nothing}"
  fi
}

# Usage: check_transcript <description> <audio file> <language> <key words...>
# The first request after idle seconds is slower (0.4 to 1.1 s on an M4 Pro), so this check
# reports its time without a budget; check_warm_latency holds the budget.
check_transcript() {
  local description="$1" audio="$2" language="$3" status seconds text word
  shift 3
  read -r status seconds < <(post_transcription -F "file=@$audio" -F "language=$language")
  text="$(jq -r '.text // empty' "$WORK/response.json" 2>/dev/null | tr '[:upper:]' '[:lower:]' || true)"
  for word in "$@"; do
    if [ "$status" != 200 ] || [[ "$text" != *"$word"* ]]; then
      fail "$description: HTTP ${status:-none}, transcript: ${text:-none}"
      return
    fi
  done
  pass "$description is transcribed with its key words (${seconds}s)"
}

check_warm_latency() {
  local status seconds
  read -r status seconds < <(post_french_question)
  if [ "$status" = 200 ] && is_under "$seconds" "$WARM_BUDGET_SECONDS"; then
    pass "once warm, the French question is transcribed in ${seconds}s (budget ${WARM_BUDGET_SECONDS}s)"
  else
    fail "warm transcription: HTTP ${status:-none} in ${seconds:-?}s (budget ${WARM_BUDGET_SECONDS}s)"
  fi
}

check_warm_route() {
  local answer
  answer="$(curl -sS -X POST "$URL/warm" || true)"
  if [ "$(jq -r '.status // empty' <<<"$answer" 2>/dev/null || true)" = warm ]; then
    pass "the warm route opens a warm period of $(jq -r .seconds <<<"$answer") s"
  else
    fail "the warm route answered: ${answer:-nothing}"
  fi
  post_french_question >/dev/null
  if grep -q 'warm period ended by a transcription request' "$WORK/transcription.log"; then
    pass "a transcription ends the warm period"
  else
    fail "the service log shows no warm period ended by a transcription"
  fi
}

# Times the French question after IDLE_SECONDS of idle: first without a warm period, for
# reference only, then with one opened SPEAKING_SECONDS before, as beni-voice opens it when
# recording starts, against the same question asked again at once.
check_latency_after_idle() {
  local status seconds again_status again_seconds
  sleep "$IDLE_SECONDS"
  read -r status seconds < <(post_french_question)
  log "after ${IDLE_SECONDS}s of idle, without a warm period, the French question takes ${seconds}s"
  sleep "$IDLE_SECONDS"
  curl -sS -o /dev/null -X POST "$URL/warm" || true
  sleep "$SPEAKING_SECONDS"
  read -r status seconds < <(post_french_question)
  read -r again_status again_seconds < <(post_french_question)
  if [ "$status" = 200 ] && [ "$again_status" = 200 ] &&
    is_within_margin "$seconds" "$again_seconds" "$AFTER_IDLE_MARGIN_SECONDS"; then
    pass "after ${IDLE_SECONDS}s of idle, with a warm period, the French question takes ${seconds}s, and ${again_seconds}s asked again at once (margin ${AFTER_IDLE_MARGIN_SECONDS}s)"
  else
    fail "after ${IDLE_SECONDS}s of idle, with a warm period: HTTP ${status:-none} in ${seconds:-?}s, and HTTP ${again_status:-none} in ${again_seconds:-?}s asked again at once (margin ${AFTER_IDLE_MARGIN_SECONDS}s)"
  fi
}

# Reads how much memory the service holds once it has transcribed the questions of the checks
# above, French ones after warm periods among them.
check_footprint() {
  local footprint
  footprint="$(service_footprint_gib)"
  if [ -z "$footprint" ]; then
    fail "the service's memory footprint could not be read with vmmap"
  elif is_under "$footprint" "$FOOTPRINT_FLOOR_GIB"; then
    fail "vmmap read ${footprint} GiB, less than the model's weights: not the service's process"
  elif is_under "$FOOTPRINT_LIMIT_GIB" "$footprint"; then
    fail "the service holds ${footprint} GiB between requests, over the ${FOOTPRINT_LIMIT_GIB} GiB limit"
  else
    pass "the service holds ${footprint} GiB between requests (limit ${FOOTPRINT_LIMIT_GIB} GiB)"
  fi
}

# Usage: expect_rejection <description> <curl arguments...>
expect_rejection() {
  local description="$1" status message
  shift
  read -r status _ < <(post_transcription "$@")
  message="$(jq -r '.error.message // empty' "$WORK/response.json" 2>/dev/null || true)"
  if [ "$status" = 400 ] && [ -n "$message" ]; then
    pass "$description is rejected: $message"
  else
    fail "$description: expected HTTP 400 with an error message, got HTTP ${status:-none}"
  fi
}

check_unusable_requests_are_rejected() {
  : >"$WORK/empty.wav"
  printf 'this is not audio\n' >"$WORK/not-audio.wav"
  expect_rejection "an empty file" -F "file=@$WORK/empty.wav"
  expect_rejection "a file that is not audio" -F "file=@$WORK/not-audio.wav"
  expect_rejection "a form without a file" -F language=fr
  expect_rejection "a body that is not a form" \
    -H "Content-Type: audio/wav" --data-binary "@$WORK/french.wav"
  expect_rejection "a language the model does not know" \
    -F "file=@$WORK/french.wav" -F language=ja
  expect_rejection "a response format other than json" \
    -F "file=@$WORK/french.wav" -F response_format=srt
}

# Runs scripts/robot-cockpit.sh with the self-test's port and folder, the simulator, and the
# stand-in key.
robot_cockpit() {
  BENI_COCKPIT_RUN_DIR="$WORK/robot-cockpit" BENI_COCKPIT_URL="http://127.0.0.1:$COCKPIT_PORT" \
    BENI_COCKPIT_SIM=on OPENAI_API_KEY="$KEY_CANARY" "$ROOT/scripts/robot-cockpit.sh" "$@"
}

check_robot_cockpit_script() {
  local pid addresses environment
  if ! robot_cockpit start >"$WORK/robot-cockpit-script.log" 2>&1; then
    fail "nebi-cockpit did not start; the script said:"
    cat "$WORK/robot-cockpit-script.log"
    return
  fi
  pid="$(cat "$WORK/robot-cockpit/cockpit.pid")"
  pass "the script starts nebi-cockpit's simulator on 127.0.0.1:$COCKPIT_PORT"
  addresses="$(list_listening_addresses -p "$pid" -iTCP)"
  if [ -n "$addresses" ] && ! grep -qv '^127\.0\.0\.1:' <<<"$addresses"; then
    pass "nebi-cockpit listens on 127.0.0.1 only, on $(wc -l <<<"$addresses" | tr -d ' ') ports"
  else
    fail "nebi-cockpit listens on: ${addresses:-nothing}"
  fi
  # ps shows the environment of nebi-cockpit, as it is not a system binary: HOME proves it.
  environment="$(ps eww -p "$pid" -o command= 2>/dev/null || true)"
  if [[ "$environment" != *HOME=* ]]; then
    fail "the environment of nebi-cockpit cannot be read"
  elif [[ "$environment" == *"$KEY_CANARY"* ]]; then
    fail "a key of the shell reached nebi-cockpit"
  else
    pass "no key of the shell reaches nebi-cockpit"
  fi
  robot_cockpit stop >/dev/null 2>&1 || true
  if kill -0 "$pid" 2>/dev/null; then
    fail "the script did not stop nebi-cockpit (pid $pid)"
  else
    pass "the script stops nebi-cockpit"
  fi
}

# Runs scripts/phonon.sh with the self-test's port and container, without the presenter's voices,
# and with the stand-in key as a Hugging Face token in its environment.
phonon() {
  BENI_PHONON_URL="http://127.0.0.1:$PHONON_PORT/v1" BENI_PHONON_CONTAINER="$PHONON_CONTAINER" \
    BENI_PHONON_VOICE_DIR="" HF_TOKEN="$KEY_CANARY" "$ROOT/scripts/phonon.sh" "$@"
}

check_phonon_script() {
  local addresses environment remaining
  if ! phonon start >"$WORK/phonon-script.log" 2>&1; then
    fail "Phonon's server did not start; the script said:"
    cat "$WORK/phonon-script.log"
    return
  fi
  pass "the script starts Phonon's server on 127.0.0.1:$PHONON_PORT"
  addresses="$(list_listening_addresses -iTCP:"$PHONON_PORT")"
  if [ "$addresses" = "127.0.0.1:$PHONON_PORT" ]; then
    pass "Phonon's server listens on 127.0.0.1 only"
  else
    fail "Phonon's server listens on: ${addresses:-nothing}"
  fi
  environment="$(docker inspect --format '{{json .Config.Env}}' "$PHONON_CONTAINER" 2>/dev/null || true)"
  if [[ "$environment" != *PTTS_LANG=fr* ]]; then
    fail "the environment of Phonon's server cannot be read"
  elif [[ "$environment" == *"$KEY_CANARY"* || "$environment" == *HF_TOKEN* ]]; then
    fail "a key of the shell reached Phonon's server"
  else
    pass "no key of the shell reaches Phonon's server"
  fi
  phonon stop >/dev/null 2>&1 || true
  # Read into a variable: under pipefail, grep -q could end a pipe from docker before docker ends.
  remaining="$(docker ps -a --filter "name=^${PHONON_CONTAINER}\$" --format '{{.Names}}' || true)"
  if [ -n "$remaining" ]; then
    fail "the script did not stop Phonon's server"
  else
    pass "the script stops Phonon's server"
  fi
}

# Starts probing the services that the end-to-end tests call, and the Mac's load, every 5 s, into a
# log that report_probes prints. The probes explain a failure and never cause one: nothing here
# may fail the self-test, whose result follows its checks alone. They are started with node and not
# with npm, so that this script is their parent, and they stop by themselves if it is killed.
start_probes() {
  node "$ROOT/src/selftest/probe-command.ts" run "$WORK/probes.jsonl" \
    >/dev/null 2>"$WORK/probes.err" &
  PROBES_PID=$!
  PROBES_STARTED=1
}

# Stops the probes, if they run. Safe to call more than once, and from cleanup.
stop_probes() {
  if [ -n "$PROBES_PID" ]; then
    kill "$PROBES_PID" 2>/dev/null || true
    { wait "$PROBES_PID" || true; } 2>/dev/null
    PROBES_PID=""
  fi
}

# Prints the rounds, the outages and the load that the probes saw, once the checks are over.
report_probes() {
  [ "$PROBES_STARTED" = 1 ] || return 0
  node "$ROOT/src/selftest/probe-command.ts" report "$WORK/probes.jsonl" ||
    log "the probes' report failed"
  if [ -s "$WORK/probes.err" ]; then
    log "the probes said on stderr:"
    cat "$WORK/probes.err"
  fi
}

check_assistant_end_to_end() {
  start_probes
  if (cd "$ROOT" && BENI_TRANSCRIPTION_URL="$URL" npm run --silent e2e); then
    pass "the assistant's end-to-end tests pass"
  else
    fail "the assistant's end-to-end tests failed"
  fi
  stop_probes
}

check_log_has_no_transcript() {
  local word
  for word in "${FRENCH_KEY_WORDS[@]}" "${SHORT_FRENCH_KEY_WORDS[@]}" "${ENGLISH_KEY_WORDS[@]}"; do
    if grep -qi -e "$word" "$WORK/transcription.log"; then
      fail "the service log contains transcript text"
      return
    fi
  done
  pass "the service log carries no transcript text"
}

# Says how many idle inferences the service ran and how long the longest lasted, as its log tells
# (`idle inference lasted_ms=194 ...`, or `idle inference failed lasted_ms=...`). The service runs
# one about every 30 s outside a warm period, and a request that comes while one runs waits for it.
# Neither the self-test nor beni-voice keeps what each request waited, but for the keep-warm
# end-to-end test's turns, so the count and the longest are what the output says of it. This is a
# line to read and not a check: it never fails the self-test. It runs before cleanup removes the log.
report_idle_inferences() {
  local summary
  summary="$(awk '
    /idle inference (failed )?lasted_ms=/ {
      count++
      if ($0 ~ /idle inference failed/) { failed++ }
      match($0, /lasted_ms=[0-9]+/)
      lasted = substr($0, RSTART + 10, RLENGTH - 10) + 0
      if (lasted > longest) { longest = lasted }
    }
    END {
      if (count == 0) { print "the service log shows no idle inference"; exit }
      printf "the service log shows %d idle %s, %d failed, the longest lasted %d ms\n",
        count, (count == 1 ? "inference" : "inferences"), failed, longest
    }
  ' "$WORK/transcription.log" 2>/dev/null || true)"
  log "${summary:-the service log could not be read for idle inferences}"
}

main() {
  require uv curl jq say ffmpeg ffplay lsof npm mcp-twake-ai docker
  make_question_audio
  start_transcription_service || exit 1
  check_listens_on_loopback_only
  check_transcript "a French question" "$WORK/french.wav" fr "${FRENCH_KEY_WORDS[@]}"
  check_transcript "a short French question" "$WORK/short-french.wav" fr \
    "${SHORT_FRENCH_KEY_WORDS[@]}"
  check_transcript "an English question" "$WORK/english.wav" en "${ENGLISH_KEY_WORDS[@]}"
  check_warm_latency
  check_warm_route
  check_latency_after_idle
  check_footprint
  check_unusable_requests_are_rejected
  check_robot_cockpit_script
  check_phonon_script
  check_assistant_end_to_end
  check_log_has_no_transcript
  report_idle_inferences
  report_probes
  if [ "$FAILURES" -gt 0 ]; then
    log "$FAILURES check(s) failed"
    exit 1
  fi
  log "all checks passed"
}

main "$@"
