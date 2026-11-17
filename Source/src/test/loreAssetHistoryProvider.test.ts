// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lore } from "@lore-vcs/sdk";
import { TreeItemCollapsibleState } from "vscode";
import { LoreAssetHistoryProvider } from "../commitHistoryProvider/loreAssetHistoryProvider";
import {
  AUDITABLE_REVISION_FILE_CONTEXT,
  REVISION_FILE_CONTEXT,
  LoreCommitHistoryTreeItem,
} from "../commitHistoryProvider/loreCommitHistoryTreeItem";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import { createNullLogger } from "./vscodeMock";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import {
  commitFiles,
  createProvider,
  fakeSourceControl,
  refresh,
} from "./helpers";

const OFFLINE = { preferOffline: true } as const;

describe("LoreAssetHistoryProvider", () => {
  let repo: OfflineRepo;
  let provider: LoreLibProvider;
  let sc: ReturnType<typeof fakeSourceControl>;
  let treeProvider: LoreAssetHistoryProvider;
  let file: string;

  const emitHistory = async () =>
    treeProvider.emitCommitHistoryChanged(
      await provider.history({}, OFFLINE),
      sc
    );

  // The app refetches history after a status refresh only when the provider has
  // marked it stale, so the tests take the same path rather than refetching always.
  const refreshLikeApp = async () => {
    await refresh(provider);
    if (provider.isHistoryUpdateRequired()) {
      await emitHistory();
    }
  };

  const revisionNamed = (message: string) =>
    provider.cachedHistory()!.find((r) => r.message === message)!;

  const fileHistoryMessages = async () => {
    const [fileItem] =
      treeProvider.getChildren() as LoreCommitHistoryTreeItem[];
    const children =
      (await fileItem.getChildren()) as LoreCommitHistoryTreeItem[];
    return children.map((child) => child.label);
  };

  const syncTo = async (revision: string) => {
    await lore
      .revisionSync({ repositoryPath: repo.root, offline: true }, { revision })
      .waitAsync();
    await refreshLikeApp();
  };

  const resetBranchTo = async (revision: string) => {
    await lore
      .branchReset({ repositoryPath: repo.root, offline: true }, { revision })
      .waitAsync();
    await refreshLikeApp();
  };

  beforeEach(async () => {
    repo = await makeOfflineRepo();
    provider = createProvider(repo.root);
    [file] = await commitFiles(provider, repo, { "a.verse": "1\n" }, "c1");
    await commitFiles(provider, repo, { "a.verse": "22\n" }, "c2");
    await commitFiles(provider, repo, { "a.verse": "333\n" }, "c3");
    sc = fakeSourceControl(provider, repo.root);
    treeProvider = new LoreAssetHistoryProvider(createNullLogger() as any);
    treeProvider.emitFilePathChanged(
      file,
      sc,
      TreeItemCollapsibleState.Expanded
    );
    await emitHistory();
  });

  afterEach(async () => {
    treeProvider.dispose();
    provider.dispose();
    await repo.dispose();
  });

  it("drops file revisions a branch reset replaced", async () => {
    expect(await fileHistoryMessages()).toEqual(["c3", "c2", "c1"]);
    const c1 = revisionNamed("c1");

    await resetBranchTo(c1.hash);
    await commitFiles(provider, repo, { "a.verse": "2\n" }, "c2 reworked");
    await refreshLikeApp();

    expect(await fileHistoryMessages()).toEqual(["c2 reworked", "c1"]);
  });

  it("drops file revisions a branch reset replaced after syncing back first", async () => {
    expect(await fileHistoryMessages()).toEqual(["c3", "c2", "c1"]);
    const c1 = revisionNamed("c1");

    await syncTo(c1.hash);
    expect(await fileHistoryMessages()).toEqual(["c3", "c2", "c1"]);

    await resetBranchTo(c1.hash);

    expect(await fileHistoryMessages()).toEqual(["c1"]);
  });

  it("marks every entry as a revision file, and all but a deletion as auditable", async () => {
    fs.unlinkSync(file);
    await provider.stage([file]);
    await provider.commit("deleted");
    await refreshLikeApp();

    const [fileItem] =
      treeProvider.getChildren() as LoreCommitHistoryTreeItem[];
    const children =
      (await fileItem.getChildren()) as LoreCommitHistoryTreeItem[];

    expect(children.map((child) => [child.label, child.contextValue])).toEqual([
      ["deleted", REVISION_FILE_CONTEXT],
      ["c3", AUDITABLE_REVISION_FILE_CONTEXT],
      ["c2", AUDITABLE_REVISION_FILE_CONTEXT],
      ["c1", AUDITABLE_REVISION_FILE_CONTEXT],
    ]);
  });
});
