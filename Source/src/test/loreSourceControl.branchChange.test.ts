// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Uri, window } from "vscode";
import { lore } from "@lore-vcs/sdk";
import { LoreFileDecorationProvider } from "../fileDecorationProvider/loreFileDecorationProvider";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import { LoreBranch } from "../loreProvider/loreProvider";
import { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { commitFiles, createProvider, refresh } from "./helpers";
import { createNullLogger } from "./vscodeMock";

const OFFLINE = { preferOffline: true } as const;

const stubHistoryProvider = () =>
  ({
    emitCommitHistoryChanged: () => {},
    refreshTreeItems: () => {},
    addSourceControl: () => {},
    removeSourceControl: () => {},
  }) as any;

/** Records the branch lists it is asked to render. */
const recordingBranchListProvider = () => {
  const emits: LoreBranch[][] = [];
  return {
    emits,
    emitBranchListChanged: (branches: LoreBranch[]) => {
      emits.push(branches);
    },
    refreshTreeItems: () => {},
    addSourceControl: () => {},
    removeSourceControl: () => {},
  };
};

const createBranch = async (root: string, branch: string) => {
  await lore
    .branchCreate({ repositoryPath: root, offline: true }, { branch })
    .waitAsync();
};

/**
 * Exercises the onLoreStatusChanged handler's branch-change path: a switch to a
 * branch already in the cached list only re-renders from the cache, while a switch
 * to a branch the cache has never seen (e.g. created through the CLI or UEFN)
 * refetches the list from the backend.
 */
describe("LoreSourceControl branch change", () => {
  let repo: OfflineRepo;
  let provider: LoreLibProvider;
  let sourceControl: LoreSourceControl;
  let branchListProvider: ReturnType<typeof recordingBranchListProvider>;

  /**
   * Constructed per test, after the cache is seeded and branchList is mocked, so
   * the constructor's own initial fetch hits the mock instead of racing the
   * assertions with a real fetch's emit. Awaits the initial scan: it is a status
   * refresh of its own, and one still in flight when the test switches branch
   * reports the same branch change a second time.
   */
  const createSourceControl = async () => {
    branchListProvider = recordingBranchListProvider();
    sourceControl = new LoreSourceControl(
      { subscriptions: [] } as any,
      { uri: Uri.file(repo.root), name: "repo", index: 0 } as any,
      repo.root,
      provider,
      new LoreFileDecorationProvider(new Map(), createNullLogger() as any),
      stubHistoryProvider(),
      stubHistoryProvider(),
      branchListProvider as any,
      createNullLogger() as any
    );
    await sourceControl.initialScan;
  };

  beforeEach(async () => {
    repo = await makeOfflineRepo();
    provider = createProvider(repo.root);
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "baseline");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    sourceControl.dispose();
    await repo.dispose();
  });

  it("re-renders from the cache when switching to a branch the cache knows", async () => {
    await createBranch(repo.root, "beta");
    await refresh(provider);
    const cached = await provider.branchList(OFFLINE);
    const branchListSpy = vi
      .spyOn(provider, "branchList")
      .mockResolvedValue([]);
    await createSourceControl();
    branchListSpy.mockClear();
    branchListProvider.emits.length = 0;

    await provider.switchBranch("main", OFFLINE);
    await refresh(provider);

    expect(branchListSpy).not.toHaveBeenCalled();
    expect(branchListProvider.emits).toEqual([cached]);
  });

  it("refetches when switching to a branch missing from the cache", async () => {
    // Seed the cache while only main exists.
    await provider.branchList(OFFLINE);
    const branchListSpy = vi
      .spyOn(provider, "branchList")
      .mockResolvedValue([]);
    await createSourceControl();
    branchListSpy.mockClear();
    branchListProvider.emits.length = 0;

    // A branch created outside the extension; branchCreate switches to it.
    await createBranch(repo.root, "cli-branch");
    await refresh(provider);

    expect(branchListSpy).toHaveBeenCalled();
    // Nothing rendered from the stale cache; the refetch's own emit renders it.
    expect(branchListProvider.emits).toEqual([]);
  });

  it("refetches the branch list on refresh", async () => {
    const branchListSpy = vi
      .spyOn(provider, "branchList")
      .mockResolvedValue([]);
    await createSourceControl();
    branchListSpy.mockClear();

    await sourceControl.refreshBranchList();

    expect(branchListSpy).toHaveBeenCalledTimes(1);
  });

  it("reports a failed refresh instead of throwing", async () => {
    const branchListSpy = vi
      .spyOn(provider, "branchList")
      .mockResolvedValue([]);
    await createSourceControl();
    branchListSpy.mockRejectedValueOnce(new Error("server unreachable"));
    const errorSpy = vi.spyOn(window, "showErrorMessage");

    await expect(sourceControl.refreshBranchList()).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("server unreachable")
    );
  });
});
