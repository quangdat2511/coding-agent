# ADR 0024: Login Storage (Stage 4 Amendments)

- **Status:** Accepted (CDA-421)
- **Date:** 2026-12-29
- **Supersedes (in part):** CDA-374 rule prohibiting literal pasted API keys in the Credentials File
- **References:**
  - [ADR 0001: Tool Contracts and Safety Policy](./0001-tool-contracts-and-safety-policy.md) §8 (Credential isolation, `ask` vs `auto-approve`)
  - [ADR 0004: Package APIs and Dependency Direction](./0004-package-apis-and-dependency-direction.md) (Provider Directory, Credentials File, `coding-agent auth` CLI surface)
  - `CDA-374`, `CDA-377`, `CDA-381` (Stage 2 B4 Credentials File, locking, and OAuth refresh)
  - `CDA-360` (Key Command execution rules)
  - `CDA-409` (TUI projection kept by #14)

## Context

Stage 2 (`CDA-374`, `CDA-377`, `CDA-381`) introduced the Credentials File (`<CODING_AGENT_HOME>/credentials.json`), file-permission checks, cross-process `O_EXCL` locking, and expiring OAuth refresh. It explicitly excluded literal API-key entries. Stage 4 Group 3 (#14, `CDA-421`) extends that Credentials File without duplicating the base contracts already recorded in ADR 0001 §8 and ADR 0004.

## Decisions

### 1. Concrete `api_key` entry kind (Decision D2)

Inside the existing versioned root (`{ "version": 1, "logins": { ... } }`), a provider entry may be a concrete `api_key` object alongside the existing OAuth `permanent` and `expiring` entries:

- `kind`: `"api_key"`
- `key`: non-empty literal printable string; `!command` and `$VAR` indirection are rejected
- `metadata`: optional plain JSON object
- No other fields are allowed.

All Stage 2 file rules remain in force: `0o700` home directory, `0o600` file mode on write with explicit `chmod(0o600)` on POSIX, rejection of group- or world-readable files on POSIX, NTFS user-profile ACLs on Windows, and read-only ordinary readers that never create the file or home. Every loaded or entered secret (`api_key.key`, `oauth.access`, `oauth.refresh`) is registered in `AddOnlyRedactor` and never injected into child environments.

The glossary keeps the Stage 2 name **Credentials File** (Decision D1) and extends **Provider Login** to cover `api_key` entries. No **Login File** entry is added.

### 2. Lock-free bigint `stat` revision caching

Readers inspect `stat(path, { bigint: true })` and cache parsed results keyed by `dev:ino:size:mtimeNs:ctimeNs`. On a cache hit, the file is not opened or re-parsed. On a miss, concurrent in-process reloads for the same `(path, revision)` coalesce onto one handle read. Regular-file checks, the `1 MiB` size limit, strict UTF-8 decoding, and `ENOENT` read-only empty results are unchanged. Mutations under the shared `O_EXCL` lock (`withSettingsLock`) invalidate the cache after replace or unlink.

### 3. File-level vs per-provider error isolation

- **File-level errors** (I/O failure, non-regular file, group/world-readable POSIX mode, over `1 MiB`, invalid UTF-8, invalid JSON, duplicate keys, invalid root schema or unsupported version) prevent the entire file from loading:
  - In headless `coding-agent run` and `coding-agent auth check`, they exit `2`.
  - In interactive mode, they produce a startup notice and a non-blocking `DirectoryProblem` with `source: "login_file"`. Models File and Environment Credential providers continue working, and the file is never overwritten until fixed or removed.
- **Per-provider malformed entries** isolate failure to that provider only. That provider becomes `failing` with `source: "login"` and `failure.kind: "login_invalid"`, with **no fallback** to lower credential sources. Other valid providers in the same file continue to load normally.

### 4. Headless `coding-agent run` exit semantics

Under `"ask"`, stored Provider Logins bind at Rank 1 and refresh through `CDA-381` inside the 5-minute window. A pre-run login failure (malformed entry, expired/unrefreshable token, or refresh failure before opening the run) exits `2`; a mid-run refresh failure after the run has opened exits `1`. Under `"auto-approve"`, the Credentials File is never read and its presence exits `2`. Missing files (`ENOENT`) remain read-only for TerminalBench Evaluations.

### 5. `coding-agent auth check`

`coding-agent auth check [--provider <p>] [--model <m>] [--json] [--no-refresh]` accepts the standard Extension flags (`--repo-root`, `--extension`, `--no-extensions`). At least one of `--provider` or `--model` is required; a conflicting pair, unknown provider/model, or file-level error exits `2` (`invalid`).

- Exit codes: `0` (`ready`), `1` (`not_ready`), `2` (`invalid`).
- Default mode may refresh an expiring OAuth login within the 5-minute window (`CDA-381`) and run a Key Command (`CDA-360`: 30 s timeout, discarded stderr, refused under `"auto-approve"`).
- `--no-refresh` is strictly read-only (no network, no Key Command): an expired refreshable OAuth token reports `not_ready` with `reason: "credential_expired_refreshable"` (exit `1`); a still-valid token inside the 5-minute window reports `ready` with `note: "login_expired_refreshable"` (exit `0`); a Key Command reports `ready` with `note: "key_command_not_run"` (exit `0`).
- `--json` emits `status`, `provider`, and optional `source`, `authType`, `note`, `reason`, and `message`, redacted and never containing a secret.

### 6. Projection retained from `CDA-409`

The #14 slice retains the `CDA-409` projection responsibilities delivered by downstream tickets (`CDA-425`, `CDA-426`):

- Auth-failure indicator in the Footer for `failing` Credential Statuses.
- Startup and reload notices for Credentials File errors and invalid entries.
- `/reload` re-check of the Credentials File through the revision cache.

### 7. Amendments

On 2026-12-30, [Wayfinder: Stage 6 Group 1, RPC mode, SDK and ACP](https://datn-fit-hcmus.atlassian.net/browse/CDA-543) ([ADR 0025](./0025-rpc-mode.md), [ADR 0028](./0028-acp-agent.md)) amended this record:

- **When a Session reads the file again** (§2, §6): every Session, the TUI included, checks the
  revision before each Agent Run and before it lists models, not only on `/reload`. See ADR 0025 §9.
- **`coding-agent auth login [provider]` and `coding-agent auth logout [provider]`** (§5): the steps
  and the Model Providers of `/login` and `/logout` as plain terminal prompts. They need a terminal,
  have no flag for a key and select no model. `coding-agent acp --login` runs the same sign-in. See
  ADR 0025 §9 and ADR 0028 §10.

On 2027-01-02, [Wayfinder: Dynamic Model Catalog and Runtime Refresh](https://datn-fit-hcmus.atlassian.net/browse/CDA-686) ([ADR 0032](./0032-dynamic-model-catalog-and-runtime-refresh.md), [CDA-695](https://datn-fit-hcmus.atlassian.net/browse/CDA-695)) amended this record:

- **Credential-free Catalog Refresh and curated Subscription Login gating** (§5, §7): **Catalog
  Refresh** is strictly credential-free and `/login` / `/logout` never trigger a catalog refresh.
  **Subscription Login** eligibility remains curated-only in the bundled **Model Catalog** overlay
  (`catalog-overlays.json`) and cannot be supplied or forged by upstream refreshes or the **Models
  File**; newly refreshed unmarked models stay visible in `--all` and **Model selector** with an
  explicit refusal while per-model availability gating excludes them from **Available Models**,
  selection, **Scoped Model** cycling, **Virtual Model** `pickableModels`, and **Agent Runs**. See
  ADR 0032 §§3.3, 4.2.

## Consequences

- Existing `CDA-374`/`CDA-377`/`CDA-381` OAuth flows and locking continue to work unchanged.
- Downstream `CDA-425` (Footer auth-failure projection and `/reload` re-check) and `CDA-426` (masked API-key entry in `/login`) build directly on `saveApiKeyLogin`, `readCredentialsFile`, and the `login_file` / `login_invalid` states defined here.
