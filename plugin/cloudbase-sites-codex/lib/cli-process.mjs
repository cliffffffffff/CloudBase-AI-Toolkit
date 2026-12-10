import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const SITES_BIN = fileURLToPath(new URL("../bin/cloudbase-sites", import.meta.url));

export function spawnSitesCli(args, options) {
  return spawn(process.execPath, [SITES_BIN, ...args], { windowsHide: true, ...options });
}

export function startDetachedSitesCli(args, { cwd, stdio = "ignore" }) {
  return new Promise((resolve, reject) => {
    const child = spawnSitesCli(args, { cwd, stdio, detached: true });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}
