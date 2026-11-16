// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Uri, window } from "vscode";
import { LoreFileDecorationProvider } from "../fileDecorationProvider/loreFileDecorationProvider";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { commitFiles, createProvider, refreshTracked } from "./helpers";
import { createNullLogger } from "./vscodeMock";

const waitUntilIdle = async (provider: LoreLibProvider) => {
  while (provider.isBusy()) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const stubProvider = () =>
  ({
    emitCommitHistoryChanged: () => {},
    emitBranchListChanged: () => {},
    refreshTreeItems: () => {},
    addSourceControl: () => {},
    removeSourceControl: () => {},
  }) as any;

/**
 * Each watcher event is flagged through the provider, in batches, and only then is a
 * (tracked-state) status refresh scheduled. Only a change to an ignore or view file
 * makes the watcher request a working-tree scan.
 */
describe("LoreSourceControl file change handling", () => {
  let repo: OfflineRepo;
  let provider: LoreLibProvider;
  let sourceControl: LoreSourceControl;
  let markFilesDirty: ReturnType<typeof vi.spyOn>;
  let refreshStatus: ReturnType<typeof vi.spyOn>;
  let decorations: LoreFileDecorationProvider;

  const createSourceControl = () => {
    decorations = new LoreFileDecorationProvider(
      new Map(),
      createNullLogger() as any
    );
    return new LoreSourceControl(
      { subscriptions: [] } as any,
      { uri: Uri.file(repo.root), name: "repo", index: 0 } as any,
      repo.root,
      provider,
      decorations,
      stubProvider(),
      stubProvider(),
      stubProvider(),
      createNullLogger() as any
    );
  };

  beforeEach(async () => {
    repo = await makeOfflineRepo();
    provider = createProvider(repo.root);
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "baseline");
    // The constructor's own initial work must not count against the assertions.
    sourceControl = createSourceControl();
    // The constructor starts the initial scan and other background fetches (branch
    // list, history); the flush defers while any Lore call is in flight, so let them
    // finish before the timers are faked — faked timers would stall the real native
    // completions.
    await sourceControl.initialScan;
    await waitUntilIdle(provider);
    markFilesDirty = vi.spyOn(provider, "markFilesDirty").mockResolvedValue();
    refreshStatus = vi
      .spyOn(provider, "refreshStatus")
      .mockResolvedValue(provider.status());
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    sourceControl.dispose();
    await repo.dispose();
  });

  it("flags changed paths in one batch, then schedules a refresh without a scan", async () => {
    vi.useFakeTimers();
    sourceControl.onResourceChange(Uri.file(repo.filePath("a.verse")));
    sourceControl.onResourceChange(Uri.file(repo.filePath("b.verse")));
    sourceControl.onResourceChange(Uri.file(repo.filePath("a.verse")));
    expect(markFilesDirty).not.toHaveBeenCalled();

    // Throttle window (default 250ms), then the refresh debounce (default 1000ms).
    await vi.advanceTimersByTimeAsync(250);
    expect(markFilesDirty).toHaveBeenCalledTimes(1);
    expect(markFilesDirty.mock.calls[0][0]).toEqual([
      repo.filePath("a.verse"),
      repo.filePath("b.verse"),
    ]);
    expect(refreshStatus).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    expect(refreshStatus).toHaveBeenCalledTimes(1);
    const options = refreshStatus.mock.calls[0][0] as
      { scan?: boolean } | undefined;
    expect(options?.scan ?? false).toBe(false);
  });

  it("does not flag paths the change monitor ignores", async () => {
    vi.useFakeTimers();
    vi.spyOn(provider, "fileChangeMonitorIgnore").mockReturnValue(true);

    sourceControl.onResourceChange(Uri.file(repo.filePath("a.verse")));
    await vi.advanceTimersByTimeAsync(250);

    expect(markFilesDirty).not.toHaveBeenCalled();
  });

  it("flags the ignore file and scans after it changes", async () => {
    vi.useFakeTimers();
    sourceControl.onResourceChange(Uri.file(repo.filePath(".loreignore")));

    await vi.advanceTimersByTimeAsync(1250);
    expect(markFilesDirty.mock.calls[0][0]).toEqual([
      repo.filePath(".loreignore"),
    ]);
    expect(refreshStatus).toHaveBeenCalledTimes(1);
    expect(refreshStatus.mock.calls[0][0]).toMatchObject({ scan: true });
  });

  it("flags ignored paths until the scan after a rule change completes", async () => {
    vi.useFakeTimers();
    vi.spyOn(provider, "isPathIgnored").mockImplementation((uri) =>
      uri.fsPath.startsWith(repo.filePath("build"))
    );

    sourceControl.onResourceChange(Uri.file(repo.filePath("build/a.o")));
    await vi.advanceTimersByTimeAsync(250);
    expect(markFilesDirty).not.toHaveBeenCalled();

    sourceControl.onResourceChange(Uri.file(repo.filePath(".loreignore")));
    sourceControl.onResourceChange(Uri.file(repo.filePath("build/b.o")));
    await vi.advanceTimersByTimeAsync(250);
    expect(markFilesDirty.mock.calls[0][0]).toEqual([
      repo.filePath(".loreignore"),
      repo.filePath("build/b.o"),
    ]);

    await vi.advanceTimersByTimeAsync(1000);
    expect(refreshStatus.mock.calls[0][0]).toMatchObject({ scan: true });

    sourceControl.onResourceChange(Uri.file(repo.filePath("build/c.o")));
    await vi.advanceTimersByTimeAsync(250);
    expect(markFilesDirty).toHaveBeenCalledTimes(1);
  });

  it("keeps the set stale when the scan in flight started before the rule change", async () => {
    vi.useFakeTimers();
    vi.spyOn(provider, "isPathIgnored").mockImplementation((uri) =>
      uri.fsPath.startsWith(repo.filePath("build"))
    );
    let finishScan: () => void = () => {};
    refreshStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishScan = () => resolve(provider.status());
        })
    );
    const setFocus = captureFocusListener();
    setFocus(false);
    setFocus(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(refreshStatus.mock.calls[0][0]).toMatchObject({ scan: true });

    sourceControl.onResourceChange(Uri.file(repo.filePath(".loreignore")));
    finishScan();
    await vi.advanceTimersByTimeAsync(0);

    sourceControl.onResourceChange(Uri.file(repo.filePath("build/a.o")));
    await vi.advanceTimersByTimeAsync(250);
    expect(markFilesDirty.mock.calls.flatMap(([paths]) => paths)).toContain(
      repo.filePath("build/a.o")
    );
  });

  it("keeps the set stale when the scan after a rule change fails", async () => {
    vi.useFakeTimers();
    vi.spyOn(provider, "isPathIgnored").mockImplementation((uri) =>
      uri.fsPath.startsWith(repo.filePath("build"))
    );
    refreshStatus.mockRejectedValueOnce(new Error("scan boom"));

    sourceControl.onResourceChange(Uri.file(repo.filePath(".loreignore")));
    await vi.advanceTimersByTimeAsync(1250);
    expect(refreshStatus.mock.calls[0][0]).toMatchObject({ scan: true });

    sourceControl.onResourceChange(Uri.file(repo.filePath("build/a.o")));
    await vi.advanceTimersByTimeAsync(250);
    expect(markFilesDirty.mock.calls.at(-1)?.[0]).toEqual([
      repo.filePath("build/a.o"),
    ]);
  });

  it("scans after the view file changes, without flagging it", async () => {
    vi.useFakeTimers();
    sourceControl.onResourceChange(Uri.file(repo.filePath(".lore/view")));

    await vi.advanceTimersByTimeAsync(1250);
    expect(markFilesDirty).not.toHaveBeenCalled();
    expect(refreshStatus).toHaveBeenCalledTimes(1);
    expect(refreshStatus.mock.calls[0][0]).toMatchObject({ scan: true });
  });

  it("redraws decorations when the ignored set changes", () => {
    const some = vi.spyOn(decorations, "emitFileDecorationsChanged");
    const all = vi.spyOn(decorations, "emitAllFileDecorationsChanged");
    const uri = Uri.file(repo.filePath("app.log"));

    (provider as any).emitOnIgnoredPathsChanged([uri]);
    expect(some).toHaveBeenCalledWith([uri]);

    (provider as any).emitOnIgnoredPathsChanged();
    expect(all).toHaveBeenCalledTimes(1);
  });

  it("defers flagging while another Lore command is in flight", async () => {
    vi.useFakeTimers();
    const busy = vi.spyOn(provider, "isBusy").mockReturnValue(true);

    sourceControl.onResourceChange(Uri.file(repo.filePath("a.verse")));
    await vi.advanceTimersByTimeAsync(250);
    expect(markFilesDirty).not.toHaveBeenCalled();

    // Still busy at the next window: still deferred, nothing lost.
    await vi.advanceTimersByTimeAsync(250);
    expect(markFilesDirty).not.toHaveBeenCalled();

    busy.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(250);
    expect(markFilesDirty).toHaveBeenCalledTimes(1);
    expect(markFilesDirty.mock.calls[0][0]).toEqual([repo.filePath("a.verse")]);
  });

  /** Registers a focus listener on the source control and returns a way to drive it. */
  const captureFocusListener = (target: LoreSourceControl = sourceControl) => {
    let listener: ((state: { focused: boolean }) => void) | undefined;
    vi.spyOn(window, "onDidChangeWindowState").mockImplementation(((
      cb: (state: { focused: boolean }) => void
    ) => {
      listener = cb;
      return { dispose() {} };
    }) as any);
    target.monitorFocusChanges();
    return (focused: boolean) => listener!({ focused });
  };

  it("scans on the first focus regain when activated while the window was unfocused", async () => {
    window.state.focused = false;
    let background: LoreSourceControl | undefined;
    try {
      background = createSourceControl();
      await background.initialScan;
      await waitUntilIdle(provider);
      const scansSoFar = refreshStatus.mock.calls.length;

      vi.useFakeTimers();
      const setFocus = captureFocusListener(background);
      // No blur event ever arrives: the window was already unfocused at activation.
      setFocus(true);
      await vi.advanceTimersByTimeAsync(5000);
      expect(refreshStatus).toHaveBeenCalledTimes(scansSoFar + 1);
      expect(refreshStatus.mock.calls[scansSoFar][0]).toMatchObject({
        scan: true,
      });
    } finally {
      window.state.focused = true;
      background?.dispose();
    }
  });

  it("scans the working tree on the first refresh after the window regains focus", async () => {
    vi.useFakeTimers();
    const setFocus = captureFocusListener();

    setFocus(false);
    setFocus(true);
    await vi.advanceTimersByTimeAsync(4999);
    expect(refreshStatus).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(refreshStatus).toHaveBeenCalledTimes(1);
    expect(refreshStatus.mock.calls[0][0]).toMatchObject({ scan: true });

    // One-shot: the next watcher-driven refresh reads the tracked state again.
    sourceControl.onResourceChange(Uri.file(repo.filePath("a.verse")));
    await vi.advanceTimersByTimeAsync(1250);
    expect(refreshStatus).toHaveBeenCalledTimes(2);
    const options = refreshStatus.mock.calls[1][0] as
      { scan?: boolean } | undefined;
    expect(options?.scan ?? false).toBe(false);
  });

  it("keeps the scan pending when the focus-regain refresh fails", async () => {
    vi.useFakeTimers();
    refreshStatus.mockRejectedValueOnce(new Error("scan boom"));
    const setFocus = captureFocusListener();

    setFocus(false);
    setFocus(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(refreshStatus).toHaveBeenCalledTimes(1);
    expect(refreshStatus.mock.calls[0][0]).toMatchObject({ scan: true });

    sourceControl.onResourceChange(Uri.file(repo.filePath("a.verse")));
    await vi.advanceTimersByTimeAsync(1250);
    expect(refreshStatus).toHaveBeenCalledTimes(2);
    expect(refreshStatus.mock.calls[1][0]).toMatchObject({ scan: true });
  });

  it("does not let a scan that was in flight satisfy a later focus regain", async () => {
    vi.useFakeTimers();
    let finishFirstScan!: () => void;
    refreshStatus.mockImplementationOnce(
      () =>
        new Promise<any>((resolve) => {
          finishFirstScan = () => resolve(provider.status());
        })
    );
    const setFocus = captureFocusListener();

    setFocus(false);
    setFocus(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(refreshStatus).toHaveBeenCalledTimes(1);
    expect(refreshStatus.mock.calls[0][0]).toMatchObject({ scan: true });

    // Blurred and refocused while the first scan is still reading the disk: files
    // may have changed after it looked, so this is a new request.
    setFocus(false);
    setFocus(true);
    finishFirstScan();
    await vi.advanceTimersByTimeAsync(5000);
    expect(refreshStatus).toHaveBeenCalledTimes(2);
    expect(refreshStatus.mock.calls[1][0]).toMatchObject({ scan: true });

    // Both requests are now satisfied.
    sourceControl.onResourceChange(Uri.file(repo.filePath("a.verse")));
    await vi.advanceTimersByTimeAsync(1250);
    expect(refreshStatus).toHaveBeenCalledTimes(3);
    const options = refreshStatus.mock.calls[2][0] as
      { scan?: boolean } | undefined;
    expect(options?.scan ?? false).toBe(false);
  });

  it("requeues the batch with a lengthening delay when flagging fails", async () => {
    vi.useFakeTimers();
    markFilesDirty.mockRejectedValue(new Error("boom"));

    sourceControl.onResourceChange(Uri.file(repo.filePath("a.verse")));
    await vi.advanceTimersByTimeAsync(250);
    expect(markFilesDirty).toHaveBeenCalledTimes(1);

    // Second attempt waits a doubled window (500ms), carrying the same path.
    await vi.advanceTimersByTimeAsync(499);
    expect(markFilesDirty).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(markFilesDirty).toHaveBeenCalledTimes(2);
    expect(markFilesDirty.mock.calls[1][0]).toEqual([repo.filePath("a.verse")]);

    // Third attempt after 1000ms; a path changed meanwhile joins the retried batch.
    sourceControl.onResourceChange(Uri.file(repo.filePath("b.verse")));
    markFilesDirty.mockResolvedValue();
    await vi.advanceTimersByTimeAsync(1000);
    expect(markFilesDirty).toHaveBeenCalledTimes(3);
    expect(markFilesDirty.mock.calls[2][0]).toEqual([
      repo.filePath("a.verse"),
      repo.filePath("b.verse"),
    ]);
    // No refresh was scheduled by the failures: nothing was flagged to report.
    expect(refreshStatus).not.toHaveBeenCalled();

    // Success schedules the refresh and resets the backoff to the configured window.
    await vi.advanceTimersByTimeAsync(1000);
    expect(refreshStatus).toHaveBeenCalledTimes(1);
    sourceControl.onResourceChange(Uri.file(repo.filePath("c.verse")));
    await vi.advanceTimersByTimeAsync(250);
    expect(markFilesDirty).toHaveBeenCalledTimes(4);
  });

  it("retries the initial scan with backoff until it succeeds", async () => {
    vi.useFakeTimers();
    refreshStatus
      .mockRejectedValueOnce(new Error("scan boom 1"))
      .mockRejectedValueOnce(new Error("scan boom 2"))
      .mockResolvedValue(provider.status());

    let settled = false;
    const scan = sourceControl.runInitialScan().then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(refreshStatus).toHaveBeenCalledTimes(1);
    expect(refreshStatus.mock.calls[0][0]).toMatchObject({ scan: true });

    // Second attempt after 1000ms, third after a further 2000ms.
    await vi.advanceTimersByTimeAsync(999);
    expect(refreshStatus).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(refreshStatus).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(refreshStatus).toHaveBeenCalledTimes(2);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await scan;
    expect(refreshStatus).toHaveBeenCalledTimes(3);
    expect(refreshStatus.mock.calls.every(([o]) => (o as any).scan)).toBe(true);
  });

  it("stops retrying the initial scan on dispose", async () => {
    vi.useFakeTimers();
    refreshStatus.mockRejectedValue(new Error("scan boom"));

    const scan = sourceControl.runInitialScan();
    await vi.advanceTimersByTimeAsync(0);
    expect(refreshStatus).toHaveBeenCalledTimes(1);

    sourceControl.dispose();
    await scan;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refreshStatus).toHaveBeenCalledTimes(1);
  });

  it("activation reads the tracked state; the background scan picks up prior changes", async () => {
    markFilesDirty.mockRestore();
    refreshStatus.mockRestore();
    const fs = await import("fs");
    // Edited behind the extension's back: no watcher event, no flag.
    fs.writeFileSync(repo.filePath("a.verse"), "2\n");

    // What activation does.
    await provider.refreshStatus({ preferOffline: true });
    expect(provider.status().unstagedChanges).toHaveLength(0);

    // What the constructor starts.
    await sourceControl.runInitialScan();
    expect(provider.status().unstagedChanges.map((c) => c.path)).toEqual([
      "a.verse",
    ]);
  });

  it("end to end: a watcher event for an edited file reaches status without a scan", async () => {
    markFilesDirty.mockRestore();
    refreshStatus.mockRestore();
    const fs = await import("fs");
    fs.writeFileSync(repo.filePath("a.verse"), "2\n");

    await sourceControl.flushDirtyPaths([repo.filePath("a.verse")]);
    await refreshTracked(provider);

    expect(provider.status().unstagedChanges.map((c) => c.path)).toEqual([
      "a.verse",
    ]);
  });
});
