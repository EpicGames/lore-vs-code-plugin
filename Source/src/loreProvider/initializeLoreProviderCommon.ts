// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { l10n, window } from "vscode";
import { LoreProvider } from "./loreProvider";

export const initializeLoreProviderCommon = async (provider: LoreProvider) => {
  try {
    // Tracked state only without scan, so the UI appears as soon as possible.
    // A background is scan is scheduled during initialization.
    await provider.refreshStatus({
      retryWithBackoff: 1000,
      preferOffline: true,
    });
    await provider.history(
      { limit: 10 },
      { retryWithBackoff: 1000, preferOffline: true }
    );
  } catch (e) {
    if (provider.isLoginError(e)) {
      window.showErrorMessage(
        l10n.t(
          "Could not log in to Lore. Lore extension features are disabled."
        )
      );
    }
    throw e;
  }
};
