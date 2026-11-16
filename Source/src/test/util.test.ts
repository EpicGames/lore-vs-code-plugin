// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import { commands } from "vscode";
import {
  enableFeatureFlags,
  extractFirstRow,
  removePrefix,
  substringAfterLastOccurence,
  toRepoRelativeUriPath,
} from "../util/util";

describe("removePrefix", () => {
  it("strips a leading prefix when present", () => {
    expect(removePrefix("/a/b", "/")).toBe("a/b");
    expect(removePrefix("lore/x", "lore/")).toBe("x");
  });
  it("returns the input unchanged when the prefix does not match", () => {
    expect(removePrefix("abc", "x")).toBe("abc");
  });
  it("handles an empty string", () => {
    expect(removePrefix("", "/")).toBe("");
  });
});

describe("extractFirstRow", () => {
  it("returns the first line, trimmed", () => {
    expect(extractFirstRow("first\nsecond")).toBe("first");
    expect(extractFirstRow("  hi  ")).toBe("hi");
  });
  it("returns empty string for empty input", () => {
    expect(extractFirstRow("")).toBe("");
  });
});

describe("substringAfterLastOccurence", () => {
  it("returns the tail after the last separator", () => {
    expect(substringAfterLastOccurence("a.b.c", ".")).toBe("c");
  });
  it("returns the whole string when the separator is absent", () => {
    expect(substringAfterLastOccurence("noext", ".")).toBe("noext");
  });
});

describe("toRepoRelativeUriPath", () => {
  const root = path.join(path.sep, "repo", "root");

  it("relativizes an absolute path under the repo root", () => {
    expect(toRepoRelativeUriPath(root, path.join(root, "src", "a.ts"))).toBe(
      "src/a.ts"
    );
  });

  // Regression: the diff-URI bug — an already-relative asset path must pass through
  // untouched rather than being resolved against the process cwd.
  it("passes an already-relative path through unchanged", () => {
    expect(toRepoRelativeUriPath(root, "Engine/foo/bar.ts")).toBe(
      "Engine/foo/bar.ts"
    );
  });
});

describe("enableFeatureFlags", () => {
  it("sets a context key for each flag", () => {
    const spy = vi.spyOn(commands, "executeCommand");
    enableFeatureFlags(["lore.A", "lore.B"]);
    expect(spy).toHaveBeenCalledWith("setContext", "lore.A", true);
    expect(spy).toHaveBeenCalledWith("setContext", "lore.B", true);
    spy.mockRestore();
  });
});
