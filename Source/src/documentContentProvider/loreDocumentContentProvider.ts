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
  l10n,
} from "vscode";
import { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { readFile } from "../util/fsPromise";
import { isInsideRepository } from "../util/util";
import { contentHash } from "../blame/loreBlameStore";
import { resolve } from "path";
import {
  isLoreUriDiskParam,
  LoreUriType,
  parseLoreUri,
  loreUri,
} from "../util/loreUri";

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
    const { repositoryId, path, revision, type, params } = loreUriParsed;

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
    if (params.some(isLoreUriDiskParam)) {
      // The URI can come from anywhere, so it must not name a file outside the
      // repository, such as through `..`.
      const repoRootPath = loreSourceControl.getRepoRootPath();
      const filePath = resolve(repoRootPath, path);
      if (!isInsideRepository(repoRootPath, filePath)) {
        throw new Error("Path outside the repository");
      }
      const bytes = await readFile(filePath);
      // VS Code keeps an open document by its URI, so content other than the bytes the
      // URI names would stay under it, also when the tab is restored later.
      const diskParam = params.find(isLoreUriDiskParam);
      if (diskParam && contentHash(bytes) !== diskParam.value) {
        throw new Error(
          l10n.t(
            "The file changed while it was being opened. Run File Audit again."
          )
        );
      }
      const text = bytes.toString();
      // As an editor of the file drops it, so the two documents' texts match.
      return text.replace(/^\uFEFF/, "");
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
