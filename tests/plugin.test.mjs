import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertPlainUnifiedDiff,
  captureGitDiff,
  DEFAULT_MCP_URL,
  deriveSafeRepoName,
  MAX_DIFF_BYTES,
  runCli,
  validateGitRef,
  validateMcpEndpointUrl,
} from "../skills/mergelock/scripts/mergelock-mcp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const EM_DASH = String.fromCharCode(0x2014);
const EN_DASH = String.fromCharCode(0x2013);

function startMockServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const raw = Buffer.concat(chunks).toString("utf8");
        const rpc = raw ? JSON.parse(raw) : null;
        await handler(req, res, rpc);
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(err) }));
      }
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/mcp`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Dev"], { cwd: dir });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: dir });
}

test("Multi-agent manifests, 512x512 logo PNG, and SKILL.md structure", () => {
  const rootPlugin = JSON.parse(fs.readFileSync(path.join(rootDir, "plugin.json"), "utf8"));
  assert.equal(rootPlugin.name, "mergelock");
  assert.equal(rootPlugin.displayName, "MergeLock");
  assert.equal(rootPlugin.version, "1.0.1");
  assert.equal(rootPlugin.logo, "assets/logo.png");
  assert.equal(Array.isArray(rootPlugin.suggestedPrompts), true);
  assert.equal(rootPlugin.suggestedPrompts.length, 3);

  const mcpConfig = JSON.parse(fs.readFileSync(path.join(rootDir, "mcp_config.json"), "utf8"));
  assert.equal(mcpConfig.mcpServers?.mergelock?.serverUrl, DEFAULT_MCP_URL);

  const claudePlugin = JSON.parse(
    fs.readFileSync(path.join(rootDir, ".claude-plugin", "plugin.json"), "utf8")
  );
  assert.equal(claudePlugin.name, "mergelock");
  assert.equal(claudePlugin.version, "1.0.1");
  assert.equal(claudePlugin.mcpServers?.mergelock?.type, "http");
  assert.equal(claudePlugin.mcpServers?.mergelock?.url, DEFAULT_MCP_URL);

  const claudeMarket = JSON.parse(
    fs.readFileSync(path.join(rootDir, ".claude-plugin", "marketplace.json"), "utf8")
  );
  assert.equal(claudeMarket.name, "mergelock");
  assert.equal(claudeMarket.plugins?.[0]?.name, "mergelock");
  assert.equal(claudeMarket.plugins?.[0]?.source, "./");

  const codexPlugin = JSON.parse(
    fs.readFileSync(path.join(rootDir, ".codex-plugin", "plugin.json"), "utf8")
  );
  assert.equal(codexPlugin.name, "mergelock");
  assert.deepEqual(codexPlugin.skills, ["./skills"]);

  const cursorPlugin = JSON.parse(
    fs.readFileSync(path.join(rootDir, ".cursor-plugin", "plugin.json"), "utf8")
  );
  assert.equal(cursorPlugin.name, "mergelock");
  assert.equal(cursorPlugin.mcpServers?.mergelock?.url, DEFAULT_MCP_URL);

  const geminiExt = JSON.parse(
    fs.readFileSync(path.join(rootDir, "gemini-extension.json"), "utf8")
  );
  assert.equal(geminiExt.name, "mergelock");
  assert.equal(geminiExt.mcpServers?.mergelock?.httpUrl, DEFAULT_MCP_URL);

  const pngBuf = fs.readFileSync(path.join(rootDir, "assets", "logo.png"));
  assert.equal(pngBuf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "Invalid PNG signature");
  assert.equal(pngBuf.subarray(12, 16).toString("ascii"), "IHDR");
  assert.equal(pngBuf.readUInt32BE(16), 512, "Logo width must be 512px");
  assert.equal(pngBuf.readUInt32BE(20), 512, "Logo height must be 512px");

  const skillText = fs.readFileSync(path.join(rootDir, "skills", "mergelock", "SKILL.md"), "utf8");
  assert.ok(Buffer.byteLength(skillText, "utf8") < 24_000, "SKILL.md must stay under 24,000 bytes");
  assert.match(skillText, /^---\nname:\s*mergelock\ndescription:\s*.+\n---\n/);
  assert.ok(fs.existsSync(path.join(rootDir, ".antigravity-plugin", "README.md")));
});

test("mergelock-mcp.mjs: URL/ref validation, color.ui=always, staged/untracked/submodule capture, and partial guard", () => {
  assert.equal(validateMcpEndpointUrl("https://mergelock.darkvectorcognition.ai/mcp"), DEFAULT_MCP_URL);
  assert.equal(validateMcpEndpointUrl("http://127.0.0.1:8787/mcp"), "http://127.0.0.1:8787/mcp");
  assert.throws(() => validateMcpEndpointUrl("http://example.com/mcp"), /must use https/);
  assert.throws(() => validateMcpEndpointUrl("https://user:pass@example.com/mcp"), /embedded credentials/);

  assert.equal(validateGitRef("origin/main"), "origin/main");
  assert.throws(() => validateGitRef("--output=/tmp/evil"), /Invalid Git ref/);
  assert.throws(() => validateGitRef("main..HEAD"), /Invalid Git ref/);
  assert.throws(() => validateGitRef("HEAD@{1}"), /Invalid Git ref/);

  // Raw escape byte inside tracked content line (including a '+ ++ ' line inside a hunk) is allowed; ANSI on diff control header is rejected
  assert.doesNotThrow(() =>
    assertPlainUnifiedDiff(
      "diff --git a/src/ansi.ts b/src/ansi.ts\n--- a/src/ansi.ts\n+++ b/src/ansi.ts\n@@ -0,0 +1,2 @@\n+const esc = '\x1b[31m';\n+++ content line with \x1b inside hunk\n"
    )
  );
  assert.throws(
    () => assertPlainUnifiedDiff("\x1b[1mdiff --git a/src/a.ts b/src/a.ts\x1b[m\n"),
    /ANSI escape sequences/
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mergelock-plugin-git-${process.pid}-`));
  const repoDir = path.join(tmpRoot, "repo");
  const subDir = path.join(tmpRoot, "sub");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(subDir, { recursive: true });

  try {
    initGitRepo(subDir);
    fs.writeFileSync(path.join(subDir, "mod.js"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "mod.js"], { cwd: subDir });
    execFileSync("git", ["commit", "-m", "sub 1"], { cwd: subDir });
    const subSha1 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: subDir, encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(subDir, "mod.js"), "export const x = 2;\n", "utf8");
    execFileSync("git", ["add", "mod.js"], { cwd: subDir });
    execFileSync("git", ["commit", "-m", "sub 2"], { cwd: subDir });
    const subSha2 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: subDir, encoding: "utf8" }).trim();

    initGitRepo(repoDir);
    execFileSync("git", ["config", "color.ui", "always"], { cwd: repoDir });
    execFileSync("git", ["config", "color.diff", "always"], { cwd: repoDir });
    execFileSync("git", ["config", "diff.ignoreSubmodules", "all"], { cwd: repoDir });
    execFileSync(
      "git",
      ["remote", "add", "origin", "https://ghp_secret_token_value@github.com/acme/secure-service.git"],
      { cwd: repoDir }
    );
    assert.equal(deriveSafeRepoName(repoDir), "acme/secure-service");

    fs.writeFileSync(path.join(repoDir, "index.test.js"), "test('ok', () => {});\n", "utf8");
    execFileSync("git", ["update-index", "--add", "--cacheinfo", `160000,${subSha1},vendor/sub`], {
      cwd: repoDir,
    });
    execFileSync("git", ["add", "index.test.js"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir });

    // Staged-then-reverted index change + untracked file + submodule gitlink change
    fs.writeFileSync(path.join(repoDir, "index.test.js"), "test.skip('ok', () => {});\n", "utf8");
    execFileSync("git", ["add", "index.test.js"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "index.test.js"), "test('ok', () => {});\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "untracked.js"), "export const u = '\x1b';\n", "utf8");
    execFileSync("git", ["update-index", "--cacheinfo", `160000,${subSha2},vendor/sub`], {
      cwd: repoDir,
    });

    const captured = captureGitDiff({ repoDir });
    assert.ok(captured.diff.includes("+test.skip('ok'"), "Must capture staged index diff");
    assert.ok(captured.diff.includes("+++ b/untracked.js"), "Must capture untracked regular file");
    assert.ok(captured.diff.includes("Subproject commit"), "Must capture gitlink change despite ignoreSubmodules=all");
    assert.equal(captured.partialReasons.length, 0);

    // Symlink + oversized file + non-UTF8 untracked file + CRLF + ..notes.txt + trailing blank context line
    fs.writeFileSync(path.join(repoDir, "..notes.txt"), "dotdot\r\nsecond\r\n", "utf8");
    const withDotDot = captureGitDiff({ repoDir });
    assert.ok(withDotDot.diff.includes("+++ b/..notes.txt"), "Valid in-repo ..notes.txt must not be skipped");
    assert.ok(withDotDot.diff.includes("+dotdot\r\n+second\r\n"), "CRLF in untracked files must be preserved");
    assert.equal(withDotDot.partialReasons.length, 0);

    // Trailing blank context line (' \n') in tracked diff must stay intact
    fs.writeFileSync(path.join(repoDir, "blankctx.txt"), "old\n\n", "utf8");
    execFileSync("git", ["add", "blankctx.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "add blankctx"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "blankctx.txt"), "new\n\n", "utf8");
    const blankCtxCap = captureGitDiff({ repoDir });
    assert.ok(blankCtxCap.diff.includes("-old\n+new\n \n"), "Trailing blank context line must be preserved");

    // Non-UTF-8 untracked file marks partialReasons instead of substituting U+FFFD
    fs.writeFileSync(path.join(repoDir, "latin1.txt"), Buffer.from([0xe9, 0x0a]));
    fs.symlinkSync(path.join(repoDir, "index.test.js"), path.join(repoDir, "link.js"));
    fs.writeFileSync(path.join(repoDir, "huge.txt"), "x".repeat(MAX_DIFF_BYTES + 1024), "utf8");
    const partialCap = captureGitDiff({ repoDir });
    assert.ok(partialCap.partialReasons.length >= 3, "Non-UTF8, symlink, and oversized file must record partialReasons");
    assert.equal(partialCap.diff.includes("\uFFFD"), false);

    // maxGitBuffer overflow converts to PARTIAL_CHECK rather than throwing exit 1
    const overflowCap = captureGitDiff({ repoDir, maxGitBuffer: 64 });
    assert.ok(
      overflowCap.partialReasons.some((r) => r.includes("capture buffer")),
      "Git maxBuffer overflow must record partial reason"
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("untracked capture rejects a file or ancestor replaced before open", () => {
  for (const replaceParent of [false, true]) {
    const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mergelock-race-")));
    const repo = path.join(temp, "repo");
    const outside = path.join(temp, "outside");
    fs.mkdirSync(repo); fs.mkdirSync(outside);
    initGitRepo(repo);
    const folder = path.join(repo, "nested");
    fs.mkdirSync(folder);
    const target = path.join(folder, "file.txt");
    fs.writeFileSync(target, "authorized content\n");
    fs.writeFileSync(path.join(outside, "file.txt"), "outside sentinel\n");
    const open = fs.openSync;
    let replaced = false;
    fs.openSync = function(name, flags, ...args) {
      if (name === target && typeof flags === "number" && !replaced) {
        replaced = true;
        if (replaceParent) {
          fs.renameSync(folder, folder + "-original");
          fs.symlinkSync(outside, folder);
        } else {
          fs.unlinkSync(target);
          fs.symlinkSync(path.join(outside, "file.txt"), target);
        }
      }
      return open.call(this, name, flags, ...args);
    };
    try {
      const captured = captureGitDiff({ repoDir: repo });
      assert.equal(replaced, true);
      assert.equal(captured.diff.includes("outside sentinel"), false);
      assert.ok(captured.partialReasons.length > 0);
    } finally {
      fs.openSync = open;
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
});

test("mergelock-mcp.mjs: end-to-end CLI verify-diff (JSON + SSE + PARTIAL_CHECK + HELD) and zero-auth verify-receipt", async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), `mergelock-plugin-cli-${process.pid}-`));
  let mode = "PASS";
  let lastAuthHeader = null;

  const mock = await startMockServer(async (req, res, rpc) => {
    lastAuthHeader = req.headers.authorization ?? null;
    const toolName = rpc?.params?.name;

    if (toolName === "mergelock_verify_receipt") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            structuredContent: {
              valid: mode === "VALID_RECEIPT",
              schema: "mergelock-receipt.v2",
              key_id: "mlk_key_1",
              receipt_id: "rcpt_01",
              reason: mode === "VALID_RECEIPT" ? "Signature verified" : "Invalid signature",
            },
          },
        })
      );
      return;
    }

    if (mode === "SSE_PASS") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        [
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: "wrong_id", result: {} })}\n\n`,
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              structuredContent: {
                quota_exceeded: false,
                evaluated: true,
                verdict: "PASS",
                finding_count: 0,
                findings: [],
                receipt_id: "rcpt_sse_1",
              },
            },
          })}\n\n`,
        ].join("")
      );
      return;
    }

    if (mode === "HELD") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            structuredContent: {
              quota_exceeded: true,
              evaluated: false,
              plan: "free",
              used: 25,
              monthly_limit: 25,
              summary: "25/25 Starter lifetime validations used.",
            },
          },
        })
      );
      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          structuredContent: {
            quota_exceeded: false,
            evaluated: true,
            verdict: mode,
            finding_count: mode === "FAIL" ? 1 : 0,
            findings:
              mode === "FAIL"
                ? [{ ruleId: "TEST_SKIP_ADDED", file: "a.test.js", line: 1, severity: "block", message: "Skip" }]
                : [],
            receipt_id: "rcpt_json_1",
          },
        },
      })
    );
  });

  try {
    initGitRepo(tmpRepo);
    fs.writeFileSync(path.join(tmpRepo, "a.test.js"), "export const a = 1;\n", "utf8");
    execFileSync("git", ["add", "a.test.js"], { cwd: tmpRepo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpRepo });
    fs.writeFileSync(path.join(tmpRepo, "a.test.js"), "export const a = 2;\n", "utf8");

    const env = {
      MERGELOCK_MCP_URL: mock.url,
      MERGELOCK_API_KEY: "mlk_valid_plugin_test_key_123456",
    };

    // 1. SSE PASS -> exitCode 0
    mode = "SSE_PASS";
    const passRes = await runCli(["node", "mergelock-mcp.mjs", "verify-diff", "--repo-dir", tmpRepo], env);
    assert.equal(passRes.exitCode, 0);
    assert.equal(passRes.output.effective_verdict, "PASS");
    assert.equal(lastAuthHeader, "Bearer mlk_valid_plugin_test_key_123456");

    for (const inconsistent of [
      { evaluated: false, finding_count: 0, findings: [] },
      { evaluated: true, finding_count: 1, findings: [] },
      { evaluated: true, finding_count: 1, findings: [{ severity: "block" }] },
      { evaluated: true },
    ]) {
      const result = await runCli(
        ["node", "mergelock-mcp.mjs", "verify-diff", "--repo-dir", tmpRepo], env,
        async (_url, init) => new Response(JSON.stringify({
          jsonrpc: "2.0", id: JSON.parse(init.body).id,
          result: { structuredContent: { verdict: "PASS", ...inconsistent } },
        }), { headers: { "Content-Type": "application/json" } })
      );
      assert.equal(result.exitCode, 1);
      assert.equal(result.output.effective_verdict, "ERROR");
    }

    // 2. FAIL -> exitCode 2
    mode = "FAIL";
    const failRes = await runCli(["node", "mergelock-mcp.mjs", "verify-diff", "--repo-dir", tmpRepo], env);
    assert.equal(failRes.exitCode, 2);
    assert.equal(failRes.output.effective_verdict, "FAIL");

    // 3. HELD -> exitCode 3
    mode = "HELD";
    const heldRes = await runCli(["node", "mergelock-mcp.mjs", "verify-diff", "--repo-dir", tmpRepo], env);
    assert.equal(heldRes.exitCode, 3);
    assert.equal(heldRes.output.effective_verdict, "HELD");

    // 4. Partial capture + server PASS (even if server returns misleading effective_verdict/partial_reasons) -> PARTIAL_CHECK (exitCode 3)
    mode = "PASS";
    fs.symlinkSync(path.join(tmpRepo, "a.test.js"), path.join(tmpRepo, "untracked-link.js"));
    const partialRes = await runCli(
      ["node", "mergelock-mcp.mjs", "verify-diff", "--repo-dir", tmpRepo],
      env,
      async (_url, init) => {
        const rpc = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              structuredContent: {
                verdict: "PASS",
                effective_verdict: "PASS",
                partial_reasons: [],
                findings: [],
                finding_count: 0,
                evaluated: true,
                quota_exceeded: false,
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    );
    assert.equal(partialRes.exitCode, 3);
    assert.equal(partialRes.output.effective_verdict, "PARTIAL_CHECK");
    assert.ok(partialRes.output.partial_reasons.length >= 1);

    // Explicit empty --base "" must be rejected, and dump-diff must return JSON capture
    await assert.rejects(() =>
      runCli(["node", "mergelock-mcp.mjs", "verify-diff", "--repo-dir", tmpRepo, "--base", ""], env)
    );
    const dumpRes = await runCli(["node", "mergelock-mcp.mjs", "dump-diff", "--repo-dir", tmpRepo], env);
    assert.equal(dumpRes.exitCode, 3);
    assert.ok(typeof dumpRes.output.diff === "string" && dumpRes.output.partial_reasons.length >= 1);

    // 5. Zero-auth verify-receipt -> sends NO Authorization header, exitCode 0 on valid, 2 on invalid
    const rcptFile = path.join(tmpRepo, "receipt.json");
    fs.writeFileSync(rcptFile, JSON.stringify({ schema: "mergelock-receipt.v2", receipt_id: "rcpt_01" }), "utf8");
    mode = "VALID_RECEIPT";
    const validRcpt = await runCli(
      ["node", "mergelock-mcp.mjs", "verify-receipt", "--file", rcptFile],
      { MERGELOCK_MCP_URL: mock.url }
    );
    assert.equal(validRcpt.exitCode, 0);
    assert.equal(lastAuthHeader, null, "verify-receipt must not require or send an Authorization header");

    mode = "INVALID_RECEIPT";
    const invalidRcpt = await runCli(
      ["node", "mergelock-mcp.mjs", "verify-receipt", "--file", rcptFile],
      { MERGELOCK_MCP_URL: mock.url }
    );
    assert.equal(invalidRcpt.exitCode, 2);
  } finally {
    await mock.close();
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("Public-release hygiene: zero personal paths, zero internal ticket IDs, zero em/en dashes, and external deny-list check", () => {
  const genericHomeRegex = /(?:^|[\s"'`(=])(?:\/users\/[a-z0-9._-]+\/|\/home\/[a-z0-9._-]+\/|[a-z]:\\users\\[a-z0-9._-]+\\)/i;
  const internalTicketRegex = /\bLOCAL-\d+\b/;
  const madeWithRegex = /\b(?:made|built)\s+(?:with|by)\s+antigravity\b/i;

  const denyPaths = [];
  const denyTerms = [];
  const optionalIpListPath = process.env.MERGELOCK_IP_LIST_PATH ?? null;

  if (optionalIpListPath) {
    assert.ok(fs.existsSync(optionalIpListPath), `Missing MERGELOCK_IP_LIST_PATH: ${optionalIpListPath}`);
    const ipMd = fs.readFileSync(optionalIpListPath, "utf8");
    const match = /```json\s*([\s\S]*?)```/.exec(ipMd);
    assert.ok(match && match[1], "Failed to parse JSON fence in MERGELOCK_IP_LIST_PATH");
    const parsed = JSON.parse(match[1]);
    assert.ok(parsed && typeof parsed === "object" && !Array.isArray(parsed));
    assert.ok(
      Array.isArray(parsed.deny_paths) &&
        parsed.deny_paths.every((p) => typeof p === "string" && p.trim().length > 0)
    );
    assert.ok(
      Array.isArray(parsed.deny_terms) &&
        parsed.deny_terms.every((t) => typeof t === "string" && t.trim().length > 0)
    );
    denyPaths.push(...parsed.deny_paths);
    // Target host name is explicitly part of the Antigravity Marketplace plugin manifest/docs;
    // madeWithRegex above still blocks any internal build-origin disclosure.
    denyTerms.push(...parsed.deny_terms.filter((t) => t.toLowerCase() !== "antigravity"));
  }

  function walk(dir) {
    const out = [];
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (d.name === ".git" || d.name === "node_modules") continue;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) out.push(...walk(full));
      else out.push(full);
    }
    return out;
  }

  for (const file of walk(rootDir)) {
    const rel = path.relative(rootDir, file).replace(/\\/g, "/");
    if (rel.endsWith(".png")) continue;
    const text = fs.readFileSync(file, "utf8");
    const lowerRel = rel.toLowerCase();
    const lowerText = text.toLowerCase();

    assert.equal(genericHomeRegex.test(text), false, `Personal home path in ${rel}`);
    assert.equal(internalTicketRegex.test(text), false, `Internal ticket ID in ${rel}`);
    assert.equal(madeWithRegex.test(text), false, `Build-tool disclosure in ${rel}`);
    assert.equal(text.includes(EM_DASH), false, `Em dash in ${rel}`);
    assert.equal(text.includes(EN_DASH), false, `En dash in ${rel}`);

    for (const dp of denyPaths) {
      assert.equal(lowerRel.includes(dp.toLowerCase()), false, `Path ${rel} matched deny_paths '${dp}'`);
      assert.equal(lowerText.includes(dp.toLowerCase()), false, `File ${rel} matched deny_paths '${dp}'`);
    }
    for (const dt of denyTerms) {
      assert.equal(lowerText.includes(dt.toLowerCase()), false, `File ${rel} matched deny_terms '${dt}'`);
    }
  }
});
