// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lore } from "@lore-vcs/sdk";
import { LoreBranchLocation, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { LoreEvent } from "@lore-vcs/sdk/types/events";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import {
  MIN_VALID_BRANCH_CREATED_MS,
  parseBranchList,
} from "../loreProvider/loreLibParsers";
import { LoreBranch } from "../loreProvider/loreProvider";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { commitFiles, createProvider, refresh } from "./helpers";

const OFFLINE = { preferOffline: true } as const;

const createBranch = async (root: string, branch: string) => {
  await lore
    .branchCreate({ repositoryPath: root, offline: true }, { branch })
    .waitAsync();
};

const branchListEntry = (
  overrides: Partial<{
    location: LoreBranchLocation;
    id: string;
    name: string;
    category: string;
    latest: string;
    stack: { branch: string; revision: string }[];
    created: number;
    isCurrent: boolean;
    archived: boolean;
  }>
): LoreEvent =>
  ({
    tag: LoreEventTag.BRANCH_LIST_ENTRY,
    data: {
      location: LoreBranchLocation.LOCAL,
      id: "id",
      name: "name",
      category: "",
      latest: "rev-local",
      stack: [],
      creator: "",
      created: 0,
      isCurrent: false,
      archived: false,
      ...overrides,
    },
  }) as unknown as LoreEvent;

describe("parseBranchList", () => {
  it("dedupes local and remote entries by id, preferring the local entry", () => {
    const events = [
      branchListEntry({ id: "b1", name: "main", latest: "rev-local" }),
      branchListEntry({
        id: "b1",
        name: "main",
        latest: "rev-remote",
        location: LoreBranchLocation.REMOTE,
      }),
      branchListEntry({
        id: "b2",
        name: "remote-only",
        latest: "rev-remote-2",
        location: LoreBranchLocation.REMOTE,
      }),
    ];

    const branches = parseBranchList(events);

    expect(branches).toHaveLength(2);
    expect(branches.find((b) => b.id === "b1")?.latest).toBe("rev-local");
    expect(branches.find((b) => b.id === "b2")?.name).toBe("remote-only");
  });

  it("records every location a branch is listed at", () => {
    const events = [
      branchListEntry({
        id: "b1",
        name: "both",
        location: LoreBranchLocation.REMOTE,
      }),
      branchListEntry({ id: "b1", name: "both" }),
      branchListEntry({ id: "b2", name: "local-only" }),
      branchListEntry({
        id: "b3",
        name: "remote-only",
        location: LoreBranchLocation.REMOTE,
      }),
    ];

    const byName = Object.fromEntries(
      parseBranchList(events).map((b) => [b.name, b])
    );

    expect(byName["both"]).toMatchObject({ local: true, remote: true });
    expect(byName["local-only"]).toMatchObject({ local: true, remote: false });
    expect(byName["remote-only"]).toMatchObject({ local: false, remote: true });
  });

  it("prefers the local entry regardless of stream order", () => {
    const events = [
      branchListEntry({
        id: "b1",
        latest: "rev-remote",
        location: LoreBranchLocation.REMOTE,
      }),
      branchListEntry({ id: "b1", latest: "rev-local" }),
    ];

    expect(parseBranchList(events)[0].latest).toBe("rev-local");
  });

  it("sorts by branch name and keeps the full ancestry chain from the stack", () => {
    const events = [
      branchListEntry({
        id: "b3",
        name: "zeta",
        stack: [
          { branch: "b2", revision: "r" },
          { branch: "b1", revision: "r" },
        ],
      }),
      branchListEntry({ id: "b1", name: "main", stack: [] }),
      branchListEntry({
        id: "b2",
        name: "alpha",
        stack: [{ branch: "b1", revision: "r" }],
      }),
    ];

    const branches = parseBranchList(events);

    expect(branches.map((b) => b.name)).toEqual(["alpha", "main", "zeta"]);
    expect(branches.map((b) => b.ancestorIds)).toEqual([
      ["b1"],
      [],
      ["b2", "b1"],
    ]);
  });

  it("treats a creation time at or near the epoch as unknown", () => {
    const validCreated = Date.UTC(2026, 0, 1);
    const events = [
      branchListEntry({ id: "b1", name: "zero", created: 0 }),
      branchListEntry({
        id: "b2",
        name: "near-epoch",
        created: MIN_VALID_BRANCH_CREATED_MS - 1,
      }),
      branchListEntry({ id: "b3", name: "valid", created: validCreated }),
    ];

    const branches = parseBranchList(events);

    expect(branches.find((b) => b.id === "b1")?.created).toBeUndefined();
    expect(branches.find((b) => b.id === "b2")?.created).toBeUndefined();
    expect(branches.find((b) => b.id === "b3")?.created).toEqual(
      new Date(validCreated)
    );
  });
});

describe("branchList", () => {
  let repo: OfflineRepo;
  let provider: LoreLibProvider;

  beforeEach(async () => {
    repo = await makeOfflineRepo();
    provider = createProvider(repo.root);
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "baseline");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    provider.dispose();
    await repo.dispose();
  });

  it("returns the branches sorted by name with parent relationships", async () => {
    await createBranch(repo.root, "beta");
    await createBranch(repo.root, "beta-child");

    const branches = await provider.branchList(OFFLINE);

    expect(branches.map((b) => b.name)).toEqual(["beta", "beta-child", "main"]);
    const main = branches.find((b) => b.name === "main")!;
    const beta = branches.find((b) => b.name === "beta")!;
    const betaChild = branches.find((b) => b.name === "beta-child")!;
    expect(main.ancestorIds).toEqual([]);
    expect(beta.ancestorIds).toEqual([main.id]);
    expect(betaChild.ancestorIds).toEqual([beta.id, main.id]);
  });

  it("keeps the grandparent in the ancestry when the intermediate branch is archived", async () => {
    await createBranch(repo.root, "beta");
    await createBranch(repo.root, "beta-child");
    // Archiving requires the branch to not be the current one.
    await provider.switchBranch("main", OFFLINE);
    await lore
      .branchArchive(
        { repositoryPath: repo.root, offline: true },
        { branch: "beta" }
      )
      .waitAsync();

    const branches = await provider.branchList(OFFLINE);

    const main = branches.find((b) => b.name === "main")!;
    const betaChild = branches.find((b) => b.name === "beta-child")!;
    expect(branches.find((b) => b.name === "beta")?.archived).toBe(true);
    expect(betaChild.ancestorIds[betaChild.ancestorIds.length - 1]).toBe(
      main.id
    );
  });

  it("stores the list for later use and emits the change", async () => {
    let emitted: LoreBranch[] | undefined;
    provider.onLoreBranchListChanged((branches) => (emitted = branches));

    const branches = await provider.branchList(OFFLINE);

    expect(provider.cachedBranchList()).toBe(branches);
    expect(emitted).toBe(branches);
  });

  it("switchBranch switches the active branch", async () => {
    await createBranch(repo.root, "beta");
    // branchCreate implicitly switches to the new branch.
    await refresh(provider);
    expect(provider.status().branch).toBe("beta");

    const switched = await provider.switchBranch("main", OFFLINE);
    await refresh(provider);

    expect(switched).toBe(true);
    expect(provider.status().branch).toBe("main");
  });

  it("createBranch creates a child of the active branch and switches to it", async () => {
    const created = await provider.createBranch("feature-x");
    await refresh(provider);

    expect(created).toBe(true);
    expect(provider.status().branch).toBe("feature-x");
    const branches = await provider.branchList(OFFLINE);
    const main = branches.find((b) => b.name === "main")!;
    const feature = branches.find((b) => b.name === "feature-x")!;
    expect(feature.ancestorIds).toEqual([main.id]);
  });

  it("archiveBranch flags the branch as archived in the next list fetch", async () => {
    await createBranch(repo.root, "beta");
    // The current branch cannot be archived; branchCreate switched to beta.
    await provider.switchBranch("main", OFFLINE);

    const archived = await provider.archiveBranch("beta");
    const branches = await provider.branchList(OFFLINE);

    expect(archived).toBe(true);
    const beta = branches.find((b) => b.name === "beta");
    expect(beta?.archived).toBe(true);
    expect(beta?.local).toBe(true);
    expect(branches.find((b) => b.name === "main")?.archived).toBe(false);
  });

  it("keeps the cached active-branch tip in step with local commits", async () => {
    const branches = await provider.branchList(OFFLINE);
    const mainBefore = branches.find((b) => b.name === "main")!;
    let emitted: LoreBranch[] | undefined;
    provider.onLoreBranchListChanged((list) => (emitted = list));

    await commitFiles(provider, repo, { "b.verse": "x\n" }, "advance main");

    const mainAfter = provider
      .cachedBranchList()!
      .find((b) => b.id === mainBefore.id)!;
    expect(mainAfter.latest).not.toBe(mainBefore.latest);
    expect(mainAfter.latest).toBe(provider.status().localRevision.hash);
    expect(emitted).toBe(provider.cachedBranchList());
  });

  it("patches the personal branch's real tip, not the merged branch point", async () => {
    await lore
      .branchCreate(
        { repositoryPath: repo.root, offline: true },
        { branch: "main-personal", category: "personal" }
      )
      .waitAsync();
    await refresh(provider);
    await provider.branchList(OFFLINE);

    await commitFiles(provider, repo, { "p.verse": "x\n" }, "edit on personal");

    const patched = provider
      .cachedBranchList()!
      .find((b) => b.name === "main-personal")!.latest;
    // On a personal branch the status's local revision is rewritten to the
    // branch point; the cache must carry the branch's actual tip instead.
    expect(patched).not.toBe(provider.status().localRevision.hash);
    const fresh = await provider.branchList(OFFLINE);
    expect(patched).toBe(fresh.find((b) => b.name === "main-personal")!.latest);
  });

  describe("branch push notifications", () => {
    /**
     * The notification stream is a long-lived network subscription, so it is faked at
     * the SDK boundary; the assertions target the unknown-vs-known branch decision.
     */
    const fakeNotificationStream = (branchId: string, revision: string) => {
      vi.spyOn(lore, "notificationSubscribe").mockReturnValue({
        asyncIter: async function* (): AsyncIterable<LoreEvent> {
          yield {
            tag: LoreEventTag.NOTIFICATION_BRANCH_PUSHED,
            data: { branch: branchId, revision, revisionNumber: 2, userId: "" },
          } as unknown as LoreEvent;
          yield {
            tag: LoreEventTag.COMPLETE,
            data: { status: 0 },
          } as unknown as LoreEvent;
        },
      } as unknown as ReturnType<typeof lore.notificationSubscribe>);
    };

    it("refetches the branch list when the pushed branch is unknown", async () => {
      await provider.branchList(OFFLINE);
      fakeNotificationStream("unknown-branch-id", "rev-x");
      const branchListSpy = vi.spyOn(provider, "branchList");

      await provider.subscribeToNotifications();

      expect(branchListSpy).toHaveBeenCalled();
      // The refetch is fire-and-forget; let it settle so it is not still writing
      // into the repo while afterEach flushes and deletes it.
      await (branchListSpy.mock.results[0].value as Promise<unknown>).catch(
        () => {}
      );
    });

    it("patches the cached latest revision when the pushed branch is known", async () => {
      const [main] = await provider.branchList(OFFLINE);
      fakeNotificationStream(main.id, "rev-pushed");
      const branchListSpy = vi.spyOn(provider, "branchList");
      let emitted: LoreBranch[] | undefined;
      provider.onLoreBranchListChanged((branches) => (emitted = branches));

      await provider.subscribeToNotifications();

      expect(branchListSpy).not.toHaveBeenCalled();
      expect(
        provider.cachedBranchList()?.find((b) => b.id === main.id)?.latest
      ).toBe("rev-pushed");
      expect(emitted?.find((b) => b.id === main.id)?.latest).toBe("rev-pushed");
    });
  });
});
