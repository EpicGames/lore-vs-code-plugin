// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { LoreChangeType } from "../loreProvider/loreProvider";
import { commitFiles, createProvider, moveFile, refresh } from "./helpers";
import { resolveLoreDirName } from "../util/loreDir";

const OFFLINE = { preferOffline: true } as const;

/** Exercises asset/revision queries: parseLoreFileHistory, parseRevisionDiff, fileInfo, saveRevision. */
describe("asset and revision queries", () => {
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

  it("returns per-revision file history for a tracked file", async () => {
    const [file] = await commitFiles(
      provider,
      repo,
      { "a.verse": "1\n" },
      "c1"
    );
    await commitFiles(provider, repo, { "a.verse": "22\n" }, "c2");

    const assetHistory = await provider.assetHistory(file, OFFLINE);

    expect(assetHistory.length).toBe(2);
    expect(new Set(assetHistory.map((a) => a.revision)).size).toBe(2);
    expect(assetHistory.every((a) => a.path === "a.verse")).toBe(true);
  });

  it("returns an empty history for an untracked file", async () => {
    await refresh(provider);
    const file = repo.writeFile("untracked.verse", "x\n");
    await refresh(provider);

    expect(await provider.assetHistory(file, OFFLINE)).toEqual([]);
  });

  it("returns an empty history for a file in the metadata directory", async () => {
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "c1");
    const file = repo.filePath(
      path.join(resolveLoreDirName(repo.root), "config.toml")
    );

    expect(await provider.assetHistory(file, OFFLINE)).toEqual([]);
  });

  it("lists the assets changed in a revision", async () => {
    await commitFiles(
      provider,
      repo,
      { "a.verse": "1\n", "b.verse": "1\n" },
      "add two"
    );
    const [latest] = await provider.history({}, OFFLINE);

    const assets = await provider.historyRevisionAssets(latest, OFFLINE);

    expect(assets.map((a) => a.path).sort()).toEqual(["a.verse", "b.verse"]);
  });

  it("reports a committed move as MOVE in the revision's assets", async () => {
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "add a");
    await moveFile(repo, "a.verse", "b.verse", { staged: true });
    await provider.commit("move a to b");
    await refresh(provider);
    const [latest] = await provider.history({}, OFFLINE);

    const assets = await provider.historyRevisionAssets(latest, OFFLINE);

    expect(assets).toHaveLength(1);
    expect(assets[0].path).toBe("b.verse");
    expect(assets[0].type).toBe(LoreChangeType.MOVE);
    expect(assets[0].fromPath).toBe("a.verse");
  });

  it("leaves fromPath empty for a revision asset that is not a move or a copy", async () => {
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "add a");
    const [latest] = await provider.history({}, OFFLINE);

    const assets = await provider.historyRevisionAssets(latest, OFFLINE);

    expect(assets[0].type).toBe(LoreChangeType.ADD);
    expect(assets[0].fromPath).toBe("");
  });

  it("reports a committed move as MOVE in the destination's file history", async () => {
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "add a");
    await moveFile(repo, "a.verse", "b.verse", { staged: true });
    await provider.commit("move a to b");
    await refresh(provider);

    const assetHistory = await provider.assetHistory(
      repo.filePath("b.verse"),
      OFFLINE
    );

    expect(assetHistory[0].revisionMessage).toBe("move a to b");
    expect(assetHistory[0].type).toBe(LoreChangeType.MOVE);
    expect(assetHistory[0].fromPath).toBe("a.verse");
    // History follows the move, so the entry before it is the origin at its last revision.
    expect(assetHistory[1].path).toBe("a.verse");
    expect(assetHistory[1].fromPath).toBe("");
  });

  it("reads a file's info and writes its content at a revision", async () => {
    const [file] = await commitFiles(
      provider,
      repo,
      { "a.verse": "committed\n" },
      "c1"
    );
    const [latest] = await provider.history({}, OFFLINE);

    const info = await provider.fileInfo(file, latest.hash, OFFLINE);
    expect(info.type).toBe("file");
    expect(info.hash).toBeTruthy();

    const out = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "lore-out-")),
      "restored.verse"
    );
    await provider.saveRevision(file, out, latest.hash, OFFLINE);
    expect(fs.readFileSync(out, "utf8")).toBe("committed\n");
    fs.rmSync(path.dirname(out), { recursive: true, force: true });
  });
});
