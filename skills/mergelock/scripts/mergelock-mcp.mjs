#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_MCP_URL = "https://mergelock.darkvectorcognition.ai/mcp";
export const MAX_DIFF_BYTES = 256_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const SAFE_REF_RE = /^[A-Za-z0-9._/-]{1,128}$/;
const MLK_KEY_RE = /^mlk_[A-Za-z0-9_-]{20,128}$/;

export function validateMcpEndpointUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || DEFAULT_MCP_URL).trim());
  } catch {
    throw new Error("Invalid MERGELOCK_MCP_URL: expected a valid HTTPS URL.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("MERGELOCK_MCP_URL must not contain embedded credentials.");
  }
  const isLoopbackHttp =
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]");
  if (parsed.protocol !== "https:" && !isLoopbackHttp) {
    throw new Error("MERGELOCK_MCP_URL must use https:// (loopback http:// is permitted for local tests only).");
  }
  return parsed.toString();
}

export function validateGitRef(ref) {
  const trimmed = String(ref ?? "").trim();
  if (
    !trimmed ||
    trimmed.startsWith("-") ||
    trimmed.includes("..") ||
    trimmed.includes("@{") ||
    trimmed.endsWith(".lock") ||
    trimmed.endsWith("/") ||
    trimmed.startsWith("/") ||
    trimmed.includes("//") ||
    !SAFE_REF_RE.test(trimmed)
  ) {
    throw new Error(`Invalid Git ref '${trimmed}'.`);
  }
  return trimmed;
}

function runGit(repoDir, args, allowExitOne = false) {
  try {
    return execFileSync("git", args, {
      cwd: repoDir,
      encoding: "buffer",
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    if (allowExitOne && err && typeof err === "object" && err.status === 1 && Buffer.isBuffer(err.stdout)) {
      return err.stdout;
    }
    const stderr =
      err && typeof err === "object" && Buffer.isBuffer(err.stderr)
        ? err.stderr.toString("utf8").trim()
        : err instanceof Error
          ? err.message
          : "git command failed";
    throw new Error(stderr || "git command failed");
  }
}

export function assertPlainUnifiedDiff(diffText) {
  if (!diffText) return;
  if (!diffText.startsWith("diff --git ")) {
    throw new Error("ANSI escape sequences or non-standard output detected in Git diff headers.");
  }
  for (const line of diffText.split("\n")) {
    if (!line) continue;
    const prefix = line[0];
    const isContentLine =
      (prefix === "+" && !line.startsWith("+++ ")) ||
      (prefix === "-" && !line.startsWith("--- ")) ||
      prefix === " " ||
      prefix === "\\";
    if (!isContentLine && line.includes("\x1b")) {
      throw new Error("ANSI escape sequences detected in Git diff headers; ensure plain unified diff output.");
    }
  }
}

export function deriveSafeRepoName(repoDir) {
  try {
    const raw = runGit(repoDir, ["remote", "get-url", "origin"]).toString("utf8").trim();
    if (raw) {
      const sshMatch = /^[^@\s]+@[^:\s]+:([^/\s]+\/[^/\s]+?)(?:\.git)?$/i.exec(raw);
      if (sshMatch && sshMatch[1]) {
        return sshMatch[1];
      }
      try {
        const u = new URL(raw);
        const parts = u.pathname
          .replace(/\.git$/i, "")
          .split("/")
          .filter(Boolean);
        if (parts.length >= 2) {
          return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
        }
      } catch {
        // Fall back to directory basename below when origin is a local filesystem path.
      }
    }
  } catch {
    // Repository has no origin remote; use folder name fallback.
  }
  const base = path.basename(path.resolve(repoDir)) || "workspace";
  return `local/${base.replace(/[^A-Za-z0-9._-]/g, "-")}`;
}

function resolveHeadShaOrNull(repoDir) {
  try {
    const out = runGit(repoDir, ["rev-parse", "--verify", "HEAD"]).toString("utf8").trim();
    return /^[0-9a-f]{40,64}$/i.test(out) ? out : null;
  } catch {
    return null;
  }
}

function buildUntrackedFilePatch(relPosixPath, contentUtf8) {
  const normalized = contentUtf8.replace(/\r\n/g, "\n");
  const hasTrailingNewline = normalized.endsWith("\n");
  const body = hasTrailingNewline ? normalized.slice(0, -1) : normalized;
  const lines = body.length === 0 && !hasTrailingNewline ? [] : body.split("\n");
  if (lines.length === 0) {
    return [
      `diff --git a/${relPosixPath} b/${relPosixPath}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/${relPosixPath}`,
      "",
    ].join("\n");
  }
  const hunkHeader = `@@ -0,0 +1,${lines.length} @@`;
  const plusLines = lines.map((l) => `+${l}`);
  if (!hasTrailingNewline) {
    plusLines.push("\\ No newline at end of file");
  }
  return [
    `diff --git a/${relPosixPath} b/${relPosixPath}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${relPosixPath}`,
    hunkHeader,
    ...plusLines,
    "",
  ].join("\n");
}

function truncateAtSafeBoundary(chunks, partialReasons) {
  let combined = chunks.filter(Boolean).join("\n");
  if (combined.length > 0 && !combined.endsWith("\n")) {
    combined += "\n";
  }
  const totalBytes = Buffer.byteLength(combined, "utf8");
  if (totalBytes <= MAX_DIFF_BYTES) {
    return combined;
  }
  partialReasons.push(`Diff exceeded ${MAX_DIFF_BYTES} bytes (${totalBytes} bytes) and was truncated at a file boundary.`);
  const fileSections = combined.split(/(?=^diff --git )/m).filter(Boolean);
  let kept = "";
  for (const section of fileSections) {
    if (Buffer.byteLength(kept + section, "utf8") > MAX_DIFF_BYTES) {
      break;
    }
    kept += section;
  }
  return kept;
}

export function captureGitDiff(options) {
  const repoDir = path.resolve(options.repoDir || ".");
  const topLevel = runGit(repoDir, ["rev-parse", "--show-toplevel"]).toString("utf8").trim();
  const repoName = deriveSafeRepoName(topLevel);
  const partialReasons = [];
  const diffFlags = [
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules=none",
    "--src-prefix=a/",
    "--dst-prefix=b/",
  ];

  if (options.baseRef) {
    const baseRef = validateGitRef(options.baseRef);
    const headSha = resolveHeadShaOrNull(topLevel);
    if (!headSha) {
      throw new Error("Cannot capture branch diff: repository HEAD has no commits yet.");
    }
    const rawBuf = runGit(topLevel, ["diff", ...diffFlags, `${baseRef}...${headSha}`, "--"]);
    const rawText = rawBuf.toString("utf8");
    assertPlainUnifiedDiff(rawText);
    const diff = truncateAtSafeBoundary([rawText], partialReasons);
    return {
      diff,
      headSha,
      repoName,
      partialReasons,
    };
  }

  const headSha = resolveHeadShaOrNull(topLevel);
  const stagedBuf = runGit(topLevel, ["diff", "--cached", ...diffFlags, "--"]);
  const unstagedBuf = runGit(topLevel, ["diff", ...diffFlags, "--"]);
  const stagedText = stagedBuf.toString("utf8");
  const unstagedText = unstagedBuf.toString("utf8");
  assertPlainUnifiedDiff(stagedText);
  assertPlainUnifiedDiff(unstagedText);

  const chunks = [];
  if (stagedText.trim().length > 0) chunks.push(stagedText.trimEnd());
  if (unstagedText.trim().length > 0) chunks.push(unstagedText.trimEnd());

  let runningBytes = chunks.reduce((acc, item) => acc + Buffer.byteLength(item, "utf8") + 1, 0);
  const untrackedRaw = runGit(topLevel, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const rawEntryBuffers = [];
  let startIdx = 0;
  for (let i = 0; i < untrackedRaw.byteLength; i++) {
    if (untrackedRaw[i] === 0) {
      if (i > startIdx) rawEntryBuffers.push(untrackedRaw.subarray(startIdx, i));
      startIdx = i + 1;
    }
  }
  if (startIdx < untrackedRaw.byteLength) {
    rawEntryBuffers.push(untrackedRaw.subarray(startIdx));
  }
  const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

  for (const rawBuf of rawEntryBuffers) {
    let relPath;
    try {
      relPath = utf8Decoder.decode(rawBuf);
    } catch {
      partialReasons.push("Skipped untracked file with non-UTF-8 path.");
      continue;
    }
    const relPosix = process.platform === "win32" ? relPath.replace(/\\/g, "/") : relPath;
    if (
      !relPosix ||
      relPosix.startsWith("/") ||
      relPosix.includes("\n") ||
      relPosix.includes("\r") ||
      relPosix.includes("\t") ||
      relPosix.includes('"') ||
      (process.platform !== "win32" && relPosix.includes("\\"))
    ) {
      partialReasons.push(`Skipped untracked path requiring quoted diff headers: ${relPosix}`);
      continue;
    }
    const absPath = path.resolve(topLevel, relPath);
    const relCheck = path.relative(topLevel, absPath);
    if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      partialReasons.push(`Skipped untracked path outside repository root: ${relPath}`);
      continue;
    }
    let stat;
    try {
      stat = fs.lstatSync(absPath);
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
      if (code === "ENOENT") {
        continue;
      }
      partialReasons.push(`Skipped untracked file whose metadata could not be inspected: ${relPath}`);
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      partialReasons.push(`Skipped non-regular untracked entry: ${relPath}`);
      continue;
    }
    if (stat.size > MAX_DIFF_BYTES) {
      partialReasons.push(`Skipped oversized untracked file (${stat.size} bytes): ${relPath}`);
      continue;
    }
    const bytes = fs.readFileSync(absPath);
    if (bytes.includes(0)) {
      partialReasons.push(`Skipped binary untracked file: ${relPath}`);
      continue;
    }
    const patch = buildUntrackedFilePatch(relPosix, bytes.toString("utf8"));
    const patchBytes = Buffer.byteLength(patch, "utf8");
    if (runningBytes + patchBytes > MAX_DIFF_BYTES) {
      partialReasons.push(`Untracked file exceeded remaining ${MAX_DIFF_BYTES}-byte diff budget: ${relPosix}`);
      continue;
    }
    chunks.push(patch.trimEnd());
    runningBytes += patchBytes + 1;
  }

  const diff = truncateAtSafeBoundary(chunks, partialReasons);
  return {
    diff,
    headSha,
    repoName,
    partialReasons,
  };
}

function parseJsonRpcEnvelope(contentType, rawBody, expectedId) {
  const lowerType = String(contentType || "").toLowerCase();
  const candidates = [];

  if (lowerType.includes("text/event-stream")) {
    const blocks = rawBody.replace(/\r\n/g, "\n").split("\n\n");
    for (const block of blocks) {
      const dataLines = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length > 0) {
        const joined = dataLines.join("\n").trim();
        if (joined) {
          candidates.push(JSON.parse(joined));
        }
      }
    }
  } else {
    const parsed = JSON.parse(rawBody);
    if (Array.isArray(parsed)) {
      candidates.push(...parsed);
    } else {
      candidates.push(parsed);
    }
  }

  const matched = candidates.find(
    (entry) => entry && typeof entry === "object" && entry.jsonrpc === "2.0" && entry.id === expectedId
  );
  if (!matched) {
    throw new Error("MCP response did not contain a matching JSON-RPC 2.0 response id.");
  }
  return matched;
}

export async function callMergeLockMcpTool({ mcpUrl, apiKey, toolName, toolArgs, fetchImpl = fetch }) {
  const validatedUrl = validateMcpEndpointUrl(mcpUrl);
  const requestId = `ml_${crypto.randomUUID()}`;
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (apiKey) {
    if (!MLK_KEY_RE.test(apiKey)) {
      throw new Error("Invalid MERGELOCK_API_KEY format: expected a validation-only mlk_... key.");
    }
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const response = await fetchImpl(validatedUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: requestId,
      method: "tools/call",
      params: {
        name: toolName,
        arguments: toolArgs,
      },
    }),
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const rawText = await response.text();
  let envelope = null;
  if (rawText.trim().length > 0) {
    try {
      envelope = parseJsonRpcEnvelope(response.headers.get("content-type"), rawText, requestId);
    } catch (parseErr) {
      if (!response.ok) {
        throw new Error(`MCP HTTP ${response.status}: ${rawText.slice(0, 240)}`);
      }
      throw parseErr;
    }
  }

  if (!response.ok) {
    const rpcMsg = envelope?.error?.message ? String(envelope.error.message) : `HTTP ${response.status}`;
    throw new Error(`MergeLock MCP error (${response.status}): ${rpcMsg}`);
  }
  if (!envelope) {
    throw new Error("Empty response from MergeLock MCP server.");
  }
  if (envelope.error) {
    throw new Error(`MergeLock RPC error (${envelope.error.code}): ${envelope.error.message}`);
  }

  const result = envelope.result;
  if (!result || typeof result !== "object") {
    throw new Error("Malformed MCP tool result.");
  }

  let payload =
    result.structuredContent && typeof result.structuredContent === "object"
      ? result.structuredContent
      : null;
  if (!payload && Array.isArray(result.content)) {
    const firstText = result.content.find((item) => item && item.type === "text" && typeof item.text === "string");
    if (firstText) {
      payload = JSON.parse(firstText.text);
    }
  }
  if (!payload || typeof payload !== "object") {
    throw new Error("MCP tool result contained no structured JSON payload.");
  }
  return {
    isError: Boolean(result.isError),
    payload,
  };
}

function parseCliArgs(argv) {
  const args = argv.slice(2);
  const subcommand = args[0] || "";
  const flags = {
    repoDir: ".",
    baseRef: null,
    prBodyFile: null,
    file: null,
  };

  for (let i = 1; i < args.length; i++) {
    const token = args[i];
    if (token === "--repo-dir" && i + 1 < args.length) {
      flags.repoDir = args[++i];
    } else if (token === "--base" && i + 1 < args.length) {
      flags.baseRef = args[++i];
    } else if (token === "--pr-body-file" && i + 1 < args.length) {
      flags.prBodyFile = args[++i];
    } else if (token === "--file" && i + 1 < args.length) {
      flags.file = args[++i];
    } else if (token === "--help" || token === "-h") {
      flags.help = true;
    } else {
      throw new Error(`Unknown or incomplete option: ${token}`);
    }
  }

  return { subcommand, flags };
}

function printUsage() {
  process.stdout.write(
    [
      "Usage:",
      "  mergelock-mcp.mjs verify-diff [--repo-dir <dir>] [--base <git-ref>] [--pr-body-file <path>]",
      "  mergelock-mcp.mjs verify-receipt --file <path>",
      "",
      "Environment:",
      "  MERGELOCK_API_KEY   Validation-only mlk_... workspace key (required for verify-diff)",
      "  MERGELOCK_MCP_URL   Override MCP endpoint (default: https://mergelock.darkvectorcognition.ai/mcp)",
      "",
    ].join("\n")
  );
}

export async function runCli(argv = process.argv, env = process.env, fetchImpl = fetch) {
  const { subcommand, flags } = parseCliArgs(argv);
  if (flags.help || !subcommand) {
    printUsage();
    return { exitCode: flags.help ? 0 : 1, output: null };
  }

  const mcpUrl = env.MERGELOCK_MCP_URL || DEFAULT_MCP_URL;

  if (subcommand === "verify-diff") {
    const apiKey = String(env.MERGELOCK_API_KEY || "").trim();
    if (!apiKey) {
      throw new Error(
        "Missing MERGELOCK_API_KEY environment variable. Issue a validation-only mlk_... key at https://mergelock.darkvectorcognition.ai/welcome."
      );
    }
    const captured = captureGitDiff({
      repoDir: flags.repoDir,
      baseRef: flags.baseRef,
    });
    if (!captured.diff.trim()) {
      if (captured.partialReasons.length > 0) {
        const output = {
          effective_verdict: "PARTIAL_CHECK",
          evaluated: false,
          partial_reasons: captured.partialReasons,
          repo_name: captured.repoName,
          head_sha: captured.headSha,
        };
        return { exitCode: 3, output };
      }
      const output = {
        effective_verdict: "NO_CHANGES",
        evaluated: false,
        partial_reasons: [],
        repo_name: captured.repoName,
        head_sha: captured.headSha,
      };
      return { exitCode: 0, output };
    }

    const prBody = flags.prBodyFile ? fs.readFileSync(path.resolve(flags.prBodyFile), "utf8") : undefined;
    const { isError, payload } = await callMergeLockMcpTool({
      mcpUrl,
      apiKey,
      toolName: "mergelock_verify_diff",
      toolArgs: {
        diff: captured.diff,
        repo_name: captured.repoName,
        ...(captured.headSha ? { head_sha: captured.headSha } : {}),
        ...(prBody !== undefined ? { pr_body: prBody } : {}),
      },
      fetchImpl,
    });

    if (isError) {
      return {
        exitCode: 1,
        output: {
          effective_verdict: "ERROR",
          ...payload,
        },
      };
    }

    if (payload.quota_exceeded) {
      return {
        exitCode: 3,
        output: {
          effective_verdict: "HELD",
          partial_reasons: captured.partialReasons,
          ...payload,
        },
      };
    }

    const rawVerdict = String(payload.verdict || "ACTION_REQUIRED");
    const isPartial = captured.partialReasons.length > 0;
    const effectiveVerdict =
      rawVerdict === "FAIL"
        ? "FAIL"
        : isPartial
          ? "PARTIAL_CHECK"
          : rawVerdict;

    const exitCode =
      effectiveVerdict === "PASS"
        ? 0
        : effectiveVerdict === "FAIL"
          ? 2
          : 3;

    return {
      exitCode,
      output: {
        effective_verdict: effectiveVerdict,
        partial_reasons: captured.partialReasons,
        ...payload,
      },
    };
  }

  if (subcommand === "verify-receipt") {
    if (!flags.file) {
      throw new Error("verify-receipt requires --file <path>.");
    }
    const parsedFile = JSON.parse(fs.readFileSync(path.resolve(flags.file), "utf8"));
    let toolArgs;
    if (Array.isArray(parsedFile)) {
      toolArgs = { receipts: parsedFile };
    } else if (
      parsedFile &&
      typeof parsedFile === "object" &&
      ("receipt" in parsedFile || "receipts" in parsedFile || "override_attestation" in parsedFile)
    ) {
      toolArgs = parsedFile;
    } else if (
      parsedFile &&
      typeof parsedFile === "object" &&
      parsedFile.schema === "mergelock-override-attestation.v1"
    ) {
      toolArgs = { override_attestation: parsedFile };
    } else {
      toolArgs = { receipt: parsedFile };
    }

    const { isError, payload } = await callMergeLockMcpTool({
      mcpUrl,
      apiKey: null,
      toolName: "mergelock_verify_receipt",
      toolArgs,
      fetchImpl,
    });
    const valid = !isError && payload.valid === true;
    return {
      exitCode: valid ? 0 : isError ? 1 : 2,
      output: payload,
    };
  }

  throw new Error(`Unknown command '${subcommand}'. Expected 'verify-diff' or 'verify-receipt'.`);
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  runCli()
    .then(({ exitCode, output }) => {
      if (output !== null) {
        process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
      }
      process.exitCode = exitCode;
    })
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`${JSON.stringify({ error: message })}\n`);
      process.exitCode = 1;
    });
}
