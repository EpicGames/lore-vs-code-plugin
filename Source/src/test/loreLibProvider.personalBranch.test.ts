// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lore } from "@lore-vcs/sdk";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import {
  LoreBranchCategory,
  LoreChange,
  LoreChangeType,
} from "../loreProvider/loreProvider";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { commitFiles, createProvider, moveFile, refresh } from "./helpers";

/**
 * Exercises the personal-branch path of refreshStatus, which merges the branch diff
 * (changes committed on the personal branch relative to its parent) with local
 * uncommitted changes via mergePersonalBranchDiffWithLoreStatus. Case numbers below
 * refer to the matrix documented on that function.
 */
describe("personal branch status", () => {
  let repo: OfflineRepo;
  let provider: LoreLibProvider;

  // Personal branches are conventionally named `<parent>-<randomId>`; branchCreate
  // implicitly switches to the new branch.
  const createPersonalBranch = async () => {
    const branch = `main-${Math.random().toString(36).slice(2, 10)}`;
    await lore
      .branchCreate(
        { repositoryPath: repo.root, offline: true },
        { branch, category: "personal" }
      )
      .waitAsync();
    return branch;
  };

  /** Commit a deletion of an existing tracked file (commitFiles only handles writes). */
  const commitDeletion = async (relative: string, message: string) => {
    fs.rmSync(repo.filePath(relative));
    await provider.stage([repo.filePath(relative)]);
    await provider.commit(message);
    await refresh(provider);
  };

  const has = (changes: LoreChange[], type: LoreChangeType, path: string) =>
    changes.some((c) => c.type === type && c.path === path);

  beforeEach(async () => {
    repo = await makeOfflineRepo();
    provider = createProvider(repo.root);
  });

  afterEach(async () => {
    provider.dispose();
    await repo.dispose();
  });

  it("detects the personal branch category", async () => {
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "baseline");
    await createPersonalBranch();

    await refresh(provider);

    expect(provider.status().branchCategory).toBe(LoreBranchCategory.PERSONAL);
  });

  describe("changes committed on the personal branch (branch diff only)", () => {
    it("case 12: modified in branch diff -> modify", async () => {
      await commitFiles(provider, repo, { "a.verse": "1\n" }, "baseline");
      await createPersonalBranch();
      await commitFiles(
        provider,
        repo,
        { "a.verse": "22\n" },
        "edit a on personal"
      );

      expect(
        has(provider.status().unstagedChanges, LoreChangeType.MODIFY, "a.verse")
      ).toBe(true);
    });

    it("case 4: added in branch diff -> add (untracked)", async () => {
      await commitFiles(provider, repo, { "a.verse": "1\n" }, "baseline");
      await createPersonalBranch();
      await commitFiles(
        provider,
        repo,
        { "b.verse": "new\n" },
        "add b on personal"
      );

      expect(
        has(provider.status().untrackedChanges, LoreChangeType.ADD, "b.verse")
      ).toBe(true);
    });

    it("case 8: deleted in branch diff -> delete", async () => {
      await commitFiles(
        provider,
        repo,
        { "a.verse": "1\n", "b.verse": "1\n" },
        "baseline"
      );
      await createPersonalBranch();
      await commitDeletion("b.verse", "delete b on personal");

      expect(
        has(provider.status().unstagedChanges, LoreChangeType.DELETE, "b.verse")
      ).toBe(true);
    });
  });

  describe("local uncommitted changes on the personal branch (no branch diff)", () => {
    it("case 13: added locally -> add (untracked)", async () => {
      await commitFiles(provider, repo, { "a.verse": "1\n" }, "baseline");
      await createPersonalBranch();
      repo.writeFile("c.verse", "local\n");

      await refresh(provider);

      expect(
        has(provider.status().untrackedChanges, LoreChangeType.ADD, "c.verse")
      ).toBe(true);
    });

    it("case 14: modified locally -> modify", async () => {
      await commitFiles(provider, repo, { "a.verse": "1\n" }, "baseline");
      await createPersonalBranch();
      fs.writeFileSync(repo.filePath("a.verse"), "local edit\n");

      await refresh(provider);

      expect(
        has(provider.status().unstagedChanges, LoreChangeType.MODIFY, "a.verse")
      ).toBe(true);
    });

    it("case 15: deleted locally -> delete", async () => {
      await commitFiles(
        provider,
        repo,
        { "a.verse": "1\n", "b.verse": "1\n" },
        "baseline"
      );
      await createPersonalBranch();
      fs.rmSync(repo.filePath("b.verse"));

      await refresh(provider);

      expect(
        has(provider.status().unstagedChanges, LoreChangeType.DELETE, "b.verse")
      ).toBe(true);
    });
  });

  describe("combined branch-diff and local changes for the same path", () => {
    it("case 11: modified in branch diff + modified locally -> modify", async () => {
      await commitFiles(provider, repo, { "a.verse": "1\n" }, "baseline");
      await createPersonalBranch();
      await commitFiles(
        provider,
        repo,
        { "a.verse": "22\n" },
        "edit a on personal"
      );
      fs.writeFileSync(repo.filePath("a.verse"), "3-local\n");

      await refresh(provider);

      const modifies = provider
        .status()
        .unstagedChanges.filter(
          (c) => c.path === "a.verse" && c.type === LoreChangeType.MODIFY
        );
      expect(modifies).toHaveLength(1);
    });

    it("case 9: modified in branch diff + deleted locally -> delete", async () => {
      await commitFiles(provider, repo, { "a.verse": "1\n" }, "baseline");
      await createPersonalBranch();
      await commitFiles(
        provider,
        repo,
        { "a.verse": "22\n" },
        "edit a on personal"
      );
      fs.rmSync(repo.filePath("a.verse"));

      await refresh(provider);

      const status = provider.status();
      expect(
        has(status.unstagedChanges, LoreChangeType.DELETE, "a.verse")
      ).toBe(true);
      expect(
        has(status.unstagedChanges, LoreChangeType.MODIFY, "a.verse")
      ).toBe(false);
    });

    it("case 1: added in branch diff + deleted locally -> skipped entirely", async () => {
      await commitFiles(provider, repo, { "a.verse": "1\n" }, "baseline");
      await createPersonalBranch();
      await commitFiles(
        provider,
        repo,
        { "b.verse": "new\n" },
        "add b on personal"
      );
      fs.rmSync(repo.filePath("b.verse"));

      await refresh(provider);

      const status = provider.status();
      const anyList = [
        ...status.untrackedChanges,
        ...status.unstagedChanges,
        ...status.stagedChanges,
      ];
      expect(anyList.some((c) => c.path === "b.verse")).toBe(false);
    });

    it("case 2: added in branch diff + modified locally -> add", async () => {
      await commitFiles(provider, repo, { "a.verse": "1\n" }, "baseline");
      await createPersonalBranch();
      await commitFiles(
        provider,
        repo,
        { "b.verse": "new\n" },
        "add b on personal"
      );
      fs.writeFileSync(repo.filePath("b.verse"), "modified locally\n");

      await refresh(provider);

      expect(
        has(provider.status().untrackedChanges, LoreChangeType.ADD, "b.verse")
      ).toBe(true);
    });

    it("case 5: reclassifying a local move to a modify drops the stale origin", async () => {
      await commitFiles(provider, repo, { "a.verse": "1\n" }, "baseline");
      await createPersonalBranch();
      await commitDeletion("a.verse", "delete a on personal");
      // Recreate a.verse by moving another file onto it: locally an add-by-move, but
      // against the branch point (where a.verse exists) it is a modification, so the
      // origin no longer describes the change.
      await commitFiles(provider, repo, { "b.verse": "moved\n" }, "add b");
      await moveFile(repo, "b.verse", "a.verse", { staged: false });

      await refresh(provider);

      const change = provider
        .status()
        .unstagedChanges.find((c) => c.path === "a.verse");
      expect(change?.type).toBe(LoreChangeType.MODIFY);
      expect(change?.fromPath).toBeUndefined();
    });

    it("case 5: deleted in branch diff + added locally -> modify", async () => {
      await commitFiles(provider, repo, { "a.verse": "1\n" }, "baseline");
      await createPersonalBranch();
      await commitDeletion("a.verse", "delete a on personal");
      repo.writeFile("a.verse", "recreated locally\n");

      await refresh(provider);

      const status = provider.status();
      expect(
        has(status.unstagedChanges, LoreChangeType.MODIFY, "a.verse")
      ).toBe(true);
      expect(has(status.untrackedChanges, LoreChangeType.ADD, "a.verse")).toBe(
        false
      );
    });
  });

  /**
   * Moves and copies bucket with the adds in the merged state, and the personal-branch
   * revert deletes an added path. For a move that alone would lose the file, so revert
   * has to restore the origin from the branch point as well.
   */
  describe("reverting a move on the personal branch", () => {
    const changeCount = () => {
      const status = provider.status();
      return (
        status.stagedChanges.length +
        status.unstagedChanges.length +
        status.untrackedChanges.length
      );
    };

    it("keeps the origin in the merged state for a committed move", async () => {
      await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
      await createPersonalBranch();
      await moveFile(repo, "a.verse", "b.verse", { staged: true });
      await provider.commit("move a to b on personal");

      await refresh(provider);

      expect(provider.status().untrackedChanges).toContainEqual({
        type: LoreChangeType.MOVE,
        path: "b.verse",
        fromPath: "a.verse",
      });
    });

    it("restores the origin when reverting a committed move", async () => {
      await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
      await createPersonalBranch();
      await moveFile(repo, "a.verse", "b.verse", { staged: true });
      await provider.commit("move a to b on personal");
      await refresh(provider);

      await provider.revert([repo.filePath("b.verse")]);
      await refresh(provider);

      expect(fs.existsSync(repo.filePath("b.verse"))).toBe(false);
      expect(fs.readFileSync(repo.filePath("a.verse"), "utf8")).toBe("one\n");
      expect(changeCount()).toBe(0);
    });

    it("restores the origin when reverting an uncommitted move", async () => {
      await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
      await createPersonalBranch();
      await moveFile(repo, "a.verse", "b.verse", { staged: false });
      await refresh(provider);

      await provider.revert([repo.filePath("b.verse")]);
      await refresh(provider);

      expect(fs.existsSync(repo.filePath("b.verse"))).toBe(false);
      expect(fs.readFileSync(repo.filePath("a.verse"), "utf8")).toBe("one\n");
      expect(changeCount()).toBe(0);
    });

    // A copy left its origin alone, so reverting it must not write over that file.
    it("leaves the origin untouched when reverting a copy", async () => {
      await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
      await createPersonalBranch();
      const copy = repo.writeFile("c.verse", "one\n");
      fs.writeFileSync(repo.filePath("a.verse"), "edited since the copy\n");
      await refresh(provider);

      // The offline library reports a copy as a plain add, so the COPY change is
      // supplied directly to exercise the revert branch it would take.
      await provider.stageFileRevertInPersonalBranch(
        copy,
        {
          ...provider.status(),
          untrackedChanges: [
            { type: LoreChangeType.COPY, path: "c.verse", fromPath: "a.verse" },
          ],
        },
        provider.status().localRevision.hash
      );

      expect(fs.existsSync(copy)).toBe(false);
      expect(fs.readFileSync(repo.filePath("a.verse"), "utf8")).toBe(
        "edited since the copy\n"
      );
    });
  });
});
