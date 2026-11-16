// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { Uri } from "vscode";
import { LoreResourceState } from "../sourceControlProvider/loreResourceState";
import { LoreChangeType } from "../loreProvider/loreProvider";

const make = (type: LoreChangeType, contextValue?: string, fromPath?: string) =>
  new LoreResourceState(
    Uri.file("/repo/a.verse") as any,
    type,
    { title: "d", command: "vscode.diff" },
    "repo-1",
    contextValue,
    fromPath
  );

describe("LoreResourceState", () => {
  it("exposes each change type as its letter", () => {
    expect(make(LoreChangeType.ADD).letter).toBe("A");
    expect(make(LoreChangeType.MODIFY).letter).toBe("M");
    expect(make(LoreChangeType.DELETE).letter).toBe("D");
    expect(make(LoreChangeType.MOVE).letter).toBe("V");
    expect(make(LoreChangeType.COPY).letter).toBe("C");
  });

  it("gives each change type a matching tooltip", () => {
    expect(make(LoreChangeType.ADD).tooltip).toBe("Added");
    expect(make(LoreChangeType.MODIFY).tooltip).toBe("Modified");
    expect(make(LoreChangeType.DELETE).tooltip).toBe("Deleted");
    expect(make(LoreChangeType.MOVE).tooltip).toBe("Moved");
    expect(make(LoreChangeType.COPY).tooltip).toBe("Copied");
  });

  it("names the origin in the tooltip of a move or a copy", () => {
    expect(make(LoreChangeType.MOVE, undefined, "old/a.verse").tooltip).toBe(
      "Moved from old/a.verse"
    );
    expect(make(LoreChangeType.COPY, undefined, "old/a.verse").tooltip).toBe(
      "Copied from old/a.verse"
    );
  });

  it("keeps the plain tooltip when no origin is reported", () => {
    expect(make(LoreChangeType.MOVE, undefined, undefined).tooltip).toBe(
      "Moved"
    );
    // An origin on a change type that cannot have one is ignored, not appended.
    expect(make(LoreChangeType.MODIFY, undefined, "old/a.verse").tooltip).toBe(
      "Modified"
    );
  });

  it("strikes through only deletions", () => {
    expect(make(LoreChangeType.DELETE).decorations.strikeThrough).toBe(true);
    expect(
      make(LoreChangeType.MODIFY).decorations.strikeThrough
    ).toBeUndefined();
  });

  it("maps change types to theme colors (undefined for conflict)", () => {
    expect((make(LoreChangeType.ADD).color as any)?.id).toBe(
      "loreDecoration.added"
    );
    expect((make(LoreChangeType.MODIFY).color as any)?.id).toBe(
      "loreDecoration.modified"
    );
    expect((make(LoreChangeType.STAGE).color as any)?.id).toBe(
      "loreDecoration.modified"
    );
    expect((make(LoreChangeType.MOVE).color as any)?.id).toBe(
      "loreDecoration.modified"
    );
    expect((make(LoreChangeType.COPY).color as any)?.id).toBe(
      "loreDecoration.modified"
    );
    expect(make(LoreChangeType.CONFLICT).color).toBeUndefined();
  });

  it("passes through uri, command, repositoryId, and contextValue", () => {
    const rs = make(LoreChangeType.ADD, "ctx");
    expect(rs.resourceUri.fsPath).toBe("/repo/a.verse");
    expect(rs.command.command).toBe("vscode.diff");
    expect(rs.repositoryId).toBe("repo-1");
    expect(rs.contextValue).toBe("ctx");
    expect(make(LoreChangeType.ADD).contextValue).toBe("");
  });
});
