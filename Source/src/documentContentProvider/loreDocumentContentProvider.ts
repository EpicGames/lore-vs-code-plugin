// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import {
  CancellationToken,
  TextDocumentContentProvider,
  Uri,
  Disposable,
  EventEmitter,
  Event,
  LogOutputChannel,
} from "vscode";
import { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { readFile } from "../util/fsPromise";
import { LoreUriType, parseLoreUri, loreUri } from "../util/loreUri";

/**
 * Provides the content of the Lore repository without local edits.
 * This is used for the source control diff.
 */
export class LoreDocumentContentProvider
  implements TextDocumentContentProvider, Disposable
{
  private _onDidChange = new EventEmitter<Uri>();
  constructor(
    private readonly repositoryIdLoreSourceControlMap: Map<
      string,
      LoreSourceControl
    >,
    private logger: LogOutputChannel
  ) {}

  get onDidChange(): Event<Uri> {
    return this._onDidChange.event;
  }

  dispose(): void {
    this._onDidChange.dispose();
  }

  updated(repositoryId: string, filePath: string, revision?: string): void {
    this._onDidChange.fire(loreUri(repositoryId, filePath, revision));
  }

  async provideTextDocumentContent(
    uri: Uri,
    token: CancellationToken
  ): Promise<string> {
    if (token.isCancellationRequested) {
      this.logger.debug("provideTextDocumentContent canceled");
      throw new Error("Canceled");
    }

    const loreUriParsed = parseLoreUri(uri);
    if (!loreUriParsed) {
      throw new Error("Invalid URI");
    }
    const { repositoryId, path, revision, type } = loreUriParsed;

    if (type === LoreUriType.EMPTY) {
      // empty file contents for untracked file:
      return "";
    }

    const loreSourceControl =
      this.repositoryIdLoreSourceControlMap.get(repositoryId);
    if (!loreSourceControl) {
      this.logger.debug("provideTextDocumentContent: Invalid repositoryId");
      throw new Error("Invalid repositoryId");
    }
    const fileName = await loreSourceControl.getRevisionFile(path, revision);

    const fileBuffer = await readFile(fileName);

    const fileStr = fileBuffer.toString();
    this.logger.debug(
      `provideTextDocumentContent: Successfully read tmp file ${fileName}`
    );

    return fileStr;
  }
}
