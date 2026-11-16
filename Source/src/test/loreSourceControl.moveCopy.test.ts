// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Uri } from "vscode";
import { LoreFileDecorationProvider } from "../fileDecorationProvider/loreFileDecorationProvider";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import {
  LoreChange,
  LoreChangeType,
  LoreRevisionAsset,
} from "../loreProvider/loreProvider";
import { LoreResourceState } from "../sourceControlProvider/loreResourceState";
import { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { commitFiles, createProvider, moveFile, refresh } from "./helpers";
import { createNullLogger } from "./vscodeMock";

const stubHistoryProvider = () =>
  ({
    emitCommitHistoryChanged: () => {},
    refreshTreeItems: () => {},
    addSourceControl: () => {},
    removeSourceControl: () => {},
  }) as any;

const stubBranchListProvider = () =>
  ({
    emitBranchListChanged: () => {},
    refreshTreeItems: () => {},
    addSourceControl: () => {},
    removeSourceControl: () => {},
  }) as any;

/** Exercises how the source control view renders moves and copies. */
describe("LoreSourceControl move and copy resources", () => {
  let repo: OfflineRepo;
  let provider: LoreLibProvider;
  let sourceControl: LoreSourceControl;

  beforeEach(async () => {
    repo = await makeOfflineRepo();
    provider = createProvider(repo.root);
    await commitFiles(provider, repo, { "a.verse": "one\n" }, "add a");
    sourceControl = new LoreSourceControl(
      { subscriptions: [] } as any,
      { uri: Uri.file(repo.root), name: "repo", index: 0 } as any,
      repo.root,
      provider,
      new LoreFileDecorationProvider(new Map(), createNullLogger() as any),
      stubHistoryProvider(),
      stubHistoryProvider(),
      stubBranchListProvider(),
      createNullLogger() as any
    );
    // A scan still in flight when a test refreshes can finish last and overwrite the
    // groups with the status it read before the test changed the tree.
    await sourceControl.initialScan;
  });

  afterEach(async () => {
    sourceControl.dispose();
    // Wait for lore calls the constructor fired without awaiting (branchList,
    // status refresh) to finish before the repo is deleted; otherwise the lib
    // may still hold handles under .lore and rmSync fails on Windows.
    // postTeardownAsync() is deliberately not called: it runs lore.shutdown().
    await sourceControl.teardownAsync();
    await repo.dispose();
  });

  const groups = () => (sourceControl.getSourceControl() as any).groups;

  const resourceFor = (change: LoreChange) =>
    sourceControl.toSourceControlResourceState(
      Uri.file(repo.filePath(change.path)) as any,
      change
    ) as LoreResourceState;

  it("diffs a move against its origin at the current revision", async () => {
    await moveFile(repo, "a.verse", "b.verse", { staged: false });
    await refresh(provider);
    const change = provider
      .status()
      .unstagedChanges.find((c) => c.path === "b.verse")!;

    const [fromUri, toUri, title] = resourceFor(change).command
      .arguments as any[];

    expect(fromUri.scheme).toBe("lore");
    expect(fromUri.path).toBe("/a.verse");
    expect(fromUri.fragment).toBe(provider.status().localRevision.hash);
    expect(toUri.fsPath).toBe(repo.filePath("b.verse"));
    expect(title).toContain("a.verse");
    expect(title).toContain("(Moved)");
  });

  it("names the origin in the tooltip of a moved resource", async () => {
    await moveFile(repo, "a.verse", "b.verse", { staged: false });
    await refresh(provider);

    const [resource] = groups().workingTree
      .resourceStates as LoreResourceState[];

    expect(resource.tooltip).toBe("Moved from a.verse");
    expect(resource.resourceDecoration.tooltip).toBe("Moved from a.verse");
  });

  it("diffs a copy against the file it was copied from", () => {
    const change: LoreChange = {
      type: LoreChangeType.COPY,
      path: "c.verse",
      fromPath: "a.verse",
    };

    const [fromUri, , title] = resourceFor(change).command.arguments as any[];

    expect(fromUri.path).toBe("/a.verse");
    expect(title).toContain("(Copied)");
  });

  it("falls back to an empty-document diff when the origin is unknown", () => {
    const change: LoreChange = { type: LoreChangeType.MOVE, path: "b.verse" };

    const [fromUri, , title] = resourceFor(change).command.arguments as any[];

    expect(fromUri.path).toBe("/empty");
    expect(title).toContain("(Moved)");
  });

  const revisionAsset = (
    type: LoreChangeType,
    path: string,
    revision: string,
    fromPath = ""
  ): LoreRevisionAsset => ({
    id: `${path}:${revision}`,
    path,
    hash: "",
    size: 0,
    name: "",
    class: "",
    type,
    revision,
    fromPath,
  });

  it("diffs a committed move against the origin at the previous revision", async () => {
    await moveFile(repo, "a.verse", "b.verse", { staged: true });
    await provider.commit("move a to b");
    await refresh(provider);
    const [moved, previous] = await provider.assetHistory(
      repo.filePath("b.verse"),
      { preferOffline: true }
    );

    const [fromUri, toUri, title] =
      sourceControl.selectAssetRevisionDiffCommand(moved, previous)!
        .arguments as any[];

    expect(fromUri.scheme).toBe("lore");
    expect(fromUri.path).toBe("/a.verse");
    expect(fromUri.fragment).toBe(previous.revision);
    expect(toUri.path).toBe("/b.verse");
    expect(toUri.fragment).toBe(moved.revision);
    expect(title).toBe(
      `a.verse → b.verse: ${previous.revision} → ${moved.revision}`
    );
  });

  it("diffs a copy in a revision against the file it was copied from", () => {
    const [fromUri, toUri] = sourceControl.selectAssetRevisionDiffCommand(
      revisionAsset(LoreChangeType.COPY, "c.verse", "rev2", "a.verse"),
      revisionAsset(LoreChangeType.MODIFY, "c.verse", "rev1")
    )!.arguments as any[];

    expect(fromUri.path).toBe("/a.verse");
    expect(fromUri.fragment).toBe("rev1");
    expect(toUri.path).toBe("/c.verse");
    expect(toUri.fragment).toBe("rev2");
  });

  it("falls back to an empty-document diff for a revision move without an origin", () => {
    const [fromUri] = sourceControl.selectAssetRevisionDiffCommand(
      revisionAsset(LoreChangeType.MOVE, "b.verse", "rev2"),
      revisionAsset(LoreChangeType.MODIFY, "a.verse", "rev1")
    )!.arguments as any[];

    expect(fromUri.path).toBe("/empty");
  });

  it("falls back to an empty-document diff for a revision move without a previous revision", () => {
    const [fromUri] = sourceControl.selectAssetRevisionDiffCommand(
      revisionAsset(LoreChangeType.MOVE, "b.verse", "rev2", "a.verse"),
      null
    )!.arguments as any[];

    expect(fromUri.path).toBe("/empty");
  });

  it("groups an unstaged move with the working tree changes, not the untracked", async () => {
    await moveFile(repo, "a.verse", "b.verse", { staged: false });
    await refresh(provider);

    const { workingTree, untracked } = groups();
    expect(
      workingTree.resourceStates.map((r: LoreResourceState) => [
        r.resourceUri.fsPath,
        r.letter,
      ])
    ).toEqual([[repo.filePath("b.verse"), "V"]]);
    expect(untracked.resourceStates).toHaveLength(0);
  });

  it("reverts a copy as a tracked file", async () => {
    const revert = vi.spyOn(provider, "revert").mockResolvedValue(true);
    const revertUntracked = vi
      .spyOn(provider, "revertUntracked")
      .mockResolvedValue(true);
    groups().workingTree.resourceStates = [
      resourceFor({
        type: LoreChangeType.COPY,
        path: "c.verse",
        fromPath: "a.verse",
      }),
    ];

    await sourceControl.revertPath([repo.filePath("c.verse")]);

    expect(revert).toHaveBeenCalledWith([repo.filePath("c.verse")]);
    expect(revertUntracked).not.toHaveBeenCalled();
  });

  it("still reverts a plain add as untracked", async () => {
    const revert = vi.spyOn(provider, "revert").mockResolvedValue(true);
    const revertUntracked = vi
      .spyOn(provider, "revertUntracked")
      .mockResolvedValue(true);
    groups().untracked.resourceStates = [
      resourceFor({ type: LoreChangeType.ADD, path: "n.verse" }),
    ];

    await sourceControl.revertPath([repo.filePath("n.verse")]);

    expect(revertUntracked).toHaveBeenCalledWith([repo.filePath("n.verse")]);
    expect(revert).not.toHaveBeenCalled();
  });
});
