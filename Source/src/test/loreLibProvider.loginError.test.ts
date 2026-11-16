// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LoreError } from "@lore-vcs/sdk";
import {
  ERR_NOT_AUTHENTICATED,
  ERR_NOT_AUTHORIZED,
  LoreLibProvider,
} from "../loreProvider/loreLibProvider";
import { createProvider } from "./helpers";

/**
 * Lore calls now surface authentication/authorization failures as a native LoreError
 * carrying a returnCode. isLoginError classifies those so callLoreLib can trigger a
 * re-login, and must ignore everything else so unrelated failures propagate normally.
 */
describe("LoreLibProvider.isLoginError", () => {
  let provider: LoreLibProvider;

  beforeEach(() => {
    provider = createProvider("/tmp/does-not-need-to-exist");
  });

  afterEach(() => {
    provider.dispose();
  });

  it("is true for a LoreError with an unauthenticated return code", () => {
    expect(provider.isLoginError(new LoreError(ERR_NOT_AUTHENTICATED))).toBe(
      true
    );
  });

  it("is true for a LoreError with an unauthorized return code", () => {
    expect(provider.isLoginError(new LoreError(ERR_NOT_AUTHORIZED))).toBe(true);
  });

  it("is false for a LoreError with an unrelated return code", () => {
    expect(provider.isLoginError(new LoreError(1))).toBe(false);
  });

  it("is false for a plain Error, even with a matching message", () => {
    expect(provider.isLoginError(new Error("Not authenticated"))).toBe(false);
  });
});
