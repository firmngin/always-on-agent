<p align="center">
  <img src="docs/images/logo.png" alt="Always-On Agent logo" width="120">
</p>

<h1 align="center">Always-On Agent</h1>

<p align="center">
  <strong>An AI agent that keeps working after you close the chat.</strong><br>
  The self-hosted or Cloudflare runtime for Firmngin agents: it runs queued turns against your own model provider, keeps a durable record of every tool call, and keeps schedules on your clock.
</p>

<p align="center">
  <a href="https://github.com/firmngin/always-on-agent/actions/workflows/test.yml"><img src="https://github.com/firmngin/always-on-agent/actions/workflows/test.yml/badge.svg" alt="Test workflow status"></a>
  <a href="https://github.com/firmngin/always-on-agent/releases/latest"><img src="https://img.shields.io/github/v/release/firmngin/always-on-agent" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.13-brightgreen" alt="Node.js 22.13 or newer">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#docs">Docs</a> ·
  <a href="#development-and-contributing">Contributing</a>
</p>

## Quick start

```bash
curl -fsSL https://firmngin.dev/aoa/install.sh | sh
fngin login            # sign in to Firmngin and enter your provider API key
fngin service install  # keep the agent running in the background
fngin open             # open the local console
fngin token            # print the token the console asks for
```

You need a [Firmngin](https://firmngin.dev) account and an API key from one of the [supported providers](#providers). Your provider charges you for what the agent uses.

### CLI

The installer needs macOS or Linux with **Node.js 22.13 or newer**. From a local checkout, run `./scripts/install.sh --from .` instead of the curl line.

`fngin` installs to `~/.local/bin`, code to `~/.local/share/always-on-agent`, and state to `~/.always-on-agent` (`.env`, SQLite data and the agent workspace).

If you run `fngin` with no command, it shows status when the agent is already running, otherwise it starts the agent in the foreground. `fngin trigger` always starts it in the foreground. See the [CLI reference](#cli-reference) for the full command list.

The agent listens on this machine only. To open it from your phone or another computer on your network, add `BIND_HOST=0.0.0.0` to `~/.always-on-agent/.env` and run `fngin restart`.

### Docker

1. In Firmngin, open **Always-On → Setup Selfhosted**. Create a Worker token, choose your provider, enter your API key, and select **Download .env**.
2. On a machine that stays on:

   ```bash
   git clone https://github.com/firmngin/always-on-agent.git
   cd always-on-agent
   mv ~/Downloads/.env.production .env
   chmod 600 .env
   docker compose up -d
   ```

3. Wait for **Setup Selfhosted** to show `connected`. Open <http://localhost:8787/chats> for the workspace chat, or <http://localhost:8787/local/chats> for local agents and schedules (print its token with `docker compose exec agent cat /data/local-api.token`, unless `.env` sets `LOCAL_API_TOKEN`).

The image comes from `ghcr.io/firmngin/always-on-ai-agent`. Update with `docker compose pull && docker compose up -d`. Backups, Discord, analytics and every other setting are in the [self-hosting guide](docs/self-host.md).

### Cloudflare

1. In Firmngin, open **AI Agents → Always-On Agent → Deploy Worker**.
2. Choose your provider, then select **Deploy**.
3. In Cloudflare, open the new Worker's settings and replace the `PROVIDER_MODEL_API_KEY` placeholder with your API key.
4. Back in Firmngin, create an agent and pick a model from the same provider.

To deploy by hand, see the [Cloudflare guide](docs/worker-cloudflare.md). For a comparison of the two hosts, see [deploy modes](docs/deploy-modes.md).

## Why

- **One source, two hosts.** The same agent loop, tools, skills, prompts and object core run in a Cloudflare Worker and in a Node 22 process. The parity suite runs each scenario on both hosts and compares the traces line by line.
- **Crash-safe run journal.** Every tool call is fenced before its effect: the tool name, a hash of the arguments and the outcome are recorded. After a crash or a re-dispatch, a completed call answers from the record instead of running twice, and anything it cannot prove safe fails closed.
- **Steering mid-turn.** A message the owner sends while a turn runs is accepted into a durable inbox, drained at the next model boundary, and delivered in order. Input it does not take stays queued, never dropped early.
- **Durable schedules on the owner's clock.** A cron expression travels with its IANA zone and is evaluated on that wall clock, DST-correct. A missed occurrence fires once if the gap is inside `SCHEDULE_CATCHUP_MAX`, otherwise it is skipped and logged.
- **Built-in orchestrator.** The self-hosted console opens on an orchestrator that needs no setup. Ask it to delegate work, or to create, update and delete bots. The orchestrator in the Firmngin dashboard chat can do the same.
- **Sub-agents.** `spawn_subagent` runs a child loop one level deep, fenced by the same run journal, with its own tool scope and its own `load_skill` gate.
- **Skills.** A skill can unlock a tool for the turn's own tool array, taking effect at the next step. The paid tools are skills: a switch that is off is a tool that does not exist for the model.
- **MCP.** Workspace MCP tools are offered on a turn; the self-hosted runtime also serves its own `POST /mcp` endpoint so an external client can run agents locally.
- **BYOK.** Your provider key stays in Worker secrets on Cloudflare or in `.env` on your server, and never reaches Firmngin.
- **Approval checkpoints.** A destructive MCP tool can park an interactive turn for the owner's approval and resume with the exact recorded arguments once.

## How it works

Three parts work together:

1. **Firmngin** is where you create agents, chat and set schedules.
2. **This runtime** receives a queued turn as a signed request, uses the tools you allowed, and streams the answer back.
3. **An AI provider**, such as OpenRouter, OpenAI or Anthropic, supplies the model that does the thinking.

![Always-On Agent architecture](docs/images/architecture.svg)

- On **Cloudflare**, Firmngin sends a signed `POST /v1/wake`. The Worker claims it, runs it, and reports the terminal state. Agents and their state live in a Durable Object, chats in D1, files in R2.
- On **your own server**, the same Worker entrypoint runs on Node 22, with `node:sqlite` in place of D1 and a directory in place of R2. The process dials out to Firmngin, so it needs no public URL; signed wakes, schedules, steers and chat storage arrive over that socket.
- On both hosts, a cron schedule is a chain of dated occurrences: the next occurrence is armed before the backend is called, so a failed enqueue or an offline host never ends the chain.

For how a turn runs, what the journal records and what its limits are, read [steering and durability](docs/steer-and-durability.md).

## CLI reference

`fngin` is the no-Docker installer's launcher for the self-hosted runtime.

| Command | What it does |
|---|---|
| `fngin` | Show status if the agent is running, otherwise start it in the foreground |
| `fngin trigger` | Run the agent in the foreground |
| `fngin start` | Start the background service if it is installed, otherwise run in the foreground |
| `fngin stop` | Stop the background service |
| `fngin restart` | Restart the background service |
| `fngin logs [-f] [-n N]` | Show the last N lines of the agent log, with `-f` to follow |
| `fngin status [--json]` | Show paths, login state and whether the server is running; `--json` for machine-readable output |
| `fngin doctor` | Check Node version, configuration, credentials and the server port |
| `fngin open` | Open the local console in the browser |
| `fngin update [--from dir] [--ref ref] [--no-restart]` | Update `fngin` and the runtime; keeps `.env`, chats and workspace files; restarts the background service automatically unless `--no-restart` |
| `fngin service install` | Install a `launchd` (macOS) or `systemd --user` (Linux) unit so the agent starts at login |
| `fngin service uninstall` | Remove that unit |
| `fngin service status` | Show whether the unit is installed and active |
| `fngin service` | Print the unit template without installing it |
| `fngin login` | Open the Firmngin setup wizard, then save the provider key and self-host token in `.env` |
| `fngin login --firmngin` | Configure the optional Firmngin integration tokens |
| `fngin logout [--firmngin]` | Clear saved credentials; keeps local chats and workspace files |
| `fngin token [--approval]` | Print `LOCAL_API_TOKEN` (or `LOCAL_APPROVAL_TOKEN`) |
| `fngin env` | Print the path to `.env` |
| `fngin workspace` | Print the sandboxed directory the agent can read and write |
| `fngin version` | Print the CLI and runtime version |

If the agent is already running and another start refuses with "already in use", use `fngin status` or `fngin restart`. See [troubleshooting](docs/self-host.md#8-troubleshooting).

## Providers

Choose one provider per workspace. For a manual setup, put the middle column in the `MODEL_PROVIDER` variable. The key is yours (BYOK).

| Provider | `MODEL_PROVIDER` | Default API base |
|---|---|---|
| OpenRouter | `openrouter` | `https://openrouter.ai/api/v1` |
| [Netra Runtime](https://netra.sh/docs/platform-overview) | `netra` | `https://api.netraruntime.com/v1` |
| [Sumopod](https://docs.sumopod.com/guides/ai/openai-compatible-api) | `sumopod` | `https://ai.sumopod.com/v1` |
| [Command Code](https://commandcode.ai/docs/provider) | `commandcode` | `https://api.commandcode.ai/provider/v1` |
| [OpenCode Zen](https://opencode.ai/docs/zen/) | `opencode` | `https://opencode.ai/zen/v1` |
| OpenAI or compatible | `openai-compatible` | `https://api.openai.com/v1` |
| Claude or compatible | `claude-compatible` | `https://api.anthropic.com` |

Model limits, custom base URLs and protocol details are in the [provider guide](docs/providers.md).

## Connect an external agent

There are two ways to let an external client drive the agent.

**Through Firmngin MCP.** Hermes, Grok Bot, ChatGPT and Claude can send tasks to Always-On through Firmngin MCP. This works with either a Cloudflare or a self-hosted runtime.

1. Open [Always-On → Connect external agents](https://firmngin.dev/dashboard/always-on/connect) for the steps for your client.
2. Add `https://mcp.firmngin.dev` as a remote MCP server. Sign in to Firmngin with OAuth and grant the `agents:run` permission. Set your default Firmngin workspace to the one with the enabled Always-On agent and connected runtime.
3. Ask your client, "Use Firmngin to list the Always-On agents I can delegate to." Pick an agent and give it a task.

Save the returned `workspace_id`, `agent_id` and `run_id` to check status and retrieve results with `get_always_on_delegation`. Use `control_always_on_delegation` to stop a run, send new instructions to an active run, or continue the same thread after cancellation.

**Through the runtime's own MCP server.** The self-hosted runtime serves `POST /mcp` on the same port as `/chats`, using a dedicated `MCP_TOKEN`. It offers `run_agent` and `list_agents`, runs the turn locally against your provider, and needs no Firmngin request. Keep the port on loopback or a private network. Details, including reaching it over Tailscale, are in the [self-hosting guide](docs/self-host.md#local-mcp-server-external-agents).

## FAQ

**Does it work when my laptop is off?**
Yes, if the agent runs on Cloudflare or on another machine that stays on. If you run it on the laptop itself, it stops when the laptop sleeps.

**Who can see my data?**

- **You** hold new chat messages and files, in your Cloudflare account or on your server. Chats from before the setup stay where they were.
- **Firmngin** stores your agent settings and conversation details such as status. Messages pass through it when you chat there. It does not receive your AI provider key.
- **Your AI provider** receives what the model needs to answer, as with any AI chat.

**Can it do things without asking me?**
It can only use the tools you give it. Scheduled runs cannot change your standing tasks, and automatic device control needs your approval in Firmngin first. A destructive MCP tool, and a monitor or follow-up delete, park the turn for your approval in an interactive turn.

**What happens if it crashes halfway?**
It records each action before taking it, so it can avoid repeating one after a restart, such as paying for the same thing twice. A call left with an intent record and no outcome is blocked and reported to the model as unknown, not retried.

**Do I need one installation per agent?**
No. One installation runs every agent in your workspace. On your own server it is one process and one data directory, with one writer at a time.

## Docs

| Guide | What it covers |
|---|---|
| [Self-hosting](docs/self-host.md) | Docker and bare-metal setup, the `fngin` installer, the local console, Discord, Code Mode, file tools, MCP, backups, upgrades, troubleshooting |
| [Cloudflare Worker](docs/worker-cloudflare.md) | One-click and manual deploy, secrets, bindings, logging, tracing, releases |
| [Deploy modes](docs/deploy-modes.md) | What is identical between the hosts, what is genuinely different, how to choose |
| [Providers](docs/providers.md) | `MODEL_PROVIDER` values, default bases, protocol and model requirements |
| [Steering and durability](docs/steer-and-durability.md) | The steer inbox, the run journal, approval checkpoints, model-step memoisation, limits |
| [Contributing](CONTRIBUTING.md) | Setup, tests, parity suite, layout, invariants, pull request expectations |
| [Security](SECURITY.md) | How to report a vulnerability, and where credentials live |
| [AGENTS.md](AGENTS.md) | The working contract for anyone changing code in this repo |

## Development and contributing

Read [AGENTS.md](AGENTS.md) first. It states the invariants a change must keep, including the tool-name contract, the run journal fence, steering and naming, lane rules, money and fail-closed behaviour, and timezones.

- `packages/worker-cf` is the runtime: the Cloudflare Worker and the platform-free object core.
- `packages/agent-selfhost` runs that same source as a Node 22 process and supplies the platform half.
- `tests/parity` runs each scenario under Miniflare and under the real self-host runtime and diffs the traces.

Contributions, bug reports and feature requests are welcome. Open a pull request with a short description of the change and the tests that cover it; see [CONTRIBUTING.md](CONTRIBUTING.md) for the exact commands.

## License

[MIT](LICENSE)
