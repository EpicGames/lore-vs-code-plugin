// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lore } from "@lore-vcs/sdk";
import { Command } from "vscode";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import {
  parseBranchDiff,
  parseBranchDiffChanges,
} from "../loreProvider/loreLibParsers";
import { LoreEventTag, LoreFileAction } from "@lore-vcs/sdk/types/enums";
import { LoreEventsByType } from "../util/loreAsyncIterator";
import {
  LoreChange,
  LoreChangeType,
  LoreRevisionAsset,
} from "../loreProvider/loreProvider";
import { LoreBranchDiffProvider } from "../branchListProvider/loreBranchDiffProvider";
import { LoreBranchDiffTreeItem } from "../branchListProvider/loreBranchDiffTreeItem";
import { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { commitFiles, createProvider, refresh } from "./helpers";
import { createNullLogger, ThemeIcon } from "./vscodeMock";

describe("branchDiff", () => {
  let repo: OfflineRepo;
  let provider: LoreLibProvider;

  beforeEach(async () => {
    repo = await makeOfflineRepo();
    provider = createProvider(repo.root);
  });

  afterEach(async () => {
    provider.dispose();
    await repo.dispose();
  });

  it("returns the changes on the source branch relative to the target", async () => {
    await commitFiles(
      provider,
      repo,
      { "a.verse": "1\n", "b.verse": "1\n" },
      "baseline"
    );
    await lore
      .branchCreate(
        { repositoryPath: repo.root, offline: true },
        {
          branch: "beta",
        }
      )
      .waitAsync();
    // Modify a, add c, add d in a new directory, delete b — all on beta.
    await commitFiles(provider, repo, { "a.verse": "2\n" }, "edit a");
    await commitFiles(provider, repo, { "c.verse": "new\n" }, "add c");
    await commitFiles(provider, repo, { "sub/d.verse": "new\n" }, "add sub/d");
    fs.rmSync(repo.filePath("b.verse"));
    await provider.stage([repo.filePath("b.verse")]);
    await provider.commit("delete b");
    await refresh(provider);

    const { changes, sourceRevision, targetRevision } =
      await provider.branchDiff("beta", "main");

    // The compared tips come from the operation itself, and match the tips
    // the branch list reports for the two branches.
    const branches = await provider.branchList();
    expect(sourceRevision).toBe(
      branches.find((branch) => branch.name === "beta")?.latest
    );
    expect(targetRevision).toBe(
      branches.find((branch) => branch.name === "main")?.latest
    );
    expect(sourceRevision).not.toBe(targetRevision);

    const byPath = new Map(changes.map((c) => [c.path, c.type]));
    expect(byPath.get("a.verse")).toBe(LoreChangeType.MODIFY);
    expect(byPath.get("c.verse")).toBe(LoreChangeType.ADD);
    expect(byPath.get("sub/d.verse")).toBe(LoreChangeType.ADD);
    expect(byPath.get("b.verse")).toBe(LoreChangeType.DELETE);
    // The added directory is a first-class node in the raw diff (path "sub/"),
    // but carries no diffable content and is filtered out.
    expect([...byPath.keys()].some((path) => path.endsWith("/"))).toBe(false);
  });

  it("marks conflicted changes while keeping their source-side action", () => {
    const node = (path: string, action: LoreFileAction) => ({
      action,
      path,
      automerged: false,
      fromPath: "",
    });
    const events = {
      [LoreEventTag.BRANCH_DIFF_CHANGE]: [
        { data: { change: node("plain.verse", LoreFileAction.KEEP) } },
      ],
      [LoreEventTag.BRANCH_DIFF_CONFLICT]: [
        {
          data: {
            sourceChange: node("conflicted.verse", LoreFileAction.KEEP),
            targetChange: node("conflicted.verse", LoreFileAction.KEEP),
          },
        },
        {
          // Deleted on the source side, modified on the target side.
          data: {
            sourceChange: node("deleted.verse", LoreFileAction.DELETE),
            targetChange: node("deleted.verse", LoreFileAction.KEEP),
          },
        },
        {
          // Modified on the source side, deleted on the target side.
          data: {
            sourceChange: node("target-deleted.verse", LoreFileAction.KEEP),
            targetChange: node("target-deleted.verse", LoreFileAction.DELETE),
          },
        },
        {
          // Added differently on both sides.
          data: {
            sourceChange: node("both-added.verse", LoreFileAction.ADD),
            targetChange: node("both-added.verse", LoreFileAction.ADD),
          },
        },
      ],
    } as unknown as LoreEventsByType;

    const changes = parseBranchDiffChanges(events);

    const byPath = new Map(changes.map((c) => [c.path, c]));
    expect(byPath.get("plain.verse")).toMatchObject({
      type: LoreChangeType.MODIFY,
    });
    expect(byPath.get("plain.verse")?.conflict).toBeUndefined();
    expect(byPath.get("conflicted.verse")).toMatchObject({
      type: LoreChangeType.MODIFY,
      conflict: true,
    });
    expect(byPath.get("deleted.verse")).toMatchObject({
      type: LoreChangeType.DELETE,
      conflict: true,
    });
    // Only the source tip has content, so relative to the target it is an add.
    expect(byPath.get("target-deleted.verse")).toMatchObject({
      type: LoreChangeType.ADD,
      conflict: true,
    });
    // Both tips have content, so the diff compares the two additions.
    expect(byPath.get("both-added.verse")).toMatchObject({
      type: LoreChangeType.MODIFY,
      conflict: true,
    });
  });

  it("takes the compared revisions from the diff's begin event", () => {
    const events = {
      [LoreEventTag.BRANCH_DIFF_BEGIN]: [
        {
          data: {
            sourceBranch: "beta-id",
            sourceBranchName: "beta",
            sourceRevision: "src-rev",
            targetBranch: "main-id",
            targetBranchName: "main",
            targetRevision: "target-rev",
            baseRevision: "base-rev",
          },
        },
      ],
      [LoreEventTag.BRANCH_DIFF_CHANGE]: [
        {
          data: {
            change: {
              action: LoreFileAction.ADD,
              path: "sub/",
              automerged: false,
              fromPath: "",
            },
          },
        },
        {
          data: {
            change: {
              action: LoreFileAction.ADD,
              path: "sub/d.verse",
              automerged: false,
              fromPath: "",
            },
          },
        },
      ],
    } as unknown as LoreEventsByType;

    const result = parseBranchDiff(events);

    expect(result.sourceRevision).toBe("src-rev");
    expect(result.targetRevision).toBe("target-rev");
    // Directory nodes carry no diffable content and are dropped.
    expect(result.changes.map((c) => c.path)).toEqual(["sub/d.verse"]);
  });

  it("fails loudly when the diff reports no compared revisions", () => {
    expect(() => parseBranchDiff({} as LoreEventsByType)).toThrow(
      /begin event/
    );
  });

  it("returns no changes for identical branches", async () => {
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "baseline");
    await lore
      .branchCreate(
        { repositoryPath: repo.root, offline: true },
        {
          branch: "beta",
        }
      )
      .waitAsync();

    const { changes, sourceRevision, targetRevision } =
      await provider.branchDiff("beta", "main");
    expect(changes).toEqual([]);
    // A fresh branch points at the same revision as its parent.
    expect(sourceRevision).toBe(targetRevision);
  });
});

describe("LoreBranchDiffProvider", () => {
  /** Records the assets the diff command is built from. */
  const fakeSourceControl = () => {
    const diffCalls: {
      selected: LoreRevisionAsset;
      prev: LoreRevisionAsset;
    }[] = [];
    const command: Command = { command: "vscode.diff", title: "diff" };
    return {
      diffCalls,
      command,
      sourceControl: {
        getRepositoryId: () => "repo1",
        selectAssetRevisionDiffCommand: (
          selected: LoreRevisionAsset,
          prev: LoreRevisionAsset
        ) => {
          diffCalls.push({ selected, prev });
          return command;
        },
      } as unknown as LoreSourceControl,
    };
  };

  const change = (
    type: LoreChangeType,
    path: string,
    conflict?: boolean
  ): LoreChange => (conflict ? { type, path, conflict } : { type, path });

  it("builds file items sorted by path with the read-only diff command", () => {
    const { sourceControl, diffCalls, command } = fakeSourceControl();
    const provider = new LoreBranchDiffProvider(createNullLogger() as any);
    provider.emitBranchDiffChanged(
      [
        change(LoreChangeType.MODIFY, "z/late.verse"),
        change(LoreChangeType.ADD, "a/early.verse"),
      ],
      "src-rev",
      "target-rev",
      sourceControl
    );

    const items = provider.getChildren() as LoreBranchDiffTreeItem[];
    expect(items.map((item) => item.change.path)).toEqual([
      "a/early.verse",
      "z/late.verse",
    ]);
    expect(items[0].label).toBe("early.verse");
    expect(items.every((item) => item.command === command)).toBe(true);
    // The diff runs between the two branch tips, source on the right.
    expect(diffCalls[0].selected.revision).toBe("src-rev");
    expect(diffCalls[0].prev.revision).toBe("target-rev");
    expect(diffCalls[0].selected.type).toBe(LoreChangeType.ADD);
  });

  // The icon is looked up by extension; an inherited function would pass the fallback.
  it("uses the file icon for extensions named after Object.prototype members", () => {
    const { sourceControl } = fakeSourceControl();
    const provider = new LoreBranchDiffProvider(createNullLogger() as any);
    provider.emitBranchDiffChanged(
      ["a.constructor", "b.__proto__", "c.toString"].map((path) =>
        change(LoreChangeType.ADD, path)
      ),
      "src-rev",
      "target-rev",
      sourceControl
    );

    const items = provider.getChildren() as LoreBranchDiffTreeItem[];
    expect(items.map((item) => item.iconPath)).toEqual([
      ThemeIcon.File,
      ThemeIcon.File,
      ThemeIcon.File,
    ]);
  });

  it("decorates a conflict as one while diffing by its source-side action", () => {
    const { sourceControl, diffCalls } = fakeSourceControl();
    const provider = new LoreBranchDiffProvider(createNullLogger() as any);
    provider.emitBranchDiffChanged(
      [
        change(LoreChangeType.MODIFY, "conflicted.verse", true),
        // Deleted on the source side: no source-tip content, so the diff must be
        // the delete-shaped one rather than tip-to-tip.
        change(LoreChangeType.DELETE, "gone-conflicted.verse", true),
      ],
      "src-rev",
      "target-rev",
      sourceControl
    );

    const items = provider.getChildren() as LoreBranchDiffTreeItem[];
    for (const item of items) {
      expect(item.resourceUri?.query).toBe(`type=${LoreChangeType.CONFLICT}`);
      expect(item.command).toBeDefined();
    }
    expect(diffCalls.map((call) => call.selected.type)).toEqual([
      LoreChangeType.MODIFY,
      LoreChangeType.DELETE,
    ]);
  });

  it("passes the origin of a moved file through to the diff command", () => {
    const { sourceControl, diffCalls } = fakeSourceControl();
    const provider = new LoreBranchDiffProvider(createNullLogger() as any);
    provider.emitBranchDiffChanged(
      [
        { type: LoreChangeType.MOVE, path: "b.verse", fromPath: "a.verse" },
        change(LoreChangeType.ADD, "n.verse"),
      ],
      "src-rev",
      "target-rev",
      sourceControl
    );

    provider.getChildren();

    expect(diffCalls.map((call) => call.selected.fromPath)).toEqual([
      "a.verse",
      "",
    ]);
  });

  it("decorates items with the change type through the resource uri", () => {
    const { sourceControl } = fakeSourceControl();
    const provider = new LoreBranchDiffProvider(createNullLogger() as any);
    provider.emitBranchDiffChanged(
      [change(LoreChangeType.DELETE, "gone.verse")],
      "src-rev",
      "target-rev",
      sourceControl
    );

    const [item] = provider.getChildren() as LoreBranchDiffTreeItem[];
    expect(item.resourceUri?.toString()).toContain("lore://repo1");
    expect(item.resourceUri?.query).toContain(`type=${LoreChangeType.DELETE}`);
  });
});
