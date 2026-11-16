// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isUefnRepo } from "../util/isUefnProject";

describe("isUefnRepo", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lore-uefn-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("returns true when the root contains a .uefnproject file", () => {
    fs.writeFileSync(path.join(dir, "MyGame.uefnproject"), "{}");
    expect(isUefnRepo(dir)).toBe(true);
  });

  it("matches the .uefnproject extension case-insensitively", () => {
    fs.writeFileSync(path.join(dir, "MyGame.UEFNProject"), "{}");
    expect(isUefnRepo(dir)).toBe(true);
  });

  it("returns false when no .uefnproject file is present", () => {
    fs.writeFileSync(path.join(dir, "readme.txt"), "hi");
    expect(isUefnRepo(dir)).toBe(false);
  });

  it("returns false for a non-existent path", () => {
    expect(isUefnRepo(path.join(dir, "does-not-exist"))).toBe(false);
  });
});
