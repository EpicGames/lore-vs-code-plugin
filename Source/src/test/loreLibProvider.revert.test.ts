// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { LoreChangeType } from "../loreProvider/loreProvider";
import { commitFiles, createProvider, moveFile, refresh } from "./helpers";

/** Exercises the revert paths through the public revert/revertUntracked API. */
describe("revert", () => {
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

  it("restores a modified tracked file and leaves a clean tree", async () => {
    const [file] = await commitFiles(
      provider,
      repo,
      { "a.verse": "original\n" },
      "add a"
    );
    fs.writeFileSync(file, "changed\n");
    await refresh(provider);
    expect(provider.status().unstagedChanges).toHaveLength(1);

    await provider.revert([file]);
    await refresh(provider);

    expect(fs.readFileSync(file, "utf8")).toBe("original\n");
    const s = provider.status();
    expect(
      s.stagedChanges.length +
        s.unstagedChanges.length +
        s.untrackedChanges.length
    ).toBe(0);
  });

  it("restores a deleted tracked file", async () => {
    const [file] = await commitFiles(
      provider,
      repo,
      { "a.verse": "original\n" },
      "add a"
    );
    fs.rmSync(file);
    await refresh(provider);
    expect(provider.status().unstagedChanges).toHaveLength(1);

    await provider.revert([file]);
    await refresh(provider);

    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("original\n");
    expect(provider.status().unstagedChanges).toHaveLength(0);
  });

  // Resetting only the destination of a move removes that file and leaves the origin
  // missing, losing the content outright, so the origin has to be reset alongside it.
  it("restores the origin when reverting an unstaged move", async () => {
    await commitFiles(provider, repo, { "a.verse": "original\n" }, "add a");
    await moveFile(repo, "a.verse", "b.verse", { staged: false });
    await refresh(provider);
    expect(provider.status().unstagedChanges).toContainEqual({
      type: LoreChangeType.MOVE,
      path: "b.verse",
      fromPath: "a.verse",
    });

    await provider.revert([repo.filePath("b.verse")]);
    await refresh(provider);

    expect(fs.existsSync(repo.filePath("b.verse"))).toBe(false);
    expect(fs.readFileSync(repo.filePath("a.verse"), "utf8")).toBe(
      "original\n"
    );
    const s = provider.status();
    expect(
      s.stagedChanges.length +
        s.unstagedChanges.length +
        s.untrackedChanges.length
    ).toBe(0);
  });

  it("restores the origin when reverting a staged move", async () => {
    await commitFiles(provider, repo, { "a.verse": "original\n" }, "add a");
    await moveFile(repo, "a.verse", "b.verse", { staged: true });
    await refresh(provider);
    expect(provider.status().stagedChanges).toContainEqual({
      type: LoreChangeType.MOVE,
      path: "b.verse",
      fromPath: "a.verse",
    });

    await provider.revert([repo.filePath("b.verse")]);
    await refresh(provider);

    expect(fs.existsSync(repo.filePath("b.verse"))).toBe(false);
    expect(fs.readFileSync(repo.filePath("a.verse"), "utf8")).toBe(
      "original\n"
    );
    const s = provider.status();
    expect(
      s.stagedChanges.length +
        s.unstagedChanges.length +
        s.untrackedChanges.length
    ).toBe(0);
  });

  it("removes an untracked file via revertUntracked", async () => {
    await commitFiles(provider, repo, { "a.verse": "original\n" }, "add a");
    const untracked = repo.writeFile("scratch.verse", "temp\n");
    await refresh(provider);
    expect(provider.status().untrackedChanges).toContainEqual(
      expect.objectContaining({ path: "scratch.verse" })
    );

    await provider.revertUntracked([untracked]);
    await refresh(provider);

    expect(fs.existsSync(untracked)).toBe(false);
    expect(provider.status().untrackedChanges).toHaveLength(0);
  });
});
