#!/bin/sh
# No-Docker installer for Always-On Agent (self-hosted standalone mode).
#
# Remote install:
#   curl -fsSL https://firmngin.dev/aoa/install.sh | sh
#   (raw fallback: https://raw.githubusercontent.com/firmngin/always-on-agent/main/scripts/install.sh)
#
# Local checkout install:
#   ./scripts/install.sh --from .
#
# Options (or equivalent env vars):
#   --from <dir>          Copy source from a local checkout instead of cloning
#   --install-dir <dir>   App directory       (default: ~/.local/share/always-on-agent)
#   --data-dir <dir>      SQLite & state dir  (default: ~/.always-on-agent/data)
#   --bin-dir <dir>       CLI launcher dir    (default: ~/.local/bin)
#   --port <port>         HTTP port           (default: 8787)
#   --ref <git-ref>       Branch/tag/commit   (default: main)
#   --repo <url>          Git repo URL        (default: https://github.com/firmngin/always-on-agent.git)
#   --no-deps             Skip npm install (useful for offline dry runs)
set -eu

REPO_URL="${ALWAYS_ON_REPO:-https://github.com/firmngin/always-on-agent.git}"
GIT_REF="${ALWAYS_ON_REF:-main}"
INSTALL_DIR="${ALWAYS_ON_INSTALL_DIR:-$HOME/.local/share/always-on-agent}"
DATA_DIR="${ALWAYS_ON_DATA_DIR:-$HOME/.always-on-agent/data}"
BIN_DIR="${ALWAYS_ON_BIN_DIR:-$HOME/.local/bin}"
PORT="${ALWAYS_ON_PORT:-8787}"
UI_ARCHIVE_URL="${ALWAYS_ON_UI_ARCHIVE_URL:-https://firmngin.dev/aoa/ui.tar.gz}"
FROM_DIR=""
INSTALL_DEPS=1

while [ $# -gt 0 ]; do
  case "$1" in
    --from)        FROM_DIR="$2"; shift 2 ;;
    --install-dir) INSTALL_DIR="$2"; shift 2 ;;
    --data-dir)    DATA_DIR="$2"; shift 2 ;;
    --bin-dir)     BIN_DIR="$2"; shift 2 ;;
    --port)        PORT="$2"; shift 2 ;;
    --ref)         GIT_REF="$2"; shift 2 ;;
    --repo)        REPO_URL="$2"; shift 2 ;;
    --no-deps)     INSTALL_DEPS=0; shift ;;
    -h|--help)
      sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      printf 'error: unknown option: %s\n' "$1" >&2
      exit 1
      ;;
  esac
done

case "$PORT" in
  ''|*[!0-9]*)
    printf 'error: --port must be a number between 1 and 65535\n' >&2
    exit 1
    ;;
esac
if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  printf 'error: --port must be between 1 and 65535\n' >&2
  exit 1
fi

# Animated line for a slow step, on a terminal only. The next step, warning or
# error clears it.
SPINNER_PID=""
spin() {
  if [ ! -t 1 ] || [ "${TERM:-dumb}" = dumb ]; then return 0; fi
  spin_stop
  (
    while kill -0 "$$" 2>/dev/null; do
      for frame in ⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏; do
        printf '\r\033[K%s %s' "$frame" "$1"
        sleep 0.1
      done
    done
  ) &
  SPINNER_PID=$!
}
spin_stop() {
  if [ -z "$SPINNER_PID" ]; then return 0; fi
  kill "$SPINNER_PID" 2>/dev/null || true
  wait "$SPINNER_PID" 2>/dev/null || true
  SPINNER_PID=""
  printf '\r\033[K'
}
die() { spin_stop; printf 'error: %s\n' "$*" >&2; exit 1; }
step() { spin_stop; printf '✓ %s\n' "$*"; }
warn() { spin_stop; printf '! %s\n' "$*"; }
sh_quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

command -v node >/dev/null 2>&1 || die "Node.js >= 22.13 is required. Install it via nvm, fnm, brew, or https://nodejs.org/"

# shellcheck disable=SC2016
node -e '
  const [maj, min] = process.versions.node.split(".").map(Number)
  if (maj < 22 || (maj === 22 && min < 13)) {
    console.error(`error: Node.js ${process.versions.node} is too old; need >= 22.13`)
    process.exit(1)
  }
'

APP_HOME="$(dirname "$DATA_DIR")"
ENV_FILE="$APP_HOME/.env"
WORKSPACE_DIR="$DATA_DIR/workspace"
CONFIG_FILE="$DATA_DIR/channel-agents.json"
LAUNCHER="$BIN_DIR/fngin"

FIRST_INSTALL=0
if [ ! -f "$ENV_FILE" ] || [ ! -x "$LAUNCHER" ]; then
  FIRST_INSTALL=1
fi
OLD_COMMIT=""
if [ -f "$INSTALL_DIR/installed-commit" ]; then
  OLD_COMMIT="$(tr -d ' \n' < "$INSTALL_DIR/installed-commit" 2>/dev/null || true)"
fi

mkdir -p "$INSTALL_DIR" "$DATA_DIR" "$WORKSPACE_DIR" "$BIN_DIR"
chmod 700 "$APP_HOME" "$DATA_DIR" 2>/dev/null || true

STAGE_DIR="$(mktemp -d)"
LAUNCHER_TMP=""
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'spin_stop; rm -rf "$STAGE_DIR"; [ -z "$LAUNCHER_TMP" ] || rm -f "$LAUNCHER_TMP"' EXIT

COMMIT=""
if [ -n "$FROM_DIR" ]; then
  [ -f "$FROM_DIR/packages/agent-selfhost/src/main.ts" ] || die "--from does not look like an always-on-agent checkout: $FROM_DIR"
  if command -v git >/dev/null 2>&1; then
    COMMIT="$(git -C "$FROM_DIR" rev-parse --short=7 HEAD 2>/dev/null || true)"
  fi
  mkdir -p "$STAGE_DIR/packages" "$STAGE_DIR/scripts"
  cp "$FROM_DIR/package.json" "$STAGE_DIR/"
  [ -f "$FROM_DIR/package-lock.json" ] && cp "$FROM_DIR/package-lock.json" "$STAGE_DIR/"
  [ -f "$FROM_DIR/scripts/install.sh" ] && cp "$FROM_DIR/scripts/install.sh" "$STAGE_DIR/scripts/install.sh"
  [ -f "$FROM_DIR/scripts/fetch-pyodide.mjs" ] && cp "$FROM_DIR/scripts/fetch-pyodide.mjs" "$STAGE_DIR/scripts/fetch-pyodide.mjs"
  [ -f "$FROM_DIR/scripts/login.mjs" ] && cp "$FROM_DIR/scripts/login.mjs" "$STAGE_DIR/scripts/login.mjs"
  [ -f "$FROM_DIR/scripts/fngin.mjs" ] && cp "$FROM_DIR/scripts/fngin.mjs" "$STAGE_DIR/scripts/fngin.mjs"
  [ -d "$FROM_DIR/scripts/cli" ] && cp -R "$FROM_DIR/scripts/cli" "$STAGE_DIR/scripts/cli"
  cp -R "$FROM_DIR/packages/agent-selfhost" "$STAGE_DIR/packages/agent-selfhost"
  cp -R "$FROM_DIR/packages/worker-cf" "$STAGE_DIR/packages/worker-cf"
  rm -rf "$STAGE_DIR/node_modules" "$STAGE_DIR/packages/agent-selfhost/node_modules" "$STAGE_DIR/packages/worker-cf/node_modules"
  step "source (local checkout)"
else
  command -v git >/dev/null 2>&1 || die "git is required to fetch $REPO_URL"
  spin "Downloading source ($GIT_REF)"
  git clone --depth 1 --branch "$GIT_REF" "$REPO_URL" "$STAGE_DIR/repo" >/dev/null 2>&1 \
    || die "failed to clone $REPO_URL at ref $GIT_REF"
  COMMIT="$(git -C "$STAGE_DIR/repo" rev-parse --short=7 HEAD 2>/dev/null || true)"
  mkdir -p "$STAGE_DIR/packages" "$STAGE_DIR/scripts"
  cp "$STAGE_DIR/repo/package.json" "$STAGE_DIR/"
  [ -f "$STAGE_DIR/repo/package-lock.json" ] && cp "$STAGE_DIR/repo/package-lock.json" "$STAGE_DIR/"
  [ -f "$STAGE_DIR/repo/scripts/install.sh" ] && cp "$STAGE_DIR/repo/scripts/install.sh" "$STAGE_DIR/scripts/install.sh"
  [ -f "$STAGE_DIR/repo/scripts/fetch-pyodide.mjs" ] && cp "$STAGE_DIR/repo/scripts/fetch-pyodide.mjs" "$STAGE_DIR/scripts/fetch-pyodide.mjs"
  [ -f "$STAGE_DIR/repo/scripts/login.mjs" ] && cp "$STAGE_DIR/repo/scripts/login.mjs" "$STAGE_DIR/scripts/login.mjs"
  [ -f "$STAGE_DIR/repo/scripts/fngin.mjs" ] && cp "$STAGE_DIR/repo/scripts/fngin.mjs" "$STAGE_DIR/scripts/fngin.mjs"
  [ -d "$STAGE_DIR/repo/scripts/cli" ] && cp -R "$STAGE_DIR/repo/scripts/cli" "$STAGE_DIR/scripts/cli"
  cp -R "$STAGE_DIR/repo/packages/agent-selfhost" "$STAGE_DIR/packages/agent-selfhost"
  cp -R "$STAGE_DIR/repo/packages/worker-cf" "$STAGE_DIR/packages/worker-cf"
  rm -rf "$STAGE_DIR/repo"
  step "source ($GIT_REF)"
fi

VERSION="$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version || "")' "$STAGE_DIR/package.json")"

# Preserve any existing node_modules if --no-deps wasn't intended on clean install,
# otherwise replace the app code cleanly without touching DATA_DIR or .env.
rm -rf "$INSTALL_DIR/packages" "$INSTALL_DIR/scripts" "$INSTALL_DIR/package.json" "$INSTALL_DIR/package-lock.json"
mv "$STAGE_DIR/package.json" "$INSTALL_DIR/"
[ -f "$STAGE_DIR/package-lock.json" ] && mv "$STAGE_DIR/package-lock.json" "$INSTALL_DIR/"
mv "$STAGE_DIR/scripts" "$INSTALL_DIR/"
mv "$STAGE_DIR/packages" "$INSTALL_DIR/"

if [ -n "$COMMIT" ]; then
  printf '%s\n' "$COMMIT" > "$INSTALL_DIR/installed-commit"
else
  rm -f "$INSTALL_DIR/installed-commit"
fi

UI_DIR="$INSTALL_DIR/packages/agent-selfhost/src/ui"
UI_STAGE="$INSTALL_DIR/packages/agent-selfhost/src/.ui-stage.$$"
UI_ARCHIVE="$STAGE_DIR/agent-ui.tar.gz"
spin "Downloading chat UI"
if command -v curl >/dev/null 2>&1 && curl -fsSL "$UI_ARCHIVE_URL" -o "$UI_ARCHIVE" 2>/dev/null; then
  mkdir -p "$UI_STAGE"
  if tar -xzf "$UI_ARCHIVE" -C "$UI_STAGE" >/dev/null 2>&1 && [ -f "$UI_STAGE/index.html" ]; then
    rm -rf "$UI_DIR"
    mv "$UI_STAGE" "$UI_DIR"
    step "chat UI"
  else
    rm -rf "$UI_STAGE"
    warn "chat UI archive is invalid; the server will run without the chat UI"
  fi
else
  warn "could not fetch chat UI from $UI_ARCHIVE_URL; the server will run without it"
fi

if [ -f "$INSTALL_DIR/scripts/fetch-pyodide.mjs" ]; then
  spin "Fetching Python runtime"
  if node "$INSTALL_DIR/scripts/fetch-pyodide.mjs" --out "$INSTALL_DIR/packages/agent-selfhost/pyodide" >/dev/null 2>&1; then
    step "python runtime"
  else
    spin_stop
    warn "could not fetch the Pyodide runtime; run_python will be unavailable until scripts/fetch-pyodide.mjs succeeds"
  fi
fi

if [ "$INSTALL_DEPS" -eq 1 ]; then
  command -v npm >/dev/null 2>&1 || die "npm is required to install runtime dependencies"
  NPM_LOG="$STAGE_DIR/npm.log"
  spin "Installing dependencies"
  if (cd "$INSTALL_DIR" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund) >"$NPM_LOG" 2>&1; then
    step "dependencies"
  elif (cd "$INSTALL_DIR" && npm install --omit=dev --ignore-scripts --no-audit --no-fund) >>"$NPM_LOG" 2>&1; then
    step "dependencies"
  else
    spin_stop
    printf 'npm output:\n' >&2
    cat "$NPM_LOG" >&2
    die "failed to install dependencies"
  fi
fi

if [ ! -f "$ENV_FILE" ]; then
  LOCAL_API_TOKEN="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))')"
  LOCAL_APPROVAL_TOKEN="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))')"
  QUOTED_DATA_DIR="$(sh_quote "$DATA_DIR")"
  QUOTED_WORKSPACE_DIR="$(sh_quote "$WORKSPACE_DIR")"
  umask 077
  cat > "$ENV_FILE" <<EOF
# Always-On Agent standalone configuration (no Docker)
SELFHOST_MODE=standalone
PORT=$PORT
# This machine only. Use 0.0.0.0 to let other devices on your network connect.
BIND_HOST=127.0.0.1
DATA_DIR=$QUOTED_DATA_DIR
AGENT_FILES_ENABLED=true
AGENT_FILES_DIR=$QUOTED_WORKSPACE_DIR

# Model provider (BYOK — stays on this machine)
MODEL_PROVIDER=openrouter
PROVIDER_MODEL_API_KEY=

# Local API credentials (generated automatically; keep private)
LOCAL_API_TOKEN=$LOCAL_API_TOKEN
LOCAL_APPROVAL_TOKEN=$LOCAL_APPROVAL_TOKEN

# Optional Firmngin integrations (leave empty for pure local mode)
# FIRMNGIN_INTEGRATION_ORIGIN=https://api.firmngin.dev
# FIRMNGIN_WORKSPACE_API_TOKEN=
# FIRMNGIN_BUSINESS_TOKEN=
EOF
  chmod 600 "$ENV_FILE"
  step "config ($ENV_FILE)"
else
  step "kept existing $ENV_FILE"
fi

if [ ! -f "$CONFIG_FILE" ]; then
  umask 077
  cat > "$CONFIG_FILE" <<EOF
{
  "agent": {
    "id": "local",
    "name": "Assistant",
    "model": "openai/gpt-4o-mini",
    "provider": "openrouter",
    "task_prompt": "You are a helpful always-on assistant. You can read and write files inside your workspace directory.",
    "timezone": "UTC",
    "files_enabled": true,
    "history_limit": 20
  }
}
EOF
  chmod 600 "$CONFIG_FILE"
  step "agent config ($CONFIG_FILE)"
else
  step "kept existing $CONFIG_FILE"
fi

# Launcher shim: sets paths, sources .env, runs the Node CLI. Exit 42 from the
# CLI means "run the agent in the foreground": the shim execs node so the
# supervisor signals the agent directly, with no wrapper process.
QUOTED_INSTALL_DIR="$(sh_quote "$INSTALL_DIR")"
QUOTED_APP_HOME="$(sh_quote "$APP_HOME")"
QUOTED_ENV_FILE="$(sh_quote "$ENV_FILE")"
QUOTED_DATA_DIR="$(sh_quote "$DATA_DIR")"
QUOTED_BIN_DIR="$(sh_quote "$BIN_DIR")"
QUOTED_WORKSPACE_DIR="$(sh_quote "$WORKSPACE_DIR")"
QUOTED_REPO_URL="$(sh_quote "$REPO_URL")"
QUOTED_GIT_REF="$(sh_quote "$GIT_REF")"

LAUNCHER_TMP="$LAUNCHER.tmp.$$"
cat > "$LAUNCHER_TMP" <<EOF
#!/bin/sh
set -eu

INSTALL_DIR=$QUOTED_INSTALL_DIR
APP_HOME=$QUOTED_APP_HOME
ENV_FILE=$QUOTED_ENV_FILE
DATA_DIR=$QUOTED_DATA_DIR
BIN_DIR=$QUOTED_BIN_DIR
WORKSPACE_DIR=$QUOTED_WORKSPACE_DIR
REPO_URL=$QUOTED_REPO_URL
GIT_REF=$QUOTED_GIT_REF
INSTALL_URL="\${ALWAYS_ON_INSTALL_URL:-}"

export INSTALL_DIR APP_HOME ENV_FILE DATA_DIR BIN_DIR WORKSPACE_DIR REPO_URL GIT_REF INSTALL_URL

load_env() {
  if [ -f "\$ENV_FILE" ]; then
    set -a
    # shellcheck disable=SC1090
    . "\$ENV_FILE"
    set +a
  fi
}

load_env

cli_exit=0
node "\$INSTALL_DIR/scripts/fngin.mjs" "\$@" || cli_exit=\$?
if [ "\$cli_exit" -eq 42 ]; then
  exec node --experimental-transform-types --disable-warning=ExperimentalWarning --import "\$INSTALL_DIR/packages/agent-selfhost/src/register-node-loader.mjs" "\$INSTALL_DIR/packages/agent-selfhost/src/main.ts"
fi
exit "\$cli_exit"
EOF
chmod +x "$LAUNCHER_TMP"
mv -f "$LAUNCHER_TMP" "$LAUNCHER"
LAUNCHER_TMP=""
step "launcher ($LAUNCHER)"

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) warn "add $BIN_DIR to your PATH" ;;
esac

if [ "$FIRST_INSTALL" -eq 1 ]; then
  printf '\n'
  printf 'Next steps:\n'
  printf '  fngin login            sign in and save your provider API key\n'
  printf '  fngin service install  keep the agent running in the background\n'
  printf '  fngin open             open the console (http://localhost:%s/local/chats)\n' "$PORT"
elif [ -z "${FNGIN_UPDATE:-}" ]; then
  LABEL="$VERSION"
  if [ -n "$COMMIT" ]; then LABEL="$LABEL ($COMMIT)"; fi
  if [ -n "$OLD_COMMIT" ] && [ "$OLD_COMMIT" != "$COMMIT" ]; then
    printf 'updated fngin to %s\n' "$LABEL"
  elif [ -n "$OLD_COMMIT" ]; then
    printf 'fngin %s is up to date\n' "$LABEL"
  else
    printf 'updated fngin to %s\n' "$LABEL"
  fi
fi
