// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as vscode from "vscode";
import { toRepoRelativeUriPath } from "../util/util";
import { LoreUriParam, loreEmptyResourceUri, loreUri } from "../util/loreUri";
import { LoreProvider } from "../loreProvider/loreProvider";

/**
 * Provides Lore resource URIs for file system URIs.
 */
export class LoreQuickDiffProvider
  implements vscode.Disposable, vscode.QuickDiffProvider
{
  private isDisposing = false;

  constructor(
    private loreProvider: LoreProvider,
    private repoRootPath: string,
    private logger: vscode.LogOutputChannel
  ) {}

  provideOriginalResource?(
    uri: vscode.Uri,
    _token: vscode.CancellationToken | null
  ) {
    const relativePath = toRepoRelativeUriPath(this.repoRootPath, uri.fsPath);
    this.logger.debug("provideOriginalResource: " + relativePath);
    return loreUri(
      this.getRepositoryId(),
      relativePath,
      this.loreProvider.status().localRevision.hash
    );
  }

  provideEmptyResource(params?: LoreUriParam[]) {
    return loreEmptyResourceUri(params);
  }

  getRepositoryId(): string {
    if (!this.loreProvider.initialized()) {
      return "";
    }
    return this.loreProvider.status().repositoryId;
  }

  dispose() {
    this.isDisposing = true;
  }
}
