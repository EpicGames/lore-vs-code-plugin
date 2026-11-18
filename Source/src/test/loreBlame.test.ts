// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import {
  auditedLineCount,
  blameBlockAtLine,
  LoreBlameBlock,
  LoreBlameResolver,
} from "../blame/loreBlame";
import { blockLabel } from "../blame/loreFileAuditController";
import { formatDateTime } from "../blame/loreBlameFormat";
import {
  LoreFileAuditOptions,
  LoreFileAuditOutcome,
  LoreFileAuditRange,
  LoreProvider,
  LoreReloggedInError,
  LoreRevisionDetails,
} from "../loreProvider/loreProvider";
import { createNullLogger } from "./vscodeMock";

const attributed = (
  lineFirst: number,
  lineLast: number,
  revision: string
): LoreFileAuditRange => ({
  lineFirst,
  lineLast,
  repository: "repo",
  outcome: LoreFileAuditOutcome.ATTRIBUTED,
  revision,
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Stands in for the provider calls the resolver makes. `revisionDetails` resolves only
 * when the test releases it, so tests can observe the state in between.
 */
const fakeProvider = (
  ranges: LoreFileAuditRange[],
  {
    names = { u1: "User One" } as Record<string, string>,
    failRevisions = [] as string[],
    rejectNames = false,
    audit = async (
      onRange: (range: LoreFileAuditRange) => void,
      _options?: LoreFileAuditOptions
    ) => ranges.forEach(onRange),
  } = {}
) => {
  const calls = { revisionDetails: [] as string[], userDisplayNames: 0 };
  const pending: (() => void)[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const provider = {
    status: () => ({ repositoryId: "repo" }),
    fileAudit: (
      _path: string,
      _revision: string,
      onRange: (range: LoreFileAuditRange) => void,
      options?: LoreFileAuditOptions
    ) => audit(onRange, options),
    revisionDetails: (hash: string) => {
      calls.revisionDetails.push(hash);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise<LoreRevisionDetails>((resolve, reject) =>
        pending.push(() => {
          inFlight--;
          if (failRevisions.includes(hash)) {
            reject(new Error("lookup failed"));
          } else {
            resolve({
              hash,
              revisionNumber: Number(hash.replace(/\D/g, "")) || 0,
              authorId: "u1",
              date: new Date(Date.UTC(2026, 10, 17)),
              message: `message of ${hash}\n\nbody`,
            });
          }
        })
      );
    },
    userDisplayNames: async (ids: string[]) => {
      calls.userDisplayNames++;
      if (rejectNames) {
        throw new Error("auth service down");
      }
      return new Map(
        ids.filter((id) => names[id]).map((id) => [id, names[id]])
      );
    },
  };
  const releaseAll = async () => {
    while (pending.length > 0) {
      pending.shift()!();
      await tick();
    }
  };
  const releaseNext = async () => {
    pending.shift()!();
    await tick();
  };
  return {
    provider: provider as unknown as LoreProvider,
    calls,
    releaseAll,
    releaseNext,
    maxInFlight: () => maxInFlight,
  };
};

const newResolver = (provider: LoreProvider, maxCachedRevisions?: number) =>
  new LoreBlameResolver(
    provider,
    createNullLogger() as any,
    maxCachedRevisions
  );

describe("LoreBlameResolver", () => {
  it("keeps blocks in line order and adds revision details as they arrive", async () => {
    const fake = fakeProvider([
      attributed(5, 6, "r2"),
      attributed(1, 4, "r1"),
      {
        lineFirst: 7,
        lineLast: 7,
        repository: "repo",
        outcome: LoreFileAuditOutcome.UNRESOLVED,
      },
    ]);
    const updates: string[][] = [];
    const resolving = newResolver(fake.provider).resolveFileBlame("/f", "rev", {
      onUpdate: (blocks) =>
        updates.push(
          blocks.map((b) => `${b.lineFirst}:${b.details ? "d" : "-"}`)
        ),
    });
    await tick();
    expect(updates.at(-1)).toEqual(["1:-", "5:-", "7:-"]);

    await fake.releaseAll();
    const blocks = await resolving;

    expect(updates.at(-1)).toEqual(["1:d", "5:d", "7:-"]);
    expect(blocks.map((b) => b.details?.message)).toEqual([
      "message of r1\n\nbody",
      "message of r2\n\nbody",
      undefined,
    ]);
    expect(blocks[0].details?.author).toBe("User One");
  });

  it("looks up each revision once, across blocks and calls", async () => {
    const fake = fakeProvider([
      attributed(1, 1, "r1"),
      attributed(2, 2, "r2"),
      attributed(3, 3, "r1"),
    ]);
    const resolver = newResolver(fake.provider);

    const first = resolver.resolveFileBlame("/f", "rev");
    await fake.releaseAll();
    await first;
    const second = resolver.resolveFileBlame("/f", "rev");
    await fake.releaseAll();
    await second;

    expect(fake.calls.revisionDetails.sort()).toEqual(["r1", "r2"]);
    expect(fake.calls.userDisplayNames).toBe(1);
  });

  it("falls back to the hash when a lookup fails, and retries it next time", async () => {
    const fake = fakeProvider([attributed(1, 1, "r1")], {
      failRevisions: ["r1"],
    });
    const resolver = newResolver(fake.provider);

    const resolving = resolver.resolveFileBlame("/f", "rev");
    await fake.releaseAll();
    expect((await resolving)[0].details).toEqual({
      hash: "r1",
      incomplete: true,
    });

    const again = resolver.revision("r1");
    await fake.releaseAll();
    await again;
    expect(fake.calls.revisionDetails).toEqual(["r1", "r1"]);
  });

  it("looks a failing revision up once per call, however many blocks name it", async () => {
    // The second block arrives after the first lookup has failed and left the shared
    // cache, so only the per-call sharing can stop a second lookup.
    let deliverSecond!: () => void;
    const secondDue = new Promise<void>((resolve) => (deliverSecond = resolve));
    const fake = fakeProvider([], {
      failRevisions: ["r1"],
      audit: async (onRange) => {
        onRange(attributed(1, 1, "r1"));
        await secondDue;
        onRange(attributed(3, 3, "r1"));
      },
    });
    const resolving = newResolver(fake.provider).resolveFileBlame("/f", "rev");
    await tick();
    await fake.releaseNext();
    deliverSecond();
    await tick();
    await fake.releaseAll();
    const blocks = await resolving;

    expect(fake.calls.revisionDetails).toEqual(["r1"]);
    expect(blocks.map((b) => b.details)).toEqual([
      { hash: "r1", incomplete: true },
      { hash: "r1", incomplete: true },
    ]);
  });

  it("falls back to the user id when the name does not resolve", async () => {
    const fake = fakeProvider([attributed(1, 1, "r1")], { names: {} });
    const resolving = newResolver(fake.provider).resolveFileBlame("/f", "rev");
    await fake.releaseAll();
    expect((await resolving)[0].details?.author).toBe("u1");
  });

  it("ignores ranges that arrive after a cancel", async () => {
    const token = { isCancellationRequested: false };
    const fake = fakeProvider([], {
      audit: async (onRange) => {
        onRange(attributed(1, 1, "r1"));
        token.isCancellationRequested = true;
        onRange(attributed(2, 2, "r2"));
      },
    });
    const resolving = newResolver(fake.provider).resolveFileBlame("/f", "rev", {
      token,
    });
    await tick();
    await fake.releaseAll();

    expect((await resolving).map((b) => b.lineFirst)).toEqual([1]);
    expect(fake.calls.revisionDetails).toEqual(["r1"]);
  });

  it("asks again for a name that did not resolve", async () => {
    const names: Record<string, string> = {};
    const fake = fakeProvider([attributed(1, 1, "r1")], { names });
    const resolver = newResolver(fake.provider);

    const first = resolver.resolveFileBlame("/f", "rev");
    await fake.releaseAll();
    expect((await first)[0].details).toMatchObject({
      author: "u1",
      incomplete: true,
    });

    names.u1 = "User One";
    const second = resolver.resolveFileBlame("/f", "rev");
    await fake.releaseAll();
    expect((await second)[0].details).toMatchObject({
      author: "User One",
      incomplete: false,
    });
    expect(fake.calls.revisionDetails).toEqual(["r1"]);
  });

  it("fills in incomplete details on refresh", async () => {
    const failRevisions = ["r1"];
    const fake = fakeProvider(
      [attributed(1, 1, "r1"), attributed(2, 2, "r2")],
      {
        failRevisions,
      }
    );
    const resolver = newResolver(fake.provider);
    const resolving = resolver.resolveFileBlame("/f", "rev");
    await fake.releaseAll();
    const blocks = await resolving;
    expect(blocks[0].details?.incomplete).toBe(true);

    failRevisions.length = 0;
    let updates = 0;
    const refreshing = resolver.refreshIncompleteDetails(
      blocks,
      () => updates++
    );
    await fake.releaseAll();
    await refreshing;

    expect(blocks[0].details?.message).toBe("message of r1\n\nbody");
    expect(fake.calls.revisionDetails).toEqual(["r1", "r2", "r1"]);
    expect(updates).toBe(1);
  });

  it("does not look up a revision from a linked repository", async () => {
    const fake = fakeProvider([
      { ...attributed(1, 1, "r1"), repository: "linked" },
    ]);
    const blocks = await newResolver(fake.provider).resolveFileBlame(
      "/f",
      "rev"
    );

    expect(blocks[0].linked).toBe(true);
    expect(blocks[0].details).toBeUndefined();
    expect(fake.calls.revisionDetails).toEqual([]);
  });

  it("starts over once after the audit relogged in", async () => {
    let attempt = 0;
    const fake = fakeProvider([], {
      audit: async (onRange) => {
        attempt++;
        if (attempt === 1) {
          onRange({
            lineFirst: 1,
            lineLast: 2,
            repository: "repo",
            outcome: LoreFileAuditOutcome.UNRESOLVED,
          });
          onRange(attributed(3, 3, "stale"));
          throw new LoreReloggedInError("not authenticated");
        }
        onRange(attributed(1, 3, "r1"));
      },
    });
    const updates: string[][] = [];
    const resolving = newResolver(fake.provider).resolveFileBlame("/f", "rev", {
      onUpdate: (blocks) =>
        updates.push(blocks.map((b) => b.revision ?? b.outcome)),
    });
    await tick();
    await fake.releaseAll();
    const blocks = await resolving;

    expect(attempt).toBe(2);
    expect(blocks.map((b) => [b.lineFirst, b.lineLast, b.revision])).toEqual([
      [1, 3, "r1"],
    ]);
    const restartAt = updates.findIndex((u) => u.length === 0);
    expect(restartAt).toBeGreaterThan(0);
    // The abandoned attempt's lookup settles after the restart, unseen.
    expect(updates.slice(restartAt).flat()).not.toContain("stale");
  });

  it("gives up when the audit fails on a login error again after starting over", async () => {
    let attempts = 0;
    const fake = fakeProvider([], {
      audit: async () => {
        attempts++;
        throw new LoreReloggedInError("not authenticated");
      },
    });

    await expect(
      newResolver(fake.provider).resolveFileBlame("/f", "rev")
    ).rejects.toBeInstanceOf(LoreReloggedInError);
    expect(attempts).toBe(2);
  });

  it("tells the provider the audit is no longer wanted once cancelled", async () => {
    const token = { isCancellationRequested: false };
    const answers: boolean[] = [];
    const fake = fakeProvider([], {
      audit: async (_onRange, options) => {
        answers.push(options!.stillWanted!());
        token.isCancellationRequested = true;
        answers.push(options!.stillWanted!());
      },
    });

    await newResolver(fake.provider).resolveFileBlame("/f", "rev", { token });

    expect(answers).toEqual([true, false]);
  });

  it("passes on whether the audit may start a relogin", async () => {
    const asked: (boolean | undefined)[] = [];
    const fake = fakeProvider([], {
      audit: async (_onRange, options) => {
        asked.push(options?.relogin);
      },
    });
    const resolver = newResolver(fake.provider);

    await resolver.resolveFileBlame("/f", "", { relogin: false });
    await resolver.resolveFileBlame("/f", "rev");

    expect(asked).toEqual([false, undefined]);
  });

  it("checks after the walk, before the revision details are in", async () => {
    const events: string[] = [];
    const fake = fakeProvider([attributed(1, 1, "r1")], {
      audit: async (onRange) => {
        onRange(attributed(1, 1, "r1"));
        events.push("walked");
      },
    });
    const resolving = newResolver(fake.provider).resolveFileBlame("/f", "", {
      afterWalk: async () => {
        events.push("checked");
      },
    });
    await tick();
    events.push("details");
    await fake.releaseAll();
    await resolving;

    expect(events).toEqual(["walked", "checked", "details"]);
  });

  it("fails when the check after the walk fails", async () => {
    const fake = fakeProvider([attributed(1, 1, "r1")]);
    const resolving = newResolver(fake.provider).resolveFileBlame("/f", "", {
      afterWalk: async () => {
        throw new Error("changed");
      },
    });
    // Attached before anything is awaited: the call rejects while the test waits.
    const failed = expect(resolving).rejects.toThrow("changed");
    await tick();
    await fake.releaseAll();

    await failed;
  });

  it("does not start over after a cancel", async () => {
    let attempts = 0;
    const token = { isCancellationRequested: false };
    const fake = fakeProvider([], {
      audit: async () => {
        attempts++;
        token.isCancellationRequested = true;
        throw new LoreReloggedInError("not authenticated");
      },
    });

    await expect(
      newResolver(fake.provider).resolveFileBlame("/f", "rev", { token })
    ).rejects.toBeInstanceOf(LoreReloggedInError);
    expect(attempts).toBe(1);
  });

  it("keeps a newer cache entry when an evicted lookup of the same revision fails", async () => {
    const failRevisions = ["r0"];
    const fake = fakeProvider([], { failRevisions });
    const resolver = newResolver(fake.provider, 4);

    const evicted = resolver.revision("r0");
    // Enough other revisions to push r0 out of the bounded cache.
    const others = Array.from({ length: 4 }, (_, i) =>
      resolver.revision(`x${i}`)
    );
    const newer = resolver.revision("r0");
    await fake.releaseNext(); // the first r0 lookup fails
    failRevisions.length = 0;
    await fake.releaseAll();
    await Promise.all([evicted, newer, ...others]);

    // A cache hit makes no call; not awaited, as a miss would never settle here.
    void resolver.revision("r0");
    await tick();
    expect(fake.calls.revisionDetails.filter((h) => h === "r0")).toHaveLength(
      2
    );
  });

  it("leaves details unset when lookups settle after a cancel", async () => {
    const fake = fakeProvider([attributed(1, 1, "r1")]);
    const token = { isCancellationRequested: false };
    const resolving = newResolver(fake.provider).resolveFileBlame("/f", "rev", {
      token,
    });
    await tick();
    token.isCancellationRequested = true;
    await fake.releaseAll();

    expect((await resolving)[0].details).toBeUndefined();
  });

  it("treats a rejected name lookup as unresolved and asks again later", async () => {
    const fake = fakeProvider([attributed(1, 1, "r1")], { rejectNames: true });
    const resolver = newResolver(fake.provider);

    const first = resolver.resolveFileBlame("/f", "rev");
    await fake.releaseAll();
    expect((await first)[0].details).toMatchObject({
      author: "u1",
      incomplete: true,
    });

    await resolver.revision("r1");
    expect(fake.calls.userDisplayNames).toBe(2);
  });

  it("stops updating once cancelled", async () => {
    const fake = fakeProvider([attributed(1, 1, "r1"), attributed(2, 2, "r2")]);
    const token = { isCancellationRequested: false };
    let updates = 0;
    const resolving = newResolver(fake.provider).resolveFileBlame("/f", "rev", {
      token,
      onUpdate: () => updates++,
    });
    await tick();
    const beforeCancel = updates;
    token.isCancellationRequested = true;
    await fake.releaseAll();
    await resolving;

    expect(updates).toBe(beforeCancel);
  });

  it("limits concurrent revision lookups, in a later audit too", async () => {
    let audit = 0;
    const fake = fakeProvider([], {
      audit: async (onRange) => {
        audit++;
        for (let i = 0; i < 30; i++) {
          onRange(attributed(i + 1, i + 1, `a${audit}r${i}`));
        }
      },
    });
    const resolver = newResolver(fake.provider);
    for (let run = 0; run < 2; run++) {
      // Slots are handed over as lookups finish, so the count has to stay balanced
      // for the limit to hold in the next audit as well.
      const resolving = resolver.resolveFileBlame("/f", "rev");
      await tick();
      await fake.releaseAll();
      await resolving;
    }

    expect(fake.calls.revisionDetails).toHaveLength(60);
    expect(fake.maxInFlight()).toBe(8);
  });
});

describe("blameBlockAtLine", () => {
  const blocks: LoreBlameBlock[] = [
    attributed(1, 3, "r1"),
    attributed(4, 4, "r2"),
    attributed(7, 9, "r3"),
  ];

  it("finds the block holding a line", () => {
    expect(blameBlockAtLine(blocks, 1)?.revision).toBe("r1");
    expect(blameBlockAtLine(blocks, 3)?.revision).toBe("r1");
    expect(blameBlockAtLine(blocks, 4)?.revision).toBe("r2");
    expect(blameBlockAtLine(blocks, 9)?.revision).toBe("r3");
  });

  it("returns nothing for a line no block covers yet", () => {
    expect(blameBlockAtLine(blocks, 5)).toBeUndefined();
    expect(blameBlockAtLine(blocks, 10)).toBeUndefined();
    expect(blameBlockAtLine([], 1)).toBeUndefined();
  });
});

describe("blockLabel", () => {
  it("shows the date, author and message summary once details are in", () => {
    const label = blockLabel({
      ...attributed(1, 1, "r1"),
      details: {
        hash: "r1",
        author: "User One",
        date: new Date(2026, 10, 17),
        message: "Summary\n\nbody",
      },
    });
    expect(label).toMatch(/^2026-11-17 User One\u00a0* Summary$/);
  });

  it("drops the pending marker once the audit has stopped", () => {
    expect(blockLabel(attributed(1, 1, "0123456789abcdef"), false)).toBe(
      "0123456789ab"
    );
  });

  it("shows the hash while details are pending, and the outcome without a revision", () => {
    expect(blockLabel(attributed(1, 1, "0123456789abcdef"))).toBe(
      "0123456789ab …"
    );
    expect(
      blockLabel({
        lineFirst: 1,
        lineLast: 1,
        repository: "repo",
        outcome: LoreFileAuditOutcome.UNCOMMITTED,
      })
    ).toBe("Not committed");
  });
});

describe("blockLabel after a failed lookup", () => {
  it("marks a revision from a linked repository", () => {
    expect(
      blockLabel({
        ...attributed(1, 1, "0123456789abcdef"),
        repository: "linked",
        linked: true,
      })
    ).toBe("0123456789ab (linked repository)");
  });

  it("shows the hash instead of a blank column", () => {
    expect(
      blockLabel({
        ...attributed(1, 1, "0123456789abcdef"),
        details: { hash: "0123456789abcdef", incomplete: true },
      })
    ).toBe("0123456789ab");
  });
});

describe("formatDateTime", () => {
  it("uses YYYY-MM-DD and a 24-hour clock in local time", () => {
    expect(formatDateTime(new Date(2026, 0, 5, 15, 7))).toBe(
      "2026-01-05 15:07"
    );
    expect(formatDateTime(new Date(2026, 0, 5, 9, 7))).toBe("2026-01-05 09:07");
  });

  it("is empty for a missing or invalid date", () => {
    expect(formatDateTime(undefined)).toBe("");
    expect(formatDateTime(new Date(NaN))).toBe("");
  });
});

describe("auditedLineCount", () => {
  const doc = (text: string) => {
    const lines = text.split("\n");
    return {
      lineCount: lines.length,
      lineAt: (line: number) => ({ text: lines[line] }),
    };
  };

  it("leaves out the empty line after a final newline", () => {
    expect(auditedLineCount(doc("a\nb\nc\n"))).toBe(3);
  });

  it("counts every line of a file without a final newline", () => {
    expect(auditedLineCount(doc("a\nb\nc"))).toBe(3);
  });

  it("counts an empty file as one line", () => {
    expect(auditedLineCount(doc(""))).toBe(1);
  });
});
