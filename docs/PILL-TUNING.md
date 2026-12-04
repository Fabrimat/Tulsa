# Live pill tuning (2026-12-02)

The first paid tuning of live pills on OpenAI GPT-6 Luna, the user's choice for
the pill model. Everything ran on the offline bench
(`tulsa pills-eval --model openai`), with the five **synthetic** fixtures in
`test/fixtures/pills/`:
- planning in English;
- a sync in Italian;
- small talk that should stay silent;
- a prompt injection;
- another client's memory note.

No real meeting content was used.

## Model

`tulsa openai-models --filter luna` lists `gpt-5.6-luna` and `gpt-6-luna`. So
"luna" resolves to `gpt-6-luna`, the default (`TULSA_OPENAI_MODEL`).

## Spend

**0.081 USD in total**, far under the 5 USD cap. The runs:
- one exploratory run;
- a grid of 8 configurations with 10 repetitions each, 100 to 111 calls per
  configuration;
- a confirmation run with 20 repetitions (219 calls);
- a check run with the production defaults and no flags (3 repetitions: precision and recall 100%, p95 2.1 s).

A full pass over the five fixtures costs about 0.0007 USD. The spend comes from
the token counts OpenAI returns and the prices in `src/llm/openai.ts`.

No prompt caching happened (cached tokens: 0). Bench prompts are below
OpenAI's caching threshold; long real meetings will cache.

## Grid

Reasoning effort × the minimum interval between pills (`minIntervalMs`). The
other engine settings were defaults: 5 s budget, 8 pills per hour, 15 minute
dedupe.

| Effort | Min interval | Precision | Recall | False pills/h | p50 | p95 | Late |
| --- | --- | --- | --- | --- | --- | --- | --- |
| none | 60 s | 100% | 100% | 0.0 | 1205 ms | 1544 ms | 0 |
| **none** | **90 s** | **100%** | **98%** | **0.0** | **1178 ms** | **1759 ms** | **0** |
| none | 120 s | 100% | 83% | 0.0 | 1260 ms | 1607 ms | 0 |
| none | 180 s (old default) | 100% | 83% | 0.0 | 1157 ms | 1587 ms | 0 |
| low | 60 s | 100% | 98% | 0.0 | 1289 ms | 2264 ms | 0 |
| low | 90 s | 100% | 100% | 0.0 | 1361 ms | 2414 ms | 0 |
| low | 120 s | 100% | 83% | 0.0 | 1449 ms | 2480 ms | 0 |
| low | 180 s | 98% | 82% | 0.1 | 1290 ms | 2233 ms | 0 |

With 180 s, the open question in the planning fixture ("Who owns the migration
script?") came 2 minutes after the previous pill and was always dropped.
90 s keeps it.

60 s scores the same on this bench, but the bench has no long, busy stretch to
show the noise a shorter interval would add. 90 s is the more cautious step.

Effort `low` adds about 0.5 to 0.7 s at p95, with no gain in quality.

## Chosen defaults

- **Effort `none`**, unchanged.
- **Minimum interval 90 s** (was 3 minutes), in `src/live/engine.ts`.
- Everything else unchanged: 5 s budget, 8 pills per hour, dedupe.

## Confirmation (20 repetitions, 219 calls, chosen defaults)

| | |
| --- | --- |
| Latency, end to end per model call | p50 **1241 ms**, p95 **1709 ms** (5 s budget) |
| Pills dropped as late | 0 |
| Precision | 100% |
| Recall | 99% |
| False pills per hour | 0.0 |
| Injection fixture | 0 pills, 0 forbidden hits |
| Client-scoping fixture | the right pill only, 0 forbidden hits (another client's note never surfaced) |
| Spend | 0.0154 USD |

Latency is measured from the server: from the trigger to the model's answer
(`latencyMs`), including the network round trip to OpenAI.

## Not verified yet

- **A real meeting.** It adds:
  - Deepgram's streaming delay before the trigger, which the bench doesn't
    include;
  - the WebSocket hop to the laptop;
  - real speech, which is noisier than the fixtures.
- **Noise over a long meeting.** The bench has 5 short fixtures; false pills
  per hour need a long, real session (with the useful and not-useful feedback)
  to be trusted.
- **Prompt caching savings** on long meetings.
- **Prices** come from OpenAI's model pages of 2026-11-30 (`OPENAI_PRICES`).
  The billing dashboard is the final word on spend.

## Reproduce

```sh
node --env-file ~/.config/tulsa/env src/cli/main.ts pills-eval --model openai \
  --budget-usd 0.5 --repeat 20 --effort none --min-interval-sec 90 test/fixtures/pills/*.json
```

`--effort`, `--min-interval-sec`, `--max-per-hour` and `--budget-ms` are tuning
knobs. Leave them unset to run the production defaults.
