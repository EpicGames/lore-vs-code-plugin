// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lore } from "@lore-vcs/sdk";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import { LoreChangeType } from "../loreProvider/loreProvider";
import {
  DEFAULT_FILE_COUNT_LIMIT,
  setLoreLibCaps,
} from "../util/loreLibConfig";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { createProvider, refresh } from "./helpers";

/**
 * Exercises `lore-vs-code.nativeArgs` against the real native library.
 *
 * The point of these settings is that someone can reach a library knob during an
 * incident without a new plugin build. That only holds if the values actually arrive at
 * the library, which is not something the type system can promise: the binding accepts an
 * arbitrary object and silently ignores names it does not recognise, so a plumbing
 * mistake presents as a setting that appears to be applied and does nothing.
 *
 * Delivery is therefore asserted at the boundary — the object the provider hands to the
 * SDK for a real operation — rather than through a behavioural side effect. There is no
 * global argument with an effect that is both observable in a local repository and
 * honoured on the operations this provider performs: probing the library directly showed
 * `dryRun: true` does not suppress `fileReset`, so an absent side effect would have said
 * nothing about whether the argument arrived.
 *
 * What the library then does with a given argument is the library's behaviour, and has to
 * be established per argument against the library itself. These tests pin the part this
 * repository owns: that a configured value reaches it, unaltered, on every call.
 */
describe("nativeArgs reach the native library", () => {
  let repo: OfflineRepo;
  let provider: LoreLibProvider;

  const resetCaps = (nativeArgs: Record<string, unknown> = {}) =>
    setLoreLibCaps({
      fileCountLimit: DEFAULT_FILE_COUNT_LIMIT,
      maxThreads: 0,
      nativeArgs,
    });

  beforeEach(async () => {
    resetCaps();
    repo = await makeOfflineRepo();
    provider = createProvider(repo.root);
  });

  afterEach(async () => {
    resetCaps();
    provider.dispose();
    await repo.dispose();
  });

  it("stages normally with no overrides configured", async () => {
    const file = repo.writeFile("a.verse", "one\n");

    await provider.stage([file]);
    await refresh(provider);

    expect(provider.status().stagedChanges).toContainEqual({
      type: LoreChangeType.ADD,
      path: "a.verse",
    });
  });

  it("delivers configured overrides to the library on a real operation", async () => {
    // storeKeepAlive is deliberately not used here: it holds store references open for
    // its 10 second default, which outlives the fixture teardown.
    resetCaps({ fileSizeLimit: 4096, compressTaskLimit: 2 });
    const file = repo.writeFile("a.verse", "one\n");
    const fileStage = vi.spyOn(lore, "fileStage");

    await provider.stage([file]);

    expect(fileStage).toHaveBeenCalled();
    const globals = fileStage.mock.calls[0][0] as Record<string, unknown>;
    expect(globals).toMatchObject({
      repositoryPath: repo.root,
      fileCountLimit: DEFAULT_FILE_COUNT_LIMIT,
      fileSizeLimit: 4096,
      compressTaskLimit: 2,
    });
    fileStage.mockRestore();
  });

  it("does not let an override displace a correctness-bearing per-call argument", async () => {
    // `offline` decides whether an operation may contact the remote, and the local status
    // refresh passes it deliberately. An override that could win here would silently
    // change what an operation means, so per-call arguments are applied after overrides.
    resetCaps({ local: false, offline: false });
    const repositoryStatus = vi.spyOn(lore, "repositoryStatus");

    await refresh(provider);

    const globals = repositoryStatus.mock.calls.map(
      ([g]) => g as Record<string, unknown>
    );
    expect(globals.length).toBeGreaterThan(0);
    expect(globals.some((g) => g.offline === true || g.local === true)).toBe(
      true
    );
    repositoryStatus.mockRestore();
  });

  it("keeps working under restrictive concurrency and store overrides", async () => {
    // The knobs QA would actually reach for. These have no observable result to assert,
    // so what is being pinned is that setting them does not break correctness — the
    // failure this guards against is a value that quietly corrupts or drops work.
    resetCaps({
      fileCountLimit: 1,
      fileSizeLimit: 1024,
      compressTaskLimit: 1,
      storeKeepAlive: true,
      storeKeepAliveSeconds: 1,
    });
    const files = [
      repo.writeFile("a.verse", "one\n"),
      repo.writeFile("nested/b.verse", "two\n"),
      repo.writeFile("nested/deeper/c.verse", "three\n"),
    ];

    await provider.stage(files);
    await provider.commit("commit under restrictive overrides");
    await refresh(provider);

    const status = provider.status();
    expect(status.stagedChanges).toEqual([]);
    expect(status.unstagedChanges).toEqual([]);

    fs.writeFileSync(files[0], "one changed\n");
    await refresh(provider);
    expect(provider.status().unstagedChanges).toContainEqual({
      type: LoreChangeType.MODIFY,
      path: "a.verse",
    });
  });

  it("ignores an unrecognised argument name rather than failing the call", async () => {
    // Documents the trap the setting description warns about: a snake_case or misspelled
    // name is accepted and does nothing, so nothing about the behaviour reveals that a
    // value never applied. `dry_run` is the snake_case spelling of a real argument.
    resetCaps({ dry_run: true, not_a_real_argument: 123 });
    const file = repo.writeFile("a.verse", "one\n");

    await provider.stage([file]);
    await refresh(provider);

    expect(provider.status().stagedChanges).toContainEqual({
      type: LoreChangeType.ADD,
      path: "a.verse",
    });
  });
});
