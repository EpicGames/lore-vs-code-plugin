// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as vscode from "vscode";
import { LoreProvider } from "../loreProvider/loreProvider";
import { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { toRepoRelativeUriPath } from "../util/util";
import { auditedLineCount, LoreBlameBlock } from "./loreBlame";
import { blameHoverContent } from "./loreBlameFormat";
import {
  auditMatchesDocument,
  blameForLine,
  blameKey,
  contentHash,
  ghostTextLabel,
  isInsideRepository,
  LoreBlameEntry,
  LoreBlameJob,
  LoreBlameStore,
  mayHaveBlame,
  syncedRevisionOf,
} from "./loreCurrentLineBlame";

export const CURRENT_LINE_BLAME_SETTING = "blame.currentLine";

/** Cursor moves come in bursts; the ghost text follows once the cursor rests. */
const SELECTION_DELAY_MS = 150;
/** An edit can be undone back to the saved text, after which the blame applies again. */
const EDIT_DELAY_MS = 300;
/** Streamed blocks arrive in bursts, like the audit's own redraws. */
const BLOCKS_DELAY_MS = 100;
/** Details that failed to load are asked for again at most this often. */
const REFRESH_DETAILS_MS = 60_000;

interface GhostText {
  uri: string;
  line: number;
  block: LoreBlameBlock;
}

const isEnabled = () =>
  vscode.workspace
    .getConfiguration("lore-vs-code")
    .get<boolean>(CURRENT_LINE_BLAME_SETTING, true);

/**
 * Shows the blame of the cursor's line as ghost text at its end, with the full details
 * in a hover over it.
 *
 * The blame is that of the file as saved: Lore audits the file on disk against the
 * revision the workspace is synced to, and reports the lines changed locally as not
 * committed. A file with unsaved changes shows nothing, since its lines no longer match
 * those on disk. A save that changes the content starts a new audit.
 */
export class LoreCurrentLineBlameController
  implements vscode.HoverProvider, vscode.Disposable
{
  private store = new LoreBlameStore((key) => this.onBlameChanged(key));
  private decorationType = vscode.window.createTextEditorDecorationType({
    after: {
      color: new vscode.ThemeColor("editorCodeLens.foreground"),
      margin: "0 0 0 3em",
      fontStyle: "italic",
    },
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedOpen,
  });
  private ghostText?: GhostText;
  /** Hashing the text on every cursor move would cost as much as the file is long. */
  private hashCache?: { uri: string; version: number; hash: string };
  private shownKey?: string;
  private updateTimer?: ReturnType<typeof setTimeout>;
  /** Lookups started before dispose can still settle and ask for an update. */
  private disposed = false;
  private detailsRefreshedAt = new WeakMap<LoreBlameEntry, number>();
  private statusListeners = new Map<LoreProvider, () => void>();
  private disposables: vscode.Disposable[] = [];

  constructor(
    private readonly logger: vscode.LogOutputChannel,
    private readonly sourceControlFor: (
      uri: vscode.Uri
    ) => LoreSourceControl | undefined
  ) {
    this.disposables.push(
      this.decorationType,
      vscode.window.onDidChangeActiveTextEditor(() => this.scheduleUpdate(0)),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (e.textEditor === vscode.window.activeTextEditor) {
          this.scheduleUpdate(SELECTION_DELAY_MS);
        }
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        // A save or another change of the dirty state comes with no content changes.
        if (
          e.contentChanges.length > 0 &&
          e.document === vscode.window.activeTextEditor?.document
        ) {
          this.clear();
          this.scheduleUpdate(EDIT_DELAY_MS);
        }
      }),
      vscode.workspace.onDidSaveTextDocument((document) => {
        if (document === vscode.window.activeTextEditor?.document) {
          this.scheduleUpdate(0);
        }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration(`lore-vs-code.${CURRENT_LINE_BLAME_SETTING}`)
        ) {
          this.scheduleUpdate(0);
        }
      }),
      vscode.languages.registerHoverProvider({ scheme: "file" }, this)
    );
    this.scheduleUpdate(0);
  }

  /**
   * For a repository that has been set up or removed: the active file may be in it.
   * Status listeners are dropped and taken again as needed, so a removed repository's
   * provider is not kept.
   */
  refresh() {
    this.unwatchStatus();
    this.scheduleUpdate(0);
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.updateTimer);
    this.store.dispose();
    this.unwatchStatus();
    this.disposables.forEach((d) => d.dispose());
    this.disposables = [];
  }

  provideHover(
    document: vscode.TextDocument,
    position: vscode.Position
  ): vscode.Hover | undefined {
    const ghostText = this.ghostText;
    if (
      !ghostText ||
      document !== vscode.window.activeTextEditor?.document ||
      ghostText.uri !== document.uri.toString() ||
      ghostText.line !== position.line
    ) {
      return undefined;
    }
    // The ghost text sits past the end of the line, so a hover on the code is not one
    // over it.
    const end = document.lineAt(position.line).range.end;
    if (position.character < end.character) {
      return undefined;
    }
    return new vscode.Hover(
      blameHoverContent(ghostText.block, vscode.l10n.t("Loading...")),
      new vscode.Range(end, end)
    );
  }

  private onBlameChanged(key: string) {
    // Blocks can keep arriving less than the delay apart for the whole audit; re-arming
    // the timer for each would hold back the update for a cursor move until it ends.
    if (key === this.shownKey && !this.updateTimer) {
      this.scheduleUpdate(BLOCKS_DELAY_MS);
    }
  }

  private scheduleUpdate(delay: number) {
    if (this.disposed) {
      return;
    }
    clearTimeout(this.updateTimer);
    this.updateTimer = setTimeout(() => {
      this.updateTimer = undefined;
      try {
        this.update();
      } catch (e) {
        this.logger.debug("Current line blame update failed", e);
        this.clear();
      }
    }, delay);
  }

  private update() {
    const editor = vscode.window.activeTextEditor;
    if (
      !isEnabled() ||
      !editor ||
      editor.document.uri.scheme !== "file" ||
      editor.document.isDirty
    ) {
      this.clear();
      return;
    }
    const uri = editor.document.uri;
    const sourceControl = this.sourceControlFor(uri);
    const provider = sourceControl?.getLoreProvider();
    if (!sourceControl || !provider?.initialized()) {
      this.clear();
      return;
    }
    this.watchStatus(provider);
    const repoRootPath = sourceControl.getRepoRootPath();
    const status = provider.status();
    if (
      !syncedRevisionOf(status) ||
      !isInsideRepository(repoRootPath, uri.fsPath) ||
      provider.isPathIgnored(uri) ||
      !mayHaveBlame(status, repoRootPath, uri.fsPath)
    ) {
      this.clear();
      return;
    }

    // The document is not dirty, so its text is what the audit reads on disk.
    const key = blameKey(
      status,
      toRepoRelativeUriPath(repoRootPath, uri.fsPath),
      this.savedContentHash(editor.document)
    );
    this.shownKey = key;
    const entry = this.store.request(
      key,
      this.auditJob(sourceControl, uri.fsPath)
    );
    this.refreshIncompleteDetails(sourceControl, entry);
    if (!auditMatchesDocument(entry, auditedLineCount(editor.document))) {
      this.clear();
      return;
    }
    const line = editor.selection.active.line;
    const block = blameForLine(entry.blocks, line);
    const label = block && ghostTextLabel(block);
    if (!block || !label) {
      this.clear();
      return;
    }
    this.show(editor, line, label, block);
  }

  private savedContentHash(document: vscode.TextDocument) {
    const uri = document.uri.toString();
    const cache = this.hashCache;
    if (cache?.uri === uri && cache.version === document.version) {
      return cache.hash;
    }
    const hash = contentHash(document.getText());
    this.hashCache = { uri, version: document.version, hash };
    return hash;
  }

  /** Lookups that failed, or names that did not resolve, may work by now. */
  private refreshIncompleteDetails(
    sourceControl: LoreSourceControl,
    entry: LoreBlameEntry
  ) {
    if (
      entry.state !== "done" ||
      !entry.blocks.some((block) => block.details?.incomplete)
    ) {
      return;
    }
    const now = Date.now();
    if (now - (this.detailsRefreshedAt.get(entry) ?? 0) < REFRESH_DETAILS_MS) {
      return;
    }
    this.detailsRefreshedAt.set(entry, now);
    void sourceControl
      .getBlameResolver()
      .refreshIncompleteDetails(entry.blocks, () =>
        this.onBlameChanged(entry.key)
      );
  }

  private auditJob(
    sourceControl: LoreSourceControl,
    absolutePath: string
  ): LoreBlameJob {
    return async (entry, onUpdate, token) => {
      // No revision: Lore audits the file on disk and reports local edits itself.
      await sourceControl
        .getBlameResolver()
        .resolveFileBlame(absolutePath, "", {
          token,
          // Nobody asked for this audit: a relogin prompt would hold the only audit
          // slot until answered. The status refresh asks for the login, and a failed
          // audit is retried.
          relogin: false,
          onUpdate: (blocks) => {
            entry.blocks = blocks;
            onUpdate();
          },
        });
    };
  }

  private unwatchStatus() {
    for (const [provider, listener] of this.statusListeners) {
      provider.clearOnLoreStatusChanged(listener);
    }
    this.statusListeners.clear();
  }

  private watchStatus(provider: LoreProvider) {
    if (this.statusListeners.has(provider)) {
      return;
    }
    // A sync or branch switch changes the revision, and with it the blame.
    const listener = () => this.scheduleUpdate(0);
    provider.onLoreStatusChanged(listener);
    this.statusListeners.set(provider, listener);
  }

  private show(
    editor: vscode.TextEditor,
    line: number,
    label: string,
    block: LoreBlameBlock
  ) {
    for (const other of vscode.window.visibleTextEditors) {
      if (other !== editor) {
        other.setDecorations(this.decorationType, []);
      }
    }
    const end = editor.document.lineAt(line).range.end;
    editor.setDecorations(this.decorationType, [
      {
        range: new vscode.Range(end, end),
        renderOptions: { after: { contentText: label } },
      },
    ]);
    this.ghostText = { uri: editor.document.uri.toString(), line, block };
  }

  private clear() {
    if (!this.ghostText) {
      return;
    }
    this.ghostText = undefined;
    for (const editor of vscode.window.visibleTextEditors) {
      editor.setDecorations(this.decorationType, []);
    }
  }
}
