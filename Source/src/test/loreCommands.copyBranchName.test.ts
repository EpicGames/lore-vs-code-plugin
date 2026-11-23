// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { afterEach, describe, expect, it, vi } from "vitest";
import { env, window } from "vscode";
import { buildLoreCommands } from "../commands/loreCommands";

const copyBranchName = () =>
  buildLoreCommands({} as any).find(
    (command) => command.name === "extension.lore-vs-code.copy-branch-name"
  )!;

describe("copy-branch-name", () => {
  afterEach(() => vi.restoreAllMocks());

  it("copies the branch name and confirms it in the status bar", async () => {
    const writeText = vi.spyOn(env.clipboard, "writeText");
    const status = vi.spyOn(window, "setStatusBarMessage");

    await copyBranchName().fn({ branch: { name: "pb/feature" } } as any);

    expect(writeText).toHaveBeenCalledWith("pb/feature");
    expect(status).toHaveBeenCalledWith("Copied pb/feature", 3000);
  });

  it("does nothing without a branch item", async () => {
    const writeText = vi.spyOn(env.clipboard, "writeText");

    await copyBranchName().fn(undefined);

    expect(writeText).not.toHaveBeenCalled();
  });
});
