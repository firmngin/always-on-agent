<p align="center">
  <img src="docs/images/logo.png" alt="Firmngin logo" width="120">
</p>

# Always-On Agent

**An AI assistant that keeps working after you close the chat.**

With a normal AI chat, you ask, it answers, and then it waits for you. An
always-on agent can also work while you are away: check something every morning,
watch a number and tell you when it changes, or finish a long task after you
close your laptop.

You create and talk to the agent in [Firmngin](https://firmngin.dev). This
repository is the part that runs it, on a server or cloud account that **you**
control.

## What you can ask it

- *"Every morning at 8, summarise yesterday's sales."*
- *"Tell me when the freezer goes above -10°C."*
- *"Go through these files and write me a report. I'll read it later."*
- *"What did we decide about this last week?"*

What it can reach depends on what you connect to it in Firmngin, such as your
devices, your sales data or other tools.

## How it differs from a normal AI chat

| | Normal AI chat | Always-On Agent |
|---|---|---|
| When you close the tab | Usually waits for your next message | Keeps working |
| Scheduled work | Depends on the app | Built in, in your own time zone |
| Adding a message while it works | Often means stopping it | It picks up your message and carries on |
| Where it runs | The AI company's servers | Your server or cloud account |
| Which AI model it uses | The app's own | One you choose, on your own account |

## How it works

Three parts work together:

1. **Firmngin** is where you create agents, chat and set schedules.
2. **This runtime** is the worker. It receives a task, uses the tools you
   allowed, and sends the answer back.
3. **An AI provider**, such as OpenRouter, OpenAI or Anthropic, supplies the
   model that does the thinking. You connect it with an **API key**, a password
   that lets the runtime use your account with that provider.

![Always-On Agent architecture](docs/images/architecture.svg)

## Before you start

You need:

- **A Firmngin account.**
- **An API key** from one of the [supported AI providers](#supported-ai-providers).
- **A place to run it**, which is one of the two options below.

Your AI provider charges you for what the agent uses. Your server or Cloudflare
account may cost money too.

## Set it up

Both options run the same agent.

| | Cloudflare | Your own server |
|---|---|---|
| Good for | Not having to look after a server | Keeping everything on a machine you control |
| You need | A Cloudflare account | A computer that stays on, with Docker **or** Node.js 22.13+ |
| Setup | Mostly clicks in Firmngin | A few terminal commands |
| Backups and upkeep | Little to manage | Your responsibility |

**Not sure? Choose Cloudflare.** For a detailed comparison, see
[deploy modes](docs/deploy-modes.md).

### Option 1: Cloudflare

1. In Firmngin, open **AI Agents → Always-On Agent → Deploy Worker**.
2. Choose your AI provider, then select **Deploy**.
3. In Cloudflare, open the new Worker's settings and replace the
   `PROVIDER_MODEL_API_KEY` placeholder with your API key.
4. Back in Firmngin, create an agent and pick a model from the same provider.

To install it by hand, or for more detail, see the
[Cloudflare guide](docs/worker-cloudflare.md).

### Option 2: Your own server

[Docker](https://docs.docker.com/get-started/get-docker/) runs the agent as a
ready-made package, so there is nothing else to install.

1. In Firmngin, open **Always-On → Setup Selfhosted**. Create a Worker token,
   choose your AI provider, enter your API key, then select **Download .env**.
2. On your server, get this repository:

   ```bash
   git clone https://github.com/firmngin/always-on-agent.git
   cd always-on-agent
   ```

3. Move the downloaded file into that folder and rename it from
   `.env.production` to `.env`. **Keep it private**, because it contains your
   API key.
4. Start the agent:

   ```bash
   docker compose up -d
   ```

5. Wait for **Setup Selfhosted** in Firmngin to show `connected`.

Open <http://localhost:8787/local/chats> for local agents, schedules and
orchestration. The local console uses a dedicated owner token. See the
[local console guide](docs/self-host.md#local-console) for credentials.
The connected workspace remains available at <http://localhost:8787/chats>.

To update later:

```bash
docker compose pull && docker compose up -d
```

Backups, Discord, usage statistics and every other setting are in the
[self-hosting guide](docs/self-host.md).

#### Without Docker (`fngin` CLI)

If you prefer not to use Docker, install the standalone runtime directly on
macOS or Linux with **Node.js 22.13+**:

```bash
curl -fsSL https://firmngin.dev/aoa/install.sh | sh
```

Or from a local checkout:

```bash
./scripts/install.sh --from .
```

Then sign in, start the server, and open the local console:

```bash
fngin login     # sign in to Firmngin, choose a provider, then enter its key in the CLI
fngin trigger   # start the agent on http://localhost:8787/local/chats
```

Useful `fngin` commands:

| Command | What it does |
|---|---|
| `fngin login` | Open the Firmngin setup wizard; save the provider key and self-host token locally |
| `fngin login --firmngin` | Configure optional Firmngin integration tokens |
| `fngin logout [--firmngin]` | Clear saved credentials (keeps local chats and workspace files) |
| `fngin update [--from dir]` | Update `fngin` and the runtime (keeps `.env`, chats and workspace files) |
| `fngin trigger` | Start the self-hosted agent |
| `fngin status` | Show paths, login state and whether the server is running |
| `fngin token [--approval]` | Print `LOCAL_API_TOKEN` (or `LOCAL_APPROVAL_TOKEN`) |
| `fngin workspace` | Print the sandboxed directory for the agent's local read/write files |
| `fngin env` | Print the path to `.env` |
| `fngin service` | Print a `launchd` (macOS) or `systemd --user` (Linux) template |

The self-hosted agent stores chats, schedules and monitors locally in SQLite,
and can read/write files inside `fngin workspace` (`list_files`,
`read_file`, `write_file`). See the [self-hosting guide](docs/self-host.md)
for details.

## Connect an external agent

Hermes, Grok Bot, ChatGPT, and Claude can send tasks to Always-On through
Firmngin MCP. This works with either a Cloudflare or a self-hosted runtime.

1. Open [Always-On → Connect external agents](https://firmngin.dev/dashboard/always-on/connect)
   for the steps for your client.
2. Add `https://mcp.firmngin.dev` as a remote MCP server. Sign in to Firmngin
   with OAuth and grant the `agents:run` permission. Set your default Firmngin
   workspace to the one with the enabled Always-On agent and connected runtime.
3. Ask your client, *“Use Firmngin to list the Always-On agents I can delegate
   to.”* Pick an agent from the list and give it a task.

Save the returned `workspace_id`, `agent_id`, and `run_id` to check status and
retrieve results with `get_always_on_delegation`. Use
`control_always_on_delegation` to stop a run, send new instructions to an active
run, or continue in the same thread after cancellation. Continuing creates a
new run and returns its ID.

## Common questions

**Does it work when my laptop is off?**
Yes, if the agent runs on Cloudflare or on another machine that stays on. If you
run it on the laptop itself, it stops when the laptop sleeps.

**Who can see my data?**

- **You** hold new chat messages and files, in your Cloudflare account or on
  your server. Chats from before the setup stay where they were.
- **Firmngin** stores your agent settings and conversation details such as
  status. Messages pass through it when you chat there. It does not receive your
  AI provider key.
- **Your AI provider** receives what the model needs to answer, as with any AI
  chat.

**Can it do things without asking me?**
It can only use the tools you give it. Scheduled runs cannot change your standing
tasks, and automatic device control needs your approval in Firmngin first.

**What happens if it crashes halfway?**
It records each action before taking it, so it can avoid repeating one after a
restart, such as paying for the same thing twice.

**Do I need one installation per agent?**
No. One installation runs every agent in your Firmngin workspace.

## Supported AI providers

Choose one per workspace. If you are setting up by hand, use the middle column as
`MODEL_PROVIDER`.

| Provider | Setting | Default address |
|---|---|---|
| OpenRouter | `openrouter` | `https://openrouter.ai/api/v1` |
| [Netra Runtime](https://netra.sh/docs/platform-overview) | `netra` | `https://api.netraruntime.com/v1` |
| [Sumopod](https://docs.sumopod.com/guides/ai/openai-compatible-api) | `sumopod` | `https://ai.sumopod.com/v1` |
| [Command Code](https://commandcode.ai/docs/provider) | `commandcode` | `https://api.commandcode.ai/provider/v1` |
| [OpenCode Zen](https://opencode.ai/docs/zen/) | `opencode` | `https://opencode.ai/zen/v1` |
| OpenAI or compatible | `openai-compatible` | `https://api.openai.com/v1` |
| Claude or compatible | `claude-compatible` | `https://api.anthropic.com` |

Model limits and custom addresses are in the [provider guide](docs/providers.md).

## For developers

The agent loop is [pi](https://github.com/earendil-works/pi). This repository
adds what keeps it always on: signed wake requests, mid-turn messages, a journal
of every tool call, durable schedules, memory, and the Cloudflare and Node hosts.

When an owner saves an agent goal, Firmngin can send a signed
`POST /v1/enhance` to draft instructions with the selected model. This call
includes the goal, role and capabilities. It has no chat history or tools.

Both hosts send `X-Firmngin-Orchestration: 1` when claiming a turn. An
orchestrator can call only `delegate_task`. Each call pins a request ID in the
run journal and reuses it when checking the specialist's progress. Up to four
calls can overlap, subject to the deployment's tool and background turn limits.
The orchestrator summarizes available results when the two-minute window ends
or its polling budget runs out. A specialist may pause for owner approval but
cannot delegate again.

| Path | What it is |
|---|---|
| `packages/worker-cf` | The runtime, as a Cloudflare Worker |
| `packages/agent-selfhost` | The same source, running on Node 22 |
| `tests/parity` | Checks that both hosts behave the same |

```bash
npm install
npm test        # unit tests for both packages

# compare the Cloudflare and self-hosted runs
node --experimental-transform-types --import ./packages/worker-cf/tests/support/register-ts.mjs \
  --test 'tests/parity/*.test.ts'
```

Read [AGENTS.md](AGENTS.md) before changing code, and
[steering and durability](docs/steer-and-durability.md) for how a turn runs and
survives a crash.
