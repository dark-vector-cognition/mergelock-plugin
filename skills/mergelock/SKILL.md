---
name: mergelock
description: Verify git diffs for weakened tests, CI bypasses, assertion spoofing, permissive SQL RLS policies, exposed secrets, or unbacked PR claims, and cryptographically verify MergeLock Ed25519 receipts (`mergelock-receipt.v1` / `mergelock-receipt.v2`) via the MergeLock Remote MCP server or bundled Node 20+ helper. Use when the user asks to run MergeLock, pre-flight uncommitted or branch changes before opening a PR, or verify a MergeLock receipt.
---

# MergeLock

MergeLock is a deterministic git diff integrity clearinghouse (0 LLMs, 0 raw diffs stored) and Ed25519 receipt verifier at `https://mergelock.darkvectorcognition.ai/mcp`.

## 1. Choose the Execution Path

1. **Connected MCP tools available (`mergelock_verify_diff` / `mergelock_verify_receipt`):**
   - Prefer calling the host's connected MCP tools directly when they are present and authenticated in your tool list.
   - For `mergelock_verify_diff`, generate the complete unified diff payload using the same lossless capture procedure as the bundled helper (`node "<path-to-skill>/scripts/mergelock-mcp.mjs" dump-diff --repo-dir .`, or `--base <ref>` for branch diffs). That command runs `--no-color --no-ext-diff --no-textconv --ignore-submodules=none --src-prefix=a/ --dst-prefix=b/`, captures staged (`git diff --cached`), unstaged (`git diff`), and untracked regular files, verifies index consistency across reads, and outputs `{ diff, repo_name, head_sha, partial_reasons }`. If `partial_reasons` is non-empty, treat any server `PASS` as `PARTIAL_CHECK` rather than a complete pass.
2. **No connected MCP server (or auth header not configured in host):**
   - Use the bundled Node 20+ helper script located alongside this skill (`scripts/mergelock-mcp.mjs`).
   - Never pass API keys on the command line where process listings (`ps`) can expose them; read `MERGELOCK_API_KEY` from the environment.

Untracked-file capture additionally uses the bundled Python 3 reader (`scripts/read-untracked.py`) with directory-relative opens and no symlink following. Missing Python or unsupported directory-relative access yields `PARTIAL_CHECK`. No credential is passed to that reader.

## 2. Verifying a Local Working-Tree or Branch Diff

### Using the bundled helper (`scripts/mergelock-mcp.mjs`)

Check uncommitted changes (staged + unstaged + untracked regular files):

```sh
node "<path-to-skill>/scripts/mergelock-mcp.mjs" verify-diff --repo-dir .
```

Check committed branch changes against a base ref (such as `origin/main`) with an optional pull request body file:

```sh
node "<path-to-skill>/scripts/mergelock-mcp.mjs" verify-diff --repo-dir . --base origin/main --pr-body-file /path/to/pr-body.md
```

### Exit codes and verdict handling

Always inspect `effective_verdict` in the JSON output before reporting a verified pass:

- **`0` (`PASS` or `NO_CHANGES`):**
  - `effective_verdict: "PASS"` (`evaluated: true`): All evaluated diff integrity checks passed with complete diff coverage.
  - `effective_verdict: "NO_CHANGES"` (`evaluated: false`): Clean worktree or empty branch range; no diff was sent to MCP and this is not a verified `PASS`.
- **`2` (`FAIL`):** Blocking integrity findings were detected. Report every finding (`ruleId`, `file`, `line`, `severity`, `message`) accurately without hiding or rewriting any finding.
- **`3` (`ACTION_REQUIRED`, `HELD`, or `PARTIAL_CHECK`):**
  - `PARTIAL_CHECK`: Diff capture skipped files (for example symlinks or > 256,000-byte cap). Never report `PARTIAL_CHECK` as verified or clean.
  - `HELD` (`quota_exceeded: true`): Plan validation allowance is exhausted (`Starter` = 25 lifetime private validations; `Workspace` = 1,000/mo; `Audit Vault` = 10,000/mo). Share the returned `upgrade_url` and `summary` plainly.
- **`1` (Configuration or transport error):** Missing/invalid `MERGELOCK_API_KEY` (`mlk_...`), invalid Git repository, or network failure. Direct the user to https://mergelock.darkvectorcognition.ai/welcome to issue a validation-only `mlk_` workspace key if needed.

## 3. Verifying a Signed Receipt or Attestation (Zero-Auth)

`mergelock_verify_receipt` requires no API key or login.

- **Via MCP tool:** Call `mergelock_verify_receipt` with `{ "receipt": <object> }`, `{ "receipts": [<ordered chain>] }`, or `{ "override_attestation": <object> }`.
- **Via helper script:**

```sh
node "<path-to-skill>/scripts/mergelock-mcp.mjs" verify-receipt --file /path/to/receipt.json
```

Report `valid`, `schema`, `key_id`, `receipt_id`, `receipt_sha256`, and `reason` directly from the tool output. Signed `mergelock-receipt.v2` JSON payloads are included on the **Audit Vault** ($99/mo) plan; Starter ($0) and Workspace ($15/mo) return deterministic verdicts and findings with `receipt: null`.

## 4. Guardrails

- Never log, echo, or commit `mlk_...` API keys or write them into tracked repository files.
- Never claim semantic proof or complete immunity from test bypasses; MergeLock runs deterministic structural rules with 0 LLMs and 0 raw diffs stored.
- Never report a truncated, partial, or `HELD` check as `PASS`.
