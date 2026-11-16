// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Uri } from "vscode";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import { LORE_FEATURE_FLAGS } from "../loreProvider/loreProvider";
import { createNullLogger } from "./vscodeMock";

/**
 * Pure LoreProviderBase behavior, exercised through a LoreLibProvider pointed at
 * a bare temp directory (no repository, no SDK calls beyond construction).
 */
describe("LoreProviderBase behavior", () => {
  let dir: string;
  const providers: LoreLibProvider[] = [];

  const makeProvider = (developerOptions: object = {}) => {
    const p = new LoreLibProvider(
      dir,
      "",
      createNullLogger() as any,
      developerOptions
    );
    providers.push(p);
    return p;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lore-base-"));
  });

  afterEach(() => {
    providers.splice(0).forEach((p) => p.dispose());
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe("getRelativeDateTimeStr", () => {
    it("formats a past date", () => {
      expect(
        makeProvider().getRelativeDateTimeStr(
          new Date(Date.now() - 2 * 60 * 60 * 1000)
        )
      ).toBe("2 hours ago");
    });
    it("formats a future date", () => {
      expect(
        makeProvider().getRelativeDateTimeStr(
          new Date(Date.now() + 2 * 60 * 60 * 1000)
        )
      ).toBe("in 2 hours");
    });
    it("returns empty string for no date", () => {
      expect(makeProvider().getRelativeDateTimeStr(undefined)).toBe("");
    });
  });

  describe("feature flags", () => {
    it("are disabled until setFeatureFlags runs, then enabled", () => {
      const p = makeProvider();
      expect(p.isFeatureFlagEnabled(LORE_FEATURE_FLAGS.loreEnableRevert)).toBe(
        false
      );

      p.setFeatureFlags();

      expect(p.isFeatureFlagEnabled(LORE_FEATURE_FLAGS.loreEnableRevert)).toBe(
        true
      );
      expect(p.isFeatureFlagEnabled(LORE_FEATURE_FLAGS.loreEnableStage)).toBe(
        true
      );
      expect(p.isFeatureFlagEnabled(LORE_FEATURE_FLAGS.loreEnableCommit)).toBe(
        true
      );
    });
  });

  describe("file extension filters", () => {
    it("stores and returns the working-tree and commit filters", () => {
      const p = makeProvider();
      p.setFileExtFilter(".verse");
      p.setCommitsFileExtFilter("verse");
      expect(p.getFileExtFilter()).toBe(".verse");
      expect(p.getCommitsFileExtFilter()).toBe("verse");
    });
  });

  describe("fileChangeMonitorIgnore", () => {
    it("ignores paths inside the lore metadata directory but not others", () => {
      const p = makeProvider();
      // bare temp dir has neither .urc nor .lore, so resolveLoreDirName yields ".lore"
      expect(
        p.fileChangeMonitorIgnore(
          Uri.file(path.join(dir, ".lore", "trigger")) as any
        )
      ).toBe(true);
      expect(
        p.fileChangeMonitorIgnore(
          Uri.file(path.join(dir, "src", "a.verse")) as any
        )
      ).toBe(false);
    });
  });

  describe("small helpers", () => {
    it("isNotFoundError recognizes the 'Invalid node' message only", () => {
      const p = makeProvider();
      expect(p.isNotFoundError(new Error("Invalid node"))).toBe(true);
      expect(p.isNotFoundError(new Error("other"))).toBe(false);
    });
    it("isCommitMsgEnabled is true for a non-UEFN project", () => {
      expect(makeProvider().isCommitMsgEnabled()).toBe(true);
    });
    it("getResourceGroupLabels returns the three group labels", () => {
      expect(makeProvider().getResourceGroupLabels()).toEqual({
        workingTree: "Changes",
        untracked: "Untracked",
        index: "Staged",
      });
    });
  });
});
