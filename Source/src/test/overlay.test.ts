// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { overlay } from "../overlay/overlay";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import { createNullLogger } from "./vscodeMock";

describe("overlay (OSS build)", () => {
  describe("shouldActivate", () => {
    it("activates for non-UEFN workspaces", () => {
      expect(overlay.shouldActivate({ anyUefn: false })).toBe(true);
    });

    it("does not activate when a UEFN folder is present", () => {
      expect(overlay.shouldActivate({ anyUefn: true })).toBe(false);
    });
  });

  describe("createProvider", () => {
    let dir: string;
    const made: LoreLibProvider[] = [];

    const create = (isUefn: boolean) => {
      const p = overlay.createProvider({
        repoRootPath: dir,
        workspaceRelativePath: "",
        logger: createNullLogger() as any,
        developerOptions: {},
        isUefn,
      });
      made.push(p);
      return p;
    };

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "lore-overlay-"));
    });

    afterEach(() => {
      made.splice(0).forEach((p) => p.dispose());
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it("always returns the base provider, regardless of isUefn", () => {
      expect(create(false)).toBeInstanceOf(LoreLibProvider);
      expect(create(true)).toBeInstanceOf(LoreLibProvider);
    });
  });

  describe("buildExtraCommands", () => {
    it("registers no extra commands", () => {
      expect(
        overlay.buildExtraCommands({ pickSourceControl: async () => undefined })
      ).toEqual([]);
    });
  });
});
