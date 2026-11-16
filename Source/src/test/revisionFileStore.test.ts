// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RevisionFileStore } from "../sourceControlProvider/revisionFileStore";
import { createNullLogger } from "./vscodeMock";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { commitFiles, createProvider, refresh } from "./helpers";

describe("RevisionFileStore", () => {
  let repo: OfflineRepo;
  let provider: ReturnType<typeof createProvider>;
  let store: RevisionFileStore;
  let revision: string;

  beforeEach(async () => {
    repo = await makeOfflineRepo();
    provider = createProvider(repo.root);
    await commitFiles(
      provider,
      repo,
      { "a.verse": "committed contents\n" },
      "c1"
    );
    revision = provider.status().localRevision.hash;
    store = new RevisionFileStore(
      provider,
      repo.root,
      createNullLogger() as any
    );
  });

  afterEach(async () => {
    store.dispose();
    await repo.dispose();
  });

  it("materializes a committed file's contents at a revision", async () => {
    const output = await store.getRevisionFile("a.verse", revision);
    expect(fs.readFileSync(output, "utf8")).toBe("committed contents\n");
  });

  it("reuses the same output path for a repeated request", async () => {
    const first = await store.getRevisionFile("a.verse", revision);
    const second = await store.getRevisionFile("a.verse", revision);
    expect(second).toBe(first);
  });

  it("refuses to fetch an untracked file when no revision is given", async () => {
    const untracked = repo.writeFile("b.verse", "scratch\n");
    await refresh(provider);

    await expect(store.getRevisionFile(untracked)).rejects.toThrow("untracked");
  });

  it("bounds the materialized files it keeps on disk", async () => {
    // Each commit produces a new content hash, so without eviction this leaves one
    // full file copy per revision for the lifetime of the window. The cap is injected
    // rather than defaulted so this needs 4 real commits instead of 257.
    const bounded = new RevisionFileStore(
      provider,
      repo.root,
      createNullLogger() as any,
      2
    );
    const outputs: string[] = [];
    for (let i = 0; i < 4; i++) {
      await commitFiles(provider, repo, { "a.verse": `rev ${i}\n` }, `c${i}`);
      outputs.push(
        await bounded.getRevisionFile(
          "a.verse",
          provider.status().localRevision.hash
        )
      );
    }

    const remaining = outputs.filter((p) => fs.existsSync(p));
    expect(remaining).toHaveLength(2);
    // The most recent request must survive: it may still be open in a diff editor.
    expect(fs.existsSync(outputs[outputs.length - 1])).toBe(true);
    // ...and the oldest must be the one that went.
    expect(fs.existsSync(outputs[0])).toBe(false);
    bounded.dispose();
  });

  it("re-materializes a file whose cached copy was evicted", async () => {
    const first = await store.getRevisionFile("a.verse", revision);
    fs.rmSync(first, { force: true });

    const second = await store.getRevisionFile("a.verse", revision);
    expect(fs.readFileSync(second, "utf8")).toBe("committed contents\n");
  });
});
