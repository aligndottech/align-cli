# Configuration

## AI provider

Align is **provider-agnostic**. `align ask` and local relationship typing use **your own AI
provider** - there is no Align-managed fallback, in either cloud or local mode. No key is ever
required: without one, `align ask` prints a ranked list of matching decisions instead of a
synthesised paragraph.

**Inside Claude Code, Cursor, Codex and the other agents Align connects to, you don't need a
key** - the agent writes the answers from what the MCP tools return. A provider matters for
`align ask` in the terminal, for `align check` outside an agent, and for Align's own agent (the
one bare `align` opens). That agent runs on a key or Ollama, or on your own Claude Code if you
have it.

Setup asks once for a model, only when none is available and only on a terminal. You can skip
it. It then asks whether to work out, in the background, which decisions replaced which, using
that model.

The first time `align ask` has no provider at all (no env key, no saved key, no running Ollama)
on a terminal, it offers one before answering:

- **Use a key I already have** - any provider named under (2). Keys
  already exported in your shell are listed first.
  The key is pasted into a masked prompt, saved in the CLI's config file (mode 0600, beside your
  connector tokens) and never printed. An OpenRouter key is used through the OpenAI-compatible
  slot below, with `https://openrouter.ai/api/v1` and `openai/gpt-4o-mini` as the defaults.
- **Get a free Groq key** - no card, ever. Optionally a Gemini key as backup.
- **Not now - just show matching decisions** (the default). Remembered, so it does not ask
  again. Without a terminal, or with `--json`, it never asks.

To add a key or change your mind later, run `align ai`. `align --reset` clears every
saved key and your saved provider choice (it prints one line per key it clears) and turns the
offer back on.

**A saved key is only ever used by align itself.** It is never put into align's environment, so
the coding agent bare `align` opens never inherits it - a saved `ANTHROPIC_API_KEY` reaching
Claude Code would bill the API instead of your Claude subscription. A key you export in your
shell is yours, and the agent gets it exactly as you set it.

**Any key you export beats any key align saved.** With an exported `MISTRAL_API_KEY` and a
saved Anthropic key, Mistral answers - unless you chose a provider (below). A saved OpenRouter
key brings its own base URL and model and is ignored entirely when you export your own
`ALIGN_LLM_BASE_URL`.

### Choosing a provider when you have several

`align ai` lists every provider it can find - exported keys (`env`), keys align saved
(`saved`), a running Ollama (`local`) and a custom endpoint - and stores the one you pick.
Without a terminal, set it directly:

```bash
align ai --provider openai                 # try OpenAI first
align ai --provider groq --model llama-3.3-70b-versatile
align ai --provider auto                   # back to the default order
```

Precedence, highest first:

1. `ALIGN_LLM_PROVIDER` exported in your shell
2. the provider saved by `align ai`
3. the default order below

The model works the same way: a provider's own model variable (`ALIGN_OPENAI_MODEL`, ...) beats
the model saved by `align ai`. A preferred provider that is not available (no key, Ollama not
running) is skipped, and the default order runs as if there were no preference. A preference
only changes which provider is asked first: a provider that answers badly still stops the call
(see the warning under (2)).

Choosing `ollama` while Ollama is not running does not fall back silently or offer a key:
`align ask` lists the matching decisions and says Ollama did not answer, so the reason is on
screen. `align ai --provider <id>` also warns when the chosen provider has no key yet.

### The default order

Exported credentials first (an `ALIGN_LLM_BASE_URL` endpoint, then the named keys in the order
under (2), then an exported `OPENROUTER_API_KEY`), then saved ones (a saved OpenRouter key, then
the named keys in the same order), then Ollama. Named providers are tried in the
order listed under (2) below, so with both GROQ_API_KEY and
GEMINI_API_KEY set, Groq answers and Gemini is only reached if Groq is unavailable (a bad key,
say - not on a plain rate limit, see the warning under (2)).

### 1. Any OpenAI-compatible endpoint

`ALIGN_LLM_BASE_URL` covers OpenRouter, Together, DeepSeek, LM Studio, vLLM, or any self-hosted
OpenAI-compatible server. This outranks the named keys below, so it wins even when
`ANTHROPIC_API_KEY` is also set.

```bash
export ALIGN_LLM_BASE_URL=https://api.deepseek.com
export ALIGN_LLM_API_KEY=sk-...
export ALIGN_LLM_MODEL=deepseek-chat
```

### 2. A named provider via env key

Tried in this order: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GROQ_API_KEY`, `GEMINI_API_KEY`
(or `GOOGLE_API_KEY`), `MISTRAL_API_KEY`, `GROK_API_KEY` (or `XAI_API_KEY`) - Groq ahead of
Gemini specifically so the free Groq + Gemini pairing above has a real primary.

Each has an optional model override: `ALIGN_ANTHROPIC_MODEL`, `ALIGN_OPENAI_MODEL`,
`ALIGN_GROQ_MODEL`, `ALIGN_GEMINI_MODEL`, `ALIGN_MISTRAL_MODEL`, `ALIGN_GROK_MODEL`.

After those, any of these (OpenAI-compatible unless noted). Each has a model override
`ALIGN_<ID>_MODEL` (e.g. `ALIGN_DEEPSEEK_MODEL`).

**Exporting one of these keys is not enough on its own.** Their variables are often exported
for other tools (`HF_TOKEN` for model downloads, `NVIDIA_API_KEY` for NGC), so align lists the
provider as available but sends nothing to it until you either save a key for it or choose it
with `align ai` (or `ALIGN_LLM_PROVIDER`). Choosing one whose key is already in your shell
saves only the choice, never a copy of the key. The six above are used from an exported key
straight away, as before.

| id | Key variable | Default model |
|---|---|---|
| `deepseek` | `DEEPSEEK_API_KEY` | `deepseek-flash` |
| `zai` | `ZAI_API_KEY` (general endpoint, not the Coding Plan one) | `glm-5.3-flash` |
| `moonshotai` | `MOONSHOT_API_KEY` | `kimi-k2.6` |
| `cerebras` | `CEREBRAS_API_KEY` | `gpt-oss-120b` |
| `fireworks` | `FIREWORKS_API_KEY` | `accounts/fireworks/models/glm-5p3-flash` |
| `together` | `TOGETHER_API_KEY` | `Qwen/Qwen2.5-7B-Instruct-Turbo` |
| `nvidia` | `NVIDIA_API_KEY` | `google/gemma-3-12b-it` |
| `huggingface` | `HF_TOKEN` | `meta-llama/Llama-3.1-8B-Instruct` |
| `baseten` | `BASETEN_API_KEY` | `deepseek-ai/DeepSeek-V4-Flash-0731` |
| `xiaomi` | `XIAOMI_API_KEY` | `mimo-v2.5` |
| `qwen` | `DASHSCOPE_API_KEY` (Alibaba Model Studio, international DashScope endpoint) | `qwen3.5-flash` |
| `qwen-token-plan` | `QWEN_TOKEN_PLAN_API_KEY` (Alibaba Token Plan host) | `qwen3.6-flash` |
| `minimax` | `MINIMAX_API_KEY` (Anthropic-style API) | `MiniMax-M2.7` |
| `kimi-coding` | `KIMI_API_KEY` (Anthropic-style API) | `kimi-for-coding` |
| `vercel-ai-gateway` | `AI_GATEWAY_API_KEY` (Anthropic-style API) | `openai/gpt-4o-mini` |
| `openrouter` | `OPENROUTER_API_KEY` (model: `ALIGN_OPENROUTER_MODEL`) | `openai/gpt-4o-mini` |

The three Anthropic-style entries send the key as Anthropic's `x-api-key` header. That each of
them accepts it has not been checked against a live endpoint.

Cloudflare Workers AI and Azure OpenAI need an account id or a per-resource endpoint, so they
have no fixed entry: point `ALIGN_LLM_BASE_URL` at them instead.

> **A real rate limit stops that one `align ask` call rather than falling through to the next
> provider.** If you've set both a Groq and a Gemini key and Groq returns a rate-limit error
> (its daily cap included), the error names Groq and that call returns no answer - it does not
> silently retry on Gemini. This is deliberate: a provider that answered, badly, falling
> through to a different, weaker model would misattribute whose answer you are reading. The
> next `align ask` call tries Groq again, since nothing here remembers the failure.
>
> A saved key is re-applied on every invocation, so **unsetting `GROQ_API_KEY` in your shell
> does not work** as a way to prefer Gemini for the rest of the day - the stored value comes
> straight back. Run `align ai --provider gemini` instead, or `align --reset` to clear
> every saved key.

### 3. Ollama

[Ollama](https://ollama.com) running locally, auto-detected on `localhost:11434`, override with
`OLLAMA_HOST`. It needs a general-purpose model from a recognised family installed: `llama`,
`mistral`, `gemma`, `phi`, `qwen` or `deepseek-r`. The installed version is read from Ollama
itself, so a new release of any of those works the day it ships. Families are tried in the order
`qwen`, `llama`, `mistral`, `gemma`, `phi`, `deepseek-r`. Within the first one you have installed,
the newest version wins, then the larger model, then the name.

Ollama won't answer from a model outside those families, or from one tuned for a different job
(any tag containing `coder`, `code`, `math`, `embed`, `guard`, `vision`, `uncensored` or
`dolphin`). Such a model will still write fluent prose about your decisions, including
relationships between them that do not exist, and it isn't obvious from the output that anything
went wrong.

To use any model regardless, name it and it's used as-is:

```bash
export ALIGN_OLLAMA_MODEL=my-fine-tune:latest
```

> **A Claude.ai or ChatGPT subscription is not an API key.** You need a separate API account.
> [Groq](https://console.groq.com/keys) has a free tier with no credit card.

In cloud mode, retrieval runs on Align's gateway and the provider key is only used locally to
phrase the answer. In local-only mode, retrieval is on-device too.

## Environments

The CLI targets `prod` (`api.align.tech`) by default. Set a sticky default, or override per
command. `--env` belongs after the command name.

```bash
align env set preview             # stick to preview for this machine
align env get                     # show current default
align env list                    # every environment and team destination (see align join)
align search "auth" --env local   # one-off override on any command
```

> **One naming trap.** `--env local` means your embedded SQLite graph only after
> `align --local` has configured it. On a machine that never ran that, `local` is a
> developer convenience that addresses a gateway on `localhost:8080`.

## Environment variables

| Variable | Description |
|----------|-------------|
| `ALIGN_TOKEN` | API token (alternative to `align login`) |
| `ALIGN_<SOURCE>_TOKEN` | Local mode: a read-only token for one source (`ALIGN_GITHUB_TOKEN`, `ALIGN_JIRA_TOKEN`...), for a password manager to fill. Never written to disk. [Importing](importing.md#local-mode-tokens-where-they-live-and-how-to-supply-them) |
| `ALIGN_TOKEN_STORE` | `file` keeps local connector tokens in `config.json` instead of the OS credential store, without the fallback notice |
| `ALIGN_ENV` | Default environment (`prod`, `preview`, `local`) |
| `ALIGN_GATEWAY_URL` | Override gateway URL (self-hosted) |
| `ALIGN_AGENT_TOKEN` | The agent token `align connect agents` should save, instead of asking you to paste it. A terminal is still needed. [Connect your agents](connect-agents.md#the-agent-token) |
| `ALIGN_TENANT_ID` | Override tenant ID (self-hosted / CI). Against `preview` or `prod` it needs `ALIGN_TOKEN` set too: a tenant on its own authenticates nothing, and the CLI refuses rather than sending it |
| `ALIGN_TELEMETRY` | Set it to anything other than `1`/`true`/`yes`/`on` to send no usage events at all (empty counts as unset, so leaves them on). `DO_NOT_TRACK=1` does the same. Local mode also sends anonymous usage counts by default, after a one-time notice in a terminal. [Telemetry](telemetry.md) lists every event and field |
| `ALIGN_DEBUG` | Set to any value to print the full stack trace when the CLI crashes with an unexpected error |
| `ANTHROPIC_API_KEY` | Anthropic API key for `align ask` synthesis |
| `OPENAI_API_KEY` | OpenAI API key for `align ask` synthesis |
| `GEMINI_API_KEY` / `GOOGLE_API_KEY` | Google Gemini API key for `align ask` synthesis |
| `GROQ_API_KEY` | Groq API key for `align ask` synthesis |
| `MISTRAL_API_KEY` | Mistral API key for `align ask` synthesis |
| `GROK_API_KEY` / `XAI_API_KEY` | xAI Grok API key for `align ask` synthesis |
| `ALIGN_LLM_BASE_URL` | Any OpenAI-compatible endpoint. Outranks the named keys above |
| `ALIGN_LLM_API_KEY` | Bearer token for `ALIGN_LLM_BASE_URL` |
| `ALIGN_LLM_MODEL` | Model name for `ALIGN_LLM_BASE_URL` (default `gpt-4o-mini`) |
| `ALIGN_LLM_PROVIDER` | The provider `align ask` tries first: any provider id on this page (`anthropic`, `openai`, `groq`, `deepseek` ...), `openrouter`, `custom` or `ollama`. Beats the one saved by `align ai` |
| `ALIGN_LLM_TIMEOUT_MS` | How long to wait for a model. Defaults to 15s for a hosted API and 5 minutes for one on your own machine or network, because a large quantised model on CPU takes minutes and there is no cost pressure to give up early on hardware you own. Set it if even that is not enough |
| `OLLAMA_HOST` | Ollama host (default `http://localhost:11434`). Your own machine by default; point it at a shared box and local relationship typing goes there instead |
| `ALIGN_OLLAMA_MODEL` | Use this Ollama model, whatever family it's from |
| `ALIGN_AGENT_MODEL` | The model Align's own agent uses, as `provider/model-id` (for example `anthropic/claude-sonnet-5-5`). The provider needs an API key; subscription sign-ins are refused |
| `ALIGN_NO_SYNC` | Set to any value to stop the background refresh for one shell. It never starts in CI or with no terminal either |
| `ALIGN_AUTO_REFRESH` | Set to `0` so the edit hook does not read a local graph's new commits in the background |
| `ALIGN_NO_LAUNCH` | Set to any value so bare `align` does not open an agent |
| `ALIGN_INGEST_CONCURRENCY` | Concurrent ingest batch requests during imports (default `6`) |
| `PI_CODING_AGENT_DIR` | Where `align mcp --setup` writes pi's `mcp.json`, if pi keeps its config somewhere non-standard. Oh My Pi reads the same variable |
| `PI_CONFIG_DIR` | The name of Oh My Pi's folder in your home directory, if it is not `.omp`. `align mcp --setup` writes its `agent/mcp.json` there |

## Authentication

```bash
align login                   # opens your browser; the token arrives via a localhost callback
align login --token algt_...  # non-interactive, good for CI and self-hosted
align whoami                  # verify current session
align logout                  # clear stored credentials
```

`align login` starts a small localhost listener, opens the Align sign-in page, and receives the
token on the callback. Nothing to paste. It prints the sign-in URL too, in case the browser
doesn't open. If the callback can't complete (a locked-down machine, no free port), use
`align login --token` instead.

Tokens are stored locally in your OS config directory. To create one manually, go to
**Settings > API Tokens** in the Align web app.

> **Seeing `401 unauthorized`?** Every command defaults to the hosted gateway, so it needs
> `align login` first. If you meant the no-account path, run `align --local` (or
> `align local start`) and the same commands will use your local graph instead.

## Self-hosted

```bash
align login --env local --token algt_...
# or
ALIGN_GATEWAY_URL=https://api.yourco.com align decisions list
```

`ALIGN_GATEWAY_URL` changes **where** the CLI talks to. `--env` changes **how** it
authenticates. The two are independent, which matters if you also set `ALIGN_TENANT_ID`, because
a tenant with nothing authenticating it is refused in `prod` and `preview`.

| Your gateway | Use | Why |
|---|---|---|
| enforces auth (the default) | `ALIGN_TOKEN` alongside `ALIGN_GATEWAY_URL` | the token names your tenant, so `ALIGN_TENANT_ID` is optional |
| runs in demo mode | `--env local` with `ALIGN_GATEWAY_URL` | `local` is the mode where an `x-tenant-id` header with no bearer is the intended way to address a gateway |

With no `--env` the CLI defaults to `prod`, which authenticates. So `ALIGN_TENANT_ID` set on its
own, with no token, is refused rather than sent. It can't succeed against a gated route, and
against an ungated one it would read a tenant you were never authorised for.

## Which commands need an AI key

Inside your agent, the agent writes the answers, so the search and listing tools
(`align_search`, `align_get_topic_timeline`, `align_get_related_decisions`) need no AI key.
`align_check_alignment` is different: its verdict comes from a model, so with no key it returns
`unknown` (`no_llm_key`), which is not a pass. Set one with `align ai`. `align ask` in a terminal
writes its own answer too. Give it a key (Anthropic, OpenAI, OpenRouter, Gemini, Groq,
Mistral or xAI), a local Ollama, or any OpenAI-compatible endpoint. Without one it lists the
matching decisions and offers to set up a free Groq key (no card). With several, `align ai`
picks one. [Setting one up](configuration.md#ai-provider).
