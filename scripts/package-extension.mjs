#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Runs vsce over Source/ to produce the .vsix.
//
// vsce decides which node_modules ship by running
// `npm list --production` in Source/, but Source/.npmrc sets node-linker=hoisted
// (vsce validates the tree with npm, so it has to be flattened). A hoisted pnpm
// tree carries none of the metadata npm needs to tell dev from prod, so npm
// reports everything present and devDependencies end up in the package. The
// `package` scripts in the repo-root package.json compile Source/ and then prune
// it to production-only dependencies before invoking this script.
//
// The prune deletes Source's devDependencies, which would otherwise include the
// packaging tool. A successful package puts them back; a failed one leaves the
// pruned tree as it fell, since re-running the build reinstalls anyway.
//
//   pnpm package                         universal .vsix (local dev)
//   pnpm package --target win32-x64      platform-specific .vsix (CI)
//   pnpm package --out <path>            override the output path
//
// pnpm package:no-frozen-lockfile is the same thing with the installs allowed to
// update the lockfile. It exists for builds that change Source/package.json's
// dependencies before packaging, such as pinning a different @lore-vcs/sdk, so the
// committed lockfile no longer matches. Releases of this repository use pnpm package.
//
// --target stamps TargetPlatform into the manifest so VS Code serves the right
// build per platform, and names the file <name>-<target>-<version>.vsix. It does
// NOT cross-compile: the native @lore-vcs/sdk binary that ships is whichever one
// pnpm installed for the *host*, so only pass --target on a host matching it (CI
// runs one native runner per target). Local builds omit it and stay universal.
//
// Targets are vsce's own identifiers (win32-x64, linux-x64, linux-arm64,
// darwin-arm64, …), not the Rust-style triples the CI matrix uses for hosts.
//
// A host can install more than one @lore-vcs/sdk platform package: linux/arm64
// gets both the Graviton-tuned and the generic library. With --target, only the
// target's package (TARGET_SDK_PACKAGES) goes into the .vsix.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SOURCE_DIR = path.join(REPO_ROOT, "Source");
// vsce's own bin entry rather than node_modules/.bin/vsce, so it can be run as
// `node <entry>`: on Windows that path is a .cmd shim, which Node refuses to
// spawn without a shell (CVE-2024-27980, Node >= 20.12).
const VSCE_ENTRY = path.join(
  path.dirname(require.resolve("@vscode/vsce/package.json")),
  "vsce"
);
// Set by the package:no-frozen-lockfile script; only affects the restore below.
const LOCKFILE_DRIFT = "--no-frozen-lockfile";

// vsce target -> the host that installs matching @lore-vcs/sdk binaries. Since
// packaging can't cross-compile, a mismatch yields a .vsix labelled for a
// platform whose native library it doesn't contain — broken for every user who
// installs it. Warn loudly rather than fail: 'web' ships no native code, and new
// vsce targets shouldn't block a build.
const TARGET_HOSTS = {
  "win32-x64": ["win32", "x64"],
  "win32-arm64": ["win32", "arm64"],
  "linux-x64": ["linux", "x64"],
  "linux-arm64": ["linux", "arm64"],
  "linux-armhf": ["linux", "arm"],
  "alpine-x64": ["linux", "x64"],
  "alpine-arm64": ["linux", "arm64"],
  "darwin-x64": ["darwin", "x64"],
  "darwin-arm64": ["darwin", "arm64"],
};

function warnOnHostMismatch(target) {
  const expected = TARGET_HOSTS[target];
  if (!expected) return;
  const [os, cpu] = expected;
  if (os === process.platform && cpu === process.arch) return;
  console.error(
    `\nWARNING: packaging for ${target} on ${process.platform}-${process.arch}.\n` +
      `  The native @lore-vcs/sdk binary comes from the host, so this .vsix will be\n` +
      `  labelled ${target} while carrying ${process.platform}-${process.arch} binaries. Build each\n` +
      `  target on a matching host (as CI does), or omit --target for a universal build.`
  );
}

// linux-arm64 ships the generic build rather than the Graviton one: the
// Marketplace has a single linux-arm64 slot, and the Graviton library crashes on
// Arm CPUs older than Neoverse V1 (Graviton2, Ampere Altra, Raspberry Pi).
const TARGET_SDK_PACKAGES = {
  "win32-x64": "sdk-amd64-unknown-windows",
  "linux-x64": "sdk-amd64-unknown-linux",
  "linux-arm64": "sdk-arm64-unknown-linux",
  "darwin-arm64": "sdk-arm64-apple-darwin",
};

// Returns an ignore file that extends Source/.vscodeignore with the other
// installed @lore-vcs/sdk platform packages, or null when there is nothing to
// exclude. The caller removes the file's directory.
function writeTargetIgnoreFile(target) {
  const keep = TARGET_SDK_PACKAGES[target];
  if (!keep) return null;
  const scopeDir = path.join(SOURCE_DIR, "node_modules", "@lore-vcs");
  const installed = existsSync(scopeDir)
    ? readdirSync(scopeDir).filter((name) => name.startsWith("sdk-"))
    : [];
  if (!installed.includes(keep)) {
    // SDKs released before @lore-vcs/sdk-arm64-unknown-linux existed only have
    // the Graviton package for linux-arm64; excluding it would ship no library.
    console.error(
      `\nWARNING: @lore-vcs/${keep} is not installed for ${target}; packaging every\n` +
        `  installed @lore-vcs/sdk platform package (${installed.join(", ") || "none"}).`
    );
    return null;
  }
  const drop = installed.filter((name) => name !== keep);
  if (drop.length === 0) return null;

  const baseIgnore = path.join(SOURCE_DIR, ".vscodeignore");
  const lines = [
    existsSync(baseIgnore) ? readFileSync(baseIgnore, "utf8") : "",
    ...drop.map((name) => `node_modules/@lore-vcs/${name}/**`),
  ];
  const file = path.join(
    mkdtempSync(path.join(os.tmpdir(), "lore-vsce-")),
    ".vscodeignore"
  );
  writeFileSync(file, lines.join("\n") + "\n");
  console.error(
    `\n=== Exclude other @lore-vcs/sdk platform packages\n` +
      `  keep: ${keep}\n  drop: ${drop.join(", ")}`
  );
  return file;
}

// Undo the prune so the working copy has typescript, vitest, eslint and the
// rest back. Best effort: a build that produced its .vsix shouldn't fail because
// the restore didn't take. Uses the pnpm running this script via npm_execpath —
// resolving `pnpm` on PATH is unreliable on Windows, which ships only .cmd shims
// that Node can neither find via PATHEXT nor spawn directly.
function restoreDevDependencies(lockfileFlag) {
  const pnpmJs = /pnpm[^/\\]*\.[cm]?js$/.test(process.env.npm_execpath ?? "")
    ? process.env.npm_execpath
    : null;
  console.error(`\n=== Restore dev dependencies\n  cwd: Source`);
  const { status, error } = pnpmJs
    ? spawnSync(process.execPath, [pnpmJs, "install", lockfileFlag], {
        cwd: SOURCE_DIR,
        stdio: "inherit",
      })
    : { error: new Error("not run through pnpm, so pnpm's path is unknown") };
  if (!error && status === 0) return;
  console.error(
    `\nWARNING: could not restore dev dependencies` +
      (error ? `: ${error.message}.` : ` (exit ${status}).`) +
      `\nThe .vsix is fine; run \`pnpm -C Source install\` to get a dev tree back.`
  );
}

// Value of `--flag <value>`, or null when the flag is absent.
function flagValue(argv, flag) {
  const i = argv.indexOf(flag);
  if (i === -1) return null;
  const value = argv[i + 1];
  if (!value || value.startsWith("-"))
    throw new Error(`${flag} requires a value.`);
  return value;
}

function main() {
  const argv = process.argv.slice(2);
  const vsceArgs = ["package"];

  // Passed through unvalidated — vsce rejects unknown targets with the full list.
  const target = flagValue(argv, "--target");
  let ignoreFile = null;
  if (target) {
    warnOnHostMismatch(target);
    vsceArgs.push("--target", target);
    ignoreFile = writeTargetIgnoreFile(target);
    if (ignoreFile) vsceArgs.push("--ignoreFile", ignoreFile);
  }

  const out = flagValue(argv, "--out");
  if (out) vsceArgs.push("--out", path.resolve(out));

  console.error(
    `\n=== Package\n> node ${VSCE_ENTRY} ${vsceArgs.join(" ")}\n  cwd: Source`
  );
  const { status, error } = spawnSync(
    process.execPath,
    [VSCE_ENTRY, ...vsceArgs],
    { cwd: SOURCE_DIR, stdio: "inherit" }
  );
  if (ignoreFile)
    rmSync(path.dirname(ignoreFile), { recursive: true, force: true });
  if (error) throw new Error(`Package failed: ${error.message}`);
  if (status !== 0) throw new Error(`Package failed (exit ${status}).`);

  restoreDevDependencies(
    argv.includes(LOCKFILE_DRIFT) ? LOCKFILE_DRIFT : "--frozen-lockfile"
  );
}

try {
  main();
} catch (err) {
  console.error(`\n${err.message}`);
  process.exit(1);
}
