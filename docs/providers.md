# Supported model providers

One provider per workspace: the agent settings in Firmngin must match it.

| Provider | `MODEL_PROVIDER` | Default API base |
|---|---|---|
| OpenRouter | `openrouter` | `https://openrouter.ai/api/v1` |
| [Netra Runtime](https://netra.sh/docs/platform-overview) | `netra` | `https://api.netraruntime.com/v1` |
| [Sumopod](https://docs.sumopod.com/guides/ai/openai-compatible-api) | `sumopod` | `https://ai.sumopod.com/v1` |
| [Command Code](https://commandcode.ai/docs/provider) | `commandcode` | `https://api.commandcode.ai/provider/v1` |
| [OpenCode Zen](https://opencode.ai/docs/zen/) | `opencode` | `https://opencode.ai/zen/v1` |
| OpenAI Compatible | `openai-compatible` | `https://api.openai.com/v1` |
| Claude Compatible | `claude-compatible` | `https://api.anthropic.com` |

For Command Code and OpenCode Zen, select a model listed for
`/chat/completions` and use the provider's model ID. Models restricted to
Responses or Messages require another protocol. These two providers, Netra
and Sumopod require `PROVIDER_MODEL_API_KEY` and ignore the legacy secret.

Only the two Compatible options accept a custom `MODEL_BASE_URL`. Enter an
HTTPS base without credentials, query, fragment or the final API method.
Claude uses Messages. The other providers use Chat Completions. Select a model
that supports streaming and tool calls to use MCP. When changing providers or
custom endpoints, use a new matching secret. The runtime rejects a mismatched
claim before using the model and never follows provider redirects.

The key is yours (BYOK) and stays on your host: in Worker secrets on Cloudflare,
in `.env` on a self-hosted server. It is never sent to Firmngin.
