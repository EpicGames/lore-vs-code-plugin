// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { commitFiles, createProvider, refresh } from "./helpers";

/**
 * Remote operations (push/pull/notification monitoring) cannot work on a purely
 * local offline repo. They must fail gracefully — never throw out of the public
 * API and never leave the provider unusable.
 */
describe("remote operations on an offline repo", () => {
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

  // The offline return value is not contractual (e.g. revisionSync can report success
  // when there is nothing to sync); what matters is that the public API resolves to a
  // boolean rather than throwing, and the provider remains usable afterwards.
  it("push resolves to a boolean instead of throwing, and the provider stays usable", async () => {
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "c1");

    await expect(provider.push()).resolves.toBeTypeOf("boolean");

    await expect(refresh(provider)).resolves.toBeDefined();
  });

  it("pull resolves to a boolean instead of throwing, and the provider stays usable", async () => {
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "c1");

    await expect(provider.pull()).resolves.toBeTypeOf("boolean");

    await expect(refresh(provider)).resolves.toBeDefined();
  });

  // Regression guard: starting remote monitoring (which fails in the background on a repo
  // with no remote) and then disposing must not surface an unhandled rejection. Before the
  // fix, dispose -> stopRemoteChangeMonitoring fired a notificationUnsubscribe that rejected
  // with "Shutting down"; vitest would fail the test on that unhandled rejection.
  it("starting monitoring then disposing does not surface an unhandled rejection", async () => {
    await refresh(provider);

    provider.startRemoteChangeMonitoring();
    await expect(refresh(provider)).resolves.toBeDefined();
    // dispose happens in afterEach; if it rejected, this test would fail.
  });
});
