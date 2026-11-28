# LaunchGuard Pro — JSON Contract v1 (FROZEN)

- **Status:** FROZEN at v1 for the gate tier (§10.5 step 3). Changes after
  this freeze are **additive-only** under a bumped `schema_version`.
- **Governing spec:** `LAUNCHGUARD_PRO_PREP.md` §10.3 (usability contract),
  §10.4 (public-RPC refusal), §10.1 (gate tier), FREEZE.md A5/A6.
- **Commands covered:** `gate`, `doctor`. (Deep-tier `scan`/`batch`/`watch`
  are later steps; they reuse this header and error taxonomy.)

## 1. Output rules

- **stdout is JSON only** — exactly one JSON object per invocation
  (`batch`, a later step, will emit NDJSON). No human prose ever appears
  on stdout.
- Human text goes to **stderr**, and only with `--human`: a single
  one-glance verdict line (see §5), printed before the JSON.
- Every object — report, doctor output, and error — carries the header
  fields of §2.

## 2. Header (every object)

| Field | Type | Meaning |
|---|---|---|
| `schema_version` | string | Always `"1"` in this contract. |
| `command` | string | `"gate"` or `"doctor"`. |
| `mint` | string | The mint evaluated (`gate` only). |
| `cluster` | string | e.g. `"mainnet-beta"`. |
| `elapsed_ms` | number | Wall-clock milliseconds the command took. |
| `slot` | number \| null | Chain slot the facts were observed at; `null` when no facts were read. |
| `data_as_of` | string | ISO-8601 observation timestamp. On a cached/short-TTL report (later steps) this is the **original** observation time, never the replay time. |

## 3. Gate report object

```jsonc
{
  "schema_version": "1", "command": "gate", "mint": "<base58>",
  "cluster": "mainnet-beta", "elapsed_ms": 812, "slot": 474601276,
  "data_as_of": "2026-11-27T15:30:00.000Z",
  "endpoint": { "host": "api.mainnet-beta.solana.com", "kind": "public" },
  "policy":   { "name": "balanced", "source": "preset:balanced" },
  "verdict":  { "decision": "block", "reasons": [ /* §4 */ ], "headline": "BLOCK — …" },
  "score": 0, "band": "LOWER OBSERVED RISK",
  "gate": "BLOCK", "gates_fired": ["mintAuthorityActive"],
  "flags": [ { "key": "mint-authority", "severity": "gate", "points": 0, "detail": "…" } ],
  "blacklist": { "listed": false },
  "confidence": { "level": "high|medium|low", "reasons": ["…"] },
  "facts": {
    "mint_authority_active": false, "freeze_authority_active": false,
    "top_holder_pct": 12.5, "top10_holder_pct": 40.1,
    "holder_count": 812, "supply_ui": 1000000,
    "program_id": "Tokenkeg…", "liquidity_status": "detected|not-detected|unknown"
  }
}
```

- `endpoint.kind` ∈ `public | keyed | local | custom | injected-transport`.
  A run on the **public** endpoint says so here **and** adds a reason to
  `confidence.reasons` (§10.4 honesty rule). The full endpoint URL — which
  may carry an API key — is never printed; host only.
- `score` / `band` / `gate` / `gates_fired` / `flags` are the frozen core's
  outputs, passed through unchanged. Bands: score ≥ 60 `HIGH RISK`,
  ≥ 30 `CAUTION`, else `LOWER OBSERVED RISK`. `gate` is `"BLOCK"` or
  `null`; `gates_fired` keys are the FREEZE A5 vocabulary:
  `mintAuthorityActive`, `freezeAuthorityActive`, `hasPermanentDelegate`,
  `defaultFrozen`, `nonTransferable`, `transfersPaused`.
- **FREEZE A6:** `band` is derived from the numeric score alone. A gated
  mint may therefore show `gate: "BLOCK"` beside band
  `LOWER OBSERVED RISK`. The **verdict** (§4) is decisive, not the band.

## 4. Verdict object and vocabulary

`verdict.decision` ∈ **`allow` | `warn` | `block`** (lowercase in JSON;
the one-glance line prints it uppercase).

`verdict.reasons` is an ordered array of
`{ "type": "blacklist|gate|signal|unknown|none", "key": string|null, "detail": string }`,
in decision order — blacklist first, then gates in `gates_fired` order,
then the score signal, then unknown-fact warnings. `reasons[0]` is the
top reason used by the verdict line.

**"High signal" — precise definition.** A *high signal* is the frozen
core returning band `HIGH RISK`, i.e. `score >= 60`. A *caution signal*
is band `CAUTION`, i.e. `score >= 30`. Presets and policy files express
signal behaviour as score thresholds (`block_at_score`,
`warn_at_score`), so "high signal" in preset language is exactly
`block_at_score: 60` / a warn threshold at 60.

**Mapping (gate + score + policy → decision):**

1. Mint on the blacklist → **block** (every preset, every policy).
2. Each fired gate applies its policy action (`block|warn|allow`,
   default `block`).
3. `score >= signals.block_at_score` (when set) → **block**;
   else `score >= signals.warn_at_score` (when set) → **warn**.
4. If `unknown: "warn"` and any core flag key contains `unknown`
   (authority/extension state unread) → at least **warn**
   (unknown is not a pass).
5. The decision is the strongest outcome of 1–4; if none applies,
   **allow**, with a single `type: "none"` reason.

## 5. One-glance verdict line (`--human`, stderr)

Format: `DECISION — <top reason> · score <n>/100 · band <band>`.

- **A6 rule (mandatory):** when a gate fired, the line leads with the
  decision and names the fired gate key(s) and reason(s) **before** the
  band appears; a low band never headlines a gated mint.
- Under `strict`, a non-gated HIGH-band mint blocks on the signal
  reason, and the line says so (`Score 65/100 (HIGH RISK) meets the
  policy block threshold of 60`).

## 6. Policy file format

Buyer-owned JSON. Any field may be omitted; omitted fields inherit
from the preset named by `preset`/`name` (default `balanced`).

```jsonc
{
  "name": "my-policy",
  "gates":   { "mintAuthorityActive": "block", "transfersPaused": "warn" },
  "signals": { "block_at_score": 60, "warn_at_score": 30 },
  "unknown": "warn"
}
```

- `gates`: per-gate action for any of the six A5 gate keys;
  action ∈ `block | warn | allow`. Unknown keys are rejected.
- `signals.block_at_score` / `warn_at_score`: number 0–100 or `null`
  (disabled).
- `unknown`: `warn | allow` — how unread authority/extension facts are
  treated.
- Invalid policy files fail the run with a typed error (exit 2) before
  any RPC call.

### Shipped presets (`policies/` in the product root)

| Preset | Gates | `block_at_score` | `warn_at_score` | `unknown` | Meaning |
|---|---|---|---|---|---|
| `strict` | all block | 60 | 30 | warn | Any hard gate **or high signal** blocks; caution warns. |
| `balanced` | all block | null | 30 | warn | Hard gates block, signals warn. **Zero-config default.** |
| `degen` | all block | null | null | allow | Hard gates block; almost everything else passes, verdict line still printed. |

The same three presets are built into the CLI (`--preset <name>`);
the files in `policies/` are the shareable, editable copies.

## 7. Blacklist file format

Plain text, **one mint address per line**. Blank lines and lines
starting with `#` are ignored; surrounding whitespace is trimmed.
A listed mint **blocks under every preset and every policy file**,
with a `type: "blacklist"` reason first in `verdict.reasons`.

## 8. Error taxonomy

A failure is a single JSON object on stdout with the §2 header fields
plus:

```jsonc
"error": { "kind": "<kind>", "message": "…", "fix": "…" }
```

A bot branches on `error.kind`; it never parses prose. `kind` ∈:

| Kind | When |
|---|---|
| `rate_limited` | The endpoint answered 429 / rate-limited the fetch round. |
| `rpc_unreachable` | The endpoint could not be reached, timed out, or returned an unusable response. Also used for local usage/config failures (bad policy file, unresolvable endpoint), with the message naming the local cause — the taxonomy is closed, and no chain read was attempted in that case. |
| `mint_not_found` | The account does not exist or is not a mint on this cluster. |
| `public_rpc_refused` | A mode that §10.4 refuses on public RPC was requested on a public endpoint (`gate --full` here; `batch` / `--full` deep scans in later steps). Refused **up front**, before any fetch. The fix names a free keyed endpoint. |
| `budget_exhausted` | The requested work exceeds the tier's budget (deep walks in the deep tier; a deep/`--full` mode asked of the gate tier, whose contract is one round within 2 s). |

## 9. Exit codes (gate)

| Code | Meaning |
|---|---|
| 0 | `allow`, **or** `warn` (warn is a decision, not a failure — the verdict is in the JSON). |
| 1 | `block`. |
| 2 | Error (any §8 kind). |

`doctor` exits 0 when the endpoint is reachable, 2 when it is not.

## 10. Doctor object

```jsonc
{
  "schema_version": "1", "command": "doctor", "cluster": "mainnet-beta",
  "elapsed_ms": 240, "slot": 474601276, "data_as_of": "…",
  "endpoint": { "host": "…", "kind": "public|keyed|local|custom" },
  "checks": {
    "reachable": true,
    "endpoint_kind": "public",
    "rate_limit": { "status": "ok|rate_limited|unknown", "detail": "…" },
    "get_program_accounts_permitted": true
  },
  "tiers": {
    "gate":          { "calls_per_run": 14, "rounds": 1, "runs_on_this_endpoint": true,  "note": "…" },
    "deep_scan":     { "calls_per_run": 15, "rounds": 2, "runs_on_this_endpoint": true,  "note": "…" },
    "batch_and_full":{ "runs_on_this_endpoint": false, "note": "REFUSED on public RPC (§10.4)…" },
    "watch":         { "calls_per_mint_steady_state": 5, "runs_on_this_endpoint": false, "note": "…" }
  }
}
```

Rate-limit "headroom" is reported honestly: the probe records whether
the endpoint answered without a 429 and how long it took; no numeric
headroom is invented, because endpoints do not expose one.
`get_program_accounts_permitted` is probed with a `dataSize: 0` filter
that matches nothing, so a permitted call returns an empty list.

## 11. Zero-config behaviour

- No `--policy` and no `--preset` → the **`balanced`** preset.
- No `LAUNCHGUARD_RPC_MAINNET` env var → the public RPC endpoint
  (frozen `config.js` resolution order), with §10.4 applied loudly:
  the gate tier runs, `endpoint.kind` says `"public"`, a confidence
  reason names the public endpoint, and refused modes refuse (§8).
