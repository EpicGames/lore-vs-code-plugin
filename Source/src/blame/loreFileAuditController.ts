// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as path from "path";
import * as vscode from "vscode";
import { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { LoreFileAuditOutcome } from "../loreProvider/loreProvider";
import { loreUri, loreUriAuditParam, URI_SCHEME } from "../util/loreUri";
import {
  errorMessage,
  extractFirstRow,
  toRepoRelativeUriPath,
} from "../util/util";
import {
  blameBlockAtLine,
  LoreBlameBlock,
  LoreBlameRevision,
} from "./loreBlame";

/** Width of the annotation column, in characters of the editor font. */
const ANNOTATION_WIDTH = 48;
const AUTHOR_WIDTH = 16;
/** Ranges arrive in bursts; redrawing every line per range would be quadratic. */
const RENDER_DELAY_MS = 100;
const NBSP = "\u00a0";

type AuditStatus = "running" | "done" | "cancelled" | "failed";

interface AuditState {
  blocks: readonly LoreBlameBlock[];
  status: AuditStatus;
  cancellation: vscode.CancellationTokenSource;
  renderTimer?: ReturnType<typeof setTimeout>;
}

const outcomeLabel = (outcome: LoreFileAuditOutcome): string => {
  switch (outcome) {
    case LoreFileAuditOutcome.UNCOMMITTED:
      return vscode.l10n.t("Not committed");
    case LoreFileAuditOutcome.BUDGET_EXHAUSTED:
      return vscode.l10n.t("Older than the audited history");
    case LoreFileAuditOutcome.OBLITERATED:
      return vscode.l10n.t("History obliterated");
    case LoreFileAuditOutcome.BINARY_IN_HISTORY:
      return vscode.l10n.t("Binary content in history");
    case LoreFileAuditOutcome.LINK_UNAVAILABLE:
      return vscode.l10n.t("Linked repository unavailable");
    case LoreFileAuditOutcome.CONTENT_UNAVAILABLE:
      return vscode.l10n.t("Content unavailable");
    default:
      return vscode.l10n.t("Unresolved");
  }
};

const isValidDate = (date?: Date): date is Date =>
  !!date && !isNaN(date.getTime());

const pad2 = (n: number) => String(n).padStart(2, "0");

/** YYYY-MM-DD in local time; locale formats differ in width and order. */
export const formatDate = (date?: Date) =>
  isValidDate(date)
    ? `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
    : "";

/** YYYY-MM-DD HH:MM in local time, 24-hour clock. */
export const formatDateTime = (date?: Date) =>
  isValidDate(date)
    ? `${formatDate(date)} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
    : "";

const fit = (text: string, width: number) =>
  text.length > width
    ? text.substring(0, width - 1) + "…"
    : text + NBSP.repeat(width - text.length);

const revisionLabel = (revision: LoreBlameRevision) => {
  const author = fit(revision.author ?? "", AUTHOR_WIDTH);
  return `${formatDate(revision.date)} ${author} ${extractFirstRow(revision.message ?? "")}`;
};

const shortHash = (hash: string) => hash.substring(0, 12);

/** VS Code counts the empty line after a final newline; Lore does not. */
export const auditedLineCount = (document: {
  lineCount: number;
  lineAt(line: number): { text: string };
}) =>
  document.lineCount > 1 && document.lineAt(document.lineCount - 1).text === ""
    ? document.lineCount - 1
    : document.lineCount;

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
 * Opens files as they were committed, annotated with the revision that last changed
 * each block of lines. Annotations live in decorations, which belong to an editor and
 * are lost when it is hidden, so the results are kept per document and redrawn
 * whenever an editor for one becomes visible.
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

  constructor(private readonly logger: vscode.LogOutputChannel) {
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
   * Opens `fileUri` as committed at `revision`, without local changes, and starts the
   * audit. Without a revision, or with an empty one, uses the revision the workspace
   * is synced to: an empty revision would make the library audit the file on disk
   * instead. `revision` takes any form a Lore revision specifier does.
   *
   * Resolves once the document is shown, not when the audit ends. Reopening a file
   * whose audit is running or done shows the existing result.
   */
  async openFileAudit(
    sourceControl: LoreSourceControl,
    fileUri: vscode.Uri,
    revision?: string
  ): Promise<void> {
    const provider = sourceControl.getLoreProvider();
    if (!provider.initialized()) {
      return;
    }
    revision ||= provider.status().localRevision.hash;
    const relativePath = toRepoRelativeUriPath(
      sourceControl.getRepoRootPath(),
      fileUri.fsPath
    );
    // The query keeps this document apart from the same revision opened as one side
    // of a diff, which would otherwise share it and show the annotations too. It also
    // gets the tab its audit decoration.
    const auditUri = loreUri(
      sourceControl.getRepositoryId(),
      relativePath,
      revision,
      [loreUriAuditParam]
    );
    const key = auditUri.toString();

    let editor: vscode.TextEditor;
    try {
      editor = await vscode.window.showTextDocument(auditUri, {
        preview: false,
      });
    } catch (e) {
      this.logger.debug("File audit could not open document", e);
      vscode.window.showErrorMessage(
        vscode.l10n.t(
          "File audit is only available for files committed at the audited revision: {0}",
          errorMessage(e)
        )
      );
      return;
    }

    const existing = this.states.get(key);
    if (existing?.status === "running") {
      this.render(key);
      return;
    }
    if (existing?.status === "done") {
      this.render(key);
      // Lookups that failed, or names that did not resolve, may work by now.
      void sourceControl
        .getBlameResolver()
        .refreshIncompleteDetails(existing.blocks, () =>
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
      revision,
      auditedLineCount(editor.document)
    );
  }

  private async runAudit(
    key: string,
    sourceControl: LoreSourceControl,
    absolutePath: string,
    revision: string,
    lineCount: number
  ): Promise<void> {
    const state: AuditState = {
      blocks: [],
      status: "running",
      cancellation: new vscode.CancellationTokenSource(),
    };
    this.states.set(key, state);
    const token = state.cancellation.token;

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: vscode.l10n.t("Auditing {0}", path.basename(absolutePath)),
        cancellable: true,
      },
      async (progress, progressToken) => {
        progressToken.onCancellationRequested(() =>
          state.cancellation.cancel()
        );
        let reported = 0;
        let coveredLines = 0;
        let countedBlocks = 0;
        const resolving = sourceControl
          .getBlameResolver()
          .resolveFileBlame(absolutePath, revision, {
            token,
            onUpdate: (blocks) => {
              state.blocks = blocks;
              this.scheduleRender(key);
              if (blocks.length === 0 && countedBlocks > 0) {
                // The resolver started over after a relogin. A failed walk still
                // reports every line, so the bar is full and cannot move back.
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
              coveredLines = blocks.reduce(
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
            },
          });
        // The native walk runs on after a cancel; the notification should not. A
        // failure that arrives after the cancel then has no one waiting for it.
        resolving.catch(() => undefined);
        const cancelled = new Promise<void>((resolve) =>
          token.onCancellationRequested(() => resolve())
        );
        try {
          await Promise.race([resolving, cancelled]);
          state.status = token.isCancellationRequested ? "cancelled" : "done";
        } catch (e) {
          state.status = "failed";
          if (!token.isCancellationRequested) {
            this.logger.error("File audit failed: " + errorMessage(e));
            vscode.window.showErrorMessage(
              vscode.l10n.t("File audit failed: {0}", errorMessage(e))
            );
          }
        }
        if (this.states.get(key) === state) {
          this.scheduleRender(key);
        }
      }
    );
  }

  private discard(key: string) {
    const state = this.states.get(key);
    if (!state) {
      return;
    }
    state.cancellation.cancel();
    state.cancellation.dispose();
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
          state.blocks,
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
    const block = blameBlockAtLine(state.blocks, position.line + 1);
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
      hoverContent(block, state.status),
      document.validateRange(range)
    );
  }
}

const pendingDetailsText = (status: AuditStatus) => {
  switch (status) {
    case "cancelled":
      return vscode.l10n.t("Audit cancelled");
    case "failed":
      return vscode.l10n.t("Audit failed");
    default:
      return vscode.l10n.t("Loading...");
  }
};

const hoverContent = (
  block: LoreBlameBlock,
  status: AuditStatus
): vscode.MarkdownString => {
  const content = new vscode.MarkdownString();
  const details = block.details;
  if (!block.revision) {
    content.appendText(outcomeLabel(block.outcome));
    return content;
  }
  if (details?.revisionNumber !== undefined) {
    content.appendMarkdown(
      `**${vscode.l10n.t("Revision {0}", details.revisionNumber)}**  \n`
    );
  }
  content.appendMarkdown(`\`${block.revision}\`\n\n`);
  if (block.linked) {
    content.appendText(
      vscode.l10n.t("From linked repository {0}", block.repository)
    );
    return content;
  }
  if (!details) {
    content.appendText(pendingDetailsText(status));
    return content;
  }

  const byLine = [details.author, formatDateTime(details.date)]
    .filter(Boolean)
    .join(", ");
  if (byLine) {
    content.appendText(byLine);
    content.appendMarkdown("\n\n");
  }
  if (details.message) {
    content.appendText(details.message);
  }
  return content;
};
