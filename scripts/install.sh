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

say() { printf 'always-on-agent: %s\n' "$*"; }
die() { printf 'always-on-agent: error: %s\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "Node.js >= 22.13 is required. Install it via nvm, fnm, brew, or https://nodejs.org/"

node -e '
  const [maj, min] = process.versions.node.split(".").map(Number)
  if (maj < 22 || (maj === 22 && min < 13)) {
    console.error(`always-on-agent: error: Node.js ${process.versions.node} is too old; need >= 22.13`)
    process.exit(1)
  }
'

APP_HOME="$(dirname "$DATA_DIR")"
ENV_FILE="$APP_HOME/.env"
WORKSPACE_DIR="$DATA_DIR/workspace"
CONFIG_FILE="$DATA_DIR/channel-agents.json"

mkdir -p "$INSTALL_DIR" "$DATA_DIR" "$WORKSPACE_DIR" "$BIN_DIR"
chmod 700 "$APP_HOME" "$DATA_DIR" 2>/dev/null || true

STAGE_DIR="$(mktemp -d)"
LAUNCHER_TMP=""
trap 'rm -rf "$STAGE_DIR"; [ -z "$LAUNCHER_TMP" ] || rm -f "$LAUNCHER_TMP"' EXIT

if [ -n "$FROM_DIR" ]; then
  [ -f "$FROM_DIR/packages/agent-selfhost/src/main.ts" ] || die "--from does not look like an always-on-agent checkout: $FROM_DIR"
  say "copying source from $FROM_DIR"
  mkdir -p "$STAGE_DIR/packages" "$STAGE_DIR/scripts"
  cp "$FROM_DIR/package.json" "$STAGE_DIR/"
  [ -f "$FROM_DIR/package-lock.json" ] && cp "$FROM_DIR/package-lock.json" "$STAGE_DIR/"
  [ -f "$FROM_DIR/scripts/install.sh" ] && cp "$FROM_DIR/scripts/install.sh" "$STAGE_DIR/scripts/install.sh"
  [ -f "$FROM_DIR/scripts/login.mjs" ] && cp "$FROM_DIR/scripts/login.mjs" "$STAGE_DIR/scripts/login.mjs"
  cp -R "$FROM_DIR/packages/agent-selfhost" "$STAGE_DIR/packages/agent-selfhost"
  cp -R "$FROM_DIR/packages/worker-cf" "$STAGE_DIR/packages/worker-cf"
  rm -rf "$STAGE_DIR/node_modules" "$STAGE_DIR/packages/agent-selfhost/node_modules" "$STAGE_DIR/packages/worker-cf/node_modules"
else
  command -v git >/dev/null 2>&1 || die "git is required to fetch $REPO_URL"
  say "fetching $REPO_URL ($GIT_REF)"
  git clone --depth 1 --branch "$GIT_REF" "$REPO_URL" "$STAGE_DIR/repo" >/dev/null 2>&1 \
    || die "failed to clone $REPO_URL at ref $GIT_REF"
  mkdir -p "$STAGE_DIR/packages" "$STAGE_DIR/scripts"
  cp "$STAGE_DIR/repo/package.json" "$STAGE_DIR/"
  [ -f "$STAGE_DIR/repo/package-lock.json" ] && cp "$STAGE_DIR/repo/package-lock.json" "$STAGE_DIR/"
  [ -f "$STAGE_DIR/repo/scripts/install.sh" ] && cp "$STAGE_DIR/repo/scripts/install.sh" "$STAGE_DIR/scripts/install.sh"
  [ -f "$STAGE_DIR/repo/scripts/login.mjs" ] && cp "$STAGE_DIR/repo/scripts/login.mjs" "$STAGE_DIR/scripts/login.mjs"
  cp -R "$STAGE_DIR/repo/packages/agent-selfhost" "$STAGE_DIR/packages/agent-selfhost"
  cp -R "$STAGE_DIR/repo/packages/worker-cf" "$STAGE_DIR/packages/worker-cf"
  rm -rf "$STAGE_DIR/repo"
fi

# Preserve any existing node_modules if --no-deps wasn't intended on clean install,
# otherwise replace the app code cleanly without touching DATA_DIR or .env.
rm -rf "$INSTALL_DIR/packages" "$INSTALL_DIR/scripts" "$INSTALL_DIR/package.json" "$INSTALL_DIR/package-lock.json"
mv "$STAGE_DIR/package.json" "$INSTALL_DIR/"
[ -f "$STAGE_DIR/package-lock.json" ] && mv "$STAGE_DIR/package-lock.json" "$INSTALL_DIR/"
mv "$STAGE_DIR/scripts" "$INSTALL_DIR/"
mv "$STAGE_DIR/packages" "$INSTALL_DIR/"

UI_DIR="$INSTALL_DIR/packages/agent-selfhost/src/ui"
UI_STAGE="$INSTALL_DIR/packages/agent-selfhost/src/.ui-stage.$$"
UI_ARCHIVE="$STAGE_DIR/agent-ui.tar.gz"
if command -v curl >/dev/null 2>&1 && curl -fsSL "$UI_ARCHIVE_URL" -o "$UI_ARCHIVE" 2>/dev/null; then
  mkdir -p "$UI_STAGE"
  if tar -xzf "$UI_ARCHIVE" -C "$UI_STAGE" >/dev/null 2>&1 && [ -f "$UI_STAGE/index.html" ]; then
    rm -rf "$UI_DIR"
    mv "$UI_STAGE" "$UI_DIR"
    say "installed bundled chat UI"
  else
    rm -rf "$UI_STAGE"
    say "warning: chat UI archive is invalid; the server will run without the chat UI"
  fi
else
  say "warning: could not fetch chat UI from $UI_ARCHIVE_URL; the server will run without the chat UI"
fi

if [ "$INSTALL_DEPS" -eq 1 ]; then
  command -v npm >/dev/null 2>&1 || die "npm is required to install runtime dependencies"
  say "installing production dependencies"
  if ! (cd "$INSTALL_DIR" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund); then
    say "npm ci failed (likely npm 10 vs npm 11 lockfile); retrying with npm install"
    (cd "$INSTALL_DIR" && npm install --omit=dev --ignore-scripts --no-audit --no-fund) \
      || die "failed to install dependencies"
  fi
fi

if [ ! -f "$ENV_FILE" ]; then
  LOCAL_API_TOKEN="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))')"
  LOCAL_APPROVAL_TOKEN="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))')"
  umask 077
  cat > "$ENV_FILE" <<EOF
# Always-On Agent standalone configuration (no Docker)
SELFHOST_MODE=standalone
PORT=$PORT
DATA_DIR=$DATA_DIR
AGENT_FILES_ENABLED=true
AGENT_FILES_DIR=$WORKSPACE_DIR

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
  say "created $ENV_FILE"
else
  say "keeping existing $ENV_FILE"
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
  say "created $CONFIG_FILE"
else
  say "keeping existing $CONFIG_FILE"
fi

LAUNCHER="$BIN_DIR/fngin"
LAUNCHER_TMP="$LAUNCHER.tmp.$$"
cat > "$LAUNCHER_TMP" <<EOF
#!/bin/sh
set -eu

INSTALL_DIR="$INSTALL_DIR"
APP_HOME="$APP_HOME"
ENV_FILE="$ENV_FILE"
DATA_DIR="$DATA_DIR"
BIN_DIR="$BIN_DIR"
WORKSPACE_DIR="$WORKSPACE_DIR"
REPO_URL="$REPO_URL"
GIT_REF="$GIT_REF"
INSTALL_URL="\${ALWAYS_ON_INSTALL_URL:-}"

load_env() {
  if [ -f "\$ENV_FILE" ]; then
    set -a
    # shellcheck disable=SC1090
    . "\$ENV_FILE"
    set +a
  fi
}

update_env() {
  node -e '
    const fs = require("node:fs")
    const path = require("node:path")
    const file = process.argv[1]
    const updates = JSON.parse(process.argv[2])
    const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/) : []
    const remaining = new Map(Object.entries(updates))
    const out = lines.map((line) => {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)
      if (!m || !remaining.has(m[1])) return line
      const value = remaining.get(m[1])
      remaining.delete(m[1])
      return value === null ? m[1] + "=" : m[1] + "=" + value
    })
    while (out.length && out[out.length - 1] === "") out.pop()
    for (const [key, value] of remaining) {
      out.push(value === null ? key + "=" : key + "=" + value)
    }
    const tmp = path.join(path.dirname(file), ".env." + process.pid + ".tmp")
    fs.writeFileSync(tmp, out.join("\n") + "\n", { mode: 0o600 })
    fs.renameSync(tmp, file)
  ' "\$ENV_FILE" "\$1"
}

prompt_line() {
  printf '%s' "\$1" >&2
  IFS= read -r _val || _val=""
  printf '%s' "\$_val"
}

prompt_secret() {
  printf '%s' "\$1" >&2
  if [ -t 0 ]; then
    stty -echo
    IFS= read -r _val || _val=""
    stty echo
    printf '\n' >&2
  else
    IFS= read -r _val || _val=""
  fi
  printf '%s' "\$_val"
}

cmd="\${1:-trigger}"
case "\$cmd" in
  login)
    shift || true
    firmngin_only=0
    provider_arg=""
    api_key_stdin=0
    while [ \$# -gt 0 ]; do
      case "\$1" in
        --firmngin) firmngin_only=1; shift ;;
        --provider) provider_arg="\$2"; shift 2 ;;
        --api-key-stdin) api_key_stdin=1; shift ;;
        *) printf 'fngin: unknown login option: %s\n' "\$1" >&2; exit 1 ;;
      esac
    done
    load_env
    if [ "\$firmngin_only" -eq 0 ] && [ "\$api_key_stdin" -eq 0 ]; then
      node "\$INSTALL_DIR/scripts/login.mjs" "\$ENV_FILE" https://firmngin.dev
      exit 0
    fi
    if [ "\$api_key_stdin" -eq 1 ]; then
      key="\$(cat)"
      [ -n "\$key" ] || { printf 'fngin: empty API key on stdin\n' >&2; exit 1; }
      prov="\${provider_arg:-\${MODEL_PROVIDER:-openrouter}}"
      payload="\$(node -e 'process.stdout.write(JSON.stringify({ MODEL_PROVIDER: process.argv[1], PROVIDER_MODEL_API_KEY: process.argv[2] }))' "\$prov" "\$key")"
      update_env "\$payload"
      printf 'fngin: saved %s credentials to %s\n' "\$prov" "\$ENV_FILE"
      exit 0
    fi
    if [ "\$firmngin_only" -eq 0 ]; then
      cur_prov="\${provider_arg:-\${MODEL_PROVIDER:-openrouter}}"
      in_prov="\$(prompt_line "Model provider [\$cur_prov]: ")"
      prov="\${in_prov:-\$cur_prov}"
      key="\$(prompt_secret "Provider API key (hidden): ")"
      if [ -z "\$key" ]; then
        printf 'fngin: API key unchanged\n'
      else
        payload="\$(node -e 'process.stdout.write(JSON.stringify({ MODEL_PROVIDER: process.argv[1], PROVIDER_MODEL_API_KEY: process.argv[2] }))' "\$prov" "\$key")"
        update_env "\$payload"
        printf 'fngin: saved %s credentials\n' "\$prov"
      fi
      if [ "\$prov" = "openai-compatible" ] || [ "\$prov" = "claude-compatible" ]; then
        cur_base="\${MODEL_BASE_URL:-}"
        in_base="\$(prompt_line "Custom HTTPS base URL [\$cur_base]: ")"
        if [ -n "\$in_base" ]; then
          payload="\$(node -e 'process.stdout.write(JSON.stringify({ MODEL_BASE_URL: process.argv[1] }))' "\$in_base")"
          update_env "\$payload"
        fi
      fi
      connect="\$(prompt_line "Configure optional Firmngin integration? [y/N]: ")"
      case "\$connect" in
        y|Y|yes|YES) firmngin_only=1 ;;
      esac
    fi
    if [ "\$firmngin_only" -eq 1 ]; then
      cur_origin="\${FIRMNGIN_INTEGRATION_ORIGIN:-https://api.firmngin.dev}"
      in_origin="\$(prompt_line "Firmngin API origin [\$cur_origin]: ")"
      origin="\${in_origin:-\$cur_origin}"
      ws_token="\$(prompt_secret "Firmngin workspace API token (hidden, optional): ")"
      biz_token="\$(prompt_secret "Firmngin business:read token (hidden, optional): ")"
      payload="\$(node -e '
        const obj = { FIRMNGIN_INTEGRATION_ORIGIN: process.argv[1] }
        if (process.argv[2]) obj.FIRMNGIN_WORKSPACE_API_TOKEN = process.argv[2]
        if (process.argv[3]) obj.FIRMNGIN_BUSINESS_TOKEN = process.argv[3]
        process.stdout.write(JSON.stringify(obj))
      ' "\$origin" "\$ws_token" "\$biz_token")"
      update_env "\$payload"
      printf 'fngin: saved Firmngin integration settings to %s\n' "\$ENV_FILE"
    fi
    ;;
  logout)
    shift || true
    firmngin_only=0
    while [ \$# -gt 0 ]; do
      case "\$1" in
        --firmngin) firmngin_only=1; shift ;;
        *) printf 'fngin: unknown logout option: %s\n' "\$1" >&2; exit 1 ;;
      esac
    done
    if [ "\$firmngin_only" -eq 1 ]; then
      update_env '{"FIRMNGIN_WORKSPACE_API_TOKEN":null,"FIRMNGIN_BUSINESS_TOKEN":null}'
      printf 'fngin: cleared Firmngin integration tokens (local chats, workspace files, and provider key kept)\n'
    else
      update_env '{"SELFHOST_MODE":"standalone","WORKER_TOKEN":null,"PROVIDER_MODEL_API_KEY":null,"MODEL_API_KEY":null,"FIRMNGIN_WORKSPACE_API_TOKEN":null,"FIRMNGIN_BUSINESS_TOKEN":null}'
      printf 'fngin: logged out locally (cleared provider and Worker credentials; local chats and workspace files kept)\n'
    fi
    ;;
  update)
    shift || true
    from_dir=""
    ref="\$GIT_REF"
    repo="\$REPO_URL"
    no_deps=""
    while [ \$# -gt 0 ]; do
      case "\$1" in
        --from) from_dir="\$2"; shift 2 ;;
        --ref) ref="\$2"; shift 2 ;;
        --repo) repo="\$2"; shift 2 ;;
        --no-deps) no_deps="--no-deps"; shift ;;
        *) printf 'fngin: unknown update option: %s\n' "\$1" >&2; exit 1 ;;
      esac
    done
    if [ -n "\$from_dir" ]; then
      installer="\$from_dir/scripts/install.sh"
      [ -f "\$installer" ] || { printf 'fngin: missing installer at %s\n' "\$installer" >&2; exit 1; }
      sh "\$installer" --from "\$from_dir" --install-dir "\$INSTALL_DIR" --data-dir "\$DATA_DIR" --bin-dir "\$BIN_DIR" --repo "\$repo" --ref "\$ref" \$no_deps
    else
      tmp_script="\$(mktemp)"
      trap 'rm -f "\$tmp_script"' EXIT
      raw_url="https://raw.githubusercontent.com/firmngin/always-on-agent/\$ref/scripts/install.sh"
      domain_url="https://firmngin.dev/aoa/install.sh"
      if [ -n "\$INSTALL_URL" ] && command -v curl >/dev/null 2>&1 && curl -fsSL "\$INSTALL_URL" -o "\$tmp_script" 2>/dev/null && head -n 1 "\$tmp_script" | grep -q '^#!/bin/sh'; then
        :
      elif command -v curl >/dev/null 2>&1 && curl -fsSL "\$raw_url" -o "\$tmp_script" 2>/dev/null && head -n 1 "\$tmp_script" | grep -q '^#!/bin/sh'; then
        :
      elif [ "\$INSTALL_URL" != "\$domain_url" ] && command -v curl >/dev/null 2>&1 && curl -fsSL "\$domain_url" -o "\$tmp_script" 2>/dev/null && head -n 1 "\$tmp_script" | grep -q '^#!/bin/sh'; then
        :
      elif [ -f "\$INSTALL_DIR/scripts/install.sh" ]; then
        cp "\$INSTALL_DIR/scripts/install.sh" "\$tmp_script"
      else
        printf 'fngin: could not fetch installer from %s or %s\n' "\$INSTALL_URL" "\$raw_url" >&2
        exit 1
      fi
      sh "\$tmp_script" --install-dir "\$INSTALL_DIR" --data-dir "\$DATA_DIR" --bin-dir "\$BIN_DIR" --repo "\$repo" --ref "\$ref" \$no_deps
    fi
    load_env
    port="\${PORT:-8787}"
    if command -v curl >/dev/null 2>&1 && curl -fsS --max-time 2 "http://127.0.0.1:\$port/" >/dev/null 2>&1; then
      printf 'fngin: server is running on port %s — restart it to apply the update\n' "\$port"
    fi
    ;;
  trigger|start)
    load_env
    if [ -z "\${PROVIDER_MODEL_API_KEY:-}\${MODEL_API_KEY:-}" ]; then
      printf 'fngin: setup is incomplete — run "fngin login" first\n' >&2
      exit 1
    fi
    if [ "\${SELFHOST_MODE:-workspace}" != "standalone" ] && [ -z "\${WORKER_TOKEN:-}" ]; then
      printf 'fngin: setup is incomplete — run "fngin login" first\n' >&2
      exit 1
    fi
    exec node --experimental-transform-types --disable-warning=ExperimentalWarning --import "\$INSTALL_DIR/packages/agent-selfhost/src/register-node-loader.mjs" "\$INSTALL_DIR/packages/agent-selfhost/src/main.ts"
    ;;
  status)
    load_env
    port="\${PORT:-8787}"
    printf 'install_dir=%s\n' "\$INSTALL_DIR"
    printf 'data_dir=%s\n' "\${DATA_DIR:-$DATA_DIR}"
    printf 'workspace_dir=%s\n' "\${AGENT_FILES_DIR:-$WORKSPACE_DIR}"
    printf 'env_file=%s\n' "\$ENV_FILE"
    printf 'provider=%s\n' "\${MODEL_PROVIDER:-openrouter}"
    if [ -n "\${PROVIDER_MODEL_API_KEY:-}\${MODEL_API_KEY:-}" ]; then
      printf 'model_key=set\n'
    else
      printf 'model_key=missing (run "fngin login")\n'
    fi
    if [ "\${SELFHOST_MODE:-workspace}" = "standalone" ]; then
      printf 'mode=standalone\n'
    elif [ -n "\${WORKER_TOKEN:-}" ]; then
      printf 'mode=workspace\n'
      printf 'worker_token=configured\n'
    else
      printf 'mode=workspace\n'
      printf 'worker_token=missing (run "fngin login")\n'
    fi
    if command -v curl >/dev/null 2>&1 && curl -fsS --max-time 2 "http://127.0.0.1:\$port/" >/dev/null 2>&1; then
      printf 'server=running (http://localhost:%s/local/chats)\n' "\$port"
    else
      printf 'server=stopped (port %s)\n' "\$port"
    fi
    ;;
  token)
    load_env
    if [ "\${2:-}" = "--approval" ]; then
      printf '%s\n' "\${LOCAL_APPROVAL_TOKEN:-}"
    else
      printf '%s\n' "\${LOCAL_API_TOKEN:-}"
    fi
    ;;
  env)
    printf '%s\n' "\$ENV_FILE"
    ;;
  workspace)
    load_env
    printf '%s\n' "\${AGENT_FILES_DIR:-$WORKSPACE_DIR}"
    ;;
  service)
    os="\$(uname -s)"
    node_bin="\$(command -v node)"
    if [ "\$os" = "Darwin" ]; then
      cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.firmngin.fngin</string>
  <key>ProgramArguments</key><array>
    <string>$LAUNCHER</string><string>trigger</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$APP_HOME/agent.log</string>
  <key>StandardErrorPath</key><string>$APP_HOME/agent.err.log</string>
</dict></plist>
# Save to ~/Library/LaunchAgents/dev.firmngin.fngin.plist
# Load with: launchctl load ~/Library/LaunchAgents/dev.firmngin.fngin.plist
PLIST
    else
      cat <<UNIT
[Unit]
Description=Always-On Agent (standalone)
After=network.target

[Service]
Type=simple
ExecStart=$LAUNCHER trigger
Restart=on-failure
RestartSec=5
Environment=NODE_BIN=\$node_bin

[Install]
WantedBy=default.target
# Save to ~/.config/systemd/user/fngin.service
# Enable with: systemctl --user daemon-reload && systemctl --user enable --now fngin
UNIT
    fi
    ;;
  help|-h|--help|*)
    cat <<USAGE
Usage: fngin <command>

Commands:
  login                Open Firmngin setup wizard and finish local login
  login [--firmngin]   Configure optional Firmngin integrations
  logout [--firmngin]  Clear saved credentials (keeps local chats and workspace files)
  update [--from dir]  Update fngin and runtime code (keeps .env, chats, and workspace)
  trigger              Start the self-hosted agent in the foreground
  status               Show paths, login status, and server state
  token [--approval]   Print LOCAL_API_TOKEN (or LOCAL_APPROVAL_TOKEN)
  env                  Print the path to .env
  workspace            Print the agent file workspace directory
  service              Print a launchd (macOS) or systemd --user (Linux) template
USAGE
    ;;
esac
EOF
chmod +x "$LAUNCHER_TMP"
mv -f "$LAUNCHER_TMP" "$LAUNCHER"
LAUNCHER_TMP=""

say "installed CLI to $LAUNCHER"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) say "note: add $BIN_DIR to your PATH (e.g. export PATH=\"$BIN_DIR:\$PATH\")" ;;
esac
cat <<NEXT

Next steps:
  1. Log in / set key: fngin login
  2. Start the agent:  fngin trigger
  3. Open the console: http://localhost:$PORT/local/chats
  4. Paste the token:  fngin token
  5. Agent workspace:  $WORKSPACE_DIR
NEXT
