# MergeLock Plugin

Deterministic git diff integrity checks (0 LLMs, 0 raw diffs stored) and cryptographic Ed25519 receipt verification for AI coding agents and IDEs.

This single repository packages the official MergeLock Remote MCP connection (`https://mergelock.darkvectorcognition.ai/mcp`), starter prompts, and the `mergelock` agent skill (`skills/mergelock/SKILL.md`) across:
- **Antigravity** (`plugin.json`, `mcp_config.json`, `.antigravity-plugin/README.md`)
- **Claude Code** (`.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`)
- **OpenAI Codex** (`.codex-plugin/plugin.json`, `skills/mergelock/`)
- **Cursor** (`.cursor-plugin/plugin.json`, `skills/mergelock/`)
- **Gemini Extensions** (`gemini-extension.json`, `skills/mergelock/`)
- **Skills CLI (`npx skills`)** (`skills/mergelock/SKILL.md`)

> Looking for the native VS Code, Cursor, Windsurf, and VSCodium editor extension with inline Problems diagnostics and Status Bar certificates? See [`dark-vector-cognition/mergelock-vscode`](https://github.com/dark-vector-cognition/mergelock-vscode).

## Installation

| Client | Command |
| --- | --- |
| **Antigravity** | `agy plugin install https://github.com/dark-vector-cognition/mergelock-plugin` (then add `Authorization: Bearer mlk_...` in local Customizations > Installed > MCP Servers) |
| **Claude Code** | `/plugin marketplace add dark-vector-cognition/mergelock-plugin` then `/plugin install mergelock@mergelock` |
| **Claude Code (MCP with env ref)** | `claude mcp add-json mergelock '{"type":"http","url":"https://mergelock.darkvectorcognition.ai/mcp","headers":{"Authorization":"Bearer ${MERGELOCK_API_KEY}"}}' --scope user` |
| **Skills CLI (Codex, Cursor, 35+ agents)** | `npx skills add dark-vector-cognition/mergelock-plugin` |

## Authentication

- **`mergelock_verify_receipt` (Zero-Auth):** Verifies any `mergelock-receipt` (`v1` or `v2`) JSON object, receipt hash chain (up to 100 receipts), or `mergelock-override-attestation.v1` against MergeLock's official Ed25519 public keys (`https://mergelock.darkvectorcognition.ai/.well-known/mergelock-keys.json`). No account or API key is required.
- **`mergelock_verify_diff` (Workspace Key):** Evaluates unified git diffs before commit or pull request creation. Issue a validation-only `mlk_...` key in one click at https://mergelock.darkvectorcognition.ai/welcome (`mlk_` keys cannot modify billing, rotate keys, or alter repository slots).

When running in an agent environment without a native HTTP MCP client (such as standalone local Codex runs), export `MERGELOCK_API_KEY="mlk_..."` in your shell environment; the `mergelock` skill uses the bundled Node 20+ helper (`skills/mergelock/scripts/mergelock-mcp.mjs`).

Untracked-file capture also requires Python 3 with directory-relative file access. The reader opens each path component through a held directory handle without following symlinks. Missing Python support or any failed read produces `PARTIAL_CHECK`; it never becomes a clean pass. Tracked and committed diff capture remains in Git.

## Tools Provided

| Tool | Auth | Purpose |
| --- | --- | --- |
| `mergelock_verify_diff` | `Bearer mlk_...` | Evaluates a unified git diff (and optional PR body) for skipped tests, weakened assertions, CI workflow bypasses, permissive SQL RLS policies, exposed secrets, and unbacked PR file claims. |
| `mergelock_verify_receipt` | None | Cryptographically verifies a `mergelock-receipt` (`v1` or `v2`), receipt hash chain, or override attestation against official MergeLock Ed25519 keys without source code access. |

## Privacy & Scope

- **0 LLMs and 0 raw diffs stored:** Diffs are evaluated deterministically in ephemeral memory over HTTPS and discarded immediately after evaluation.
- **Honest scope:** MergeLock enforces deterministic structural and rule-based integrity checks. It provides no semantic proof or guarantee against every possible test bypass.
- **Partial local capture guard:** The bundled helper (`mergelock-mcp.mjs`) captures staged (`git diff --cached`), unstaged (`git diff`), and untracked regular files up to 256,000 bytes with `--no-color`. If any file is truncated or skipped (such as symlinks or oversized files), the helper reports `PARTIAL_CHECK` (exit code `3`) rather than a clean `PASS`.

## Plans

| Plan | Price | Allowance | Private Repository Slots | Signed Receipts |
| --- | --- | --- | --- | --- |
| **Starter** | $0 | 25 lifetime private validations (0-quota public GitHub OSS PR checks) | 1 private repository | None |
| **Workspace** | $15/mo | 1,000 monthly validations + IDE, CLI, and MCP pre-flight | 10 private repositories | None |
| **Audit Vault** | $99/mo | 10,000 monthly validations + signed Ed25519 `mergelock-receipt.v2`, DSSE envelopes, and `/v/mlv1...` capability links | Unlimited repositories | Included |

## License & Support

- License: [MIT](LICENSE)
- Privacy: https://darkvectorcognition.ai/privacy/#mergelock
- Terms: https://darkvectorcognition.ai/terms/
- Support: hello@darkvectorcognition.ai
