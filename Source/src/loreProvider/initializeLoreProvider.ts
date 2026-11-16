// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { LogOutputChannel } from "vscode";
import { initializeLoreProviderCommon } from "./initializeLoreProviderCommon";
import { overlay } from "../overlay/overlay";
import { isUefnRepo } from "../util/isUefnProject";

export const initializeLoreProvider = async (
  repoRootPath: string,
  workspaceRelativePath: string,
  logger: LogOutputChannel,
  developerOptions: object
) => {
  const loreProvider = overlay.createProvider({
    repoRootPath,
    workspaceRelativePath,
    logger,
    developerOptions,
    isUefn: isUefnRepo(repoRootPath),
  });

  try {
    await initializeLoreProviderCommon(loreProvider);
    loreProvider.scheduleMarkHistoryStaleTimeout(500, true);
  } catch (e) {
    loreProvider.dispose();
    throw e;
  }

  return loreProvider;
};
