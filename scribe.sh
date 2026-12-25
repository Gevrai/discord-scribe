#!/bin/sh
# Runs the bot and the transcriber in the background.
#   scribe.sh [--config DIR] setup|start|stop|restart|status|test
#   scribe.sh [--config DIR] transcribe FOLDER [--language fr|en|auto]
# The config folder can also be named with SCRIBE_CONFIG_DIR, the data folder with SCRIBE_DATA_DIR.
dir=$(cd "$(dirname "$0")" && pwd) || exit 1
while [ $# -gt 0 ]; do
  case $1 in
    --config) SCRIBE_CONFIG_DIR=$(cd "$2" && pwd) || exit 1; export SCRIBE_CONFIG_DIR; shift 2 ;;
    *) break ;;
  esac
done
cd "$dir" || exit 1
data=${SCRIBE_DATA_DIR:-$HOME/.local/share/discord-scribe}
python=$data/venv/bin/python
NPM=11.21.3
export PYTHONDONTWRITEBYTECODE=1

die() { echo "$*" >&2; exit 1; }

# Node packages: an npm of a fixed version is kept in the data folder, and nothing runs install scripts.
setup_node() {
  command -v node > /dev/null || die "Node.js 22.12 or newer is needed."
  node -e 'const [a, b] = process.versions.node.split("."); process.exit(a > 22 || (a == 22 && b >= 12) ? 0 : 1)' || die "Node.js 22.12 or newer is needed (this is $(node -v))."
  npm=$data/npm
  if [ ! -f "$npm/package/bin/npm-cli.js" ]; then
    mkdir -p "$npm" || exit 1
    curl -fsSL -o "$npm/npm.tgz" https://registry.npmjs.org/npm/-/npm-$NPM.tgz || exit 1
    echo "e427fe8c4f9772d6e11ffce338ea970be8adcbb79e73f4e4938425dfcb5feb0fb586da76c183c7984e1cd51d44b370d8db6ec0735e3e48bae5609c2406271b4e  $npm/npm.tgz" | sha512sum -c --quiet - || exit 1
    tar xzf "$npm/npm.tgz" -C "$npm" && rm "$npm/npm.tgz"
  fi
  node "$npm/package/bin/npm-cli.js" ci --ignore-scripts --no-audit --no-fund --no-update-notifier \
    --cache="$npm/cache" --userconfig="$npm/userrc" --globalconfig="$npm/globalrc" || exit 1
}
# Python packages, in a venv of their own: exact versions, checked by hash, wheels only.
setup_python() {
  command -v python3 > /dev/null || die "Python 3.12 or newer is needed."
  python3 -c 'import sys; sys.exit(sys.version_info < (3, 12))' || die "Python 3.12 or newer is needed (this is $(python3 -V))."
  [ -x "$python" ] || python3 -m venv "$data/venv" || die "Could not make a venv (on Debian/Ubuntu: install python3-venv)."
  "$python" -m pip install --quiet --disable-pip-version-check --no-cache-dir --only-binary=:all: --require-hashes -r requirements.txt || exit 1
}
setup() {
  umask 077
  mkdir -p "$data" || exit 1
  setup_node && setup_python && "$python" stt/models.py
}

# A process of ours: its pid file, and the program it must be running.
running() { [ -f "$data/$1.pid" ] && tr '\0' '\n' 2>/dev/null < "/proc/$(cat "$data/$1.pid")/cmdline" | grep -qxF "$2"; }
bot=$dir/src/bot.js
worker=$dir/stt/worker.py
program() { case $1 in bot) echo "$bot" ;; worker) echo "$worker" ;; esac; }

stop_one() {
  if running "$1" "$(program "$1")"; then
    kill "$(cat "$data/$1.pid")"
    # The bot closes its files first; the transcriber is between two utterances within seconds.
    for _ in 1 2 3 4 5 6 7 8 9 10; do running "$1" "$(program "$1")" || break; sleep 1; done
    if running "$1" "$(program "$1")"; then echo "$1 is still running (pid $(cat "$data/$1.pid"))" >&2; return 1; fi
    echo "Stopped the $1"
  fi
  rm -f "$data/$1.pid"
}
# start_one NAME LOG COMMAND...
start_one() {
  name=$1 log=$2
  shift 2
  if running "$name" "$(program "$name")"; then echo "The $name is already running"; return; fi
  touch "$log" && chmod 600 "$log"
  # Its own session, so that closing this shell does not take it along.
  setsid nohup "$@" >> "$log" 2>&1 < /dev/null &
  echo $! > "$data/$name.pid"
}
start() {
  umask 077
  [ -d node_modules ] && [ -x "$python" ] || setup || exit 1
  log=$data/bot.log
  touch "$log"
  before=$(wc -l < "$log")
  start_one bot "$log" node "$bot"
  start_one worker "$data/worker.log" "$python" "$worker"
  new() { tail -n "+$((before + 1))" "$log"; }
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    sleep 1
    running bot "$bot" || break
    new | grep -qE 'Ready\.$|oauth2/authorize' && break
  done
  new
  running bot "$bot" || exit 1
  running worker "$worker" || { tail -n 3 "$data/worker.log" >&2; echo "The transcriber did not start; recording works without it." >&2; }
}
status() {
  for name in bot worker; do
    if running $name "$(program $name)"; then echo "$name: running (pid $(cat "$data/$name.pid"))"; else echo "$name: not running"; fi
    [ -f "$data/$name.log" ] && tail -n 4 "$data/$name.log"
  done
}

case "${1:-start}" in
  setup) setup ;;
  start) start ;;
  stop) stop_one bot; a=$?; stop_one worker && [ $a = 0 ] ;;
  restart) stop_one bot && stop_one worker && start ;;
  status) status ;;
  test) [ -d node_modules ] || setup_node; node --test test/*.test.js && python3 -B -m unittest discover -s test ;;
  transcribe)
    [ -n "$2" ] || die "usage: scribe.sh transcribe FOLDER [--language fr|en|auto]"
    folder=$(cd "$2" && pwd) || exit 1
    shift 2
    exec "$python" "$worker" --redo "$folder" "$@" ;;
  *) die "usage: scribe.sh [--config DIR] setup|start|stop|restart|status|test|transcribe FOLDER" ;;
esac
