// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { afterEach, describe, expect, it } from "vitest";
import { Uri } from "vscode";
import { LoreDocumentContentProvider } from "../documentContentProvider/loreDocumentContentProvider";
import type { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { RevisionFileStore } from "../sourceControlProvider/revisionFileStore";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  loreEmptyResourceUri,
  loreUri,
  loreUriAuditParam,
  loreUriDiskParam,
} from "../util/loreUri";
import { contentHash } from "../blame/loreBlameStore";
import { createNullLogger } from "./vscodeMock";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import { commitFiles, createProvider } from "./helpers";

const liveToken = { isCancellationRequested: false } as any;

const makeProvider = (map: Map<string, LoreSourceControl> = new Map()) =>
  new LoreDocumentContentProvider(map, createNullLogger() as any);

describe("LoreDocumentContentProvider", () => {
  it("returns empty content for the empty-resource URI", async () => {
    const content = await makeProvider().provideTextDocumentContent(
      loreEmptyResourceUri([{ key: "path", value: "a.verse" }]),
      liveToken
    );
    expect(content).toBe("");
  });

  it("throws on a non-lore URI", async () => {
    await expect(
      makeProvider().provideTextDocumentContent(
        Uri.file("/x/y") as any,
        liveToken
      )
    ).rejects.toThrow("Invalid URI");
  });

  it("throws when the repository is unknown", async () => {
    const uri = loreUri("missing-repo", "a.verse", "rev");
    await expect(
      makeProvider().provideTextDocumentContent(uri, liveToken)
    ).rejects.toThrow("Invalid repositoryId");
  });

  it("throws when cancellation is already requested", async () => {
    await expect(
      makeProvider().provideTextDocumentContent(
        loreUri("repo-1", "a.verse", "rev"),
        { isCancellationRequested: true } as any
      )
    ).rejects.toThrow("Canceled");
  });

  it("serves a disk audit document from the file on disk, without a byte order mark", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lore-disk-"));
    const bytes = Buffer.from("\uFEFFsaved\nedit\n");
    fs.writeFileSync(path.join(root, "a.verse"), bytes);
    const sourceControl = {
      getRepoRootPath: () => root,
      getRevisionFile: () => {
        throw new Error("a disk document must not read a revision");
      },
    } as unknown as LoreSourceControl;

    const content = await makeProvider(
      new Map([["repo-1", sourceControl]])
    ).provideTextDocumentContent(
      loreUri("repo-1", "a.verse", undefined, [
        loreUriAuditParam,
        loreUriDiskParam(contentHash(bytes)),
      ]),
      liveToken
    );
    fs.rmSync(root, { recursive: true, force: true });

    expect(content).toBe("saved\nedit\n");
  });

  it("refuses a disk audit document whose file no longer holds the bytes it names", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lore-disk-"));
    fs.writeFileSync(path.join(root, "a.verse"), "saved later\n");
    const sourceControl = {
      getRepoRootPath: () => root,
    } as unknown as LoreSourceControl;

    const reading = makeProvider(
      new Map([["repo-1", sourceControl]])
    ).provideTextDocumentContent(
      loreUri("repo-1", "a.verse", undefined, [
        loreUriAuditParam,
        loreUriDiskParam(contentHash(Buffer.from("opened\n"))),
      ]),
      liveToken
    );

    await expect(reading).rejects.toThrow(
      "The file changed while it was being opened"
    );
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses a disk audit document outside the repository", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "lore-disk-"));
    const root = path.join(base, "repo");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(base, "secret.txt"), "outside\n");
    const sourceControl = {
      getRepoRootPath: () => root,
    } as unknown as LoreSourceControl;

    const reading = makeProvider(
      new Map([["repo-1", sourceControl]])
    ).provideTextDocumentContent(
      loreUri("repo-1", "../secret.txt", undefined, [
        loreUriAuditParam,
        loreUriDiskParam("hash"),
      ]),
      liveToken
    );

    await expect(reading).rejects.toThrow("Path outside the repository");
    fs.rmSync(base, { recursive: true, force: true });
  });

  describe("against a real repository", () => {
    let repo: OfflineRepo;
    let store: RevisionFileStore;

    afterEach(async () => {
      store?.dispose();
      await repo?.dispose();
    });

    it("serves a committed file's contents at its revision", async () => {
      repo = await makeOfflineRepo();
      const provider = createProvider(repo.root);
      await commitFiles(
        provider,
        repo,
        { "a.verse": "committed contents\n" },
        "c1"
      );
      const { repositoryId, localRevision } = provider.status();

      // Route through the real revision-fetch logic (RevisionFileStore) rather than the
      // full LoreSourceControl, which the document provider only touches via getRevisionFile.
      store = new RevisionFileStore(
        provider,
        repo.root,
        createNullLogger() as any
      );
      const sourceControl = {
        getRevisionFile: (p: string, r?: string) => store.getRevisionFile(p, r),
      } as unknown as LoreSourceControl;

      const docProvider = makeProvider(
        new Map([[repositoryId, sourceControl]])
      );
      const content = await docProvider.provideTextDocumentContent(
        loreUri(repositoryId, "a.verse", localRevision.hash),
        liveToken
      );

      expect(content).toBe("committed contents\n");
    });
  });
});
