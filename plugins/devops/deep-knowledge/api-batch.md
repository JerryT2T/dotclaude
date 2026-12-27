# API Batch Mode (alpha)

A cheaper path for LARGE, unattended, read-only jobs on the API credit: the Message Batches API bills 50 % of input and output (cache multipliers stack). It is only a preferred alternative — the normal path is always the fallback and the job finishes exactly as it would without batch.

## The 5 rules (`scripts/batch-policy.js`, all must hold)

| Rule | Condition | Why |
|---|---|---|
| R1 | feature flag `batch` allowed (alpha channel) | alpha-only feature |
| R2 | `apiCredit.enabled`, key stored, no rc-75 limit marker, month budget (if known) and the caller's per-run cap (`--max-usd`) >= estimated cost (priced per request) | no credit, no batch; never spend what is not there |
| R3 | `unattended: true` | a batch returns in minutes to hours; an interactive caller cannot wait |
| R4 | >= 5 requests AND estimated saving >= $1 (normal cost >= $2) | below that the 50 % is not worth the polling and the split |
| R5 | deadline >= 30 min (default 2 h) | batches usually end within 1 h; too little time means a cancel for nothing |

`node scripts/batch-policy.js --requests N --est-input-tokens T --est-output-tokens O --model M --unattended [--deadline-min 120] [--max-usd X]` prints `{useBatch, reason, estUsd, estSavingUsd}`; exit 0 = batch, 3 = normal path (never an error for "no"), 126 = feature off.

## Qualifying jobs

| Job | How it decides |
|---|---|
| Month-end audit | automatic: `api-credit-audit.js` asks the policy on its own (no flag); one request per module pack, shared 1 h-cached system prefix. `--no-batch` skips the attempt |
| Any other big unattended read-only job (plugin audit, overnight web-only research) | ask the policy first with the CLI above; exit 0 → `runBatch()`, else the normal path. Server tools (web search/fetch) work inside a batch; client tool loops do not |

Not a batch job: do-run's backlog triage. It runs in the Präsenz phase with the user present (fails R3) and its agents are what the run contract counts.

## Fallback guarantee

`runBatch()` (`scripts/claude-api-batch.js`) never throws. Submit failure, 4xx/5xx, expiry, repeated poll failures: everything is returned as `unfinished`, with one exception below. At the deadline (or after 5 failed polls) it cancels, waits up to 10 min for the batch to reach `ended`, salvages every request that has a result (billed, so never re-run) and returns the rest as `unfinished`; the caller runs those on the normal path. The API key goes only to `https://api.anthropic.com` — a `results_url` on any other host is ignored. A credit-limit error on submit stores the usual rc-75 marker.

Exception, because it is already billed: once a batch has an id, its requests are only `unfinished` when it **ended** without a result for them. A batch that has not ended 10 min after the cancel, or ended but cannot be fetched (5 attempts with backoff), returns `unfinished: []`, `uncollected: [ids]`, `batchId`, `costUnknown: true`. Never run those requests on the normal path.

- The id and the pre-flight estimate are logged right after creation, before the first poll, so a killed process loses nothing.
- `runBatch()` over the same requests resumes the open batch (`resumed: true`) instead of submitting again; the month audit does so even when the policy now says no. `node scripts/claude-api-batch.js --collect <batch_id>` fetches it by id. The API keeps results 29 days.
- Until collected, the estimate counts in `--usage` (`unknownCost`, `estimatedUsd`) and against the month budget (rule R2); the real price then replaces it.
- A batch the API answers with 404 (other key or workspace) is submitted anew; its estimate stays counted.

## Seeing results

`node scripts/claude-api-safe.js --usage` — batch lines have `tool: "batch"`, the $ at 50 %, `savingUsd`, and `done`/`unfinished` counts. Every policy decision is logged too (`tool: "batch-policy"`, `rule` R1–R5 or `ok`, `estSavingUsd`, $0); `--usage` keeps those rows out of the call totals and shows them as `batchPolicy: { decisions, byRule, rejectedSavingUsd }` (#1015).

## Switch

Feature flag = channel (alpha). Plus `apiCredit.enabled` and a stored key. Optional month budget: `DEVOPS_API_MONTH_BUDGET_USD` (remaining = budget minus this month's usage log).
