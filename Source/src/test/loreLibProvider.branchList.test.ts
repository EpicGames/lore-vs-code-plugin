// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lore, LoreError } from "@lore-vcs/sdk";
import { LoreBranchLocation, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { LoreEvent } from "@lore-vcs/sdk/types/events";
import {
  ERR_NOT_AUTHENTICATED,
  LoreLibProvider,
} from "../loreProvider/loreLibProvider";
import {
  MIN_VALID_BRANCH_CREATED_MS,
  parseBranchList,
} from "../loreProvider/loreLibParsers";
import { LoreBranch, LoreBranchCategory } from "../loreProvider/loreProvider";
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
  // The category is the server's text; only known categories map to one.
  it("reads unknown categories, including Object.prototype member names, as default", () => {
    const branches = parseBranchList(
      ["personal", "constructor", "__proto__", "toString", "other"].map(
        (category, i) =>
          branchListEntry({ id: `b${i}`, name: `n${i}-${category}`, category })
      )
    );

    expect(branches.map((b) => b.category)).toEqual([
      LoreBranchCategory.PERSONAL,
      LoreBranchCategory.DEFAULT,
      LoreBranchCategory.DEFAULT,
      LoreBranchCategory.DEFAULT,
      LoreBranchCategory.DEFAULT,
    ]);
  });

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

  describe("local and remote listings", () => {
    /** Answer `lore.branchList` with these entries, by the location flag it was given. */
    const fakeListings = (listings: {
      local: LoreEvent[];
      remote: LoreEvent[] | Error;
    }) =>
      vi.spyOn(lore, "branchList").mockImplementation(((
        globalArgs: Record<string, unknown>
      ) => ({
        asyncIter: async function* (): AsyncIterable<LoreEvent> {
          const entries = globalArgs.remote ? listings.remote : listings.local;
          if (entries instanceof Error) {
            throw entries;
          }
          yield* entries;
          yield {
            tag: LoreEventTag.COMPLETE,
            data: { status: 0 },
          } as unknown as LoreEvent;
        },
      })) as unknown as typeof lore.branchList);

    it("lists only local branches while remote branches are hidden", async () => {
      const listing = vi.spyOn(lore, "branchList");

      await provider.branchList(OFFLINE);
      await provider.branchList();

      expect(listing).toHaveBeenCalledTimes(2);
      for (const [globalArgs] of listing.mock.calls) {
        expect(globalArgs).toMatchObject({ local: true });
        expect(globalArgs).not.toHaveProperty("remote");
      }
    });

    it("lists local and remote branches when remote branches are shown", async () => {
      provider.setRemoteBranchesIncluded(true);
      const listing = fakeListings({
        local: [branchListEntry({ id: "b1", name: "main" })],
        remote: [
          branchListEntry({
            id: "b1",
            name: "main",
            location: LoreBranchLocation.REMOTE,
          }),
          branchListEntry({
            id: "b2",
            name: "theirs",
            location: LoreBranchLocation.REMOTE,
          }),
        ],
      });

      const branches = await provider.branchList();

      expect(listing.mock.calls.map(([globalArgs]) => globalArgs)).toEqual([
        expect.objectContaining({ local: true }),
        expect.objectContaining({ remote: true }),
      ]);
      expect(
        branches.map(({ name, local, remote }) => ({ name, local, remote }))
      ).toEqual([
        { name: "main", local: true, remote: true },
        { name: "theirs", local: false, remote: true },
      ]);
    });

    it("still lists local branches when the remote listing fails", async () => {
      provider.setRemoteBranchesIncluded(true);
      fakeListings({
        local: [branchListEntry({ id: "b1", name: "main" })],
        remote: new Error("Failed to connect to remote"),
      });

      const branches = await provider.branchList();

      expect(branches.map((b) => b.name)).toEqual(["main"]);
    });

    // A login error would otherwise wait on a relogin prompt the user may ignore, and
    // every branch list after it would wait too.
    it("lists local branches without prompting when the remote listing needs a login", async () => {
      provider.setRemoteBranchesIncluded(true);
      fakeListings({
        local: [branchListEntry({ id: "b1", name: "main" })],
        remote: new LoreError(ERR_NOT_AUTHENTICATED),
      });
      const relogin = vi.spyOn(provider, "handleLoginError");

      const branches = await provider.branchList();

      expect(branches.map((b) => b.name)).toEqual(["main"]);
      expect(relogin).not.toHaveBeenCalled();
    });

    it("refetches when remote branches are turned on during the first fetch", async () => {
      let finishFirst!: (branches: LoreBranch[]) => void;
      const fetch = vi
        .spyOn(provider as any, "fetchBranchList")
        .mockImplementationOnce(
          () => new Promise<LoreBranch[]>((resolve) => (finishFirst = resolve))
        )
        .mockResolvedValue([]);
      const first = provider.branchList();

      provider.setRemoteBranchesIncluded(true);
      finishFirst([]);
      await first;
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("refetches when remote branches are turned on after a failed fetch", async () => {
      const fetch = vi
        .spyOn(provider as any, "fetchBranchList")
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValue([]);
      await expect(provider.branchList()).rejects.toThrow("offline");

      provider.setRemoteBranchesIncluded(true);

      expect(fetch).toHaveBeenCalledTimes(2);
    });

    // Ending the fetch early would let the next one start a second remote listing
    // next to the one still running.
    it("ends a fetch whose local listing fails only once the remote listing has", async () => {
      provider.setRemoteBranchesIncluded(true);
      let finishRemote!: () => void;
      const remoteDone = new Promise<void>(
        (resolve) => (finishRemote = resolve)
      );
      vi.spyOn(lore, "branchList").mockImplementation(((
        globalArgs: Record<string, unknown>
      ) => ({
        asyncIter: async function* (): AsyncIterable<LoreEvent> {
          if (!globalArgs.remote) {
            throw new Error("store busy");
          }
          await remoteDone;
          yield {
            tag: LoreEventTag.COMPLETE,
            data: { status: 0 },
          } as unknown as LoreEvent;
        },
      })) as unknown as typeof lore.branchList);
      let settled = false;
      const fetching = provider.branchList().finally(() => (settled = true));
      fetching.catch(() => {});

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).toBe(false);
      expect((provider as any).branchListRunning).toBeDefined();

      finishRemote();
      await expect(fetching).rejects.toThrow("store busy");
    });

    it("refetches once when remote branches are turned on after a fetch", async () => {
      await provider.branchList(OFFLINE);
      const fetch = vi
        .spyOn(provider as any, "fetchBranchList")
        .mockResolvedValue([]);

      provider.setRemoteBranchesIncluded(true);
      provider.setRemoteBranchesIncluded(true);
      provider.setRemoteBranchesIncluded(false);

      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("does not fetch when remote branches are turned on before the first fetch", () => {
      const fetch = vi.spyOn(provider as any, "fetchBranchList");

      provider.setRemoteBranchesIncluded(true);

      expect(fetch).not.toHaveBeenCalled();
    });
  });

  // A busy provider disables the write commands and holds back status refreshes, and
  // a remote listing can take minutes on a busy server.
  it("does not mark the provider busy", async () => {
    const busyChanges: boolean[] = [];
    provider.onBusyStatusChanged((busy) => busyChanges.push(busy));
    // Subscribing reports the current state.
    busyChanges.length = 0;

    await provider.branchList(OFFLINE);
    await provider.branchList();

    expect(busyChanges).toEqual([]);
  });

  // Teardown otherwise only waits for a busy provider, and `lore.shutdown()` must not
  // run under an in-flight call.
  it("makes teardown wait for a branch list in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(lore, "branchList").mockImplementation((() => ({
      asyncIter: async function* (): AsyncIterable<LoreEvent> {
        await gate;
        yield {
          tag: LoreEventTag.COMPLETE,
          data: { status: 0 },
        } as unknown as LoreEvent;
      },
    })) as unknown as typeof lore.branchList);
    const listing = provider.branchList();
    let tornDown = false;

    const teardown = provider.teardownAsync().then(() => (tornDown = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(tornDown).toBe(false);

    release();
    await listing;
    await teardown;
    expect(tornDown).toBe(true);
  });

  describe("concurrent fetches", () => {
    /** Replace the fetch with one the test resolves or rejects by hand. */
    const gateFetches = () => {
      const fetches: {
        options?: { preferOffline?: boolean };
        resolve: (branches: LoreBranch[]) => void;
        reject: (e: Error) => void;
      }[] = [];
      vi.spyOn(provider as any, "fetchBranchList").mockImplementation(
        (options: unknown) =>
          new Promise<LoreBranch[]>((resolve, reject) =>
            fetches.push({
              options: options as { preferOffline?: boolean },
              resolve,
              reject,
            })
          )
      );
      return fetches;
    };
    const branches = (name: string) => [{ name } as LoreBranch];
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    it("runs one fetch at a time and shares one follow-up among later calls", async () => {
      const fetches = gateFetches();

      const first = provider.branchList();
      const later = [1, 2, 3, 4].map(() => provider.branchList());
      await settle();
      expect(fetches).toHaveLength(1);

      fetches[0].resolve(branches("first"));
      await expect(first).resolves.toEqual(branches("first"));
      await settle();
      expect(fetches).toHaveLength(2);

      fetches[1].resolve(branches("follow-up"));
      for (const result of later) {
        await expect(result).resolves.toEqual(branches("follow-up"));
      }
      expect(fetches).toHaveLength(2);
    });

    it("joins the follow-up when called just as the running fetch ends", async () => {
      const fetches = gateFetches();
      void provider.branchList();
      const queued = provider.branchList();
      await settle();

      fetches[0].resolve(branches("first"));
      // Before the follow-up has had a chance to start.
      await Promise.resolve();
      const lateCall = provider.branchList();
      await settle();

      expect(fetches).toHaveLength(2);
      fetches[1].resolve(branches("follow-up"));
      expect(await lateCall).toBe(await queued);
    });

    it("prefers offline in the follow-up only if every joined call asked for it", async () => {
      const fetches = gateFetches();
      void provider.branchList(OFFLINE);
      void provider.branchList(OFFLINE);
      void provider.branchList();
      await settle();

      fetches[0].resolve(branches("first"));
      await settle();

      expect(fetches[1].options?.preferOffline).toBe(false);
      fetches[1].resolve(branches("follow-up"));
    });

    it("still runs the follow-up when the running fetch fails", async () => {
      const fetches = gateFetches();
      const first = provider.branchList();
      const queued = provider.branchList();
      await settle();

      fetches[0].reject(new Error("offline"));
      await expect(first).rejects.toThrow("offline");
      await settle();
      fetches[1].resolve(branches("follow-up"));

      await expect(queued).resolves.toEqual(branches("follow-up"));
    });

    it("starts a new fetch right away once everything has settled", async () => {
      const fetches = gateFetches();
      const first = provider.branchList();
      fetches[0].resolve(branches("first"));
      await first;

      void provider.branchList();

      expect(fetches).toHaveLength(2);
      fetches[1].resolve(branches("next"));
    });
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

    const fakePushBurst = (count: number) => {
      vi.spyOn(lore, "notificationSubscribe").mockReturnValue({
        asyncIter: async function* (): AsyncIterable<LoreEvent> {
          for (let i = 0; i < count; i++) {
            yield {
              tag: LoreEventTag.NOTIFICATION_BRANCH_PUSHED,
              data: {
                branch: `unknown-${i}`,
                revision: `rev-${i}`,
                revisionNumber: 2,
                userId: "",
              },
            } as unknown as LoreEvent;
          }
          yield {
            tag: LoreEventTag.COMPLETE,
            data: { status: 0 },
          } as unknown as LoreEvent;
        },
      } as unknown as ReturnType<typeof lore.notificationSubscribe>);
    };
    const COOLDOWN_MS = 60_000;
    const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    /**
     * Fetch once for real, then take over the clock: the cooldown is measured from that
     * fetch's end. Further fetches are stubbed; the first one can be held open.
     */
    const start = async ({ remote = true, holdFirst = false } = {}) => {
      await provider.branchList(OFFLINE);
      vi.useFakeTimers();
      (provider as any).includeRemoteBranches = remote;
      let finishHeld!: () => void;
      const fetch = vi.spyOn(provider as any, "fetchBranchList");
      if (holdFirst) {
        fetch.mockImplementationOnce(
          () =>
            new Promise<LoreBranch[]>(
              (resolve) => (finishHeld = () => resolve([]))
            )
        );
      }
      fetch.mockResolvedValue([]);
      return { fetch, finishHeld: () => finishHeld() };
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    it("refetches the branch list when the pushed branch is unknown", async () => {
      const { fetch } = await start();
      fakeNotificationStream("unknown-branch-id", "rev-x");

      await provider.subscribeToNotifications();
      await wait(COOLDOWN_MS);

      expect(fetch).toHaveBeenCalledTimes(1);
    });

    // Automation can push new branches faster than one full list completes, and each
    // list holds the shared store's lock, so refetches are spaced out.
    it("waits for the cooldown and then refetches once for a burst of pushes", async () => {
      const { fetch } = await start();
      fakePushBurst(20);

      await provider.subscribeToNotifications();
      await wait(COOLDOWN_MS - 1_000);
      expect(fetch).not.toHaveBeenCalled();

      await wait(1_000);
      expect(fetch).toHaveBeenCalledTimes(1);
      await wait(2 * COOLDOWN_MS);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("spaces a refetch from a fetch that is still running", async () => {
      const { fetch, finishHeld } = await start({ holdFirst: true });
      await wait(COOLDOWN_MS + 1_000);
      const running = provider.branchList();
      fakePushBurst(1);

      await provider.subscribeToNotifications();
      finishHeld();
      await running;
      await wait(COOLDOWN_MS - 1_000);
      expect(fetch).toHaveBeenCalledTimes(1);

      await wait(1_000);
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    // On a busy server one list can take minutes; a refetch queued behind it would
    // start the moment it ends and keep the store's lock taken.
    it("waits for the cooldown after a fetch that outlasts it", async () => {
      const { fetch, finishHeld } = await start({ holdFirst: true });
      await wait(COOLDOWN_MS + 1_000);
      const running = provider.branchList();
      fakePushBurst(3);

      await provider.subscribeToNotifications();
      await wait(2 * COOLDOWN_MS);
      expect(fetch).toHaveBeenCalledTimes(1);

      finishHeld();
      await running;
      await wait(COOLDOWN_MS - 1_000);
      expect(fetch).toHaveBeenCalledTimes(1);

      await wait(1_000);
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    // The timer is armed with the delay left at the push; a fetch from the UI that
    // starts and ends before it fires moves the end the cooldown is measured from.
    it("waits for the cooldown after a fetch that ran while the refetch waited", async () => {
      const { fetch, finishHeld } = await start({ holdFirst: true });
      await wait(COOLDOWN_MS / 2);
      fakePushBurst(1);
      await provider.subscribeToNotifications();

      await wait(10_000);
      const uiFetch = provider.branchList();
      await wait(COOLDOWN_MS / 2 - 10_000 - 1_000);
      finishHeld();
      await uiFetch;
      await wait(COOLDOWN_MS - 1_000);
      expect(fetch).toHaveBeenCalledTimes(1);

      await wait(1_000);
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("drops a pending refetch when remote branches are hidden again", async () => {
      const { fetch } = await start();
      fakePushBurst(1);
      await provider.subscribeToNotifications();

      provider.setRemoteBranchesIncluded(false);
      await wait(2 * COOLDOWN_MS);
      expect(fetch).not.toHaveBeenCalled();

      // Nothing is left pending: a later push schedules afresh.
      provider.setRemoteBranchesIncluded(true);
      fetch.mockClear();
      fakePushBurst(1);
      await provider.subscribeToNotifications();
      await wait(2 * COOLDOWN_MS);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("does not refetch after the provider is disposed", async () => {
      const { fetch } = await start();
      fakePushBurst(1);

      await provider.subscribeToNotifications();
      provider.dispose();
      await wait(2 * COOLDOWN_MS);

      expect(fetch).not.toHaveBeenCalled();
    });

    // A local listing cannot contain a branch someone else created.
    it("does not refetch for an unknown branch while remote branches are hidden", async () => {
      const { fetch } = await start({ remote: false });
      fakePushBurst(1);

      await provider.subscribeToNotifications();
      await wait(2 * COOLDOWN_MS);

      expect(fetch).not.toHaveBeenCalled();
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
