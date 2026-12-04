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
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const LOSSLESS_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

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

function runGit(repoDir, args, allowExitOne = false, maxBuffer = GIT_MAX_BUFFER) {
  try {
    return execFileSync("git", args, {
      cwd: repoDir,
      encoding: "buffer",
      maxBuffer,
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

function trimBufferToCompleteFileSections(buf) {
  if (buf.byteLength === 0) return buf;
  const marker = Buffer.from("\ndiff --git ", "utf8");
  const lastIdx = buf.lastIndexOf(marker);
  if (lastIdx > 0) {
    return buf.subarray(0, lastIdx + 1);
  }
  return Buffer.alloc(0);
}

function runGitDiffBuffer(repoDir, args, partialReasons, maxBuffer = GIT_MAX_BUFFER) {
  try {
    return execFileSync("git", args, {
      cwd: repoDir,
      encoding: "buffer",
      maxBuffer,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const isMaxBuf =
      err &&
      typeof err === "object" &&
      (err.code === "ENOBUFS" ||
        err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
        /maxBuffer/i.test(String(err.message || "")));
    if (isMaxBuf) {
      partialReasons.push(
        `Git diff output exceeded ${maxBuffer.toLocaleString("en-US")}-byte capture buffer and was truncated.`
      );
      const partialStdout = Buffer.isBuffer(err.stdout) ? err.stdout : Buffer.alloc(0);
      return trimBufferToCompleteFileSections(partialStdout);
    }
    const stderr =
      err && typeof err === "object" && Buffer.isBuffer(err.stderr)
        ? err.stderr.toString("utf8").trim()
        : err instanceof Error
          ? err.message
          : "git diff failed";
    throw new Error(stderr || "git diff failed");
  }
}

function splitDiffSectionBuffers(buf) {
  if (buf.byteLength === 0) return [];
  const startMarker = Buffer.from("diff --git ", "utf8");
  const nextMarker = Buffer.from("\ndiff --git ", "utf8");
  if (!buf.subarray(0, startMarker.byteLength).equals(startMarker)) {
    return [buf];
  }
  const sections = [];
  let pos = 0;
  while (pos < buf.byteLength) {
    const idx = buf.indexOf(nextMarker, pos);
    if (idx === -1) {
      sections.push(buf.subarray(pos));
      break;
    }
    sections.push(buf.subarray(pos, idx + 1));
    pos = idx + 1;
  }
  return sections;
}

function decodeDiffBufferLossless(buf, partialReasons) {
  if (buf.byteLength === 0) return "";
  try {
    return LOSSLESS_UTF8_DECODER.decode(buf);
  } catch {
    const sections = splitDiffSectionBuffers(buf);
    const decodedSections = [];
    for (const sec of sections) {
      try {
        decodedSections.push(LOSSLESS_UTF8_DECODER.decode(sec));
      } catch {
        partialReasons.push("Skipped diff section containing non-UTF-8 byte sequences.");
      }
    }
    return decodedSections.join("");
  }
}

export function assertPlainUnifiedDiff(diffText) {
  if (!diffText) return;
  if (!diffText.startsWith("diff --git ")) {
    throw new Error("ANSI escape sequences or non-standard output detected in Git diff headers.");
  }
  let remainingOld = 0;
  let remainingNew = 0;
  const lines = diffText.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length === 0 && i === lines.length - 1) continue;

    if (remainingOld > 0 || remainingNew > 0) {
      const prefix = line[0];
      if (prefix === "+") {
        remainingNew = Math.max(0, remainingNew - 1);
        continue;
      }
      if (prefix === "-") {
        remainingOld = Math.max(0, remainingOld - 1);
        continue;
      }
      if (prefix === " ") {
        remainingOld = Math.max(0, remainingOld - 1);
        remainingNew = Math.max(0, remainingNew - 1);
        continue;
      }
      if (prefix === "\\") {
        continue;
      }
      // Unexpected transition before hunk finished; fall through to header inspection.
      remainingOld = 0;
      remainingNew = 0;
    }

    if (line.includes("\x1b")) {
      throw new Error("ANSI escape sequences detected in Git diff headers; ensure plain unified diff output.");
    }
    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      remainingOld = hunkMatch[2] === undefined ? 1 : Number.parseInt(hunkMatch[2], 10);
      remainingNew = hunkMatch[4] === undefined ? 1 : Number.parseInt(hunkMatch[4], 10);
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
  const hasTrailingLf = contentUtf8.endsWith("\n");
  const body = hasTrailingLf ? contentUtf8.slice(0, -1) : contentUtf8;
  const lines = body.length === 0 && !hasTrailingLf ? [] : body.split("\n");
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
  if (!hasTrailingLf) {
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

function joinPreservingChunks(chunks) {
  let out = "";
  for (const chunk of chunks) {
    if (!chunk) continue;
    if (out.length > 0 && !out.endsWith("\n")) {
      out += "\n";
    }
    out += chunk;
  }
  if (out.length > 0 && !out.endsWith("\n")) {
    out += "\n";
  }
  return out;
}

function truncateAtSafeBoundary(chunks, partialReasons) {
  const combined = joinPreservingChunks(chunks);
  const totalBytes = Buffer.byteLength(combined, "utf8");
  if (totalBytes <= MAX_DIFF_BYTES) {
    return combined;
  }
  partialReasons.push(
    `Diff exceeded ${MAX_DIFF_BYTES} bytes (${totalBytes} bytes) and was truncated at a file boundary.`
  );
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

function readCheckedUntrackedFile(root, filePath, expected) {
  const relative = path.relative(root, filePath);
  const parents = [];
  let parent = root;
  for (const part of relative.split(path.sep).slice(0, -1)) {
    parent = path.join(parent, part);
    const state = fs.lstatSync(parent);
    if (!state.isDirectory() || state.isSymbolicLink()) {
      throw new Error("Untracked parent is not a regular directory.");
    }
    parents.push({ name: parent, dev: state.dev, ino: state.ino });
  }
  const actual = path.relative(fs.realpathSync(root), fs.realpathSync(filePath));
  if (actual === ".." || actual.startsWith(".." + path.sep) || path.isAbsolute(actual)) {
    throw new Error("Untracked file resolved outside the repository.");
  }
  if (typeof fs.constants.O_NOFOLLOW !== "number") {
    throw new Error("This platform cannot safely capture untracked files without symlink following.");
  }
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  const fd = fs.openSync(filePath, flags);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino || opened.size > MAX_DIFF_BYTES) {
      throw new Error("Untracked file changed before capture.");
    }
    const buffer = Buffer.alloc(MAX_DIFF_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    const after = fs.fstatSync(fd);
    const named = fs.lstatSync(filePath);
    const changed = length > MAX_DIFF_BYTES || !named.isFile() || named.isSymbolicLink() ||
      named.dev !== opened.dev || named.ino !== opened.ino ||
      after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
      length !== after.size;
    if (changed || parents.some((entry) => {
      const state = fs.lstatSync(entry.name);
      return !state.isDirectory() || state.isSymbolicLink() || state.dev !== entry.dev || state.ino !== entry.ino;
    })) {
      throw new Error("Untracked path changed during capture.");
    }
    return buffer.subarray(0, length);
  } finally {
    fs.closeSync(fd);
  }
}

export function captureGitDiff(options) {
  const repoDir = path.resolve(options.repoDir || ".");
  const maxGitBuffer = options.maxGitBuffer || GIT_MAX_BUFFER;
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

  if (options.baseRef !== undefined && options.baseRef !== null) {
    const baseRef = validateGitRef(options.baseRef);
    const headSha = resolveHeadShaOrNull(topLevel);
    if (!headSha) {
      throw new Error("Cannot capture branch diff: repository HEAD has no commits yet.");
    }
    const rawBuf = runGitDiffBuffer(
      topLevel,
      ["diff", ...diffFlags, `${baseRef}...${headSha}`, "--"],
      partialReasons,
      maxGitBuffer
    );
    const rawText = decodeDiffBufferLossless(rawBuf, partialReasons);
    assertPlainUnifiedDiff(rawText);
    const diff = truncateAtSafeBoundary(rawText.length > 0 ? [rawText] : [], partialReasons);
    return {
      diff,
      headSha,
      repoName,
      partialReasons,
    };
  }

  const headSha = resolveHeadShaOrNull(topLevel);
  const stagedBuf = runGitDiffBuffer(
    topLevel,
    ["diff", "--cached", ...diffFlags, "--"],
    partialReasons,
    maxGitBuffer
  );
  const unstagedBuf = runGitDiffBuffer(topLevel, ["diff", ...diffFlags, "--"], partialReasons, maxGitBuffer);
  const stagedRecheckBuf = runGitDiffBuffer(
    topLevel,
    ["diff", "--cached", ...diffFlags, "--"],
    partialReasons,
    maxGitBuffer
  );
  if (!stagedBuf.equals(stagedRecheckBuf)) {
    partialReasons.push(
      "Git index changed concurrently while capturing staged and unstaged diffs; re-run on a settled worktree."
    );
  }

  const stagedText = decodeDiffBufferLossless(stagedBuf, partialReasons);
  const unstagedText = decodeDiffBufferLossless(unstagedBuf, partialReasons);
  assertPlainUnifiedDiff(stagedText);
  assertPlainUnifiedDiff(unstagedText);

  const chunks = [];
  if (stagedText.length > 0) chunks.push(stagedText);
  if (unstagedText.length > 0) chunks.push(unstagedText);

  let runningBytes = Buffer.byteLength(joinPreservingChunks(chunks), "utf8");
  const untrackedRaw = runGitDiffBuffer(
    topLevel,
    ["ls-files", "--others", "--exclude-standard", "-z"],
    partialReasons,
    maxGitBuffer
  );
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

  for (const rawBuf of rawEntryBuffers) {
    let relPath;
    try {
      relPath = LOSSLESS_UTF8_DECODER.decode(rawBuf);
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
    if (relCheck === ".." || relCheck.startsWith(`..${path.sep}`) || path.isAbsolute(relCheck)) {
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
    let bytes;
    try {
      bytes = readCheckedUntrackedFile(topLevel, absPath, stat);
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
      if (code === "ENOENT") {
        continue;
      }
      partialReasons.push(`Skipped unreadable untracked file: ${relPath}`);
      continue;
    }
    if (bytes.includes(0)) {
      partialReasons.push(`Skipped binary untracked file: ${relPath}`);
      continue;
    }
    let decodedContent;
    try {
      decodedContent = LOSSLESS_UTF8_DECODER.decode(bytes);
    } catch {
      partialReasons.push(`Skipped untracked file with non-UTF-8 content: ${relPath}`);
      continue;
    }
    const patch = buildUntrackedFilePatch(relPosix, decodedContent);
    const sepBytes = chunks.length > 0 && !chunks[chunks.length - 1].endsWith("\n") ? 1 : 0;
    const patchBytes = Buffer.byteLength(patch, "utf8");
    if (runningBytes + sepBytes + patchBytes > MAX_DIFF_BYTES) {
      partialReasons.push(`Untracked file exceeded remaining ${MAX_DIFF_BYTES}-byte diff budget: ${relPosix}`);
      continue;
    }
    chunks.push(patch);
    runningBytes += sepBytes + patchBytes;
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
    hasBase: false,
    baseRef: null,
    prBodyFile: null,
    file: null,
  };

  for (let i = 1; i < args.length; i++) {
    const token = args[i];
    if (token === "--repo-dir" && i + 1 < args.length) {
      flags.repoDir = args[++i];
    } else if (token === "--base" && i + 1 < args.length) {
      flags.hasBase = true;
      flags.baseRef = validateGitRef(args[++i]);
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
      "  mergelock-mcp.mjs dump-diff [--repo-dir <dir>] [--base <git-ref>]",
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

  if (subcommand === "dump-diff") {
    const captured = captureGitDiff({
      repoDir: flags.repoDir,
      baseRef: flags.hasBase ? flags.baseRef : null,
    });
    return {
      exitCode: captured.partialReasons.length > 0 ? 3 : 0,
      output: {
        diff: captured.diff,
        repo_name: captured.repoName,
        head_sha: captured.headSha,
        partial_reasons: captured.partialReasons,
      },
    };
  }

  if (subcommand === "verify-diff") {
    const apiKey = String(env.MERGELOCK_API_KEY || "").trim();
    if (!apiKey) {
      throw new Error(
        "Missing MERGELOCK_API_KEY environment variable. Issue a validation-only mlk_... key at https://mergelock.darkvectorcognition.ai/welcome."
      );
    }
    const captured = captureGitDiff({
      repoDir: flags.repoDir,
      baseRef: flags.hasBase ? flags.baseRef : null,
    });
    if (captured.diff.length === 0) {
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
          ...payload,
          effective_verdict: "ERROR",
          partial_reasons: captured.partialReasons,
        },
      };
    }

    if (payload.quota_exceeded) {
      return {
        exitCode: 3,
        output: {
          ...payload,
          effective_verdict: "HELD",
          partial_reasons: captured.partialReasons,
        },
      };
    }

    const rawVerdict = String(payload.verdict || "ACTION_REQUIRED");
    if (rawVerdict === "PASS" && (payload.evaluated !== true ||
      !Array.isArray(payload.findings) || payload.finding_count !== payload.findings.length ||
      payload.findings.some((finding) => finding?.severity === "block"))) {
      return {
        exitCode: 1,
        output: {
          ...payload,
          effective_verdict: "ERROR",
          reason: "Inconsistent PASS response: evaluation and matching non-blocking findings are required.",
          partial_reasons: captured.partialReasons,
        },
      };
    }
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
        ...payload,
        effective_verdict: effectiveVerdict,
        partial_reasons: captured.partialReasons,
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

  throw new Error(`Unknown command '${subcommand}'. Expected 'verify-diff', 'dump-diff', or 'verify-receipt'.`);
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
