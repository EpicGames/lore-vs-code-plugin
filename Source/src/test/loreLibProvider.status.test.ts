// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import { LoreChangeType } from "../loreProvider/loreProvider";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { commitFiles, createProvider, moveFile, refresh } from "./helpers";
import { lore } from "@lore-vcs/sdk";

const OFFLINE = { preferOffline: true } as const;

/** Exercises status parsing (parseLoreStatus) via the public refreshStatus API. */
describe("refreshStatus change classification", () => {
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

  const paths = (changes: { path: string }[]) =>
    changes.map((c) => c.path).sort();

  it("classifies a modified committed file as unstaged MODIFY", async () => {
    const [file] = await commitFiles(
      provider,
      repo,
      { "a.verse": "one\n" },
      "add a"
    );
    fs.writeFileSync(file, "three\n");

    await refresh(provider);

    const status = provider.status();
    expect(status.unstagedChanges).toContainEqual({
      type: LoreChangeType.MODIFY,
      path: "a.verse",
    });
    expect(status.untrackedChanges).toHaveLength(0);
  });

  it("classifies a deleted committed file as unstaged DELETE", async () => {
    const [file] = await commitFiles(
      provider,
      repo,
      { "a.verse": "one\n" },
      "add a"
    );
    fs.rmSync(file);

    await refresh(provider);

    expect(provider.status().unstagedChanges).toContainEqual({
      type: LoreChangeType.DELETE,
      path: "a.verse",
    });
  });

  it("classifies an unstaged move as MOVE in the working tree, with its origin", async () => {
    await commitFiles(provider, repo, { "a.verse": "one\n" }, "add a");
    await moveFile(repo, "a.verse", "b.verse", { staged: false });

    await refresh(provider);

    const status = provider.status();
    expect(status.unstagedChanges).toContainEqual({
      type: LoreChangeType.MOVE,
      path: "b.verse",
      fromPath: "a.verse",
    });
    // A move is a tracked change, so it must not land among the untracked files.
    expect(status.untrackedChanges).toHaveLength(0);
  });

  it("classifies a staged move as MOVE, with its origin", async () => {
    await commitFiles(provider, repo, { "a.verse": "one\n" }, "add a");
    await moveFile(repo, "a.verse", "b.verse", { staged: true });

    await refresh(provider);

    const status = provider.status();
    expect(status.stagedChanges).toContainEqual({
      type: LoreChangeType.MOVE,
      path: "b.verse",
      fromPath: "a.verse",
    });
    expect(status.untrackedChanges).toHaveLength(0);
    expect(status.unstagedChanges).toHaveLength(0);
  });

  it("leaves fromPath unset on changes that have no origin", async () => {
    await commitFiles(provider, repo, { "a.verse": "one\n" }, "add a");
    fs.writeFileSync(repo.filePath("a.verse"), "two\n");
    repo.writeFile("new.verse", "n\n");

    await refresh(provider);

    const status = provider.status();
    expect(status.unstagedChanges[0].fromPath).toBeUndefined();
    expect(status.untrackedChanges[0].fromPath).toBeUndefined();
  });

  it("separates untracked, unstaged, and staged changes", async () => {
    // committed baseline: a.verse and b.verse
    await commitFiles(
      provider,
      repo,
      { "a.verse": "a1\n", "b.verse": "b1\n" },
      "baseline"
    );

    // modify a (unstaged), add c (untracked), then stage the modification of b
    fs.writeFileSync(repo.filePath("a.verse"), "a22\n");
    repo.writeFile("c.verse", "c1\n");
    fs.writeFileSync(repo.filePath("b.verse"), "b22\n");
    await provider.stage([repo.filePath("b.verse")]);
    await refresh(provider);

    const status = provider.status();
    expect(paths(status.unstagedChanges)).toEqual(["a.verse"]);
    expect(paths(status.untrackedChanges)).toEqual(["c.verse"]);
    expect(paths(status.stagedChanges)).toEqual(["b.verse"]);
  });

  it("classifies a merge conflict as CONFLICT only while it is unresolved", async () => {
    const globalArgs = { repositoryPath: repo.root, offline: true };
    const [file] = await commitFiles(
      provider,
      repo,
      { "a.verse": "base\n" },
      "base"
    );
    // branchCreate switches to the new branch.
    await lore.branchCreate(globalArgs, { branch: "feature" }).waitAsync();
    await commitFiles(provider, repo, { "a.verse": "feature\n" }, "feature");
    await provider.switchBranch("main", OFFLINE);
    await commitFiles(provider, repo, { "a.verse": "main\n" }, "main");
    await provider.switchBranch("feature", OFFLINE);

    await lore.branchMergeStart(globalArgs, { branch: "main" }).waitAsync();
    await refresh(provider);

    const all = (s = provider.status()) => [
      ...s.stagedChanges,
      ...s.unstagedChanges,
      ...s.untrackedChanges,
    ];
    expect(all()).toContainEqual({
      type: LoreChangeType.CONFLICT,
      path: "a.verse",
    });

    // Resolve by hand and mark resolved. The library keeps flagConflict set until
    // the merge is committed, but clears flagConflictUnresolved, and neither the
    // library nor the CLI reports the file as conflicting from here on.
    fs.writeFileSync(file, "resolved\n");
    await lore.branchMergeResolve(globalArgs, { paths: [file] }).waitAsync();
    await refresh(provider);

    const status = provider.status();
    expect(all(status).map((c) => c.type)).not.toContain(
      LoreChangeType.CONFLICT
    );
    expect(status.stagedChanges).toContainEqual({
      type: LoreChangeType.MODIFY,
      path: "a.verse",
    });
  });
});
