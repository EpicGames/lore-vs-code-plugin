// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Uri } from "vscode";
import { LoreQuickDiffProvider } from "../quickDiffProvider/loreQuickDiffProvider";
import { LoreUriType, parseLoreUri } from "../util/loreUri";
import { createNullLogger } from "./vscodeMock";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { commitFiles, createProvider } from "./helpers";

describe("LoreQuickDiffProvider", () => {
  let repo: OfflineRepo;
  let quickDiff: LoreQuickDiffProvider;
  let localRevision: string;

  beforeEach(async () => {
    repo = await makeOfflineRepo();
    const provider = createProvider(repo.root);
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "c1");
    localRevision = provider.status().localRevision.hash;
    quickDiff = new LoreQuickDiffProvider(
      provider,
      repo.root,
      createNullLogger() as any
    );
  });

  afterEach(async () => {
    quickDiff.dispose();
    await repo.dispose();
  });

  it("maps a workspace file path to a lore: URI at the current revision", () => {
    const original = quickDiff.provideOriginalResource!(
      Uri.file(path.join(repo.root, "a.verse")) as any,
      null
    );

    const parsed = parseLoreUri(original as any);
    expect(parsed).toMatchObject({
      path: "a.verse",
      revision: localRevision,
      type: LoreUriType.FILE,
    });
    expect(parsed?.repositoryId).toBeTruthy();
  });

  it("produces an empty-resource URI carrying its params", () => {
    const empty = quickDiff.provideEmptyResource([
      { key: "path", value: "a.verse" },
      { key: "repository", value: "repo-1" },
    ]);

    const parsed = parseLoreUri(empty);
    expect(parsed?.type).toBe(LoreUriType.EMPTY);
    expect(parsed?.params).toContainEqual({ key: "path", value: "a.verse" });
  });
});
