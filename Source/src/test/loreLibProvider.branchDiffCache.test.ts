// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lore } from "@lore-vcs/sdk";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import {
  DEFAULT_BRANCH_DIFF_CACHE_TTL_MS,
  setLoreTuning,
} from "../util/loreLibConfig";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { commitFiles, createProvider, refresh } from "./helpers";

/**
 * On a personal branch every status refresh also computed a branch diff against the
 * parent. With `local: true` that diff is a pure function of the local revision, the
 * staged revision and the branch id, so it can be cached on those three values.
 */
describe("branch diff cache", () => {
  let repo: OfflineRepo;
  let provider: LoreLibProvider;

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

  beforeEach(async () => {
    repo = await makeOfflineRepo();
    provider = createProvider(repo.root);
    await commitFiles(provider, repo, { "a.verse": "one\n" }, "c1");
    await createPersonalBranch();
    await commitFiles(provider, repo, { "b.verse": "two\n" }, "c2");
    await refresh(provider);
  });

  afterEach(async () => {
    setLoreTuning({ branchDiffCacheTtlMs: DEFAULT_BRANCH_DIFF_CACHE_TTL_MS });
    provider.dispose();
    await repo.dispose();
    vi.restoreAllMocks();
  });

  it("does not recompute when nothing local has changed", async () => {
    const spy = vi.spyOn(lore, "branchDiff");
    await refresh(provider);
    await refresh(provider);
    expect(spy).not.toHaveBeenCalled();
  });

  it("recomputes after an explicit invalidation", async () => {
    const spy = vi.spyOn(lore, "branchDiff");
    provider.invalidateBranchDiffCache();
    await refresh(provider);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("recomputes when the local revision changes", async () => {
    const spy = vi.spyOn(lore, "branchDiff");
    await commitFiles(provider, repo, { "c.verse": "three\n" }, "c3");
    expect(spy).toHaveBeenCalled();
  });

  it("keeps the entry across the refresh that populated it", async () => {
    // Regression guard: the original patch invalidated the cache in the same
    // refreshStatus that populated it, whenever the revision or branch had changed,
    // so every commit forced two consecutive full diffs instead of one.
    await commitFiles(provider, repo, { "d.verse": "four\n" }, "c4");
    const spy = vi.spyOn(lore, "branchDiff");
    await refresh(provider);
    expect(spy).not.toHaveBeenCalled();
  });

  it("recomputes once the entry passes its time-to-live", async () => {
    // The TTL is the backstop for a parent branch advancing out of band, and on real
    // session logs it accounts for about half of all cache misses — so it is the main
    // lever on hit rate and worth pinning down.
    const spy = vi.spyOn(lore, "branchDiff");
    await refresh(provider);
    expect(spy).not.toHaveBeenCalled();

    const fiveMinutesOn = Date.now() + 5 * 60 * 1000 + 1;
    vi.spyOn(Date, "now").mockReturnValue(fiveMinutesOn);
    await refresh(provider);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("honours a configured time-to-live rather than the default", async () => {
    // The setting exists so the TTL can be tuned from measurement, which is worth
    // nothing if the configured value is not the one applied. A TTL of one second is
    // still a hit at the default's five-minute boundary if this regresses.
    setLoreTuning({ branchDiffCacheTtlMs: 1000 });
    const spy = vi.spyOn(lore, "branchDiff");
    await refresh(provider);
    expect(spy).not.toHaveBeenCalled();

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1001);
    await refresh(provider);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("reads the time-to-live per use, so a change applies without a reload", async () => {
    const spy = vi.spyOn(lore, "branchDiff");
    await refresh(provider);
    expect(spy).not.toHaveBeenCalled();

    // Entry was cached under the default TTL; shortening it now must take effect on the
    // very next refresh, with no reconstruction of anything.
    setLoreTuning({ branchDiffCacheTtlMs: 1 });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2);
    await refresh(provider);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("keeps serving from cache right up to the time-to-live", async () => {
    const spy = vi.spyOn(lore, "branchDiff");
    await refresh(provider);

    // One second short of the boundary: still a hit.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 60 * 1000 - 1000);
    await refresh(provider);
    expect(spy).not.toHaveBeenCalled();
  });

  it("recomputes when only the staged revision changes", async () => {
    // stagedRevision is a key component in its own right: staging alters what the diff
    // should report without moving the local revision or the branch.
    await refresh(provider);
    const spy = vi.spyOn(lore, "branchDiff");

    const staged = repo.writeFile("e.verse", "five\n");
    await provider.stage([staged]);
    await refresh(provider);

    expect(spy).toHaveBeenCalled();
  });

  it("still reports the branch's committed changes when served from cache", async () => {
    // A cache that returns the wrong answer is worse than no cache: b.verse is
    // committed on the personal branch and must stay visible on a cached refresh.
    await refresh(provider);
    const paths = provider
      .status()
      .unstagedChanges.concat(provider.status().untrackedChanges)
      .map((c) => c.path);
    expect(paths.some((p) => p.includes("b.verse"))).toBe(true);
  });
});
