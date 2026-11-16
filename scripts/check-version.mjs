// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Checks that the extension version in Source/package.json follows the version of the Lore SDK it
// is built on. For @lore-vcs/sdk <major>.<minor>.<patch>, the extension is
//
//   <major>.<minor>.<patch * 100 + n>                 a release, n = 0..99 within one SDK version
//   <major>.<minor>.<patch * 100 + n>-nightly         the committed version between releases
//   <major>.<minor>.<patch * 100 + n>-nightly.<rev>   a CI build from Lore revision <rev>
//
// so the SDK version can be read from the extension version. After updating @lore-vcs/sdk, set the
// extension version to <major>.<minor>.<patch * 100>-nightly.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageJsonPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "Source",
  "package.json"
);
const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"));
const sdkPin = pkg.dependencies?.["@lore-vcs/sdk"] ?? "";
const version = pkg.version ?? "";

const fail = (message) => {
  console.error(`Source/package.json: ${message}`);
  process.exit(1);
};

const sdk = sdkPin.match(/^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/);
if (!sdk) {
  fail(`@lore-vcs/sdk must be pinned to an exact version, got '${sdkPin}'.`);
}
const [, sdkMajor, sdkMinor, sdkPatch] = sdk.map(Number);

const ext = version.match(/^(\d+)\.(\d+)\.(\d+)(?:-nightly(?:\.\d+)?)?$/);
if (!ext) {
  fail(
    `version '${version}' must be X.Y.Z, X.Y.Z-nightly or X.Y.Z-nightly.<revision>.`
  );
}
const [, major, minor, patch] = ext.map(Number);
if (
  major !== sdkMajor ||
  minor !== sdkMinor ||
  Math.floor(patch / 100) !== sdkPatch
) {
  fail(
    `version '${version}' does not match @lore-vcs/sdk ${sdkPin}. ` +
      `Expected ${sdkMajor}.${sdkMinor}.${sdkPatch * 100}-nightly after an SDK update, or ` +
      `${sdkMajor}.${sdkMinor}.<${sdkPatch} * 100 + n> with n from 0 to 99.`
  );
}
console.log(`Version ${version} matches @lore-vcs/sdk ${sdkPin}.`);
