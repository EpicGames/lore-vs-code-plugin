// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Uri } from "vscode";
import { LoreFileDecorationProvider } from "../fileDecorationProvider/loreFileDecorationProvider";
import { LoreChangeType } from "../loreProvider/loreProvider";
import { loreUri, loreUriAuditParam } from "../util/loreUri";
import { createNullLogger } from "./vscodeMock";
import { makeOfflineRepo, OfflineRepo } from "./fixtures/offlineRepo";
import {
  commitFiles,
  createProvider,
  fakeSourceControl,
  moveFile,
  refresh,
} from "./helpers";

const noToken = { isCancellationRequested: false } as any;

describe("LoreFileDecorationProvider", () => {
  let repo: OfflineRepo;
  let provider: ReturnType<typeof createProvider>;
  let decorator: LoreFileDecorationProvider;
  let repoId: string;

  beforeEach(async () => {
    repo = await makeOfflineRepo();
    provider = createProvider(repo.root);
    await commitFiles(provider, repo, { "a.verse": "1\n" }, "baseline");
    repoId = provider.status().repositoryId;
    const map = new Map([[repo.root, fakeSourceControl(provider, repo.root)]]);
    decorator = new LoreFileDecorationProvider(map, createNullLogger() as any);
  });

  afterEach(async () => {
    decorator.dispose();
    await repo.dispose();
  });

  it("decorates a modified workspace file with the modify badge", async () => {
    fs.writeFileSync(repo.filePath("a.verse"), "22\n");
    await refresh(provider);

    const decoration = (await decorator.provideFileDecoration(
      Uri.file(path.join(repo.root, "a.verse")) as any,
      noToken
    )) as any;
    expect(decoration?.badge).toBe("M");
  });

  it("decorates an untracked workspace file with the add badge", async () => {
    repo.writeFile("b.verse", "new\n");
    await refresh(provider);

    const decoration = (await decorator.provideFileDecoration(
      Uri.file(path.join(repo.root, "b.verse")) as any,
      noToken
    )) as any;
    expect(decoration?.badge).toBe("A");
  });

  it("decorates a moved workspace file with the move badge in modified yellow", async () => {
    await moveFile(repo, "a.verse", "moved.verse", { staged: false });
    await refresh(provider);

    const decoration = (await decorator.provideFileDecoration(
      Uri.file(path.join(repo.root, "moved.verse")) as any,
      noToken
    )) as any;
    expect(decoration?.badge).toBe("V");
    expect(decoration?.color?.id).toBe("loreDecoration.modified");
    expect(decoration?.tooltip).toBe("Moved from a.verse");
  });

  it("keeps the plain tooltip for a change with no origin", async () => {
    fs.writeFileSync(repo.filePath("a.verse"), "22\n");
    await refresh(provider);

    const decoration = (await decorator.provideFileDecoration(
      Uri.file(path.join(repo.root, "a.verse")) as any,
      noToken
    )) as any;
    expect(decoration?.tooltip).toBe("Modified");
  });

  it("decorates a copy with the copy badge in modified yellow", async () => {
    const uri = loreUri(repoId, "copy.verse", "rev", [
      { key: "type", value: LoreChangeType.COPY },
    ]);

    const decoration = (await decorator.provideFileDecoration(
      uri as any,
      noToken
    )) as any;

    expect(decoration?.badge).toBe("C");
    expect(decoration?.color?.id).toBe("loreDecoration.modified");
  });

  it("returns no decoration for an unchanged file", async () => {
    await refresh(provider);
    const decoration = await decorator.provideFileDecoration(
      Uri.file(path.join(repo.root, "a.verse")) as any,
      noToken
    );
    expect(decoration).toBeFalsy();
  });

  it("decorates a lore: URI from its type param", async () => {
    const uri = loreUri(repoId, "a.verse", "rev", [
      { key: "type", value: LoreChangeType.DELETE },
    ]);
    const decoration = (await decorator.provideFileDecoration(
      uri as any,
      noToken
    )) as any;
    expect(decoration?.badge).toBe("D");
  });

  // The param values come from the URI, which anything can construct.
  it("gives no decoration for a lore: URI param named after an Object.prototype member", async () => {
    for (const value of ["constructor", "__proto__", "toString"]) {
      const typed = loreUri(repoId, "a.verse", "rev", [{ key: "type", value }]);
      expect(
        await decorator.provideFileDecoration(typed as any, noToken)
      ).toBeUndefined();
    }
  });

  it("marks a file audit document with the audit badge", async () => {
    const uri = loreUri(repoId, "a.verse", "rev", [loreUriAuditParam]);
    const decoration = (await decorator.provideFileDecoration(
      uri as any,
      noToken
    )) as any;
    expect(decoration?.badge).toBe("AU");
    expect(decoration?.color.id).toBe("loreDecoration.audit");
  });
});
