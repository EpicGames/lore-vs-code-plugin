// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { describe, expect, it, vi } from "vitest";
import { commands } from "vscode";
import {
  DEFAULT_BRANCH_LIST_FILTER,
  LoreBranchListNode,
  LoreBranchListProvider,
} from "../branchListProvider/loreBranchListProvider";
import { LoreRepositoryTreeItem } from "../repositoryTreeItem/loreRepositoryTreeItem";
import { LoreBranchListTreeItem } from "../branchListProvider/loreBranchListTreeItem";
import { LoreBranch, LoreBranchCategory } from "../loreProvider/loreProvider";
import { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { createNullLogger, ThemeIcon, Uri } from "./vscodeMock";

const branch = (
  id: string,
  name: string,
  ancestorIds: string[] = [],
  overrides: Partial<LoreBranch> = {}
): LoreBranch => ({
  id,
  name,
  category: LoreBranchCategory.DEFAULT,
  latest: `rev-${id}`,
  ancestorIds,
  creator: "",
  created: new Date(0),
  archived: false,
  local: true,
  remote: false,
  ...overrides,
});

/**
 * Source control stub exposing only what the tree items and the provider read.
 * `folder` names and orders the workspace folder the repository lives in.
 */
const fakeSourceControl = (
  activeBranchName: string,
  folder: { name: string; index: number } = { name: "repo1", index: 0 }
): LoreSourceControl => {
  const loreProvider = {
    status: () => ({ branch: activeBranchName, repositoryId: folder.name }),
    getRelativeDateTimeStr: () => "now",
    setRemoteBranchesIncluded: vi.fn(),
  };
  return {
    getLoreProvider: () => loreProvider,
    getRepoRootPath: () => `/ws/${folder.name}`,
    getWorkspaceFolder: () => ({
      uri: Uri.file(`/ws/${folder.name}`),
      name: folder.name,
      index: folder.index,
    }),
  } as unknown as LoreSourceControl;
};

const makeProvider = () =>
  new LoreBranchListProvider(createNullLogger() as any);

const rootsOf = (provider: LoreBranchListProvider) =>
  provider.getChildren() as LoreBranchListTreeItem[];

describe("LoreBranchListProvider", () => {
  it("puts parentless branches at the root sorted by name", () => {
    const provider = makeProvider();
    provider.emitBranchListChanged(
      [branch("b2", "zeta"), branch("b1", "alpha")],
      fakeSourceControl("alpha")
    );

    expect(rootsOf(provider).map((item) => item.branch.name)).toEqual([
      "alpha",
      "zeta",
    ]);
  });

  it("nests child branches under their parent sorted by name", () => {
    const provider = makeProvider();
    provider.emitBranchListChanged(
      [
        branch("b1", "main"),
        branch("b3", "zeta", ["b1"]),
        branch("b2", "alpha", ["b1"]),
        branch("b4", "grandchild", ["b2", "b1"]),
      ],
      fakeSourceControl("main")
    );

    const roots = rootsOf(provider);
    expect(roots.map((item) => item.branch.name)).toEqual(["main"]);
    const children = roots[0].getChildren();
    expect(children.map((item) => item.branch.name)).toEqual(["alpha", "zeta"]);
    expect(children[0].getChildren().map((item) => item.branch.name)).toEqual([
      "grandchild",
    ]);
    expect(children[0].getParent()).toBe(roots[0]);
  });

  it("nests a branch under its nearest surviving ancestor when the parent is gone", () => {
    const provider = makeProvider();
    // b2 (the parent) is not in the list; the grandchild belongs under main.
    provider.emitBranchListChanged(
      [branch("b1", "main"), branch("b4", "grandchild", ["b2", "b1"])],
      fakeSourceControl("main")
    );

    const roots = rootsOf(provider);
    expect(roots.map((item) => item.branch.name)).toEqual(["main"]);
    expect(roots[0].getChildren().map((item) => item.branch.name)).toEqual([
      "grandchild",
    ]);
  });

  it("puts a branch with no surviving ancestor at the root instead of dropping it", () => {
    const provider = makeProvider();
    provider.emitBranchListChanged(
      [branch("b1", "main"), branch("b2", "orphan", ["missing-id"])],
      fakeSourceControl("main")
    );

    expect(rootsOf(provider).map((item) => item.branch.name)).toEqual([
      "main",
      "orphan",
    ]);
  });

  it("highlights the active branch", () => {
    const provider = makeProvider();
    provider.emitBranchListChanged(
      [branch("b1", "main"), branch("b2", "beta", ["b1"])],
      fakeSourceControl("beta")
    );

    const [main] = rootsOf(provider);
    const [beta] = main.getChildren();
    expect(beta.isActiveBranch).toBe(true);
    expect(beta.label).toBe("» beta");
    expect(beta.contextValue).toBe("loreBranchActive");
    expect(beta.resourceUri?.toString()).toContain("lore://repo1");
    expect(beta.resourceUri?.query).toContain("activeBranch=true");
    expect(main.isActiveBranch).toBe(false);
    expect(main.label).toBe("main");
    expect(main.contextValue).toBe("loreBranch");
    // The active item resolves its icon from the file icon theme as a folder
    // (nothing in the default theme); other items carry no icon at all.
    expect(beta.iconPath).toBe(ThemeIcon.Folder);
    expect(main.iconPath).toBeUndefined();
  });
});

describe("LoreBranchListProvider with several repositories", () => {
  const two = { name: "two", index: 1 };
  const one = { name: "one", index: 0 };
  const nodesOf = (provider: LoreBranchListProvider) =>
    provider.getChildren() as LoreBranchListNode[];
  const branchesOf = (
    provider: LoreBranchListProvider,
    node: LoreBranchListNode
  ) => provider.getChildren(node) as LoreBranchListTreeItem[];

  it("shows a node per repository in workspace order, each holding its own branches", () => {
    const provider = makeProvider();
    const sc2 = fakeSourceControl("main", two);
    const sc1 = fakeSourceControl("main", one);
    provider.addSourceControl(sc2);
    provider.addSourceControl(sc1);
    provider.emitBranchListChanged(
      [branch("b1", "main"), branch("b2", "feature", ["b1"])],
      sc2
    );
    provider.emitBranchListChanged([branch("b1", "main")], sc1);

    const nodes = nodesOf(provider);
    expect(nodes.every((n) => n instanceof LoreRepositoryTreeItem)).toBe(true);
    expect(nodes.map((n) => n.label)).toEqual(["one", "two"]);
    expect(branchesOf(provider, nodes[0]).map((b) => b.branch.name)).toEqual([
      "main",
    ]);
    const [mainOfTwo] = branchesOf(provider, nodes[1]);
    expect(mainOfTwo.getChildren().map((b) => b.branch.name)).toEqual([
      "feature",
    ]);
    expect(mainOfTwo.getParent()).toBe(nodes[1]);
    expect(provider.getParent!(nodes[1])).toBeNull();
  });

  it("keeps each repository's branches when the other one updates", () => {
    const provider = makeProvider();
    const sc1 = fakeSourceControl("main", one);
    const sc2 = fakeSourceControl("main", two);
    provider.emitBranchListChanged([branch("b1", "main")], sc1);
    provider.emitBranchListChanged([branch("b1", "other")], sc2);
    provider.emitBranchListChanged([branch("b1", "other")], sc2);

    const [nodeOne] = nodesOf(provider);
    expect(branchesOf(provider, nodeOne).map((b) => b.branch.name)).toEqual([
      "main",
    ]);
  });

  it("stays flat with a single repository and flattens back when one is removed", () => {
    const provider = makeProvider();
    const sc1 = fakeSourceControl("main", one);
    const sc2 = fakeSourceControl("main", two);
    provider.addSourceControl(sc1);
    provider.emitBranchListChanged([branch("b1", "main")], sc1);
    const flat = nodesOf(provider) as LoreBranchListTreeItem[];
    expect(flat.map((b) => b.branch.name)).toEqual(["main"]);

    provider.addSourceControl(sc2);
    expect(nodesOf(provider).map((n) => n.label)).toEqual(["one", "two"]);
    // A registered repository with no branch list yet is an empty node.
    expect(branchesOf(provider, nodesOf(provider)[1])).toEqual([]);

    provider.removeSourceControl(sc2);
    const again = nodesOf(provider) as LoreBranchListTreeItem[];
    expect(again.map((b) => b.branch.name)).toEqual(["main"]);
    expect(again[0].getParent()).toBeNull();
  });

  it("keeps item ids unique when two folders are working copies of one repository", () => {
    const provider = makeProvider();
    const sc1 = fakeSourceControl("main", one);
    const sc2 = fakeSourceControl("main", two);
    // Both folders report the same branch ids, as two clones of one repository do.
    const branches = [branch("b1", "main"), branch("b2", "feature", ["b1"])];
    provider.emitBranchListChanged(branches, sc1);
    provider.emitBranchListChanged(branches, sc2);

    const ids = nodesOf(provider).flatMap((node) => [
      node.id,
      ...branchesOf(provider, node).flatMap((b) => [
        b.id,
        ...b.getChildren().map((c) => c.id),
      ]),
    ]);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("ignores removal of a source control that was replaced for the same folder", () => {
    const provider = makeProvider();
    const original = fakeSourceControl("main", one);
    const replacement = fakeSourceControl("main", one);
    provider.addSourceControl(original);
    provider.addSourceControl(fakeSourceControl("main", two));
    provider.addSourceControl(replacement);
    provider.removeSourceControl(original);

    expect(nodesOf(provider).map((n) => n.label)).toEqual(["one", "two"]);
  });
});

describe("LoreBranchListProvider filter", () => {
  const names = (provider: LoreBranchListProvider) =>
    rootsOf(provider).map((item) => item.branch.name);

  const mixedBranches = [
    branch("l", "local-only"),
    branch("r", "remote-only", [], { local: false, remote: true }),
    branch("b", "both", [], { remote: true }),
    branch("a", "archived", [], { archived: true }),
  ];

  it("shows only local branches by default", () => {
    const provider = makeProvider();
    provider.emitBranchListChanged(mixedBranches, fakeSourceControl("none"));

    expect(provider.filter).toEqual(DEFAULT_BRANCH_LIST_FILTER);
    expect(names(provider)).toEqual(["both", "local-only"]);
  });

  it("combines the local, remote and archived toggles", () => {
    const provider = makeProvider();
    provider.emitBranchListChanged(mixedBranches, fakeSourceControl("none"));

    provider.setFilter({ local: false, remote: true, archived: false });
    expect(names(provider)).toEqual(["both", "remote-only"]);

    provider.setFilter({ local: false, remote: false, archived: true });
    expect(names(provider)).toEqual(["archived"]);

    provider.setFilter({ local: true, remote: true, archived: true });
    expect(names(provider)).toEqual([
      "archived",
      "both",
      "local-only",
      "remote-only",
    ]);
  });

  it("still shows an archived branch the remote has under the remote toggle", () => {
    const provider = makeProvider();
    provider.emitBranchListChanged(
      [branch("a", "archived-here", [], { archived: true, remote: true })],
      fakeSourceControl("none")
    );

    provider.setFilter({ local: true, remote: false, archived: false });
    expect(names(provider)).toEqual([]);
    provider.setFilter({ local: false, remote: true, archived: false });
    expect(names(provider)).toEqual(["archived-here"]);
  });

  it("always shows the active branch", () => {
    const provider = makeProvider();
    provider.emitBranchListChanged(
      mixedBranches,
      fakeSourceControl("remote-only")
    );

    expect(names(provider)).toEqual(["both", "local-only", "remote-only"]);
  });

  it("nests a branch under its nearest shown ancestor when the parent is filtered out", () => {
    const provider = makeProvider();
    provider.emitBranchListChanged(
      [
        branch("m", "main"),
        branch("r", "remote-parent", ["m"], { local: false, remote: true }),
        branch("c", "child", ["r", "m"]),
      ],
      fakeSourceControl("none")
    );

    expect(names(provider)).toEqual(["main"]);
    expect(
      rootsOf(provider)[0]
        .getChildren()
        .map((item) => item.branch.name)
    ).toEqual(["child"]);
  });

  it("marks archived branches so their actions are hidden", () => {
    const provider = makeProvider();
    provider.setFilter({ local: true, remote: false, archived: true });
    provider.emitBranchListChanged(
      [branch("a", "archived", [], { archived: true })],
      fakeSourceControl("none")
    );

    expect(rootsOf(provider)[0].contextValue).toBe("loreBranchArchived");
  });

  it("restores and persists the filter through the workspace state", () => {
    const stored = new Map<string, unknown>([
      ["lore-vs-code.branches.filter", { remote: true }],
    ]);
    const state = {
      get: (key: string) => stored.get(key),
      update: async (key: string, value: unknown) => {
        stored.set(key, value);
      },
    };
    const provider = new LoreBranchListProvider(
      createNullLogger() as any,
      state as any
    );

    expect(provider.filter).toEqual({
      local: true,
      remote: true,
      archived: false,
    });

    provider.setFilter({ local: false, remote: false, archived: true });
    expect(stored.get("lore-vs-code.branches.filter")).toEqual({
      local: false,
      remote: false,
      archived: true,
    });
  });

  it("toggles one filter and publishes the filter menu checkmarks", () => {
    const spy = vi.spyOn(commands, "executeCommand");
    const provider = makeProvider();
    expect(spy).toHaveBeenCalledWith(
      "setContext",
      "lore.branchFilter.local",
      true
    );
    expect(spy).toHaveBeenCalledWith(
      "setContext",
      "lore.branchFilter.remote",
      false
    );

    provider.toggleFilter("remote");
    expect(provider.filter).toEqual({
      local: true,
      remote: true,
      archived: false,
    });
    expect(spy).toHaveBeenLastCalledWith(
      "setContext",
      "lore.branchFilter.archived",
      false
    );
    expect(spy).toHaveBeenCalledWith(
      "setContext",
      "lore.branchFilter.remote",
      true
    );
    spy.mockRestore();
  });

  it("tells each repository whether to list remote branches", () => {
    const provider = makeProvider();
    const one = fakeSourceControl("main", { name: "one", index: 0 });
    const two = fakeSourceControl("main", { name: "two", index: 1 });
    const included = (sc: LoreSourceControl) =>
      sc.getLoreProvider().setRemoteBranchesIncluded as ReturnType<
        typeof vi.fn
      >;

    provider.addSourceControl(one);
    provider.addSourceControl(two);
    expect(included(one)).toHaveBeenLastCalledWith(false);
    expect(included(two)).toHaveBeenLastCalledWith(false);

    provider.toggleFilter("remote");
    expect(included(one)).toHaveBeenLastCalledWith(true);
    expect(included(two)).toHaveBeenLastCalledWith(true);
  });
});
