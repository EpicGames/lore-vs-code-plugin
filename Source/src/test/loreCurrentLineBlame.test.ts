// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lore } from "@lore-vcs/sdk";
import * as path from "path";
import { LoreBlameBlock, LoreBlameResolver } from "../blame/loreBlame";
import {
  auditMatchesDocument,
  blameForLine,
  blameKey,
  contentHash,
  ghostTextLabel,
  isInsideRepository,
  LoreBlameEntry,
  LoreBlameStore,
  mayHaveBlame,
} from "../blame/loreCurrentLineBlame";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import {
  LoreChangeType,
  LoreFileAuditOutcome,
  LoreRepositoryState,
} from "../loreProvider/loreProvider";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { commitFiles, createProvider, refresh } from "./helpers";
import { createNullLogger } from "./vscodeMock";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A job that finishes when the test says so. */
const controlledJob = () => {
  const runs: string[] = [];
  const finishers = new Map<string, (ok: boolean) => void>();
  const job = (entry: LoreBlameEntry) => {
    runs.push(entry.key);
    return new Promise<void>((resolve, reject) =>
      finishers.set(entry.key, (ok) => (ok ? resolve() : reject(new Error())))
    );
  };
  const finish = async (key: string, ok = true) => {
    finishers.get(key)!(ok);
    await tick();
  };
  return { job, runs, finish };
};

describe("LoreBlameStore", () => {
  it("runs one audit at a time", async () => {
    const { job, runs, finish } = controlledJob();
    const store = new LoreBlameStore(() => {});

    store.request("a", job);
    store.request("b", job);
    expect(runs).toEqual(["a"]);

    await finish("a");
    expect(runs).toEqual(["a", "b"]);
  });

  it("lets only the latest request wait, so passing files are not audited", async () => {
    const { job, runs, finish } = controlledJob();
    const store = new LoreBlameStore(() => {});

    store.request("a", job);
    store.request("b", job);
    store.request("c", job);
    await finish("a");

    expect(runs).toEqual(["a", "c"]);
    expect(store.get("b")).toBeUndefined();
  });

  it("drops the waiting audit when focus returns to the running one", async () => {
    const { job, runs, finish } = controlledJob();
    const store = new LoreBlameStore(() => {});

    store.request("a", job);
    store.request("b", job);
    store.request("a", job);
    await finish("a");

    expect(runs).toEqual(["a"]);
    expect(store.get("b")).toBeUndefined();
  });

  it("keeps the waiting audit when it is the one asked for again", async () => {
    const { job, runs, finish } = controlledJob();
    const store = new LoreBlameStore(() => {});

    store.request("a", job);
    store.request("b", job);
    store.request("b", job);
    await finish("a");

    expect(runs).toEqual(["a", "b"]);
  });

  it("reuses a finished or running audit instead of starting another", async () => {
    const { job, runs, finish } = controlledJob();
    const store = new LoreBlameStore(() => {});

    const running = store.request("a", job);
    expect(store.request("a", job)).toBe(running);
    await finish("a");
    expect(store.request("a", job)).toBe(running);

    expect(runs).toEqual(["a"]);
    expect(running.state).toBe("done");
  });

  it("keeps a failure until the retry interval has passed", async () => {
    const { job, runs, finish } = controlledJob();
    let now = 0;
    const store = new LoreBlameStore(
      () => {},
      16,
      1000,
      () => now
    );

    store.request("a", job);
    await finish("a", false);
    expect(store.get("a")?.state).toBe("failed");

    now = 999;
    store.request("a", job);
    expect(runs).toEqual(["a"]);

    now = 1000;
    store.request("a", job);
    expect(runs).toEqual(["a", "a"]);
  });

  it("reports a failed entry again once it is due for a retry", async () => {
    vi.useFakeTimers();
    try {
      const changes: string[] = [];
      // A clock that stands still: only the timer can make the entry due, as when it
      // fires a little before the interval has passed by the clock.
      const store = new LoreBlameStore(
        (key) => changes.push(key),
        16,
        1000,
        () => 0
      );

      store.request("a", async () => {
        throw new Error("not found");
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(changes).toEqual(["a"]);

      await vi.advanceTimersByTimeAsync(999);
      expect(changes).toEqual(["a"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(changes).toEqual(["a", "a"]);
      // The retry the report leads to runs even if the timer fired early.
      let retried = false;
      store.request("a", async () => {
        retried = true;
      });
      expect(retried).toBe(true);

      store.request("b", async () => {
        throw new Error("not found");
      });
      await vi.advanceTimersByTimeAsync(0);
      store.dispose();
      await vi.advanceTimersByTimeAsync(1000);
      // The retried "a" finishing, then only the failure of "b": none after dispose.
      expect(changes).toEqual(["a", "a", "a", "b"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("evicts the least recently requested entries, never the running one", async () => {
    const { job, finish } = controlledJob();
    const store = new LoreBlameStore(() => {}, 2);

    store.request("a", job);
    await finish("a");
    store.request("b", job);
    await finish("b");
    store.request("a", job);
    store.request("c", job);

    expect(store.get("b")).toBeUndefined();
    expect(store.get("a")?.state).toBe("done");
    expect(store.get("c")?.state).toBe("running");
  });

  it("keeps the running and the waiting entry even over the limit", () => {
    const { job } = controlledJob();
    const store = new LoreBlameStore(() => {}, 1);

    store.request("a", job);
    store.request("b", job);

    expect(store.get("a")?.state).toBe("running");
    expect(store.get("b")?.state).toBe("queued");
  });

  it("waits twice as long before each retry of a file that keeps failing", async () => {
    let now = 0;
    let runs = 0;
    const store = new LoreBlameStore(
      () => {},
      16,
      1000,
      () => now
    );
    const failing = async () => {
      runs++;
      throw new Error("not found");
    };

    store.request("a", failing);
    await tick();
    now = 1000;
    store.request("a", failing);
    await tick();
    expect(runs).toBe(2);

    now = 2999;
    store.request("a", failing);
    expect(runs).toBe(2);
    now = 3000;
    store.request("a", failing);
    expect(runs).toBe(3);
  });

  it("stays silent about an entry that has been replaced", async () => {
    let now = 0;
    const changes: string[] = [];
    const store = new LoreBlameStore(
      (key) => changes.push(key),
      16,
      1000,
      () => now
    );
    let lateUpdate!: () => void;

    store.request("a", async (_entry, onUpdate) => {
      lateUpdate = onUpdate;
      throw new Error("not found");
    });
    await tick();
    now = 1000;
    store.request("a", () => new Promise<void>(() => {}));
    changes.length = 0;
    lateUpdate();

    expect(changes).toEqual([]);
  });

  it("reports changes of the entries it still holds", async () => {
    const changes: string[] = [];
    const store = new LoreBlameStore((key) => changes.push(key));

    store.request("a", async (_entry, onUpdate) => onUpdate());
    await tick();

    expect(changes).toEqual(["a", "a"]);
  });

  it("starts nothing queued and reports nothing after dispose", async () => {
    const { job, runs, finish } = controlledJob();
    const changes: string[] = [];
    const store = new LoreBlameStore((key) => changes.push(key));

    store.request("a", job);
    store.request("b", job);
    store.dispose();
    await finish("a");

    expect(runs).toEqual(["a"]);
    expect(changes).toEqual([]);
  });
});

describe("ghostTextLabel", () => {
  const block = {
    lineFirst: 1,
    lineLast: 1,
    repository: "repo",
    outcome: LoreFileAuditOutcome.ATTRIBUTED,
    revision: "0123456789abcdef",
  };

  it("shows the author, date and message summary", () => {
    expect(
      ghostTextLabel({
        ...block,
        details: {
          hash: block.revision,
          author: "User One",
          date: new Date(2026, 10, 17),
          message: "Summary\n\nbody",
        },
      })
    ).toBe("User One, 2026-11-17 • Summary");
  });

  it("shortens a long summary", () => {
    const label = ghostTextLabel({
      ...block,
      details: { hash: block.revision, author: "A", message: "x".repeat(80) },
    })!;
    expect(label).toBe(`A • ${"x".repeat(49)}…`);
  });

  it("shows nothing while details are pending, then the hash if they fail", () => {
    expect(ghostTextLabel(block)).toBeUndefined();
    expect(
      ghostTextLabel({
        ...block,
        details: { hash: block.revision, incomplete: true },
      })
    ).toBe("0123456789ab");
  });

  it("names the outcome of a line without a revision", () => {
    expect(
      ghostTextLabel({
        lineFirst: 1,
        lineLast: 1,
        repository: "repo",
        outcome: LoreFileAuditOutcome.BINARY_IN_HISTORY,
      })
    ).toBe("Binary content in history");
  });
});

describe("blameForLine", () => {
  const block = (lineFirst: number, lineLast: number): LoreBlameBlock => ({
    lineFirst,
    lineLast,
    repository: "repo",
    outcome: LoreFileAuditOutcome.ATTRIBUTED,
    revision: `r${lineFirst}`,
  });
  const blocks = [block(1, 1), block(2, 3)];

  it("finds the block of an editor line, which Lore numbers from 1", () => {
    expect(blameForLine(blocks, 0)).toBe(blocks[0]);
    expect(blameForLine(blocks, 1)).toBe(blocks[1]);
    expect(blameForLine(blocks, 2)).toBe(blocks[1]);
  });

  it("finds nothing for a line no block covers yet", () => {
    expect(blameForLine(blocks, 3)).toBeUndefined();
    expect(blameForLine([], 0)).toBeUndefined();
  });
});

describe("blameKey", () => {
  const status = (parts: Partial<LoreRepositoryState>) =>
    ({
      repositoryId: "repo",
      localRevision: { hash: "branch-point" },
      ...parts,
    }) as unknown as LoreRepositoryState;

  it("uses the synced revision of a personal branch, not its branch point", () => {
    const personal = status({ syncedRevision: { hash: "synced" } });
    expect(blameKey(personal, "a.ts", "h")).toBe(
      blameKey(status({ localRevision: { hash: "synced" } }), "a.ts", "h")
    );
    expect(blameKey(personal, "a.ts", "h")).not.toBe(
      blameKey(status({}), "a.ts", "h")
    );
  });

  it("changes with the saved content, and only with it", () => {
    const s = status({});
    expect(blameKey(s, "a.ts", contentHash("one\n"))).toBe(
      blameKey(s, "a.ts", contentHash("one\n"))
    );
    expect(blameKey(s, "a.ts", contentHash("one\n"))).not.toBe(
      blameKey(s, "a.ts", contentHash("two\n"))
    );
  });
});

describe("auditMatchesDocument", () => {
  const entry = (
    state: LoreBlameEntry["state"],
    lineLasts: number[]
  ): LoreBlameEntry => ({
    key: "k",
    state,
    blocks: lineLasts.map((lineLast) => ({
      lineFirst: lineLast,
      lineLast,
      repository: "repo",
      outcome: LoreFileAuditOutcome.ATTRIBUTED,
      revision: "r",
    })),
  });

  it("accepts a finished audit that covers every line of the document", () => {
    expect(auditMatchesDocument(entry("done", [3, 1]), 3)).toBe(true);
  });

  it("rejects a finished audit of a file with another line count", () => {
    expect(auditMatchesDocument(entry("done", [2]), 3)).toBe(false);
    expect(auditMatchesDocument(entry("done", [4]), 3)).toBe(false);
  });

  it("accepts an audit still running, whose blocks are not all in", () => {
    expect(auditMatchesDocument(entry("running", [1]), 3)).toBe(true);
  });
});

describe("isInsideRepository", () => {
  it("accepts files under the root, including names that start with two dots", () => {
    expect(isInsideRepository("/repo", "/repo/a.ts", path.posix)).toBe(true);
    expect(isInsideRepository("/repo", "/repo/..config", path.posix)).toBe(
      true
    );
  });

  it("rejects the root itself and files outside it", () => {
    expect(isInsideRepository("/repo", "/repo", path.posix)).toBe(false);
    expect(isInsideRepository("/repo", "/other/a.ts", path.posix)).toBe(false);
    expect(isInsideRepository("/repo/sub", "/repo/a.ts", path.posix)).toBe(
      false
    );
  });

  it("rejects a file on another Windows drive", () => {
    expect(isInsideRepository("C:\\repo", "C:\\repo\\a.ts", path.win32)).toBe(
      true
    );
    expect(isInsideRepository("C:\\repo", "D:\\a.ts", path.win32)).toBe(false);
  });
});

describe("mayHaveBlame", () => {
  const change = (type: LoreChangeType, path: string) => ({ type, path });
  const status = (parts: Partial<LoreRepositoryState>) =>
    ({
      untrackedChanges: [],
      unstagedChanges: [],
      stagedChanges: [],
      ...parts,
    }) as unknown as LoreRepositoryState;
  const blameable = (s: LoreRepositoryState, file: string) =>
    mayHaveBlame(s, "/repo", `/repo/${file}`);

  it("is false for an untracked file and true otherwise", () => {
    const s = status({
      untrackedChanges: [change(LoreChangeType.ADD, "new.ts")],
    });
    expect(blameable(s, "new.ts")).toBe(false);
    expect(blameable(s, "old.ts")).toBe(true);
  });

  it("is false for the destination of a local move or copy, and for a staged add", () => {
    const s = status({
      unstagedChanges: [
        change(LoreChangeType.MOVE, "moved.ts"),
        change(LoreChangeType.COPY, "copied.ts"),
      ],
      stagedChanges: [change(LoreChangeType.ADD, "staged.ts")],
    });
    expect(blameable(s, "moved.ts")).toBe(false);
    expect(blameable(s, "copied.ts")).toBe(false);
    expect(blameable(s, "staged.ts")).toBe(false);
  });

  it("is true for a file with local edits, staged or not", () => {
    const s = status({
      unstagedChanges: [change(LoreChangeType.MODIFY, "edited.ts")],
      stagedChanges: [change(LoreChangeType.MODIFY, "staged.ts")],
    });
    expect(blameable(s, "edited.ts")).toBe(true);
    expect(blameable(s, "staged.ts")).toBe(true);
  });

  it("uses Lore's own lists where a personal branch has them", () => {
    // Against the branch point, a file the branch added and committed looks new.
    const s = status({
      untrackedChanges: [change(LoreChangeType.ADD, "committed-on-branch.ts")],
      syncedUntrackedChanges: [],
      unstagedChanges: [change(LoreChangeType.MODIFY, "moved.ts")],
      syncedUnstagedChanges: [change(LoreChangeType.MOVE, "moved.ts")],
    });
    expect(blameable(s, "committed-on-branch.ts")).toBe(true);
    expect(blameable(s, "moved.ts")).toBe(false);
  });
});

describe("current-line blame against a real repository", () => {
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

  it("blames the saved file: Lore reports local edits as not committed", async () => {
    const [file] = await commitFiles(
      provider,
      repo,
      { "a.txt": "one\ntwo\nthree\nfour\n" },
      "c1"
    );
    const first = provider.status().localRevision.hash;
    await commitFiles(
      provider,
      repo,
      { "a.txt": "one\nTWO\nthree\nfour\n" },
      "c2"
    );
    await refresh(provider);
    const second = provider.status().localRevision.hash;
    // Saved local edits: a line inserted at the top, one changed, one deleted.
    fs.writeFileSync(file, "inserted\none\nTWO\nTHREE\n");

    const blocks = await new LoreBlameResolver(
      provider,
      createNullLogger() as any
    ).resolveFileBlame(file, "");

    const blameOf = (line: number) => {
      const block = blameForLine(blocks, line);
      return block?.revision ?? block?.outcome;
    };
    expect([0, 1, 2, 3].map(blameOf)).toEqual([
      LoreFileAuditOutcome.UNCOMMITTED,
      first,
      second,
      LoreFileAuditOutcome.UNCOMMITTED,
    ]);
    // The empty line after the final newline has no blame.
    expect(blameOf(4)).toBeUndefined();
  });

  it("blames a personal branch's own commits, not its branch point", async () => {
    const [file] = await commitFiles(
      provider,
      repo,
      { "a.txt": "one\ntwo\n" },
      "on main"
    );
    const onMain = provider.status().localRevision.hash;
    await lore
      .branchCreate(
        { repositoryPath: repo.root, offline: true },
        { branch: "main-blame", category: "personal" }
      )
      .waitAsync();
    const [, added] = await commitFiles(
      provider,
      repo,
      { "a.txt": "one\nTWO\n", "b.txt": "new\n" },
      "on the branch"
    );
    await refresh(provider);
    const status = provider.status();

    // The changes are listed against the branch point; the blame must not be. File Audit
    // opens the synced revision; the ghost text audits the disk, which Lore reads at it.
    expect(status.localRevision.hash).toBe(onMain);
    const synced = status.syncedRevision!.hash;
    expect(synced).not.toBe(onMain);
    expect(mayHaveBlame(status, repo.root, added)).toBe(true);

    const blocks = await new LoreBlameResolver(
      provider,
      createNullLogger() as any
    ).resolveFileBlame(file, "");
    expect(
      [1, 2].map(
        (line) =>
          blocks.find((b) => b.lineFirst <= line && line <= b.lineLast)
            ?.revision
      )
    ).toEqual([onMain, synced]);
  });
});
