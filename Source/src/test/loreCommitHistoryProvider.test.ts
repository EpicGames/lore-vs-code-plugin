// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LoreCommitHistoryNode,
  LoreCommitHistoryProvider,
} from "../commitHistoryProvider/loreCommitHistoryProvider";
import {
  AUDITABLE_REVISION_FILE_CONTEXT,
  REVISION_FILE_CONTEXT,
  LoreCommitHistoryTreeItem,
} from "../commitHistoryProvider/loreCommitHistoryTreeItem";
import { LoreRepositoryTreeItem } from "../repositoryTreeItem/loreRepositoryTreeItem";
import { LoreRevision } from "../loreProvider/loreProvider";
import { createNullLogger } from "./vscodeMock";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { commitFiles, createProvider, fakeSourceControl } from "./helpers";

const labelOf = (item: LoreCommitHistoryTreeItem) => item.label as string;

describe("LoreCommitHistoryProvider", () => {
  let repo: OfflineRepo;
  let provider: ReturnType<typeof createProvider>;
  let sc: ReturnType<typeof fakeSourceControl>;
  let history: LoreRevision[];
  let treeProvider: LoreCommitHistoryProvider;

  beforeEach(async () => {
    repo = await makeOfflineRepo();
    provider = createProvider(repo.root);
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "c1");
    await commitFiles(provider, repo, { "a.verse": "22\n" }, "c2");
    await commitFiles(provider, repo, { "a.verse": "333\n" }, "c3");
    history = await provider.history({}, { preferOffline: true });
    sc = fakeSourceControl(provider, repo.root);
    treeProvider = new LoreCommitHistoryProvider(createNullLogger() as any);
  });

  afterEach(async () => {
    treeProvider.dispose();
    await repo.dispose();
  });

  it("builds a tree item per revision, newest first, with commit messages", () => {
    treeProvider.emitCommitHistoryChanged(history, sc);

    const children = treeProvider.getChildren() as LoreCommitHistoryTreeItem[];
    // newest (c3) is the active revision, prefixed with the active marker
    expect(labelOf(children[0])).toBe("» c3");
    expect(labelOf(children[1])).toBe("c2");
    expect(labelOf(children[2])).toBe("c1");
  });

  it("marks only the checked-out revision as active", () => {
    treeProvider.emitCommitHistoryChanged(history, sc);

    const children = treeProvider.getChildren() as LoreCommitHistoryTreeItem[];
    expect(children.filter((c) => c.isActiveRevision)).toHaveLength(1);
    expect(children[0].isActiveRevision).toBe(true);
  });

  it("marks each file of a revision, and all but a deletion as auditable", async () => {
    const added = repo.writeFile("b.verse", "b\n");
    fs.unlinkSync(repo.filePath("a.verse"));
    await provider.stage([added, repo.filePath("a.verse")]);
    await provider.commit("swap");
    treeProvider.emitCommitHistoryChanged(
      await provider.history({}, { preferOffline: true }),
      sc
    );

    const [revision] =
      treeProvider.getChildren() as LoreCommitHistoryTreeItem[];
    const files = (await revision.getChildren()) as LoreCommitHistoryTreeItem[];

    expect(
      Object.fromEntries(files.map((f) => [labelOf(f), f.contextValue]))
    ).toEqual({
      "a.verse": REVISION_FILE_CONTEXT,
      "b.verse": AUDITABLE_REVISION_FILE_CONTEXT,
    });
  });

  it("does not append a load-more node when the oldest revision is reached", () => {
    treeProvider.emitCommitHistoryChanged(history, sc);
    const children = treeProvider.getChildren() as LoreCommitHistoryTreeItem[];
    expect(children.map(labelOf)).not.toContain("Load more");
  });

  it("appends a load-more node when history is truncated above revision 1", () => {
    // drop the oldest revision so the last shown revisionNumber is > 1
    treeProvider.emitCommitHistoryChanged(history.slice(0, 2), sc);

    const children = treeProvider.getChildren() as LoreCommitHistoryTreeItem[];
    expect(labelOf(children[children.length - 1])).toBe("Load more");
  });
});

describe("LoreCommitHistoryProvider with several repositories", () => {
  let repo1: OfflineRepo;
  let repo2: OfflineRepo;
  let sc1: ReturnType<typeof fakeSourceControl>;
  let sc2: ReturnType<typeof fakeSourceControl>;
  let history1: LoreRevision[];
  let history2: LoreRevision[];
  let treeProvider: LoreCommitHistoryProvider;

  const rootsOf = () => treeProvider.getChildren() as LoreCommitHistoryNode[];
  const childrenOf = (node: LoreCommitHistoryNode) =>
    treeProvider.getChildren(node) as LoreCommitHistoryTreeItem[];

  beforeEach(async () => {
    repo1 = await makeOfflineRepo();
    repo2 = await makeOfflineRepo();
    const provider1 = createProvider(repo1.root);
    const provider2 = createProvider(repo2.root);
    await commitFiles(provider1, repo1, { "a.verse": "1\n" }, "first-a");
    await commitFiles(provider2, repo2, { "b.verse": "1\n" }, "first-b");
    await commitFiles(provider2, repo2, { "b.verse": "2\n" }, "second-b");
    history1 = await provider1.history({}, { preferOffline: true });
    history2 = await provider2.history({}, { preferOffline: true });
    // Registered in reverse workspace order to show the tree sorts by folder index.
    sc2 = fakeSourceControl(provider2, repo2.root, { index: 1, name: "two" });
    sc1 = fakeSourceControl(provider1, repo1.root, { index: 0, name: "one" });
    treeProvider = new LoreCommitHistoryProvider(createNullLogger() as any);
    treeProvider.addSourceControl(sc2);
    treeProvider.addSourceControl(sc1);
  });

  afterEach(async () => {
    treeProvider.dispose();
    await repo1.dispose();
    await repo2.dispose();
  });

  it("shows a node per repository in workspace order, each holding its own revisions", () => {
    treeProvider.emitCommitHistoryChanged(history2, sc2);
    treeProvider.emitCommitHistoryChanged(history1, sc1);

    const roots = rootsOf();
    expect(roots.every((r) => r instanceof LoreRepositoryTreeItem)).toBe(true);
    expect(roots.map((r) => r.label)).toEqual(["one", "two"]);
    expect(childrenOf(roots[0]).map(labelOf)).toEqual(["» first-a"]);
    expect(childrenOf(roots[1]).map(labelOf)).toEqual([
      "» second-b",
      "first-b",
    ]);
  });

  it("keeps each repository's history when the other one updates", () => {
    treeProvider.emitCommitHistoryChanged(history1, sc1);
    treeProvider.emitCommitHistoryChanged(history2, sc2);
    treeProvider.emitCommitHistoryChanged(history2, sc2);

    const [one] = rootsOf();
    expect(childrenOf(one).map(labelOf)).toEqual(["» first-a"]);
  });

  it("parents revisions to their repository node so reveal can resolve them", () => {
    treeProvider.emitCommitHistoryChanged(history1, sc1);
    const [one] = rootsOf();
    const [revision] = childrenOf(one);
    expect(revision.getParent()).toBe(one);
    expect(treeProvider.getParent!(one)).toBeNull();
  });

  it("shows an empty node for a repository whose history has not arrived yet", () => {
    treeProvider.emitCommitHistoryChanged(history1, sc1);
    const [, two] = rootsOf();
    expect(childrenOf(two)).toEqual([]);
  });

  it("tracks the loading state per repository", () => {
    // Truncate both histories above revision 1 so each gets a load-more node.
    treeProvider.emitCommitHistoryChanged(history2.slice(0, 1), sc2);
    treeProvider.emitCommitHistoryChanged(history1.slice(0, 1), sc1);
    const [one, two] = rootsOf();
    expect(labelOf(childrenOf(two).at(-1)!)).toBe("Load more");

    treeProvider.setLoadingMore(true, sc2);
    expect(labelOf(childrenOf(two).at(-1)!)).toBe("Loading...");
    expect(labelOf(childrenOf(one).at(-1)!)).toBe("» first-a");
  });

  it("passes the repository along with the load-more command", () => {
    treeProvider.emitCommitHistoryChanged(history2.slice(0, 1), sc2);
    const [, two] = rootsOf();
    const loadMore = childrenOf(two).at(-1)!;
    expect(loadMore.command?.arguments).toEqual([history2[0], sc2]);
    expect(loadMore.getParent()).toBe(two);
  });

  it("flattens back to revisions when only one repository remains", () => {
    treeProvider.emitCommitHistoryChanged(history1, sc1);
    treeProvider.emitCommitHistoryChanged(history2, sc2);
    treeProvider.removeSourceControl(sc2);

    const roots = rootsOf() as LoreCommitHistoryTreeItem[];
    expect(roots.map(labelOf)).toEqual(["» first-a"]);
    expect(roots[0].getParent()).toBeNull();
  });

  it("keeps item ids unique when two folders are working copies of one repository", () => {
    // Same repo root, two workspace folders: identical revision hashes in both groups.
    const twin = fakeSourceControl(sc1.getLoreProvider() as any, repo1.root, {
      index: 2,
      name: "one-twin",
      path: `${repo1.root}-twin`,
    });
    treeProvider.addSourceControl(twin);
    treeProvider.emitCommitHistoryChanged(history1.slice(0, 1), sc1);
    treeProvider.emitCommitHistoryChanged(history1.slice(0, 1), twin);

    const roots = rootsOf();
    const ids = roots.flatMap((node) => [
      node.id,
      ...childrenOf(node).map((item) => item.id),
    ]);
    expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(
      true
    );
    expect(new Set(ids).size).toBe(ids.length);
    // The same revision is still recognised within its own repository on refresh.
    const [before] = childrenOf(roots[0]);
    treeProvider.emitCommitHistoryChanged(history1, sc1);
    expect(childrenOf(roots[0]).find((i) => i.id === before.id)).toBeDefined();
  });

  it("ignores removal of a source control that was replaced for the same folder", () => {
    const replacement = fakeSourceControl(
      sc1.getLoreProvider() as any,
      repo1.root,
      {
        index: 0,
        name: "one",
      }
    );
    treeProvider.addSourceControl(replacement);
    treeProvider.removeSourceControl(sc1);

    expect(rootsOf().map((r) => r.label)).toEqual(["one", "two"]);
  });
});
