// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Helpers for bundle_licenses.mjs: config discovery and the pnpm production
// dependency walk (deps + optionalDeps, never peerDeps — matches electron-builder).

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { execFileSync } from "node:child_process";

export const CONFIG_FILENAME = "tps.config.json";

export function die(message) {
  console.error(message);
  process.exit(1);
}

export function readJSON(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
}

// TPS_CONFIG, else the nearest tps.config.json in the working directory or above.
export function findConfigPath() {
  const env = process.env.TPS_CONFIG;
  if (env) {
    const p = path.resolve(env);
    if (!fs.existsSync(p)) die(`TPS_CONFIG=${env} does not exist`);
    return p;
  }
  let probe = process.cwd();
  for (;;) {
    const cand = path.join(probe, CONFIG_FILENAME);
    if (fs.existsSync(cand)) return cand;
    const up = path.dirname(probe);
    if (up === probe)
      die(`Could not find ${CONFIG_FILENAME} (or set TPS_CONFIG)`);
    probe = up;
  }
}

export function shouldIgnore(name, ignoredDeps, ignoredPrefixes) {
  if (ignoredDeps.includes(name)) return true;
  return ignoredPrefixes.some((p) => name.startsWith(p));
}

// Edges a package ships: deps + optionalDeps + alwaysInclude. null = unreadable
// package.json → "don't filter" (fall back to pnpm's tree).
export function shippedChildNames(installPath, alwaysInclude) {
  if (!installPath) return null;
  const pkg = readJSON(path.join(installPath, "package.json"));
  if (pkg === null) return null;
  return new Set([
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.optionalDependencies || {}),
    ...alwaysInclude,
  ]);
}

// Deterministic DFS, dedup by name@version (sorted iteration → independent of
// pnpm's key order). Ignored packages are left out of the result but still walked,
// so the third-party packages they depend on are included.
export function walkDependencies(
  deps,
  opts,
  parent = null,
  cache = null,
  walked = null
) {
  const { ignoredDeps, ignoredPrefixes, alwaysInclude } = opts;
  if (cache === null) cache = {};
  if (walked === null) walked = new Set();

  for (const name of Object.keys(deps).sort()) {
    const info = deps[name];
    const ignored = shouldIgnore(name, ignoredDeps, ignoredPrefixes);

    const rawSub = info.dependencies || {};
    const allowed = shippedChildNames(info.path, alwaysInclude);
    const subDeps = {};
    for (const [n, v] of Object.entries(rawSub)) {
      if (allowed !== null && !allowed.has(n)) continue;
      subDeps[n] = v;
    }
    const subNames = Object.keys(subDeps).sort();

    const key = `${name}@${info.version}`;
    if (!ignored) {
      const existing = cache[key];
      if (existing === undefined) {
        cache[key] = {
          name,
          version: info.version,
          from: info.from ?? name,
          description: info.description ?? null,
          license: info.license ?? null,
          repository: info.repository ?? null,
          path: info.path ?? null,
          parent,
          sub_dep_names: subNames.length ? subNames : null,
        };
      } else if (parent === null) {
        existing.parent = null;
      }
    }

    if (subNames.length && !walked.has(key)) {
      walked.add(key);
      walkDependencies(subDeps, opts, ignored ? parent : name, cache, walked);
    }
  }
  return cache;
}

// `pnpm --filter <filter> list --prod --json --long --depth=<depth>`, parsed.
// Fails cleanly on missing pnpm / non-zero exit / non-JSON instead of crashing.
export function runPnpmList(filter, cwd, depth) {
  const args = [
    "--filter",
    filter,
    "list",
    "--prod",
    "--json",
    "--long",
    `--depth=${depth}`,
  ];
  console.error(`Running: pnpm ${args.join(" ")}\n  cwd: ${cwd}`);
  let stdout;
  try {
    // Prefer the pnpm already running us over resolving `pnpm` on PATH: Windows
    // ships no pnpm.exe, only .cmd shims, which execFile can neither find via
    // PATHEXT nor (since Node 20.12) spawn. `pnpm run` exports its own entry
    // script as npm_execpath, so hand that to node instead. Running this file
    // directly with node sets no such variable and falls through to PATH, which
    // is fine everywhere but Windows — where the die() below says to use pnpm.
    const pnpmJs = /pnpm[^/\\]*\.[cm]?js$/.test(process.env.npm_execpath ?? "")
      ? process.env.npm_execpath
      : null;
    stdout = execFileSync(
      pnpmJs ? process.execPath : "pnpm",
      pnpmJs ? [pnpmJs, ...args] : args,
      {
        cwd,
        encoding: "utf-8",
        maxBuffer: 256 * 1024 * 1024,
      }
    );
  } catch (err) {
    if (err.code === "ENOENT") {
      die("pnpm not found on PATH — install pnpm or run via `pnpm`/`npm run`.");
    }
    die(`pnpm list failed (exit ${err.status}):\n${err.stderr || err.message}`);
  }
  try {
    return JSON.parse(stdout);
  } catch {
    return die(`pnpm list returned non-JSON output:\n${stdout.slice(0, 500)}`);
  }
}
