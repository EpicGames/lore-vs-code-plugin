// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

    it("restores the origin's content when the moved file was edited", async () => {
      await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
      await createPersonalBranch();
      await moveFile(repo, "a.verse", "b.verse", { staged: true });
      await provider.commit("move a to b on personal");
      await commitFiles(provider, repo, { "b.verse": "two\n" }, "edit b");
      fs.writeFileSync(repo.filePath("b.verse"), "three\n");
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

  /**
   * The merged state carries paths from revisions a server sent. A path that escapes the
   * repository, directly or through a symlinked directory, must not be deleted or
   * overwritten by a revert.
   */
  // Lore reports a new directory as a node of its own besides the files in it, and it
  // comes first, so by the time the files are reverted the directory took them along.
  it("removes a new directory when all of its changes are reverted", async () => {
    await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
    await createPersonalBranch();
    await commitFiles(
      provider,
      repo,
      { "n/new.verse": "new\n", "n/m/deep.verse": "deep\n" },
      "add n"
    );
    await refresh(provider);
    const status = provider.status();
    expect(status.untrackedChanges.map((c) => c.path)).toEqual(
      expect.arrayContaining(["n/", "n/m/"])
    );

    await provider.revert(
      status.untrackedChanges.map((c) => path.join(repo.root, c.path))
    );

    expect(fs.existsSync(repo.filePath("n"))).toBe(false);
  });

  // The merge keys changes by path. On a plain object `constructor` found the inherited
  // function, which crashed the panel, and `__proto__` set the prototype instead of
  // adding a key, which hid the file.
  it("merges changes to files named after Object.prototype members", async () => {
    const names = ["constructor", "__proto__", "toString", "hasOwnProperty"];
    await commitFiles(
      provider,
      repo,
      Object.fromEntries(names.map((name) => [name, "one\n"])),
      "baseline"
    );
    await createPersonalBranch();
    for (const name of names) {
      fs.writeFileSync(repo.filePath(name), "two\n");
    }
    repo.writeFile("valueOf", "new\n");
    await refresh(provider);

    const status = provider.status();
    expect(
      status.unstagedChanges
        .map(({ type, path }) => ({ type, path }))
        .sort((a, b) => a.path.localeCompare(b.path))
    ).toEqual(
      [...names]
        .sort((a, b) => a.localeCompare(b))
        .map((path) => ({ type: LoreChangeType.MODIFY, path }))
    );
    expect(status.untrackedChanges).toEqual([
      { type: LoreChangeType.ADD, path: "valueOf" },
    ]);
  });

  // Branch diff paths come from revisions on the server.
  it("merges branch diff changes to files named after Object.prototype members", async () => {
    await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
    await createPersonalBranch();
    await commitFiles(
      provider,
      repo,
      // Not an object literal, where `__proto__:` would set the prototype.
      Object.fromEntries(
        ["constructor", "__proto__", "isPrototypeOf"].map((name) => [
          name,
          "new\n",
        ])
      ),
      "add files on personal"
    );
    await refresh(provider);

    expect(
      provider
        .status()
        .untrackedChanges.map((c) => c.path)
        .sort((a, b) => a.localeCompare(b))
    ).toEqual(["__proto__", "constructor", "isPrototypeOf"]);
  });

  describe("reverting paths outside the repository", () => {
    let outside: string;

    beforeEach(() => {
      outside = fs.mkdtempSync(path.join(os.tmpdir(), "lore-outside-"));
    });

    afterEach(() => {
      vi.restoreAllMocks();
      fs.rmSync(outside, { recursive: true, force: true });
    });

    const revertWith = (filePath: string, untrackedChanges: LoreChange[]) =>
      provider.stageFileRevertInPersonalBranch(
        filePath,
        { ...provider.status(), untrackedChanges },
        provider.status().localRevision.hash
      );

    it("refuses to delete an added path with parent segments", async () => {
      await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
      await createPersonalBranch();
      await refresh(provider);
      const victim = path.join(outside, "victim");
      fs.writeFileSync(victim, "keep\n");
      const relative = path
        .relative(repo.root, victim)
        .split(path.sep)
        .join("/");

      await expect(
        revertWith(path.join(repo.root, relative), [
          { type: LoreChangeType.ADD, path: relative },
        ])
      ).rejects.toThrow(/outside the repository/);
      expect(fs.readFileSync(victim, "utf8")).toBe("keep\n");
    });

    it("refuses to overwrite a move origin outside the repository", async () => {
      await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
      await createPersonalBranch();
      await refresh(provider);
      const victim = path.join(outside, "victim");
      fs.writeFileSync(victim, "keep\n");
      const relative = path
        .relative(repo.root, victim)
        .split(path.sep)
        .join("/");

      await expect(
        revertWith(repo.filePath("a.verse"), [
          { type: LoreChangeType.MOVE, path: "a.verse", fromPath: relative },
        ])
      ).rejects.toThrow(/outside the repository/);
      expect(fs.readFileSync(victim, "utf8")).toBe("keep\n");
    });

    it("refuses to delete through a symlinked directory", async () => {
      await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
      await createPersonalBranch();
      await refresh(provider);
      const victim = path.join(outside, "victim");
      fs.writeFileSync(victim, "keep\n");
      // A junction, unlike a directory symlink, needs no privileges on Windows.
      fs.symlinkSync(outside, repo.filePath("link"), "junction");

      await expect(
        revertWith(repo.filePath("link/victim"), [
          { type: LoreChangeType.ADD, path: "link/victim" },
        ])
      ).rejects.toThrow(/outside the repository/);
      expect(fs.readFileSync(victim, "utf8")).toBe("keep\n");
    });

    // A file symlink needs Developer Mode or admin rights on Windows.
    it.skipIf(process.platform === "win32")(
      "replaces a symlinked file instead of writing through it",
      async () => {
        await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
        await createPersonalBranch();
        await refresh(provider);
        const victim = path.join(outside, "victim");
        fs.writeFileSync(victim, "keep\n");
        fs.rmSync(repo.filePath("a.verse"));
        fs.symlinkSync(victim, repo.filePath("a.verse"), "file");

        await provider.stageFileRevertInPersonalBranch(
          repo.filePath("a.verse"),
          {
            ...provider.status(),
            untrackedChanges: [],
            unstagedChanges: [{ type: LoreChangeType.MODIFY, path: "a.verse" }],
          },
          provider.status().localRevision.hash
        );

        expect(fs.readFileSync(victim, "utf8")).toBe("keep\n");
        expect(fs.lstatSync(repo.filePath("a.verse")).isSymbolicLink()).toBe(
          false
        );
        expect(fs.readFileSync(repo.filePath("a.verse"), "utf8")).toBe("one\n");
      }
    );

    it("refuses to delete through a symlink into the metadata directory", async () => {
      await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
      await createPersonalBranch();
      await refresh(provider);
      const metadataDir = fs
        .readdirSync(repo.root)
        .find((name) => name === ".lore" || name === ".urc")!;
      const victim = path.join(repo.root, metadataDir, "victim");
      fs.writeFileSync(victim, "keep\n");
      fs.symlinkSync(
        path.join(repo.root, metadataDir),
        repo.filePath("link"),
        "junction"
      );

      await expect(
        revertWith(repo.filePath("link/victim"), [
          { type: LoreChangeType.ADD, path: "link/victim" },
        ])
      ).rejects.toThrow(/metadata directory/);
      expect(fs.readFileSync(victim, "utf8")).toBe("keep\n");
    });

    // Windows short names cannot be created here, so the native realpath is stubbed to
    // expand `alias` the way Windows expands `LORE~1` to `.lore`.
    it("refuses to delete a short name for the metadata directory", async () => {
      await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
      await createPersonalBranch();
      await refresh(provider);
      const metadataDir = fs.realpathSync.native(
        path.join(
          repo.root,
          fs
            .readdirSync(repo.root)
            .find((name) => name === ".lore" || name === ".urc")!
        )
      );
      fs.mkdirSync(repo.filePath("alias"));
      const realpathNative = fs.realpathSync.native;
      vi.spyOn(fs.realpathSync, "native").mockImplementation(((
        p: fs.PathLike
      ) =>
        path.basename(p.toString()) === "alias"
          ? metadataDir
          : realpathNative(p)) as typeof fs.realpathSync.native);

      await expect(
        revertWith(repo.filePath("alias"), [
          { type: LoreChangeType.ADD, path: "alias" },
        ])
      ).rejects.toThrow(/metadata directory/);
      expect(fs.existsSync(repo.filePath("alias"))).toBe(true);
    });

    it("refuses to touch an alternate data stream on Windows", async () => {
      await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
      await createPersonalBranch();
      await refresh(provider);
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: "win32" });
      try {
        await expect(
          revertWith(repo.filePath(".lore::$INDEX_ALLOCATION"), [
            { type: LoreChangeType.ADD, path: ".lore::$INDEX_ALLOCATION" },
          ])
        ).rejects.toThrow(/alternate data stream/);
      } finally {
        Object.defineProperty(process, "platform", platform);
      }
    });

    it("still deletes through a symlink that stays inside the repository", async () => {
      await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
      await createPersonalBranch();
      await refresh(provider);
      const added = repo.writeFile("sub/new.verse", "new\n");
      fs.symlinkSync(repo.filePath("sub"), repo.filePath("link"), "junction");

      await revertWith(repo.filePath("link/new.verse"), [
        { type: LoreChangeType.ADD, path: "link/new.verse" },
      ]);

      expect(fs.existsSync(added)).toBe(false);
    });

    it("touches nothing when one of several paths is refused", async () => {
      await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
      await createPersonalBranch();
      const added = repo.writeFile("b.verse", "two\n");
      fs.writeFileSync(path.join(outside, "victim"), "keep\n");
      fs.symlinkSync(outside, repo.filePath("link"), "junction");
      await refresh(provider);
      const revisionBefore = provider.status().syncedRevision?.hash;

      await expect(
        provider.revert([added, repo.filePath("link/victim")])
      ).rejects.toThrow(/outside the repository/);

      expect(fs.readFileSync(added, "utf8")).toBe("two\n");
      expect(fs.readFileSync(path.join(outside, "victim"), "utf8")).toBe(
        "keep\n"
      );
      await refresh(provider);
      expect(provider.status().syncedRevision?.hash).toBe(revisionBefore);
    });

    it("refuses to restore a deleted path with parent segments", async () => {
      await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
      await createPersonalBranch();
      await refresh(provider);
      const victim = path.join(outside, "victim");
      fs.writeFileSync(victim, "keep\n");
      const relative = path
        .relative(repo.root, victim)
        .split(path.sep)
        .join("/");

      await expect(
        provider.stageFileRevertInPersonalBranch(
          path.join(repo.root, relative),
          {
            ...provider.status(),
            untrackedChanges: [],
            unstagedChanges: [{ type: LoreChangeType.DELETE, path: relative }],
          },
          provider.status().localRevision.hash
        )
      ).rejects.toThrow(/outside the repository/);
      expect(fs.readFileSync(victim, "utf8")).toBe("keep\n");
    });

    it("touches nothing when only a move origin is refused", async () => {
      await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
      await createPersonalBranch();
      const added = repo.writeFile("b.verse", "two\n");
      fs.writeFileSync(path.join(outside, "victim"), "keep\n");
      fs.symlinkSync(outside, repo.filePath("link"), "junction");
      await refresh(provider);
      // The library has no way to report a move from under a junction, so the origin
      // is put into the state the revert reads its move origins from.
      const state = provider.status();
      (provider as any).latestState = {
        ...state,
        untrackedChanges: [
          {
            type: LoreChangeType.MOVE,
            path: "b.verse",
            fromPath: "link/victim",
          },
        ],
      };

      await expect(provider.revert([added])).rejects.toThrow(
        /outside the repository/
      );

      expect(fs.readFileSync(added, "utf8")).toBe("two\n");
      expect(fs.readFileSync(path.join(outside, "victim"), "utf8")).toBe(
        "keep\n"
      );
    });

    it("removes a directory symlink reported with a trailing slash, not its target", async () => {
      await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
      await createPersonalBranch();
      await refresh(provider);
      const kept = repo.writeFile("sub/keep.verse", "keep\n");
      fs.symlinkSync(repo.filePath("sub"), repo.filePath("link"), "junction");

      await revertWith(path.join(repo.root, "link/"), [
        { type: LoreChangeType.ADD, path: "link/" },
      ]);

      expect(fs.existsSync(repo.filePath("link"))).toBe(false);
      expect(fs.readFileSync(kept, "utf8")).toBe("keep\n");
    });

    it("refuses to revert a path outside the repository", async () => {
      await commitFiles(provider, repo, { "a.verse": "one\n" }, "baseline");
      const victim = path.join(outside, "victim");
      fs.writeFileSync(victim, "keep\n");

      await expect(provider.revert([victim])).rejects.toThrow(
        /outside the repository/
      );
      expect(fs.readFileSync(victim, "utf8")).toBe("keep\n");
    });
  });
});
