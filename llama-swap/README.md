# llama-swap model discovery for Pi

> Compatibility: reviewed against Pi 1.8.0.

Registers a Pi chat provider for each configured llama-swap instance. At startup and `/reload` it reads `GET <baseUrl>/models`; opening `/model` refreshes the catalog again. Discovery doesn't send prompts, start models, or write to `models.json`. Unloaded models and advertised aliases are selectable by their server IDs. Explicitly non-chat entries (e.g. audio-only Whisper) are skipped.

## Setup

Put this directory in `~/.pi/agent/extensions/`. Create `llama-swap.json` in Pi's **agent directory** (normally `~/.pi/agent/`; `--agent-dir` and `PI_CODING_AGENT_DIR` are respected). A missing file disables discovery. For example:

```json
{
  "instances": [
    {
      "provider": "llama-swap",
      "baseUrl": "https://llama.example.com/v1",
      "apiKeyEnv": "LLAMA_CPP_API_KEY"
    },
    {
      "provider": "llama-swap-lab",
      "baseUrl": "http://127.0.0.1:8080/v1",
      "defaults": { "contextWindow": 32768, "maxTokens": 8192 }
    }
  ]
}
```

Use a distinct provider ID per instance. Supply the API base, **including `/v1`**, not the `/models` URL. Use HTTPS for non-loopback authenticated servers. `apiKeyEnv` is the **name** of an environment variable (no `$`, no literal secret). Export it in the environment that starts Pi. Discovery and Pi chat use bearer authentication; omit the field for a server that doesn't check keys. Pi uses a dummy key for chat in that case. Use dedicated provider IDs to avoid inheriting unrelated `auth.json` credentials or headers.

Run `/reload` and open `/model`, or check from the shell with `pi --list-models llama-swap` (substitute your provider ID). Edit settings and `/reload` to change endpoints or metadata. Discovery requests run concurrently with a five-second timeout per instance. If startup discovery fails, that provider registration is skipped; others and existing static providers still work. Fix the error and `/reload` to retry. A failed picker refresh retains the last successful list. `--offline` skips discovery and leaves static Pi configuration alone; there is no on-disk discovery cache.

## Model settings

New chat models require no configuration. Discovery uses `openai-completions`, the returned ID/name, `architecture.input_modalities` or `capabilities.vision`, advertised reasoning support, and reported token limits (`context_window`, `context_length`, `meta.n_ctx`; `max_output_tokens` or `max_tokens`). When absent, fallbacks are text-only, no reasoning, 32,768 context and 4,096 output tokens. Output is capped at the context size. Costs default to zero. Compatibility defaults use `max_tokens`, no developer role, and no reasoning effort unless `reasoning_effort` or a usable effort list is advertised.

To publish Pi thinking levels from llama-swap, add this to a model's YAML entry:

```yaml
metadata:
  reasoning:
    efforts: [minimal, low, medium, high, xhigh]
```

The extension reads `meta.llamaswap.reasoning` from the listing and sends the selected value as `reasoning_effort`. Only advertised choices appear; `none` maps to Pi's Off. An optional sibling `thinkingLevelMap` maps Pi levels to values in `efforts` (e.g. `high: medium`) or hides them with `null`. A usable server list takes priority over instance fallback settings for reasoning, the level map, and `compat.supportsReasoningEffort`; explicit per-model overrides still win. Without a usable list, the existing capability and settings fallbacks apply.

Some servers don't report context limits for unloaded models. The catalog also need not describe custom thinking budgets or Pi level mappings. Use per-instance `defaults` for missing values and optional `modelOverrides` keyed by **exact advertised ID** to pin exceptions. These entries never add a model that's missing from the live list. Both accept `input`, `reasoning`, `thinkingLevelMap`, `contextWindow`, `maxTokens`, `cost` (all four rates), and OpenAI `compat` options; an override may also set `name`. Compatibility flags merge per key: model override > instance defaults > discovery. Example fields inside an instance:

```json
{
  "defaults": { "compat": { "supportsDeveloperRole": false } },
  "modelOverrides": {
    "my-reasoning-model": {
      "reasoning": true,
      "thinkingLevelMap": { "off": "none", "minimal": null, "high": "medium", "xhigh": "xhigh", "max": null },
      "contextWindow": 262144,
      "maxTokens": 262144,
      "compat": {
        "supportsReasoningEffort": true,
        "thinkingFormat": "openai",
        "thinkingTokenBudgetField": "thinking_budget_tokens",
        "maxTokensField": "max_tokens"
      }
    }
  }
}
```

**Migrating:** Reuse your existing Pi provider ID to keep saved model references working. Copy any intentional model metadata into the instance's defaults/overrides once. The successful registration replaces the static model list for that ID in memory. After verifying it, you can remove that provider from `models.json`, or leave it as a startup fallback. Other providers are unaffected.

## Validation

From the extensions repository, run `node llama-swap/test.ts /path/to/node_modules/@earendil-works/pi-coding-agent` (Node 22+). Tests exercise Pi's loader and model runtime using a loopback fixture and temporary agent directory. `pi --no-extensions --offline --list-models -e ./llama-swap/index.ts` checks loading without discovery.
