// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lore } from "@lore-vcs/sdk";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import { combineHistory } from "../loreProvider/loreLibParsers";
import { LoreRevision } from "../loreProvider/loreProvider";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { commitFiles, createProvider, refresh } from "./helpers";

const OFFLINE = { preferOffline: true } as const;

/** Exercises revision-history parsing + combineHistory via the public history API. */
describe("history", () => {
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

  it("returns revisions newest-first with their messages", async () => {
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "c1");
    await commitFiles(provider, repo, { "a.verse": "22\n" }, "c2");
    await commitFiles(provider, repo, { "a.verse": "333\n" }, "c3");

    const history = await provider.history({}, OFFLINE);

    expect(history.slice(0, 3).map((r) => r.message)).toEqual([
      "c3",
      "c2",
      "c1",
    ]);
    const nums = history.map((r) => r.revisionNumber!);
    expect(nums).toEqual([...nums].sort((a, b) => b - a));
  });

  it("deduplicates when history is fetched repeatedly", async () => {
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "c1");
    await commitFiles(provider, repo, { "a.verse": "22\n" }, "c2");

    const first = await provider.history({}, OFFLINE);
    const second = await provider.history({}, OFFLINE);

    expect(second).toHaveLength(first.length);
    expect(new Set(second.map((r) => r.hash)).size).toBe(second.length);
  });

  it("honors the limit argument", async () => {
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "c1");
    await commitFiles(provider, repo, { "a.verse": "22\n" }, "c2");
    await commitFiles(provider, repo, { "a.verse": "333\n" }, "c3");

    const limited = await provider.history({ limit: 2 }, OFFLINE);

    expect(limited).toHaveLength(2);
    expect(limited[0].message).toBe("c3");
  });

  it("loads older revisions via loadMoreFrom and merges them into history", async () => {
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "c1");
    await commitFiles(provider, repo, { "a.verse": "22\n" }, "c2");
    await commitFiles(provider, repo, { "a.verse": "333\n" }, "c3");

    const firstPage = await provider.history({ limit: 2 }, OFFLINE);
    expect(firstPage.map((r) => r.message)).toEqual(["c3", "c2"]);

    const merged = await provider.history(
      { loadMoreFrom: firstPage[firstPage.length - 1] },
      OFFLINE
    );

    // the older revision (c1) is now present, and history stays de-duplicated + sorted
    expect(merged.map((r) => r.message)).toContain("c1");
    expect(new Set(merged.map((r) => r.hash)).size).toBe(merged.length);
    const nums = merged.map((r) => r.revisionNumber!);
    expect(nums).toEqual([...nums].sort((a, b) => b - a));
  });

  it("drops revisions a branch reset replaced", async () => {
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "c1");
    await commitFiles(provider, repo, { "a.verse": "22\n" }, "c2");
    await commitFiles(provider, repo, { "a.verse": "333\n" }, "c3");
    const before = await provider.history({}, OFFLINE);
    const c1 = before.find((r) => r.message === "c1")!;
    const replaced = before
      .filter((r) => r.message === "c2" || r.message === "c3")
      .map((r) => r.hash);

    // Rewrite c2 and c3 in place the way a restack does: reset the branch to c1 and
    // commit replacements, which take the same revision numbers with new hashes.
    await lore
      .branchReset(
        { repositoryPath: repo.root, offline: true },
        { revision: c1.hash }
      )
      .waitAsync();
    await commitFiles(provider, repo, { "a.verse": "2\n" }, "c2 reworked");
    await commitFiles(provider, repo, { "a.verse": "3\n" }, "c3 reworked");

    const after = await provider.history({}, OFFLINE);

    expect(after.slice(0, 3).map((r) => r.message)).toEqual([
      "c3 reworked",
      "c2 reworked",
      "c1",
    ]);
    expect(after.some((r) => replaced.includes(r.hash))).toBe(false);
    const nums = after.map((r) => r.revisionNumber!);
    expect(new Set(nums).size).toBe(nums.length);
  });

  it("keeps loaded older revisions when a new revision lands on top", async () => {
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "c1");
    await commitFiles(provider, repo, { "a.verse": "22\n" }, "c2");
    await commitFiles(provider, repo, { "a.verse": "333\n" }, "c3");
    const firstPage = await provider.history({ limit: 2 }, OFFLINE);
    const loaded = await provider.history(
      { loadMoreFrom: firstPage[firstPage.length - 1] },
      OFFLINE
    );

    await commitFiles(provider, repo, { "a.verse": "4444\n" }, "c4");
    const refreshed = await provider.history({ limit: 2 }, OFFLINE);

    expect(refreshed.map((r) => r.message)).toEqual([
      "c4",
      ...loaded.map((r) => r.message),
    ]);
  });

  it("appends loaded older revisions on a personal branch", async () => {
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "c1");
    await commitFiles(provider, repo, { "a.verse": "22\n" }, "c2");
    await commitFiles(provider, repo, { "a.verse": "333\n" }, "c3");
    // A personal branch shows its parent's history; branchCreate switches to it.
    await lore
      .branchCreate(
        { repositoryPath: repo.root, offline: true },
        { branch: "main-personal", category: "personal" }
      )
      .waitAsync();
    await refresh(provider);
    const firstPage = await provider.history({ limit: 2 }, OFFLINE);

    const merged = await provider.history(
      { loadMoreFrom: firstPage[firstPage.length - 1] },
      OFFLINE
    );

    expect(merged.map((r) => r.message)).toEqual(["c3", "c2", "c1"]);
  });
});

// Revision hashes come from the server, which can send any text.
describe("combineHistory", () => {
  const revision = (hash: string, revisionNumber: number) =>
    ({ hash, revisionNumber }) as LoreRevision;

  it("keeps new revisions whose hashes are Object.prototype member names", () => {
    const combined = combineHistory(
      [revision("a", 1)],
      [
        revision("constructor", 4),
        revision("__proto__", 3),
        revision("toString", 2),
        revision("a", 1),
      ]
    );

    expect(combined.map((r) => r.hash)).toEqual([
      "constructor",
      "__proto__",
      "toString",
      "a",
    ]);
  });
});
