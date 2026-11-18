// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as path from "path";
import * as vscode from "vscode";
import { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { readFile } from "../util/fsPromise";
import {
  loreUri,
  loreUriAuditParam,
  loreUriDiskParam,
  URI_SCHEME,
} from "../util/loreUri";
import {
  errorMessage,
  extractFirstRow,
  toRepoRelativeUriPath,
} from "../util/util";
import {
  auditedLineCount,
  blameBlockAtLine,
  LoreBlameBlock,
  LoreBlameRevision,
} from "./loreBlame";
import {
  blameHoverContent,
  formatDate,
  outcomeLabel,
  shortHash,
} from "./loreBlameFormat";
import {
  auditJob,
  blameKey,
  contentHash,
  FileChangedDuringAuditError,
  LoreBlameEntry,
  LoreBlameStore,
  revisionBlameKey,
} from "./loreBlameStore";

/** Width of the annotation column, in characters of the editor font. */
const ANNOTATION_WIDTH = 48;
const AUTHOR_WIDTH = 16;
/** Ranges arrive in bursts; redrawing every line per range would be quadratic. */
const RENDER_DELAY_MS = 100;
const NBSP = "\u00a0";

type AuditStatus = "running" | "done" | "failed";

interface AuditState {
  /** Shared with the ghost text, and with other tabs of the same audit. */
  entry: LoreBlameEntry;
  /** Lets the store evict the entry again. */
  release: () => void;
  status: AuditStatus;
  /** Follows the entry until the audit ends or the tab closes. */
  subscription: { dispose(): void };
  /** Closes the progress notification, if it is still open. */
  closeNotification?: () => void;
  renderTimer?: ReturnType<typeof setTimeout>;
}

const fit = (text: string, width: number) =>
  text.length > width
    ? text.substring(0, width - 1) + "…"
    : text + NBSP.repeat(width - text.length);

const revisionLabel = (revision: LoreBlameRevision) => {
  const author = fit(revision.author ?? "", AUTHOR_WIDTH);
  return `${formatDate(revision.date)} ${author} ${extractFirstRow(revision.message ?? "")}`;
};

/**
 * `running` is false once the audit has stopped, after which details that have not
 * arrived never will, so the label no longer marks them as pending.
 */
export const blockLabel = (block: LoreBlameBlock, running = true): string => {
  const details = block.details;
  if (details && (details.date || details.author || details.message)) {
    return revisionLabel(details);
  }
  if (details) {
    // The lookup failed and left only the hash.
    return shortHash(details.hash);
  }
  if (block.revision && block.linked) {
    return vscode.l10n.t("{0} (linked repository)", shortHash(block.revision));
  }
  if (block.revision) {
    return shortHash(block.revision) + (running ? " …" : "");
  }
  return outcomeLabel(block.outcome);
};

/**
 * The store key of an audit. For the file on disk, the document holds what the audit
 * reads, so equal text gives the ghost text's key, and a new synced revision a new one.
 */
const storeKeyOf = (
  sourceControl: LoreSourceControl,
  relativePath: string,
  revision: string,
  document: vscode.TextDocument
) => {
  const status = sourceControl.getLoreProvider().status();
  return revision
    ? revisionBlameKey(status.repositoryId, revision, relativePath)
    : blameKey(status, relativePath, contentHash(document.getText()));
};

const fileChangedMessage = () =>
  vscode.l10n.t("The file changed during the audit. Run File Audit again.");

/**
 * Opens files as saved on disk, or as committed at a revision, annotated with the
 * revision that last changed each block of lines. Annotations live in decorations,
 * which belong to an editor and are lost when it is hidden, so the results are kept
 * per document and redrawn whenever an editor for one becomes visible.
 */
export class LoreFileAuditController
  implements vscode.HoverProvider, vscode.Disposable
{
  private states = new Map<string, AuditState>();
  private annotationType = vscode.window.createTextEditorDecorationType({
    before: {
      color: new vscode.ThemeColor("editorCodeLens.foreground"),
      margin: "0 1.5em 0 0",
      width: `${ANNOTATION_WIDTH}ch`,
    },
  });
  private disposables: vscode.Disposable[] = [];

  /** `store` is shared with the ghost text, so either feature's audits serve the other. */
  constructor(
    private readonly logger: vscode.LogOutputChannel,
    private readonly store: LoreBlameStore
  ) {
    this.disposables.push(
      this.annotationType,
      vscode.window.onDidChangeVisibleTextEditors(() => this.renderAll()),
      vscode.workspace.onDidCloseTextDocument((document) =>
        this.discard(document.uri.toString())
      ),
      vscode.languages.registerHoverProvider({ scheme: URI_SCHEME }, this)
    );
  }

  dispose(): void {
    for (const key of [...this.states.keys()]) {
      this.discard(key);
    }
    this.disposables.forEach((d) => d.dispose());
    this.disposables = [];
  }

  /**
   * Opens `fileUri` and starts the audit. With a `revision`, in any form a Lore revision
   * specifier takes, the file is shown as committed there. Without one, it is shown as
   * saved on disk, and Lore marks the lines changed locally as not committed.
   *
   * Resolves once the document is shown, not when the audit ends. Reopening a file
   * whose audit is running or done shows the existing result.
   */
  async openFileAudit(
    sourceControl: LoreSourceControl,
    fileUri: vscode.Uri,
    revision?: string
  ): Promise<void> {
    if (!sourceControl.getLoreProvider().initialized()) {
      return;
    }
    const relativePath = toRepoRelativeUriPath(
      sourceControl.getRepoRootPath(),
      fileUri.fsPath
    );
    // The hash names the snapshot document, whose content provider refuses other bytes.
    let disk: { hash: string } | undefined;
    if (!revision) {
      try {
        disk = { hash: contentHash(await readFile(fileUri.fsPath)) };
      } catch (e) {
        this.showOpenError(e);
        return;
      }
    }
    // The query keeps this document apart from the same revision opened as one side
    // of a diff, which would otherwise share it and show the annotations too. It also
    // gets the tab its audit decoration.
    const auditUri = loreUri(
      sourceControl.getRepositoryId(),
      relativePath,
      revision,
      disk
        ? [loreUriAuditParam, loreUriDiskParam(disk.hash)]
        : [loreUriAuditParam]
    );
    const key = auditUri.toString();

    let editor: vscode.TextEditor;
    try {
      editor = await vscode.window.showTextDocument(auditUri, {
        preview: false,
      });
    } catch (e) {
      this.showOpenError(e);
      return;
    }

    let existing = this.states.get(key);
    // The tab of a file unchanged on disk can outlive a commit or a sync, which gives
    // its blame a new key.
    if (
      existing &&
      existing.entry.key !==
        storeKeyOf(sourceControl, relativePath, revision ?? "", editor.document)
    ) {
      this.discard(key);
      existing = undefined;
    }
    if (existing?.status === "running") {
      this.render(key);
      return;
    }
    if (existing?.status === "done") {
      this.render(key);
      // Lookups that failed, or names that did not resolve, may work by now.
      void sourceControl
        .getBlameResolver()
        .refreshIncompleteDetails(existing.entry.blocks, () =>
          this.scheduleRender(key)
        );
      return;
    }
    if (existing) {
      this.discard(key);
    }
    void this.runAudit(
      key,
      sourceControl,
      fileUri.fsPath,
      relativePath,
      revision ?? "",
      editor.document,
      disk?.hash
    );
  }

  private showOpenError(e: unknown) {
    this.logger.debug("File audit could not open document", e);
    vscode.window.showErrorMessage(
      vscode.l10n.t("File audit could not open the file: {0}", errorMessage(e))
    );
  }

  /**
   * `revision` empty audits the file on disk, which must still hold the bytes of
   * `diskHash`, those the document shows.
   */
  private async runAudit(
    key: string,
    sourceControl: LoreSourceControl,
    absolutePath: string,
    relativePath: string,
    revision: string,
    document: vscode.TextDocument,
    diskHash?: string,
    retried = false
  ): Promise<void> {
    const storeKey = storeKeyOf(
      sourceControl,
      relativePath,
      revision,
      document
    );
    // The user started this audit and is waiting, so it may ask for a login.
    const job = auditJob(sourceControl.getBlameResolver(), absolutePath, {
      revision,
      expectedContentHash: diskHash,
    });
    let jobRan = false;
    const entry = this.store.request(
      storeKey,
      (...args) => {
        jobRan = true;
        return job(...args);
      },
      { explicit: true }
    );
    const lineCount = auditedLineCount(document);
    // Cancelling the notification only closes it: the audit cannot be stopped, so the
    // tab keeps following it and shows its result.
    let dismissed = false;
    let reportProgress = () => {};
    const finished = () => entry.state === "done" || entry.state === "failed";

    const finish = () => {
      if (this.states.get(key) !== state) {
        return;
      }
      state.subscription.dispose();
      state.closeNotification?.();
      if (
        !retried &&
        !dismissed &&
        !jobRan &&
        entry.state === "failed" &&
        sourceControl.getLoreProvider().isLoginError(entry.error)
      ) {
        // It joined the ghost text's audit, which asks for no login. Its own does,
        // and the failed entry is retried at once for an explicit request.
        this.discard(key);
        void this.runAudit(
          key,
          sourceControl,
          absolutePath,
          relativePath,
          revision,
          document,
          diskHash,
          true
        );
        return;
      }
      state.status = entry.state === "done" ? "done" : "failed";
      if (entry.state === "failed") {
        this.logger.error("File audit failed: " + errorMessage(entry.error));
        if (!dismissed) {
          vscode.window.showErrorMessage(
            entry.error instanceof FileChangedDuringAuditError
              ? fileChangedMessage()
              : vscode.l10n.t(
                  "File audit failed: {0}",
                  errorMessage(entry.error)
                )
          );
        }
      }
      this.scheduleRender(key);
    };

    const state: AuditState = {
      entry,
      release: this.store.retain(entry),
      status: "running",
      subscription: this.store.onDidChange((changedKey) => {
        if (changedKey !== storeKey || this.states.get(key) !== state) {
          return;
        }
        reportProgress();
        this.scheduleRender(key);
        if (finished()) {
          finish();
        }
      }),
    };
    this.states.set(key, state);
    this.scheduleRender(key);
    // Another tab, or the ghost text, may have finished this audit already.
    if (finished()) {
      finish();
      return;
    }

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: vscode.l10n.t("Auditing {0}", path.basename(absolutePath)),
        cancellable: true,
      },
      (progress, progressToken) => {
        let reported = 0;
        let countedBlocks = 0;
        reportProgress = () => {
          const blocks = entry.blocks;
          if (blocks.length === 0 && countedBlocks > 0) {
            // The resolver started over after a relogin. A failed walk still reports
            // every line, so the bar is full and cannot move back.
            countedBlocks = 0;
            progress.report({
              message: vscode.l10n.t("Starting over after sign-in"),
            });
            return;
          }
          if (blocks.length === countedBlocks) {
            return;
          }
          countedBlocks = blocks.length;
          const coveredLines = blocks.reduce(
            (sum, b) => sum + b.lineLast - b.lineFirst + 1,
            0
          );
          const percent = Math.min(
            100,
            Math.floor((coveredLines / Math.max(lineCount, 1)) * 100)
          );
          if (percent > reported) {
            progress.report({ increment: percent - reported });
            reported = percent;
          }
        };
        reportProgress();
        return new Promise<void>((resolve) => {
          state.closeNotification = () => {
            state.closeNotification = undefined;
            reportProgress = () => {};
            resolve();
          };
          progressToken.onCancellationRequested(() => {
            dismissed = true;
            state.closeNotification?.();
          });
          // The task can start after the audit has finished or the tab has closed.
          if (finished() || this.states.get(key) !== state) {
            state.closeNotification();
          }
        });
      }
    );
  }

  private discard(key: string) {
    const state = this.states.get(key);
    if (!state) {
      return;
    }
    state.subscription.dispose();
    state.closeNotification?.();
    state.release();
    clearTimeout(state.renderTimer);
    this.states.delete(key);
    // A rerun starts from no blocks; without this the old ones stay drawn until then.
    for (const editor of this.editorsOf(key)) {
      editor.setDecorations(this.annotationType, []);
    }
  }

  private editorsOf(key: string) {
    return vscode.window.visibleTextEditors.filter(
      (editor) => editor.document.uri.toString() === key
    );
  }

  private scheduleRender(key: string) {
    const state = this.states.get(key);
    if (!state || state.renderTimer) {
      return;
    }
    state.renderTimer = setTimeout(() => {
      state.renderTimer = undefined;
      this.render(key);
    }, RENDER_DELAY_MS);
  }

  private renderAll() {
    for (const key of this.states.keys()) {
      this.render(key);
    }
  }

  private render(key: string) {
    const state = this.states.get(key);
    if (!state) {
      return;
    }
    for (const editor of this.editorsOf(key)) {
      editor.setDecorations(
        this.annotationType,
        this.annotations(
          state.entry.blocks,
          editor.document.lineCount,
          state.status === "running"
        )
      );
    }
  }

  /**
   * One per line, blank where nothing is to be shown, so the code stays aligned
   * while blocks are still arriving.
   */
  private annotations(
    blocks: readonly LoreBlameBlock[],
    lineCount: number,
    running: boolean
  ): vscode.DecorationOptions[] {
    const labels: string[] = new Array(lineCount).fill(NBSP);
    for (const block of blocks) {
      const line = block.lineFirst - 1;
      if (line < lineCount) {
        labels[line] = fit(blockLabel(block, running), ANNOTATION_WIDTH);
      }
    }
    return labels.map((contentText, line) => ({
      range: new vscode.Range(line, 0, line, 0),
      renderOptions: { before: { contentText } },
    }));
  }

  provideHover(
    document: vscode.TextDocument,
    position: vscode.Position
  ): vscode.Hover | undefined {
    const state = this.states.get(document.uri.toString());
    if (!state) {
      return undefined;
    }
    const block = blameBlockAtLine(state.entry.blocks, position.line + 1);
    if (!block) {
      return undefined;
    }
    const range = new vscode.Range(
      block.lineFirst - 1,
      0,
      block.lineLast - 1,
      Number.MAX_SAFE_INTEGER
    );
    return new vscode.Hover(
      blameHoverContent(block, pendingDetailsText(state.status)),
      document.validateRange(range)
    );
  }
}

const pendingDetailsText = (status: AuditStatus) => {
  switch (status) {
    case "failed":
      return vscode.l10n.t("Audit failed");
    default:
      return vscode.l10n.t("Loading...");
  }
};
