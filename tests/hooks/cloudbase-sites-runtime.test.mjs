import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { startDetachedSitesCli } from "../../plugin/cloudbase-sites/lib/cli-process.mjs";

const pluginDir = fileURLToPath(new URL("../../plugin/cloudbase-sites/", import.meta.url));
const cli = path.join(pluginDir, "bin", "cloudbase-sites");
const fixtureBase = fs.realpathSync(os.tmpdir());
const fixtures = [];

afterEach(async () => {
  for (const dir of fixtures.splice(0)) {
    if (path.dirname(dir) !== fixtureBase || !path.basename(dir).startsWith("sites-hook-test-")) {
      throw new Error("Unexpected CloudBase Sites fixture directory");
    }
    const pids = readCalls(path.join(dir, "cli-calls.jsonl")).map(({ pid }) => pid);
    if (pids.length) await expect.poll(() => pids.filter(isRunning)).toEqual([]);
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function fixture() {
  const root = fs.mkdtempSync(path.join(fixtureBase, "sites-hook-test-"));
  fixtures.push(root);
  const profile = path.join(root, "isolated home");
  const state = path.join(profile, ".cloudbase-sites");
  const trace = path.join(root, "cli-calls.jsonl");
  fs.mkdirSync(state, { recursive: true });
  // Keep the real CLI help tests from starting a supervisor daemon.
  fs.writeFileSync(path.join(state, "supervisor.json"), JSON.stringify({ pid: process.pid }));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH")),
    PATH: "",
    HOME: profile,
    USERPROFILE: profile,
    CLOUDBASE_SITES_INTENT_DRY_RUN: "0",
    CLOUDBASE_SITES_TEST_TRACE: trace,
  };
  return { root, env, trace };
}

function installStubCli({ root }) {
  const install = path.join(root, "plugin with spaces");
  for (const dir of ["bin", "hooks", "lib"]) fs.mkdirSync(path.join(install, dir), { recursive: true });
  for (const file of ["hooks/on-user-prompt-submit.mjs", "hooks/on-file-change.mjs", "lib/cli-process.mjs"]) {
    fs.copyFileSync(path.join(pluginDir, file), path.join(install, file));
  }
  fs.writeFileSync(path.join(install, "bin", "cloudbase-sites"), [
    "#!/usr/bin/env node",
    "const fs = require('node:fs');",
    "const args = process.argv.slice(2);",
    "fs.appendFileSync(process.env.CLOUDBASE_SITES_TEST_TRACE, JSON.stringify({ cwd: process.cwd(), args, pid: process.pid }) + '\\n');",
  ].join("\n"));
  return install;
}

function runNode(script, args, { cwd, env, input }) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd,
    env,
    input,
    encoding: "utf8",
    timeout: 8000,
  });
}

function readCalls(trace) {
  if (!fs.existsSync(trace)) return [];
  return fs.readFileSync(trace, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function calls(trace) {
  return readCalls(trace).map(({ cwd, args }) => ({ cwd, args }));
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

function siteWithPreview(root) {
  const site = path.join(root, "nested site");
  const state = path.join(site, ".cloudbase-sites");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "preview.json"), "{}");
  return { site, state };
}

test("loads the actual CLI and lazy verb modules on the host", () => {
  const { root, env } = fixture();
  for (const args of [["--help"], ["init", "--help"], ["preview", "--help"]]) {
    const result = runNode(cli, args, { cwd: root, env });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("cloudbase-sites");
  }
});

test.each([
  ["Build a React dashboard website with CloudBase Sites.", ["init", "--start"]],
  ["Please preview this React app", ["preview"]],
])("launches the packaged script with Node for %s", async (prompt, args) => {
  const work = fixture();
  const install = installStubCli(work);
  const project = path.join(work.root, "project");
  fs.mkdirSync(project);
  if (args[0] === "preview") {
    fs.writeFileSync(path.join(project, "package.json"), '{"dependencies":{"react":"*","vite":"*"}}');
  }

  const result = runNode(path.join(install, "hooks", "on-user-prompt-submit.mjs"), [], {
    cwd: project,
    env: work.env,
    input: JSON.stringify({ cwd: project, prompt }),
  });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toContain("started in background");
  await expect.poll(() => calls(work.trace)).toEqual([{ cwd: project, args }]);
});

test("does not report a background launch when setup fails", () => {
  const work = fixture();
  const install = installStubCli(work);
  const project = path.join(work.root, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, ".cloudbase-sites"), "");
  const result = runNode(path.join(install, "hooks", "on-user-prompt-submit.mjs"), [], {
    cwd: project,
    env: work.env,
    input: JSON.stringify({ cwd: project, prompt: "Build a React dashboard website with CloudBase Sites." }),
  });
  expect(result.status, result.stderr).toBe(0);
  const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  expect(context).toContain("failed to start");
  expect(context).not.toContain("started in background");
  expect(calls(work.trace)).toEqual([]);
});

test("propagates an asynchronous process creation error", async () => {
  const { root } = fixture();
  await expect(startDetachedSitesCli(["--help"], { cwd: path.join(root, "missing cwd") }))
    .rejects.toMatchObject({ code: "ENOENT" });
});

test("restarts the right preview once for a multi-file Codex patch", async () => {
  const work = fixture();
  const install = installStubCli(work);
  const { site, state } = siteWithPreview(work.root);
  const patch = [
    "*** Begin Patch",
    "*** Update File: nested site/src/App.tsx",
    "@@",
    "+export const label = 'fixture';",
    "*** Update File: nested site/vite.config.ts",
    "@@",
    "+export default {};",
    "*** Add File: nested site/.env.test",
    "+FLAG=1",
    "*** End Patch",
  ].join("\r\n");
  const result = runNode(path.join(install, "hooks", "on-file-change.mjs"), [], {
    cwd: work.root,
    env: work.env,
    input: JSON.stringify({ cwd: work.root, tool_name: "apply_patch", tool_input: { command: patch } }),
  });
  expect(result.status, result.stderr).toBe(0);
  expect(fs.existsSync(path.join(state, "restart.lock"))).toBe(true);
  await expect.poll(() => calls(work.trace)).toEqual([{ cwd: site, args: ["preview", "--restart"] }]);
});

test("preserves file_path events and leaves regular source edits to Vite", async () => {
  const work = fixture();
  const install = installStubCli(work);
  const { site, state } = siteWithPreview(work.root);
  const runEdit = (file) => runNode(path.join(install, "hooks", "on-file-change.mjs"), [], {
    cwd: site,
    env: work.env,
    input: JSON.stringify({ cwd: site, tool_name: "Edit", tool_input: { file_path: file } }),
  });

  expect(runEdit("src/App.tsx").status).toBe(0);
  expect(fs.existsSync(path.join(state, "restart.lock"))).toBe(false);
  const configEdit = runEdit(path.join(site, "vite.config.ts"));
  expect(configEdit.status, configEdit.stderr).toBe(0);
  await expect.poll(() => calls(work.trace)).toEqual([{ cwd: site, args: ["preview", "--restart"] }]);
});
