// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Uri } from "vscode";
import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { createProvider, refresh, refreshTracked } from "./helpers";

describe("LoreLibProvider ignored paths", () => {
  let repo: OfflineRepo;
  let provider: LoreLibProvider;
  const ignored = (relative: string) =>
    provider.isPathIgnored(Uri.file(repo.filePath(relative)) as any);

  beforeEach(async () => {
    repo = await makeOfflineRepo();
    provider = createProvider(repo.root);
  });

  afterEach(async () => {
    provider.dispose();
    await repo.dispose();
  });

  it("ignores what a scan reports excluded, and paths below it", async () => {
    repo.writeFile(".loreignore", "*.log\nbuild/\n");
    repo.writeFile("app.log", "x");
    repo.writeFile("build/out.o", "x");
    repo.writeFile("app.verse", "x");

    await refresh(provider);

    expect(ignored("app.log")).toBe(true);
    expect(ignored("build")).toBe(true);
    expect(ignored("build/out.o")).toBe(true);
    expect(ignored("build/later/new.o")).toBe(true);
    expect(ignored("BUILD/out.o")).toBe(true);
    expect(ignored("app.verse")).toBe(false);
    expect(ignored(".loreignore")).toBe(false);
  });

  it("ignores Lore's metadata directories, which no event names", async () => {
    expect(ignored(".lore")).toBe(true);
    expect(ignored(".lore/view")).toBe(true);
    expect(ignored("sub/.URC/x")).toBe(true);
    expect(ignored(".loreignore")).toBe(false);
    expect(ignored("sub/.lorex")).toBe(false);
  });

  it("ignores Lore's default exclusions", async () => {
    repo.writeFile("a.verse~mine", "x");

    await refresh(provider);

    expect(ignored("a.verse~mine")).toBe(true);
  });

  it("adds paths fileDirty reports excluded and notifies about them", async () => {
    repo.writeFile(".loreignore", "*.log\n");
    await refresh(provider);
    const notified: (Uri[] | undefined)[] = [];
    provider.onIgnoredPathsChanged((uris) => notified.push(uris));

    const log = repo.writeFile("later.log", "x");
    const verse = repo.writeFile("later.verse", "x");
    expect(ignored("later.log")).toBe(false);

    await provider.markFilesDirty([log, verse]);

    expect(ignored("later.log")).toBe(true);
    expect(ignored("later.verse")).toBe(false);
    expect(notified).toHaveLength(1);
    expect(notified[0]?.map((uri) => uri.fsPath)).toEqual([
      path.join(repo.root, "later.log"),
    ]);
  });

  it("starts over on the next scan", async () => {
    repo.writeFile(".loreignore", "*.log\n");
    repo.writeFile("app.log", "x");
    await refresh(provider);
    expect(ignored("app.log")).toBe(true);
    const notified: (Uri[] | undefined)[] = [];
    provider.onIgnoredPathsChanged((uris) => notified.push(uris));

    fs.writeFileSync(repo.filePath(".loreignore"), "*.tmp\n");
    repo.writeFile("app.tmp", "x");
    await refresh(provider);

    expect(ignored("app.log")).toBe(false);
    expect(ignored("app.tmp")).toBe(true);
    expect(notified).toEqual([undefined]);
  });

  it("skips known-ignored paths in the change monitor", async () => {
    repo.writeFile(".loreignore", "build/\n");
    repo.writeFile("build/out.o", "x");
    await refresh(provider);

    expect(
      provider.fileChangeMonitorIgnore(
        Uri.file(repo.filePath("build/new.o")) as any
      )
    ).toBe(true);
    expect(
      provider.fileChangeMonitorIgnore(
        Uri.file(repo.filePath("src/new.verse")) as any
      )
    ).toBe(false);
    expect(
      provider.fileChangeMonitorIgnore(
        Uri.file(repo.filePath(".loreignore")) as any
      )
    ).toBe(false);
    expect(
      provider.fileChangeMonitorIgnore(Uri.file(repo.filePath(".lore")) as any)
    ).toBe(true);
    expect(
      provider.fileChangeMonitorIgnore(
        Uri.file(repo.filePath(".lore/view")) as any
      )
    ).toBe(true);
  });

  it("passes ignored paths to the change monitor when asked to", async () => {
    repo.writeFile(".loreignore", "build/\n");
    repo.writeFile("build/out.o", "x");
    await refresh(provider);

    expect(
      provider.fileChangeMonitorIgnore(
        Uri.file(repo.filePath("build/new.o")) as any,
        false
      )
    ).toBe(false);
    expect(
      provider.fileChangeMonitorIgnore(
        Uri.file(repo.filePath(".lore/view")) as any,
        false
      )
    ).toBe(true);
  });

  it("keeps a re-included path below an ignored directory", async () => {
    repo.writeFile(".loreignore", "build/\n!build/keep.txt\n");
    repo.writeFile("build/keep.txt", "x");
    repo.writeFile("build/out.o", "x");

    await refresh(provider);

    expect(ignored("build/keep.txt")).toBe(false);
    expect(ignored("build/out.o")).toBe(true);
  });

  it("ignores paths the view excludes", async () => {
    repo.writeFile(".lore/view", "hidden/\n");
    repo.writeFile("hidden/a.verse", "x");
    repo.writeFile("shown/a.verse", "x");

    await refresh(provider);

    expect(ignored("hidden/a.verse")).toBe(true);
    expect(ignored("shown/a.verse")).toBe(false);
  });

  it("never ignores paths outside the repository", () => {
    // A metadata directory name would make the path ignored if the check were missing.
    expect(
      provider.isPathIgnored(
        Uri.file(path.join(path.dirname(repo.root), "other/.lore/x")) as any
      )
    ).toBe(false);
  });

  it("keeps the set across a tracked refresh", async () => {
    repo.writeFile(".loreignore", "*.log\n");
    repo.writeFile("app.log", "x");
    await refresh(provider);

    await refreshTracked(provider);

    expect(ignored("app.log")).toBe(true);
  });

  it("treats a top-level name starting with .. as inside the repository", async () => {
    repo.writeFile(".loreignore", "..foo\n");
    repo.writeFile("..foo", "x");

    await refresh(provider);

    expect(ignored("..foo")).toBe(true);
  });

  it("keeps the set when a scan fails", async () => {
    repo.writeFile(".loreignore", "*.log\n");
    repo.writeFile("app.log", "x");
    await refresh(provider);
    vi.spyOn(provider, "callLoreLib").mockRejectedValue(new Error("boom"));

    await expect(refresh(provider)).rejects.toThrow();

    expect(ignored("app.log")).toBe(true);
  });

  it("does not notify when nothing changes", async () => {
    repo.writeFile(".loreignore", "*.log\n");
    const log = repo.writeFile("app.log", "x");
    await refresh(provider);
    const notified: (Uri[] | undefined)[] = [];
    provider.onIgnoredPathsChanged((uris) => notified.push(uris));

    await refresh(provider);
    await provider.markFilesDirty([log]);

    expect(notified).toEqual([]);
  });

  it("notifies with the paths as Lore spells them", async () => {
    repo.writeFile(".loreignore", "*.log\n");
    await refresh(provider);
    const notified: (Uri[] | undefined)[] = [];
    provider.onIgnoredPathsChanged((uris) => notified.push(uris));

    await provider.markFilesDirty([repo.writeFile("Mixed/Case.log", "x")]);

    expect(notified[0]?.map((uri) => uri.fsPath)).toEqual([
      path.join(repo.root, "Mixed/Case.log"),
    ]);
  });

  it("asks for exclusions only when scanning", async () => {
    const callLoreLib = vi.spyOn(provider, "callLoreLib");

    await refreshTracked(provider);
    await refresh(provider);

    const statusFilters = callLoreLib.mock.calls
      .filter(([opName]) => opName.startsWith("repositoryStatus"))
      .map(([opName, , filter]) => [
        opName,
        filter.includes(LoreEventTag.FILTER_EXCLUDE),
      ]);
    expect(statusFilters).toEqual([
      ["repositoryStatus", false],
      ["repositoryStatus:scan", true],
    ]);
  });

  it("recognizes the files holding ignore and view rules", () => {
    const isFilterFile = (relative: string) =>
      provider.isFilterFileUri(Uri.file(repo.filePath(relative)) as any);

    expect(isFilterFile(".loreignore")).toBe(true);
    expect(isFilterFile(".urcignore")).toBe(true);
    expect(isFilterFile(".lore/view")).toBe(true);
    expect(isFilterFile("other.txt")).toBe(false);
    expect(isFilterFile("sub/.loreignore")).toBe(false);
  });
});
