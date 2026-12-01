# MergeLock for Antigravity

MergeLock is a deterministic git diff integrity clearinghouse and cryptographic Ed25519 receipt verifier (0 LLMs, 0 raw diffs stored).

When enabled in Antigravity, this plugin adds:
- The remote `mergelock` MCP server (`https://mergelock.darkvectorcognition.ai/mcp`)
- The `mergelock` skill (`skills/mergelock/SKILL.md`) with a zero-dependency Node 20+ fallback helper (`skills/mergelock/scripts/mergelock-mcp.mjs`)

## Quickstart

1. **Receipt verification (`mergelock_verify_receipt`)** works immediately with zero authentication. Paste any `mergelock-receipt` (`v1` or `v2`) JSON object, receipt chain, or override attestation and ask Antigravity to verify it against MergeLock's official Ed25519 public keys.
2. **Diff integrity pre-flight (`mergelock_verify_diff`)** evaluates staged, unstaged, untracked, or branch diffs before you open a pull request:
   - Issue a validation-only workspace key (`mlk_...`) in one click at https://mergelock.darkvectorcognition.ai/welcome
   - Add the bearer credential in Antigravity's local MCP configuration (**Customizations > Installed > MCP Servers > mergelock**, or your local user `mcp_config.json` under `headers: { "Authorization": "Bearer mlk_..." }`). Never write your `mlk_` key into this plugin repository's tracked `mcp_config.json`.
   - Alternatively, export `MERGELOCK_API_KEY="mlk_..."` in your shell environment when running the bundled helper script (`skills/mergelock/scripts/mergelock-mcp.mjs`).

## What MergeLock Checks

MergeLock evaluates unified git diffs in ephemeral memory only and checks for:
- Skipped or disabled tests and weakened assertions
- CI workflow weakening and verification bypasses
- Permissive SQL Row-Level Security (`RLS`) policies
- Exposed credentials and high-entropy secrets in added lines
- Unbacked pull request file-change claims

 Note: MergeLock performs deterministic structural and rule-based checks. It provides no semantic proof or guarantee against every possible test bypass.

## Plans

| Plan | Price | Allowance | Repository Slots | Signed Receipts |
| --- | --- | --- | --- | --- |
| **Starter** | $0 | 25 lifetime private validations (0-quota public GitHub OSS PR checks) | 1 private repository | None |
| **Workspace** | $15/mo | 1,000 monthly validations + IDE, CLI, and MCP pre-flight | 10 private repositories | None |
| **Audit Vault** | $99/mo | 10,000 monthly validations + Ed25519 `mergelock-receipt.v2`, DSSE envelopes, and `/v/mlv1...` capability links | Unlimited repositories | Included |
