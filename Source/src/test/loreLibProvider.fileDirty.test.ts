// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import { LoreChangeType } from "../loreProvider/loreProvider";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { commitFiles, createProvider, refreshTracked } from "./helpers";

/**
 * The watcher-driven status path: changes are flagged through markFilesDirty and read
 * back by a refresh that does not scan the working tree. The scan runs only when asked.
 */
describe("markFilesDirty and tracked-state refresh", () => {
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

  const changes = (list: { type: LoreChangeType; path: string }[]) =>
    list
      .map(({ type, path }) => ({ type, path }))
      .sort((a, b) => a.path.localeCompare(b.path));

  it("a refresh without scan does not see changes that were never flagged", async () => {
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "base");
    fs.writeFileSync(repo.filePath("a.verse"), "2\n");

    await refreshTracked(provider);

    expect(provider.status().unstagedChanges).toHaveLength(0);
  });

  it("a refresh with scan reconciles the whole tree", async () => {
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "base");
    fs.writeFileSync(repo.filePath("a.verse"), "2\n");

    await provider.refreshStatus({ preferOffline: true, scan: true });

    expect(changes(provider.status().unstagedChanges)).toEqual([
      { type: LoreChangeType.MODIFY, path: "a.verse" },
    ]);
  });

  it("flagged paths are reported as modified, added and deleted", async () => {
    await commitFiles(
      provider,
      repo,
      { "a.verse": "1\n", "b.verse": "1\n" },
      "base"
    );
    fs.writeFileSync(repo.filePath("a.verse"), "2\n");
    fs.rmSync(repo.filePath("b.verse"));
    repo.writeFile("c.verse", "3\n");

    await provider.markFilesDirty([
      repo.filePath("a.verse"),
      repo.filePath("b.verse"),
      repo.filePath("c.verse"),
    ]);
    await refreshTracked(provider);

    const status = provider.status();
    expect(changes(status.unstagedChanges)).toEqual([
      { type: LoreChangeType.MODIFY, path: "a.verse" },
      { type: LoreChangeType.DELETE, path: "b.verse" },
    ]);
    expect(changes(status.untrackedChanges)).toEqual([
      { type: LoreChangeType.ADD, path: "c.verse" },
    ]);
  });

  it("a flagged directory covers the files under it", async () => {
    await commitFiles(provider, repo, { "d/a.verse": "1\n" }, "base");
    fs.writeFileSync(repo.filePath("d/a.verse"), "2\n");
    repo.writeFile("d/sub/n.verse", "n\n");

    await provider.markFilesDirty([repo.filePath("d")]);
    await refreshTracked(provider);

    const status = provider.status();
    expect(changes(status.unstagedChanges)).toEqual([
      { type: LoreChangeType.MODIFY, path: "d/a.verse" },
    ]);
    expect(status.untrackedChanges.map((c) => c.path)).toContain(
      "d/sub/n.verse"
    );
  });

  it("a flag on an unchanged file is cleared by the next refresh", async () => {
    // The watcher fires for writes that leave the content as it was (a save with no
    // edits, a revert restoring the file). The flag must not stick.
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "base");
    fs.writeFileSync(repo.filePath("a.verse"), "1\n");

    await provider.markFilesDirty([repo.filePath("a.verse")]);
    await refreshTracked(provider);

    expect(provider.status().unstagedChanges).toHaveLength(0);
  });

  it("ignores paths that are neither on disk nor in the revision", async () => {
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "base");

    await provider.markFilesDirty([repo.filePath("never-existed.verse")]);
    await refreshTracked(provider);

    const status = provider.status();
    expect(status.unstagedChanges).toHaveLength(0);
    expect(status.untrackedChanges).toHaveLength(0);
  });

  it("is a no-op for an empty batch", async () => {
    await expect(provider.markFilesDirty([])).resolves.toBeUndefined();
  });
});
