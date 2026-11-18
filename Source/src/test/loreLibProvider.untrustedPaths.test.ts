// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lore } from "@lore-vcs/sdk";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import { LoreChange, LoreChangeType } from "../loreProvider/loreProvider";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { commitFiles, createProvider, refresh } from "./helpers";

const untrusted: LoreChange[] = [
  { type: LoreChangeType.ADD, path: "../outside" },
  { type: LoreChangeType.ADD, path: ".lore/db" },
  { type: LoreChangeType.MOVE, path: "moved.verse", fromPath: "../victim" },
];

// A real repository cannot report these paths, so the parsers are wrapped to add them
// to what the library returned, the way a rogue server's revisions would.
vi.mock("../loreProvider/loreLibParsers", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../loreProvider/loreLibParsers")>();
  return {
    ...actual,
    parseLoreStatus: (...args: Parameters<typeof actual.parseLoreStatus>) => {
      const state = actual.parseLoreStatus(...args);
      return {
        ...state,
        stagedChanges: [...state.stagedChanges, ...untrusted],
        unstagedChanges: [...state.unstagedChanges, ...untrusted],
        untrackedChanges: [...state.untrackedChanges, ...untrusted],
      };
    },
    parseBranchDiff: (...args: Parameters<typeof actual.parseBranchDiff>) => {
      const diff = actual.parseBranchDiff(...args);
      return { ...diff, changes: [...diff.changes, ...untrusted] };
    },
    parsePersonalBranchDiff: (
      ...args: Parameters<typeof actual.parsePersonalBranchDiff>
    ) => {
      const diff = actual.parsePersonalBranchDiff(...args);
      return {
        added: [...diff.added, ...untrusted],
        modified: [...diff.modified, ...untrusted],
        deleted: [...diff.deleted, ...untrusted],
      };
    },
  };
});

describe("untrusted change paths", () => {
  let repo: OfflineRepo;
  let provider: LoreLibProvider;

  const allPaths = () => {
    const status = provider.status();
    return [
      ...status.stagedChanges,
      ...status.unstagedChanges,
      ...status.untrackedChanges,
    ].map((change) => change.path);
  };

  beforeEach(async () => {
    repo = await makeOfflineRepo();
    provider = createProvider(repo.root);
    await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
  });

  afterEach(async () => {
    provider.dispose();
    await repo.dispose();
  });

  it("drops them from the repository status", async () => {
    repo.writeFile("b.verse", "two\n");
    await refresh(provider);

    expect(allPaths()).toEqual(["b.verse"]);
  });

  it("drops them from the merged personal branch status", async () => {
    await lore
      .branchCreate(
        { repositoryPath: repo.root, offline: true },
        { branch: "main-untrusted", category: "personal" }
      )
      .waitAsync();
    await commitFiles(provider, repo, { "b.verse": "two\n" }, "add b");
    await refresh(provider);

    expect(allPaths()).toEqual(["b.verse"]);
  });

  it("drops them from the branch diff view", async () => {
    await lore
      .branchCreate(
        { repositoryPath: repo.root, offline: true },
        { branch: "beta" }
      )
      .waitAsync();
    await commitFiles(provider, repo, { "b.verse": "two\n" }, "add b");

    const { changes } = await provider.branchDiff("beta", "main");

    expect(changes.map((change) => change.path)).toEqual(["b.verse"]);
  });
});
