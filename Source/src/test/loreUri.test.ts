// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { Uri } from "vscode";
import {
  isLoreUriActiveRevisionParam,
  isLoreUriTypeParam,
  loreEmptyResourceUri,
  loreUri,
  LoreUriType,
  parseLoreUri,
  URI_SCHEME_TECHNICAL,
} from "../util/loreUri";

describe("loreUri <-> parseLoreUri", () => {
  it("round-trips a file URI with repository, path, and revision", () => {
    const parsed = parseLoreUri(
      loreUri("repo-1", "path/to/file.verse", "rev123")
    );
    expect(parsed).toMatchObject({
      repositoryId: "repo-1",
      path: "path/to/file.verse",
      revision: "rev123",
      type: LoreUriType.FILE,
    });
  });

  it("round-trips query params", () => {
    const parsed = parseLoreUri(
      loreUri("repo-1", "a.verse", "rev", [{ key: "type", value: "M" }])
    );
    expect(parsed?.params).toContainEqual({ key: "type", value: "M" });
  });

  it("classifies a URI with an empty path as a REVISION URI", () => {
    const parsed = parseLoreUri(loreUri("repo-1", "", "rev"));
    expect(parsed?.type).toBe(LoreUriType.REVISION);
  });

  it("classifies the empty-resource URI as EMPTY and preserves its params", () => {
    const parsed = parseLoreUri(
      loreEmptyResourceUri([
        { key: "path", value: "a.verse" },
        { key: "repository", value: "repo-1" },
      ])
    );
    expect(parsed?.type).toBe(LoreUriType.EMPTY);
    expect(parsed?.repositoryId).toBe(URI_SCHEME_TECHNICAL);
    expect(parsed?.params).toContainEqual({ key: "path", value: "a.verse" });
  });

  it("returns null for a non-lore scheme", () => {
    expect(parseLoreUri(Uri.file("/some/file") as any)).toBeNull();
  });
});

describe("param type guards", () => {
  it("identifies type params", () => {
    expect(isLoreUriTypeParam({ key: "type", value: "M" })).toBe(true);
    expect(isLoreUriTypeParam({ key: "path", value: "x" })).toBe(false);
  });
  it("identifies activeRevision params", () => {
    expect(
      isLoreUriActiveRevisionParam({ key: "activeRevision", value: "latest" })
    ).toBe(true);
    expect(isLoreUriActiveRevisionParam({ key: "type", value: "M" })).toBe(
      false
    );
  });
});
