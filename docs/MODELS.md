# Models per function

Tulsa calls a language model for four functions. Each can run on Claude or on
OpenAI, behind the same interface. Both providers get the same prompts
(`src/report/prompts.ts`, the pill prompt in `src/live/claude-pill-model.ts`)
and the same escaping (`untrusted()`).

| Function | Provider key | Model key | Default (2026-12-03) | OpenAI default |
| --- | --- | --- | --- | --- |
| Report (summary, decisions, action items) | `TULSA_REPORT_PROVIDER` | `TULSA_REPORT_MODEL` | **OpenAI** `gpt-6.2-sol` | `gpt-6.2-sol`, effort medium |
| Questions (`ask_meetings`) | `TULSA_ASK_PROVIDER` (default: the report provider) | `TULSA_ASK_MODEL` | **OpenAI** `gpt-6.2-sol` | `gpt-6.2-sol`, effort low |
| Screen understanding (Mode B) | `TULSA_SCREEN_PROVIDER` | `TULSA_SCREEN_MODEL` | Claude | `gpt-6.1-terra`, effort low |
| Live pills (Mode B) | `TULSA_PILL_PROVIDER` (auto) | `TULSA_PILL_MODEL` / `TULSA_OPENAI_MODEL` | OpenAI `gpt-6-luna` when its key is set | `gpt-6-luna`, effort none (tuned, see PILL-TUNING.md) |

Reports and questions moved to OpenAI on 2026-12-03 (the user's choice). The
screen stays on Claude. `TULSA_LLM_PROVIDER`, when set, still sets the
report, questions and screen providers in one go (for example
`TULSA_LLM_PROVIDER=anthropic` brings everything back to Claude). The
per-function keys override it.

## Why these OpenAI defaults (2026-12-03)

From OpenAI's model pages and pricing page. Prices are USD per 1M tokens:
input, cached input, output.

- **Reports and questions: GPT-6.2 Sol** ($2 / $0.10 / $10). OpenAI positions
  it as the choice "to balance intelligence and cost". A report is a long read
  and a short write, so quality matters, but the flagship GPT-6.2 Astra ($8 /
  $0.40 / $40) costs four times as much. Set `TULSA_REPORT_MODEL=gpt-6.2-astra`
  to try it. Sol and Astra reject reasoning effort `none`, so Tulsa uses
  `medium` for reports and `low` for questions.
- **Screen: GPT-6.1 Terra** ($1 / $0.05 / $5): "a fast, efficient model for
  visual reasoning". It accepts images. Screens change often, so speed and
  cost matter more than depth.
- **Pills: GPT-6 Luna** ($0.10 / $0.01 / $0.50), tuned on the bench
  (PILL-TUNING.md).

Every OpenAI model Tulsa uses must be in `OPENAI_PRICES` (`src/llm/openai.ts`).
An unknown model refuses to run, so spend is always metered.

## Privacy

Each function still goes through `authorize()` with its provider's location.
A meeting with cloud processing off sends nothing to either provider. The
ledger records `cloud:openai` or `cloud:anthropic` per step.
