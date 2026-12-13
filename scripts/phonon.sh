#!/usr/bin/env bash
# Prepares, starts and stops Phonon's server, Gradium's text-to-speech that runs on this Mac, in
# Docker, with its French model. The model is licensed under CC BY-NC 4.0: for the demo only.
#
# Usage: scripts/phonon.sh setup|start|stop
#   setup  downloads the model, with the Hugging Face token from the Keychain, and the server's
#          image; run again, it downloads nothing it already has
#   start  starts the server, unless it runs already, and waits until it answers
#   stop   stops the server this script started
#
# The server listens on voices.phonon.url, which must be http://127.0.0.1:<port>/v1.
# BENI_PHONON_URL overrides it, as it does for beni-voice.
#
# BENI_PHONON_HOME       where the model, the extra voices and the cache of the catalog of voices
#                        go (default: ~/.cache/beni-voice/phonon)
# BENI_PHONON_CONTAINER  the server's container (default: beni-phonon)
# BENI_PHONON_VOICE_DIR  the folder of extra voices, such as Beni's own, each served under its file
#                        name (default: the voices folder of BENI_PHONON_HOME); empty for none
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONFIG="$ROOT/beni-voice.config.json"
PHONON_HOME="${BENI_PHONON_HOME:-$HOME/.cache/beni-voice/phonon}"
MODEL_DIR="$PHONON_HOME/model"
CACHE_DIR="$PHONON_HOME/cache"
VOICE_DIR="${BENI_PHONON_VOICE_DIR-$PHONON_HOME/voices}"
CONTAINER="${BENI_PHONON_CONTAINER:-beni-phonon}"
# Marks the containers this script starts: it never stops another.
LABEL="beni-voice.phonon"
IMAGE="ghcr.io/gradium-ai/ptts-openai-server:0.8.5"
MODEL="gradium/phonon-40m-fr"
MODEL_REVISION="313e09abe39ebe470160d58b6e9adfd59a0f3e6a"
CATALOG="hf://gradium/phonon-voices@a0637bef1714e5a42545a52932fedd71ed9ed522"
TOKEN_SERVICE="beni-voice"
TOKEN_ACCOUNT="huggingface.co"
# The first start downloads the catalog's French voices, in about 30 s; later ones take about 1 s.
READY_TIMEOUT_SECONDS=120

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

require_docker() {
  docker info >/dev/null 2>&1 || die "Docker does not run: start Docker Desktop, then run this again"
}

read_settings() {
  local url
  url="${BENI_PHONON_URL:-$(jq -r '.voices.phonon.url // empty' "$CONFIG")}"
  [ -n "$url" ] || die "voices.phonon.url is missing from $CONFIG"
  if [[ ! "$url" =~ ^http://127\.0\.0\.1:([0-9]+)/v1/?$ ]]; then
    die "Phonon's server runs on this Mac: voices.phonon.url must be http://127.0.0.1:<port>/v1, not $url"
  fi
  PORT="${BASH_REMATCH[1]}"
  URL="http://127.0.0.1:$PORT/v1"
}

describe_token_help() {
  printf '%s\n' \
    "Open https://huggingface.co/$MODEL logged in to your Hugging Face account, and accept the" \
    "model's conditions. Then create a read token at https://huggingface.co/settings/tokens, and add" \
    "it to the Keychain with this command, which prompts for it:" \
    "security add-generic-password -U -s $TOKEN_SERVICE -a $TOKEN_ACCOUNT -w"
}

setup() {
  require docker uv security
  require_docker
  local token output
  if ! token="$(security find-generic-password -s "$TOKEN_SERVICE" -a "$TOKEN_ACCOUNT" -w 2>/dev/null)" ||
    [ -z "$token" ]; then
    log "the Hugging Face token is not in the Keychain" >&2
    describe_token_help >&2
    exit 1
  fi
  # No token holds a control character: one pasted on two lines would break the request's header.
  if [[ "$token" == *[[:cntrl:]]* ]]; then
    log "the Hugging Face token in the Keychain holds a line break or another control character" >&2
    describe_token_help >&2
    exit 1
  fi
  mkdir -p "$MODEL_DIR" "$CACHE_DIR" "$PHONON_HOME/voices"
  output="$(mktemp)"
  # The path is expanded now: output is local, and gone by the time the script exits.
  # shellcheck disable=SC2064
  trap "rm -f '$output'" EXIT
  # The environment is synced first, so that the token reaches the download only.
  uv sync --quiet --locked --project "$ROOT/transcription"
  log "downloading $MODEL at revision ${MODEL_REVISION:0:7} into $MODEL_DIR"
  # The token goes to the download through its environment only.
  if ! HF_TOKEN="$token" uv run --quiet --no-sync --project "$ROOT/transcription" \
    hf download "$MODEL" --revision "$MODEL_REVISION" --local-dir "$MODEL_DIR" --quiet \
    >"$output" 2>&1; then
    if grep -qiE 'access denied|requires approval|gated repo|unauthorized|invalid credentials' \
      "$output" || grep -qwE '401|403' "$output"; then
      log "Hugging Face refused the download of $MODEL; the end of its output follows" >&2
      print_download_output "$output"
      describe_token_help >&2
      exit 1
    fi
    log "the download of $MODEL failed; the end of its output follows" >&2
    print_download_output "$output"
    exit 1
  fi
  log "pulling $IMAGE"
  docker pull --quiet "$IMAGE" >/dev/null
  log "Phonon is ready; start it with: scripts/phonon.sh start"
}

# Usage: print_download_output <file>. Hides anything shaped like a Hugging Face token.
print_download_output() {
  tail -n 5 "$1" | sed -E 's/hf_[A-Za-z0-9]+/hf_…/g' >&2
}

# Prints the state of the container this script started, such as running or exited.
find_container_state() {
  docker ps -a --filter "name=^${CONTAINER}\$" --filter "label=$LABEL" --format '{{.State}}' |
    grep . || return 1
}

is_answering() {
  curl -fsS --max-time 2 "$URL/models" 2>/dev/null | jq -e '.data[0].languages | index("fr")' \
    >/dev/null 2>&1
}

# Whether anything accepts connections on the server's port: curl exits with 7 when nothing does.
is_port_taken() {
  local code=0
  curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$PORT/" || code=$?
  [ "$code" -ne 7 ]
}

# Usage: die_with_log <message>. Removes the container, which this script started.
die_with_log() {
  log "$1; the end of its log follows" >&2
  docker logs --tail 10 "$CONTAINER" 2>&1 | sed -E 's/\x1b\[[0-9;]*m//g' >&2 || true
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  exit 1
}

wait_until_answering() {
  local deadline=$((SECONDS + READY_TIMEOUT_SECONDS))
  until is_answering; do
    if [ "$(find_container_state || true)" != running ]; then
      die_with_log "Phonon's server stopped"
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      die_with_log "Phonon's server did not answer within ${READY_TIMEOUT_SECONDS}s"
    fi
    sleep 0.2
  done
}

start() {
  require docker curl jq
  require_docker
  local state address voices=()
  if state="$(find_container_state)"; then
    if [ "$state" = running ]; then
      address="$(docker port "$CONTAINER" 8880/tcp 2>/dev/null | head -n 1 || true)"
      [ "$address" = "127.0.0.1:$PORT" ] ||
        die "Phonon's container $CONTAINER listens on ${address:-no port}, not on 127.0.0.1:$PORT: stop it, then start it again"
      wait_until_answering
      log "Phonon already runs on $URL"
      return 0
    fi
    docker rm -f "$CONTAINER" >/dev/null
  fi
  [ -f "$MODEL_DIR/config.json" ] && [ -f "$MODEL_DIR/model.q8.gguf" ] ||
    die "Phonon's model is not in $MODEL_DIR: run scripts/phonon.sh setup first"
  if is_port_taken; then
    die "something that this script did not start already listens on 127.0.0.1:$PORT: stop it, or choose another voices.phonon.url"
  fi
  mkdir -p "$CACHE_DIR"
  if [ -n "$VOICE_DIR" ]; then
    mkdir -p "$VOICE_DIR"
    voices=(-v "$VOICE_DIR:/voices:ro" -e PTTS_VOICE_DIR=/voices)
  fi
  if [ -d "$CACHE_DIR/hub/models--gradium--phonon-voices" ]; then
    log "starting Phonon on $URL"
  else
    log "starting Phonon on $URL; this first start downloads the catalog of voices, in about 30 s"
  fi
  # An interrupted start leaves no container behind.
  trap 'docker rm -f "$CONTAINER" >/dev/null 2>&1; exit 130' INT TERM
  # The odd expansion of voices keeps an empty array from failing with set -u in bash 3.2.
  docker run -d --name "$CONTAINER" --label "$LABEL" -p "127.0.0.1:$PORT:8880" \
    -v "$MODEL_DIR:/models:ro" -v "$CACHE_DIR:/cache" -e HF_HOME=/cache ${voices[@]+"${voices[@]}"} \
    -e PTTS_MODEL=/models -e PTTS_LANG=fr -e PTTS_QUANT=q8 -e PTTS_VOICE_CATALOG="$CATALOG" \
    "$IMAGE" >/dev/null
  wait_until_answering
  trap - INT TERM
  log "Phonon runs on $URL"
}

stop() {
  require docker
  require_docker
  if ! find_container_state >/dev/null; then
    log "Phonon is not running"
    return 0
  fi
  docker rm -f "$CONTAINER" >/dev/null
  log "Phonon is stopped"
}

main() {
  require jq
  read_settings
  case "${1:-}" in
    setup) setup ;;
    start) start ;;
    stop) stop ;;
    *) die "usage: $0 setup|start|stop" ;;
  esac
}

main "$@"
