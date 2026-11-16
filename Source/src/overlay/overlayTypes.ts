// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import type * as vscode from "vscode";
import type { LoreLibProvider } from "../loreProvider/loreLibProvider";
import type { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";

/**
 * A command registered by the extension.
 */
export interface LoreVSCodeCommand {
  name: string;
  // Handlers declare the argument types VS Code passes for their command; unknown[] would reject them.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn: (...args: any[]) => void | Promise<void>;
}

/**
 * Signal used by the activate() mutual-exclusivity decision.
 */
export interface ActivationContext {
  /** true if any Lore folder in the workspace is a UEFN project */
  anyUefn: boolean;
}

/**
 * Dependencies from extension.ts that overlay-provided commands need at registration time.
 * Passed in (rather than imported) so the overlay never depends on extension.ts.
 */
export interface ExtraCommandContext {
  pickSourceControl: (
    sourceControlPane?: vscode.SourceControl
  ) => Promise<LoreSourceControl | undefined>;
}

/**
 * Arguments for constructing the per-folder provider.
 */
export interface CreateProviderArgs {
  repoRootPath: string;
  workspaceRelativePath: string;
  logger: vscode.LogOutputChannel;
  developerOptions: object;
  /** whether this specific folder's repo root is a UEFN project */
  isUefn: boolean;
}

/**
 * Overlay seam that allows building other variants of the extension.
 */
export interface Overlay {
  /** Display name for this build's log output channel (e.g. "Lore"). */
  logChannelName: string;

  /**
   * SCM provider id for this build (the `scmProvider` context value). Must be distinct per build so
   * that, when both extensions are installed, each build's `scm/*` menu contributions only match its
   * own panes — otherwise both sets of menus/icons render on the same source control view. A build
   * that changes this id must use the same id in its package.json `scmProvider == <id>` clauses.
   */
  scmProviderId: string;

  /**
   * Ids for this build's SCM history tree views. Distinct per build so the two extensions don't
   * register the same view id (VS Code keeps only the first-registered, which would hide the other
   * build's views). A build that changes these ids must use the same ids in its package.json views
   * and `view == ...` clauses.
   */
  commitsViewId: string;
  fileHistoryViewId: string;
  branchesViewId: string;
  branchDiffViewId: string;

  /** Decide whether THIS build should activate for the current workspace. */
  shouldActivate(ctx: ActivationContext): boolean;

  /** Extra commands to register on top of the base command set. */
  buildExtraCommands(ctx: ExtraCommandContext): LoreVSCodeCommand[];

  /** Icon file paths for history and branch diff items, keyed by file extension without the dot. */
  fileExtensionIconPaths: Record<string, string>;

  /** File name prefix for the native library's log. */
  nativeLogFilePrefix: string;

  /** File name for the resource diagnostics mirror, written beside the native library's log. */
  diagnosticsLogFileName: string;

  /** Construct the provider for a folder, choosing the variant appropriate for this build. */
  createProvider(args: CreateProviderArgs): LoreLibProvider;
}
