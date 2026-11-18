// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lore, LoreError } from "@lore-vcs/sdk";
import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import {
  AUDIT_WHOLE_HISTORY,
  ERR_NOT_AUTHENTICATED,
  LoreLibProvider,
} from "../loreProvider/loreLibProvider";
import {
  LoreFileAuditOutcome,
  LoreFileAuditRange,
  LoreReloggedInError,
} from "../loreProvider/loreProvider";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { commitFiles, createProvider } from "./helpers";

const byLine = (ranges: LoreFileAuditRange[]) =>
  [...ranges].sort((a, b) => a.lineFirst - b.lineFirst);

describe("fileAudit", () => {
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

  it("attributes each line at a revision to the revision that last changed it", async () => {
    const [file] = await commitFiles(
      provider,
      repo,
      { "a.txt": "a\nb\nc\n" },
      "c1"
    );
    const first = provider.status().localRevision.hash;
    await commitFiles(provider, repo, { "a.txt": "a\nB\nc\nd\n" }, "c2");
    const second = provider.status().localRevision.hash;
    fs.writeFileSync(file, "local edit only\n");

    const ranges: LoreFileAuditRange[] = [];
    await provider.fileAudit(file, second, (range) => ranges.push(range));
    const repoId = provider.status().repositoryId;

    expect(byLine(ranges)).toEqual([
      {
        lineFirst: 1,
        lineLast: 1,
        repository: repoId,
        outcome: LoreFileAuditOutcome.ATTRIBUTED,
        revision: first,
      },
      {
        lineFirst: 2,
        lineLast: 2,
        repository: repoId,
        outcome: LoreFileAuditOutcome.ATTRIBUTED,
        revision: second,
      },
      {
        lineFirst: 3,
        lineLast: 3,
        repository: repoId,
        outcome: LoreFileAuditOutcome.ATTRIBUTED,
        revision: first,
      },
      {
        lineFirst: 4,
        lineLast: 4,
        repository: repoId,
        outcome: LoreFileAuditOutcome.ATTRIBUTED,
        revision: second,
      },
    ]);
  });

  it("reports local edits as uncommitted when no revision is given", async () => {
    const [file] = await commitFiles(
      provider,
      repo,
      { "a.txt": "a\nb\n" },
      "c1"
    );
    fs.writeFileSync(file, "a\nlocal\n");

    const ranges: LoreFileAuditRange[] = [];
    await provider.fileAudit(file, "", (range) => ranges.push(range));

    expect(byLine(ranges)[1]).toEqual({
      lineFirst: 2,
      lineLast: 2,
      repository: provider.status().repositoryId,
      outcome: LoreFileAuditOutcome.UNCOMMITTED,
      revision: undefined,
    });
  });

  it("does not mark the provider busy", async () => {
    const [file] = await commitFiles(provider, repo, { "a.txt": "a\n" }, "c1");
    const busyChanges: boolean[] = [];
    provider.onBusyStatusChanged((busy) => busyChanges.push(busy));
    // Subscribing reports the current state.
    busyChanges.length = 0;

    await provider.fileAudit(
      file,
      provider.status().localRevision.hash,
      () => {}
    );
    await provider.revisionDetails(provider.status().localRevision.hash);

    expect(busyChanges).toEqual([]);
  });

  it("rejects for a path the revision does not hold", async () => {
    await commitFiles(provider, repo, { "a.txt": "a\n" }, "c1");
    const untracked = repo.writeFile("new.txt", "x\n");

    await expect(
      provider.fileAudit(
        untracked,
        provider.status().localRevision.hash,
        () => {}
      )
    ).rejects.toThrow();
  });
});

describe("revisionDetails", () => {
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

  it("returns the number, message and date of a revision", async () => {
    const before = Date.now();
    await commitFiles(provider, repo, { "a.txt": "a\n" }, "first line\n\nbody");
    const { hash, revisionNumber } = provider.status().localRevision;

    const details = await provider.revisionDetails(hash);

    expect(details.hash).toBe(hash);
    expect(details.revisionNumber).toBe(revisionNumber);
    expect(details.message).toBe("first line\n\nbody");
    expect(details.date!.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  it("resolves no names for an empty list", async () => {
    expect((await provider.userDisplayNames([])).size).toBe(0);
  });
});

describe("login errors in audit calls", () => {
  let provider: LoreLibProvider;
  let handleLoginError: ReturnType<typeof vi.fn>;

  const auditEvent = (lineFirst: number) => ({
    tag: LoreEventTag.FILE_AUDIT,
    data: {
      repository: "repo",
      revision: "r1",
      lineFirst,
      lineLast: lineFirst,
      outcome: 0,
    },
  });

  /** An SDK call whose events are `events`, then a login error if `fail`. */
  const sdkCall = (events: unknown[], fail: boolean) =>
    ({
      async *asyncIter() {
        yield* events;
        if (fail) {
          throw new LoreError(ERR_NOT_AUTHENTICATED);
        }
      },
    }) as any;

  beforeEach(() => {
    provider = createProvider("/tmp/lore-test-not-a-repository");
    // Succeeds once, so code that retries when it should not fails instead of looping.
    handleLoginError = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    provider.handleLoginError = handleLoginError as any;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    provider.dispose();
  });

  it("asks the library to walk the whole history", async () => {
    const fileAudit = vi
      .spyOn(lore, "fileAudit")
      .mockImplementation(() => sdkCall([], false));

    await provider.fileAudit("/f", "rev", () => {});

    expect(fileAudit.mock.calls[0][1]).toMatchObject({
      maxRevisions: AUDIT_WHOLE_HISTORY,
    });
  });

  it("lets parallel revision lookups fail without starting a relogin", async () => {
    vi.spyOn(lore, "revisionInfo").mockImplementation(() => sdkCall([], true));

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) => provider.revisionDetails(`r${i}`))
    );

    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(handleLoginError).not.toHaveBeenCalled();
  });

  it("returns no names, without a relogin, when the user lookup hits a login error", async () => {
    vi.spyOn(lore, "authUserInfo").mockImplementation(() => sdkCall([], true));

    expect((await provider.userDisplayNames(["u1"])).size).toBe(0);
    expect(handleLoginError).not.toHaveBeenCalled();
  });

  it("relogs in and retries an audit that failed before any range arrived", async () => {
    const fileAudit = vi
      .spyOn(lore, "fileAudit")
      .mockImplementationOnce(() => sdkCall([], true))
      .mockImplementationOnce(() => sdkCall([auditEvent(1)], false));

    const lines: number[] = [];
    await provider.fileAudit("/f", "rev", (range) =>
      lines.push(range.lineFirst)
    );

    expect(handleLoginError).toHaveBeenCalledTimes(1);
    expect(fileAudit).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([1]);
  });

  it("relogs in, but does not retry, an audit that already delivered a range", async () => {
    // The library delivers the lines a failed walk did not reach before it fails.
    const fileAudit = vi
      .spyOn(lore, "fileAudit")
      .mockImplementation(() => sdkCall([auditEvent(1)], true));

    const lines: number[] = [];
    await expect(
      provider.fileAudit("/f", "rev", (range) => lines.push(range.lineFirst))
    ).rejects.toBeInstanceOf(LoreReloggedInError);

    expect(handleLoginError).toHaveBeenCalledTimes(1);
    expect(fileAudit).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([1]);
  });

  it("passes the login error on when the relogin does not succeed", async () => {
    handleLoginError.mockReset().mockResolvedValue(false);
    vi.spyOn(lore, "fileAudit").mockImplementation(() =>
      sdkCall([auditEvent(1)], true)
    );

    const failure = provider.fileAudit("/f", "rev", () => {});

    await expect(failure).rejects.toBeInstanceOf(LoreError);
    await expect(failure).rejects.not.toBeInstanceOf(LoreReloggedInError);
  });

  it("does not retry after the relogin when the caller no longer wants the audit", async () => {
    const fileAudit = vi
      .spyOn(lore, "fileAudit")
      .mockImplementation(() => sdkCall([], true));

    await expect(
      provider.fileAudit("/f", "rev", () => {}, { stillWanted: () => false })
    ).rejects.toBeInstanceOf(LoreReloggedInError);

    expect(handleLoginError).toHaveBeenCalledTimes(1);
    expect(fileAudit).toHaveBeenCalledTimes(1);
  });

  it("starts no relogin for an audit asked not to", async () => {
    vi.spyOn(lore, "fileAudit").mockImplementation(() => sdkCall([], true));

    await expect(
      provider.fileAudit("/f", "rev", () => {}, { relogin: false })
    ).rejects.toBeInstanceOf(LoreError);

    expect(handleLoginError).not.toHaveBeenCalled();
  });

  it("still retries when only a non-fatal error event came before the login error", async () => {
    const errorEvent = {
      tag: LoreEventTag.ERROR,
      data: { errorCode: 1, message: "non-fatal", traceLocations: [] },
    };
    const fileAudit = vi
      .spyOn(lore, "fileAudit")
      .mockImplementationOnce(() => sdkCall([errorEvent], true))
      .mockImplementationOnce(() => sdkCall([auditEvent(1)], false));

    const lines: number[] = [];
    await provider.fileAudit("/f", "rev", (range) =>
      lines.push(range.lineFirst)
    );

    expect(fileAudit).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([1]);
  });
});
