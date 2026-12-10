#!/usr/bin/env node

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { startDetachedSitesCli } from "../lib/cli-process.mjs";

const RESTART_FILE = /^(?:package\.json|tsconfig(?:\..*)?\.json|(?:vite|tailwind|postcss)\.config\..*|\.env(?:\..*)?)$/;
const PATCH_FILE_HEADER = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/;
const RESTART_DEBOUNCE_MS = 1500;

function editedPaths({ tool_name: toolName, tool_input: input }) {
  if (toolName === "apply_patch" && typeof input?.command === "string") {
    return input.command.split(/\r?\n/).flatMap((line) => {
      const match = PATCH_FILE_HEADER.exec(line);
      return match ? [match[1]] : [];
    });
  }
  return typeof input?.file_path === "string" && input.file_path ? [input.file_path] : [];
}

function findPreviewRoot(directory) {
  for (let current = directory; ; current = dirname(current)) {
    if (existsSync(join(current, ".cloudbase-sites", "preview.json"))) return current;
    if (dirname(current) === current) return null;
  }
}

function openRestartLog(file) {
  const logDir = join(process.env.HOME || homedir(), ".cloudbase-sites", "logs");
  let fd;
  try {
    mkdirSync(logDir, { recursive: true });
    fd = openSync(join(logDir, "hook-restart.log"), "a");
    writeSync(fd, `\n[${new Date().toISOString()}] restart trigger: ${file}\n`);
    return fd;
  } catch {
    if (fd !== undefined) closeSync(fd);
    return undefined;
  }
}

async function restartPreview(root, file) {
  const lock = join(root, ".cloudbase-sites", "restart.lock");
  const now = Date.now();
  const last = existsSync(lock) ? Number(readFileSync(lock, "utf8")) : 0;
  if (now - last < RESTART_DEBOUNCE_MS) return;
  writeFileSync(lock, String(now));

  const logFd = openRestartLog(file);
  try {
    await startDetachedSitesCli(["preview", "--restart"], {
      cwd: root,
      stdio: logFd === undefined ? "ignore" : ["ignore", logFd, logFd],
    });
  } finally {
    if (logFd !== undefined) closeSync(logFd);
  }
}

async function main() {
  let payload;
  try {
    payload = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return;
  }
  if (!payload || typeof payload !== "object") return;

  const cwd = [payload.tool_cwd, payload.cwd].find((value) => typeof value === "string" && value)
    ?? process.cwd();
  const sites = new Map();
  for (const file of editedPaths(payload)) {
    if (!RESTART_FILE.test(basename(file))) continue;
    const root = findPreviewRoot(dirname(resolve(cwd, file)));
    if (root && !sites.has(root)) sites.set(root, file);
  }

  for (const [root, file] of sites) {
    try {
      await restartPreview(root, file);
    } catch (error) {
      console.error(`[cloudbase-sites] preview restart failed: ${error.message}`);
    }
  }
}

await main();
