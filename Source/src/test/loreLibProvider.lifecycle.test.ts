// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { createProvider, refresh } from "./helpers";

/**
 * Tier-2 integration: the real LoreLibProvider driving the real @lore-vcs/sdk
 * against a throwaway offline repository. `vscode` is aliased to a mock
 * (see vitest.config.ts) so the provider imports resolve in a plain Node run.
 *
 * This file covers the end-to-end write -> stage -> commit -> clean lifecycle;
 * change classification, history, revert, and asset queries have their own files.
 */
describe("LoreLibProvider lifecycle against an offline repo", () => {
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

  it("initializes from an offline repo", async () => {
    await refresh(provider);
    expect(provider.initialized()).toBe(true);
  });

  it("moves a file to stagedChanges after stage()", async () => {
    const file = repo.writeFile("hello.verse", "hello\n");

    await provider.stage([file]);
    await refresh(provider);

    expect(provider.status().stagedChanges.map((c) => c.path)).toContain(
      "hello.verse"
    );
  });

  it("moves a file back out of the index after unstage()", async () => {
    const file = repo.writeFile("hello.verse", "hello\n");
    await provider.stage([file]);
    await refresh(provider);
    expect(provider.status().stagedChanges.map((c) => c.path)).toContain(
      "hello.verse"
    );

    await provider.unstage([file]);
    await refresh(provider);

    const s = provider.status();
    expect(s.stagedChanges.map((c) => c.path)).not.toContain("hello.verse");
    expect(s.untrackedChanges.map((c) => c.path)).toContain("hello.verse");
  });

  it("commits staged changes and reports a clean tree with the commit in history", async () => {
    const file = repo.writeFile("hello.verse", "hello\n");
    await provider.stage([file]);

    await provider.commit("first commit");
    await refresh(provider);

    const s = provider.status();
    expect(
      s.stagedChanges.length +
        s.unstagedChanges.length +
        s.untrackedChanges.length
    ).toBe(0);

    const history = await provider.history({}, { preferOffline: true });
    expect(history[0].message).toBe("first commit");
  });
});
