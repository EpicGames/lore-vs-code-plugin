// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as vscode from "vscode";
import { LoreSourceControl } from "./sourceControlProvider/loreSourceControl";
import { resolveLoreDirName } from "./util/loreDir";
import * as os from "os";
import * as path from "path";
import { LoreDocumentContentProvider } from "./documentContentProvider/loreDocumentContentProvider";
import { LoreFileDecorationProvider } from "./fileDecorationProvider/loreFileDecorationProvider";
import {
  LoreCommitHistoryNode,
  LoreCommitHistoryProvider,
} from "./commitHistoryProvider/loreCommitHistoryProvider";
import { URI_SCHEME, LoreUriType, parseLoreUri } from "./util/loreUri";
import { exists } from "./util/fsPromise";
import { lore } from "@lore-vcs/sdk";
import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { LoreCommitHistoryTreeItem } from "./commitHistoryProvider/loreCommitHistoryTreeItem";
import { LoreAssetHistoryProvider } from "./commitHistoryProvider/loreAssetHistoryProvider";
import {
  LoreBranchListNode,
  LoreBranchListProvider,
} from "./branchListProvider/loreBranchListProvider";
import { LoreBranchDiffProvider } from "./branchListProvider/loreBranchDiffProvider";
import { LoreFileAuditController } from "./blame/loreFileAuditController";
import { LoreCurrentLineBlameController } from "./blame/loreCurrentLineBlameController";
import { LoreBlameStore } from "./blame/loreBlameStore";
import { LoreBranchDiffTreeItem } from "./branchListProvider/loreBranchDiffTreeItem";
import { setExtensionDisposing } from "./util/extensionGlobalState";
import {
  ResourceDiagnostics,
  setResourceDiagnostics,
} from "./util/resourceDiagnostics";
import {
  applyThreadLimit,
  DEFAULT_BRANCH_DIFF_CACHE_TTL_MS,
  DEFAULT_FILE_DIRTY_THROTTLE_MS,
  DEFAULT_FILE_COUNT_LIMIT,
  DEFAULT_MAX_AUTO_THREADS,
  getLoreLibCaps,
  getLoreTuning,
  nativeGlobalArgs,
  resolveMaxThreads,
  setLoreLibCaps,
  setLoreTuning,
  setNativeLogFilePrefix,
} from "./util/loreLibConfig";
import { overlay } from "./overlay/overlay";
import { isUefnRepo } from "./util/isUefnProject";
import { errorMessage } from "./util/util";
import { buildLoreCommands } from "./commands/loreCommands";

const folderLoreSourceControlMap = new Map<string, LoreSourceControl>();
const repositoryIdLoreSourceControlMap = new Map<string, LoreSourceControl>();
let logger: vscode.LogOutputChannel;
let loreDocumentContentProvider: LoreDocumentContentProvider;
let loreFileDecorationProvider: LoreFileDecorationProvider;
let loreCommitHistoryProvider: LoreCommitHistoryProvider;
let loreCommitHistoryTreeView: vscode.TreeView<LoreCommitHistoryNode>;
let loreAssetHistoryProvider: LoreAssetHistoryProvider;
let loreAssetHistoryTreeView: vscode.TreeView<LoreCommitHistoryTreeItem>;
let loreBranchListProvider: LoreBranchListProvider;
let loreBranchListTreeView: vscode.TreeView<LoreBranchListNode>;
let loreBranchDiffProvider: LoreBranchDiffProvider;
let loreFileAuditController: LoreFileAuditController;
let loreCurrentLineBlameController: LoreCurrentLineBlameController;
let loreBlameStore: LoreBlameStore;
let loreBranchDiffTreeView: vscode.TreeView<LoreBranchDiffTreeItem>;
let resourceDiagnostics: ResourceDiagnostics | undefined;
const workspaceInitPromises: Promise<void>[] = [];

/**
 * Resolved Lore/UEFN state for a single workspace folder, computed once up front so the activation
 * decision and the per-folder initialization share the same repo-root walk.
 */
interface FolderLoreInfo {
  folder: vscode.WorkspaceFolder;
  repoRootDir: string;
  isLoreRepo: boolean;
  workspaceRelativePath: string;
  isUefn: boolean;
}

/**
 * Entry function for the extension.
 *
 * @param context
 * @returns
 */
export async function activate(context: vscode.ExtensionContext) {
  const config = vscode.workspace.getConfiguration("lore-vs-code");
  if (!config.get<boolean>("enabled", true)) {
    return;
  }

  if (!logger) {
    logger = vscode.window.createOutputChannel(overlay.logChannelName, {
      log: true,
    });
  }

  // Resolve the native library's concurrency caps before anything can touch it. The
  // first call in the process fixes the values, and that first call is
  // isLoreRepository() during the folder resolution immediately below.
  const maxThreadsAutoCap = config.get<number>(
    "maxThreadsAutoCap",
    DEFAULT_MAX_AUTO_THREADS
  );
  const maxThreads = resolveMaxThreads(
    config.get<number>("maxThreads", 0),
    undefined, // core count: take the default, which reads it from the machine
    maxThreadsAutoCap
  );
  const fileCountLimit = config.get<number>(
    "maxFileConcurrency",
    DEFAULT_FILE_COUNT_LIMIT
  );
  const nativeArgs = config.get<Record<string, unknown>>("nativeArgs", {});
  setLoreLibCaps({ fileCountLimit, maxThreads, nativeArgs });
  setNativeLogFilePrefix(overlay.nativeLogFilePrefix);
  setLoreTuning({
    branchDiffCacheTtlMs: config.get<number>(
      "branchDiffCacheMaxAge",
      DEFAULT_BRANCH_DIFF_CACHE_TTL_MS
    ),
  });
  const threadLimitApplied = applyThreadLimit(
    maxThreads,
    lore.setThreadLimit,
    (message) => logger.warn(message)
  );

  // Every tunable value, resolved, in one string. The automatic thread count is derived
  // from the machine's core count, and the concurrency values need a window reload to
  // apply, so neither a diagnostics summary nor a bug report can be read without knowing
  // what was actually in force. Also handed to the diagnostics below, so a collected dump
  // is self-describing rather than relying on whoever collected it to note the settings.
  const resolvedConfiguration = {
    maxThreads,
    // Recorded rather than assumed: a rejected limit means the library's default is in
    // force, and a summary that reported the requested value would be misleading.
    threadLimitApplied,
    maxThreadsAutoCap,
    cpuCount: os.cpus().length,
    fileCountLimit,
    branchDiffCacheTtlMs: getLoreTuning().branchDiffCacheTtlMs,
    statusPollInterval: config.get<number>("statusPollInterval", 3000),
    statusDebounceInterval: config.get<number>("statusDebounceInterval", 1000),
    fileDirtyThrottleInterval: config.get<number>(
      "fileDirtyThrottleInterval",
      DEFAULT_FILE_DIRTY_THROTTLE_MS
    ),
    nativeArgs: JSON.stringify(getLoreLibCaps().nativeArgs),
    platform: process.platform,
  };
  // Info rather than debug: this is the line someone is asked to read back when a report
  // or a measurement has to be attributed to a configuration, and the output channel
  // hides debug messages until its log level is raised. One line per activation.
  logger.info(
    `Lore tuning: ${Object.entries(resolvedConfiguration)
      .map(([k, v]) => `${k}=${v}`)
      .join(" ")}`
  );

  // Resolve Lore/UEFN state for every folder once, before registering anything. The overlay uses
  // this to decide whether THIS build should handle the workspace.
  // On bail we return before registering any commands/providers/views.
  const folderInfos = await resolveFolderInfos(
    vscode.workspace.workspaceFolders ?? []
  );
  const anyUefn = folderInfos.some((info) => info.isLoreRepo && info.isUefn);
  if (!overlay.shouldActivate({ anyUefn })) {
    logger.info(
      "Lore not activating for this workspace; handled by another build."
    );
    return;
  }

  // Deliberately after the bail above. A build that defers to another one must not start
  // the periodic sampler (it would spawn a commit-charge query for the life of the
  // window) and must not open the mirror file: both builds resolve the same log
  // directory, and rotation is a read-modify-write, so two writers would truncate each
  // other's output.
  //
  // Nothing is lost by being here. The earlier native calls are the repository-detection
  // probe in isLoreRepository(), which bypasses callLoreLib and so was never measured.
  resourceDiagnostics = new ResourceDiagnostics(logger);
  resourceDiagnostics.setConfiguration(resolvedConfiguration);
  setResourceDiagnostics(resourceDiagnostics);
  applyDiagnosticsConfiguration(config);

  setExtensionDisposing(false);

  // Global key identifying which build owns the Lore UI in this window. Menus on surfaces where the
  // pane-scoped `scmProvider` context is unavailable (explorer/context, editor/title) gate on this,
  // so only the active build's items render when both extensions are installed.
  vscode.commands.executeCommand(
    "setContext",
    "lore.activeScmId",
    overlay.scmProviderId
  );

  if (!loreDocumentContentProvider) {
    loreDocumentContentProvider = new LoreDocumentContentProvider(
      repositoryIdLoreSourceControlMap,
      logger
    );
    context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(
        URI_SCHEME,
        loreDocumentContentProvider
      )
    );
  }

  if (!loreFileDecorationProvider) {
    loreFileDecorationProvider = new LoreFileDecorationProvider(
      folderLoreSourceControlMap,
      logger
    );
    context.subscriptions.push(
      vscode.window.registerFileDecorationProvider(loreFileDecorationProvider)
    );
  }

  if (!loreCommitHistoryProvider) {
    loreCommitHistoryProvider = new LoreCommitHistoryProvider(logger);
    loreCommitHistoryTreeView = vscode.window.createTreeView(
      overlay.commitsViewId,
      {
        treeDataProvider: loreCommitHistoryProvider,
      }
    );
    context.subscriptions.push(loreCommitHistoryTreeView);
    context.subscriptions.push(loreCommitHistoryProvider);
  }

  if (!loreAssetHistoryProvider) {
    loreAssetHistoryProvider = new LoreAssetHistoryProvider(logger);
    loreAssetHistoryTreeView = vscode.window.createTreeView(
      overlay.fileHistoryViewId,
      {
        treeDataProvider: loreAssetHistoryProvider,
      }
    );
    context.subscriptions.push(loreAssetHistoryTreeView);
    context.subscriptions.push(loreAssetHistoryProvider);
  }

  if (!loreBranchListProvider) {
    loreBranchListProvider = new LoreBranchListProvider(
      logger,
      context.workspaceState
    );
    loreBranchListTreeView = vscode.window.createTreeView(
      overlay.branchesViewId,
      {
        treeDataProvider: loreBranchListProvider,
      }
    );
    context.subscriptions.push(loreBranchListTreeView);
    context.subscriptions.push(loreBranchListProvider);
  }

  if (!loreBranchDiffProvider) {
    loreBranchDiffProvider = new LoreBranchDiffProvider(logger);
    loreBranchDiffTreeView = vscode.window.createTreeView(
      overlay.branchDiffViewId,
      {
        treeDataProvider: loreBranchDiffProvider,
      }
    );
    context.subscriptions.push(loreBranchDiffTreeView);
    context.subscriptions.push(loreBranchDiffProvider);
  }

  if (!loreBlameStore) {
    loreBlameStore = new LoreBlameStore({
      onListenerError: (e) =>
        logger.error("Blame listener failed: " + errorMessage(e)),
    });
    context.subscriptions.push(loreBlameStore);
  }

  if (!loreFileAuditController) {
    loreFileAuditController = new LoreFileAuditController(
      logger,
      loreBlameStore
    );
    context.subscriptions.push(loreFileAuditController);
  }

  if (!loreCurrentLineBlameController) {
    loreCurrentLineBlameController = new LoreCurrentLineBlameController(
      logger,
      loreBlameStore,
      (uri) => {
        const workspace = vscode.workspace.getWorkspaceFolder(uri);
        return workspace
          ? folderLoreSourceControlMap.get(workspace.uri.toString())
          : undefined;
      }
    );
    context.subscriptions.push(loreCurrentLineBlameController);
  }

  logger.info("Lore activated.");

  const commands = [
    ...buildLoreCommands({
      pickSourceControl,
      folderLoreSourceControlMap,
      repositoryIdLoreSourceControlMap,
      logger,
      loreDocumentContentProvider,
      loreAssetHistoryProvider,
      loreBranchDiffProvider,
      loreFileAuditController,
      loreBranchListProvider,
      loreCommitHistoryTreeView,
      loreAssetHistoryTreeView,
      loreBranchDiffTreeView,
    }),
    ...overlay.buildExtraCommands({ pickSourceControl }),
  ];
  for (const command of commands) {
    context.subscriptions.push(
      vscode.commands.registerCommand(command.name, async (...params) => {
        return vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.SourceControl,
          },
          async (progress) => {
            progress.report({ message: "Lore action in progress" });
            await command.fn(...params);
          }
        );
      })
    );
  }

  monitorConfigurationChanges(context);

  monitorActiveTextEditorChanges(context);

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders((foldersChangedEvent) => {
      try {
        // initialize new source control for manually added workspace folders
        foldersChangedEvent.added.forEach((folder) => {
          workspaceInitPromises.push(
            resolveFolderInfo(folder).then((info) =>
              initializeIfFolderSupportsLore(info, context)
            )
          );
        });
      } catch (ex) {
        vscode.window.showErrorMessage(errorMessage(ex));
      } finally {
        // dispose source control for removed workspace folders
        foldersChangedEvent.removed.forEach((folder) => {
          unregisterLoreSourceControl(folder.uri);
        });
      }
    })
  );
  logger.debug("Scheduling async folder initialization.");
  workspaceInitPromises.push(
    initializeForAllWorkspaceFolders(context, folderInfos)
  );
}

/**
 * Resolve the Lore/UEFN state of a single workspace folder.
 */
async function resolveFolderInfo(
  folder: vscode.WorkspaceFolder
): Promise<FolderLoreInfo> {
  const { repoRootDir, isLoreRepo, workspaceRelativePath } =
    await findParentLoreFolder(folder.uri.fsPath);
  return {
    folder,
    repoRootDir,
    isLoreRepo,
    workspaceRelativePath,
    isUefn: isLoreRepo ? isUefnRepo(repoRootDir) : false,
  };
}

/**
 * Resolve the Lore/UEFN state of all given workspace folders.
 */
async function resolveFolderInfos(
  folders: readonly vscode.WorkspaceFolder[]
): Promise<FolderLoreInfo[]> {
  return Promise.all(folders.map((folder) => resolveFolderInfo(folder)));
}

/**
 * Determine the correct LoreSourceControl provider for given context. If cannot determine the provider
 * automatically, allow the user to select from a list of candidate picks.
 *
 * @param sourceControlPane
 * @returns
 */
async function pickSourceControl(
  sourceControlPane?: vscode.SourceControl
): Promise<LoreSourceControl | undefined> {
  if (sourceControlPane) {
    return sourceControlPane.rootUri
      ? folderLoreSourceControlMap.get(sourceControlPane.rootUri.toString())
      : undefined;
  }

  if (folderLoreSourceControlMap.size === 0) {
    return undefined;
  } else if (folderLoreSourceControlMap.size === 1) {
    return [...folderLoreSourceControlMap.values()][0];
  } else {
    const picks = [...folderLoreSourceControlMap.values()].map(
      (fsc) => new RepositoryPick(fsc)
    );

    if (vscode.window.activeTextEditor) {
      const activeWorkspaceFolder = vscode.workspace.getWorkspaceFolder(
        vscode.window.activeTextEditor.document.uri
      );
      const activeSourceControl =
        activeWorkspaceFolder &&
        folderLoreSourceControlMap.get(activeWorkspaceFolder.uri.toString());
      const activeIndex = picks.findIndex(
        (pick) => pick.loreSourceControl === activeSourceControl
      );

      // if there is an active editor, move its folder to be the first in the pick list
      if (activeIndex > -1) {
        picks.unshift(...picks.splice(activeIndex, 1));
      }
    }

    const pick = await vscode.window.showQuickPick(picks, {
      placeHolder: vscode.l10n.t("Select repository"),
    });
    return pick && pick.loreSourceControl;
  }
}

/**
 * Register a new Lore source control handler for a workspace folder.
 *
 * @param loreSourceControl
 * @param context
 */
function registerLoreSourceControl(
  loreSourceControl: LoreSourceControl,
  context: vscode.ExtensionContext
) {
  const folderUriKey = loreSourceControl.getWorkspaceFolder().uri.toString();
  const previousSourceControl = folderLoreSourceControlMap.get(folderUriKey);
  if (previousSourceControl) {
    // the folder was already under source control
    repositoryIdLoreSourceControlMap.delete(
      previousSourceControl.getRepositoryId()
    );
    previousSourceControl.dispose();
  }

  folderLoreSourceControlMap.set(folderUriKey, loreSourceControl);
  repositoryIdLoreSourceControlMap.set(
    loreSourceControl.getRepositoryId(),
    loreSourceControl
  );

  context.subscriptions.push(loreSourceControl);

  // Now that this source control is registered, invalidate all file decorations so
  // ignored files get their decoration. VS Code caches provideFileDecoration results
  // and any uri queried before this map entry existed cached "no decoration"; status
  // changes only re-fire decorations for changed files, never for ignored ones.
  loreFileDecorationProvider?.emitAllFileDecorationsChanged();
  loreCurrentLineBlameController?.refresh();
}

/**
 * Unregister Lore for given workspace folder.
 *
 * @param folderUri
 */
function unregisterLoreSourceControl(folderUri: vscode.Uri): void {
  const folderUriKey = folderUri.toString();
  const previousSourceControl = folderLoreSourceControlMap.get(folderUriKey);
  if (previousSourceControl) {
    repositoryIdLoreSourceControlMap.delete(
      previousSourceControl.getRepositoryId()
    );
    previousSourceControl.dispose();

    folderLoreSourceControlMap.delete(folderUriKey);
    loreCurrentLineBlameController?.refresh();
  }
}

/**
 * When the extension starts up, it must visit all workspace folders to see if they are using Lore.
 * @param context extension context
 */
async function initializeForAllWorkspaceFolders(
  context: vscode.ExtensionContext,
  folderInfos: FolderLoreInfo[]
): Promise<void> {
  if (folderInfos.length === 0) {
    return;
  }

  const folderPromises = folderInfos.map((info) =>
    initializeIfFolderSupportsLore(info, context)
  );
  try {
    await Promise.all(folderPromises);

    if (vscode.window.activeTextEditor) {
      const file = vscode.window.activeTextEditor.document.uri;
      if (file.scheme === "file") {
        logger.debug(
          "triggering file history for currently active editor",
          file
        );
        const workspace = vscode.workspace.getWorkspaceFolder(file);
        if (!workspace) {
          return;
        }
        const sourceControl =
          folderLoreSourceControlMap.get(workspace.uri.toString()) ||
          (await pickSourceControl());
        if (!sourceControl) {
          return;
        }
        loreAssetHistoryProvider.emitFilePathChanged(
          file.fsPath,
          sourceControl,
          vscode.TreeItemCollapsibleState.Expanded
        );
      }
    }
  } catch (err) {
    logger.error("Failed to initialize a Lore workspace.");
    vscode.window.showErrorMessage(errorMessage(err));
  }
}

/**
 * Check if a directory is a Lore repository root by calling the SDK.
 */
async function isLoreRepository(dir: string): Promise<boolean> {
  try {
    // This is the process's first native library call, so it is the one that fixes the
    // concurrency values. It has to carry them or they never apply at all.
    const globalArgs: Record<string, unknown> = {
      ...nativeGlobalArgs(),
      offline: true,
      repositoryPath: dir,
    };
    const iter = lore
      .repositoryStatus(globalArgs, { revisionOnly: true })
      .asyncIter();
    for await (const event of iter) {
      if (event.tag === LoreEventTag.REPOSITORY_STATUS_REVISION) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Resolve recursively if the given folder or one of its parents is handled by Lore.
 * Tries SDK-based detection first, then falls back to .urc/.lore directory check.
 *
 * @param repoRootDir
 * @param workspaceRelativePathParts
 * @returns Lore root dir and the relative path from root to the given start folder
 */
async function findParentLoreFolder(
  repoRootDir: string,
  workspaceRelativePathParts: string[] = []
) {
  logger.debug(`Check if Lore repo: ${repoRootDir}`);

  const isLore = await isLoreRepository(repoRootDir);
  if (isLore) {
    return {
      repoRootDir,
      isLoreRepo: true,
      workspaceRelativePath: path.join(...workspaceRelativePathParts),
    };
  }

  const lorePath = path.join(repoRootDir, resolveLoreDirName(repoRootDir));
  const loreFolderExists = await exists(lorePath);
  if (loreFolderExists) {
    return {
      repoRootDir,
      isLoreRepo: loreFolderExists,
      workspaceRelativePath: path.join(...workspaceRelativePathParts),
    };
  }

  // Walk up to parent directory
  const parentDir = path.resolve(repoRootDir, "..");
  if (parentDir && parentDir !== repoRootDir) {
    return findParentLoreFolder(parentDir, [
      path.basename(repoRootDir),
      ...workspaceRelativePathParts,
    ]);
  }
  return {
    repoRootDir,
    isLoreRepo: loreFolderExists,
    workspaceRelativePath: path.join(...workspaceRelativePathParts),
  };
}

/**
 * Determines if the given workspace folder is handled by Lore, and if it is, registers Lore handlers for the folder.
 *
 * @param folder
 * @param context
 */
async function initializeIfFolderSupportsLore(
  info: FolderLoreInfo,
  context: vscode.ExtensionContext
): Promise<void> {
  const { folder, repoRootDir, isLoreRepo, workspaceRelativePath } = info;
  logger.debug(`${repoRootDir} is Lore repository: ` + isLoreRepo);

  if (isLoreRepo) {
    logger.debug(`Workspace relative path: ${workspaceRelativePath}`);
    try {
      const loreSourceControl = await LoreSourceControl.fromPath(
        folder,
        context,
        repoRootDir,
        workspaceRelativePath,
        loreFileDecorationProvider,
        loreCommitHistoryProvider,
        loreAssetHistoryProvider,
        loreBranchListProvider,
        logger
      );
      registerLoreSourceControl(loreSourceControl, context);
    } catch (e) {
      logger.error(`Unable to init Lore for ${folder.uri.fsPath}`, e);
      vscode.window.showErrorMessage(
        vscode.l10n.t(
          "Unable to initialize Lore for {0}. Please check that you are online and authenticated.",
          folder.uri.fsPath
        )
      );
    }
  }
}

/**
 * Register a configuration change monitor.
 *
 * @param context
 */
function monitorConfigurationChanges(context: vscode.ExtensionContext) {
  const onConfigurationChanged = async (
    e?: vscode.ConfigurationChangeEvent
  ) => {
    if (!e || !e.affectsConfiguration("lore-vs-code")) {
      return;
    }

    if (e.affectsConfiguration("lore-vs-code.diagnostics")) {
      applyDiagnosticsConfiguration(
        vscode.workspace.getConfiguration("lore-vs-code")
      );
    }

    // Nothing in the native library pins this one, so it applies without a reload. The
    // provider reads it per use, so updating the shared value is all that is required.
    if (e.affectsConfiguration("lore-vs-code.branchDiffCacheMaxAge")) {
      setLoreTuning({
        branchDiffCacheTtlMs: vscode.workspace
          .getConfiguration("lore-vs-code")
          .get<number>(
            "branchDiffCacheMaxAge",
            DEFAULT_BRANCH_DIFF_CACHE_TTL_MS
          ),
      });
    }

    if (
      e.affectsConfiguration("lore-vs-code.developerOptions") ||
      e.affectsConfiguration("lore-vs-code.enabled") ||
      // These are fixed by the first native library call of the process, so they cannot
      // be changed in place — a reload is the only way to apply them.
      e.affectsConfiguration("lore-vs-code.maxThreads") ||
      e.affectsConfiguration("lore-vs-code.maxThreadsAutoCap") ||
      e.affectsConfiguration("lore-vs-code.maxFileConcurrency") ||
      e.affectsConfiguration("lore-vs-code.nativeArgs")
    ) {
      const reloadButton = vscode.l10n.t("Reload");
      vscode.window
        .showInformationMessage(
          vscode.l10n.t("Reload the window to restart the Lore extension."),
          reloadButton
        )
        .then((selection) => {
          if (selection === reloadButton) {
            vscode.commands.executeCommand("workbench.action.reloadWindow");
          }
        });
    }
  };

  vscode.workspace.onDidChangeConfiguration(
    onConfigurationChanged,
    context.subscriptions
  );
}

/**
 * Reads the diagnostics settings and applies them.
 *
 * Called at activation and again on configuration change, so toggling the setting takes
 * effect immediately rather than requiring a window reload — the whole point of the
 * feature is that a tester can turn it on when a problem is happening.
 *
 * The mirror directory prefers the same environment variable the native library uses for
 * its own log, so the samples land beside that log and are collected with it.
 */
function applyDiagnosticsConfiguration(
  config: vscode.WorkspaceConfiguration
): void {
  if (!resourceDiagnostics) {
    return;
  }
  const enabled = config.get<boolean>("diagnostics.memory", false);
  const logDirectory =
    process.env["LORE_LOG_DIRECTORY"] || process.env["URC_LOG_DIRECTORY"];
  resourceDiagnostics.setEnabled(
    enabled,
    logDirectory,
    overlay.diagnosticsLogFileName
  );
  if (enabled) {
    const intervalMs = config.get<number>(
      "diagnostics.memorySampleInterval",
      60000
    );
    resourceDiagnostics.startPeriodicSampling(intervalMs);
    logger?.info(
      `Resource diagnostics on. Summary: "Lore: Dump Resource Diagnostics". ` +
        `Mirror: ${resourceDiagnostics.getMirrorPath() ?? "(none — set LORE_LOG_DIRECTORY)"}`
    );
  } else {
    resourceDiagnostics.stopPeriodicSampling();
  }
}

function monitorActiveTextEditorChanges(context: vscode.ExtensionContext) {
  const onActiveTextEditorChanged = async (editor?: vscode.TextEditor) => {
    if (!editor) {
      return;
    }
    const file = editor.document.uri;
    if (file.scheme === "file") {
      logger.debug("editor changed, file uri", file);
      const workspace = vscode.workspace.getWorkspaceFolder(file);
      if (!workspace) {
        return;
      }
      const sourceControl =
        folderLoreSourceControlMap.get(workspace.uri.toString()) ||
        (await pickSourceControl());
      if (!sourceControl) {
        return;
      }
      loreAssetHistoryProvider.emitFilePathChanged(
        file.fsPath,
        sourceControl,
        vscode.TreeItemCollapsibleState.Expanded
      );
    } else if (file.scheme === URI_SCHEME) {
      logger.debug("editor changed, Lore uri", file);
      const loreUriParsed = parseLoreUri(file);
      if (!loreUriParsed) {
        return;
      }
      const {
        repositoryId: uriRepositoryId,
        path: uriPath,
        type,
        params,
      } = loreUriParsed;
      if (type === LoreUriType.REVISION) {
        return;
      }

      let repositoryId: string;
      let localPath: string;
      if (type === LoreUriType.EMPTY) {
        repositoryId =
          params.find((param) => param.key === "repository")?.value || "";
        localPath = params.find((param) => param.key === "path")?.value || "";
      } else {
        repositoryId = uriRepositoryId;
        localPath = uriPath;
      }

      const sourceControl =
        repositoryIdLoreSourceControlMap.get(repositoryId) ||
        (await pickSourceControl());
      if (!sourceControl) {
        return;
      }
      const absolutePath = path.isAbsolute(localPath)
        ? localPath
        : path.join(sourceControl.getRepoRootPath(), localPath);

      loreAssetHistoryProvider.emitFilePathChanged(
        absolutePath,
        sourceControl,
        vscode.TreeItemCollapsibleState.Expanded
      );
    }
  };

  if (vscode.window.activeTextEditor) {
    onActiveTextEditorChanged(vscode.window.activeTextEditor);
  }
  vscode.window.onDidChangeActiveTextEditor(
    onActiveTextEditorChanged,
    context.subscriptions
  );
}

/**
 * Deactivation function that is called when the extension is shut down.
 */
export async function deactivate(): Promise<void> {
  setExtensionDisposing(true);
  logger?.debug("Starting Lore deactivate");
  try {
    logger?.debug("Waiting for unfinished workspace activation functions");
    await Promise.allSettled(workspaceInitPromises);
  } catch (e) {
    logger?.debug("Error waiting for activation function", e);
  }
  try {
    const teardownPromises = [...folderLoreSourceControlMap.values()].map(
      async (loreSourceControl) => {
        loreSourceControl.dispose();
        return await loreSourceControl.teardownAsync();
      }
    );
    await Promise.allSettled(teardownPromises);
    const postTeardownPromises = [...folderLoreSourceControlMap.values()].map(
      async (loreSourceControl) => {
        return await loreSourceControl.postTeardownAsync();
      }
    );
    await Promise.allSettled(postTeardownPromises);
  } catch (e) {
    logger?.error("Teardown error", e);
  }
  logger?.debug("Teardown completed");
  // A final summary is the most useful single artifact from a session, so it is emitted
  // before the logger is torn down; flush() then drains any queued mirror writes.
  try {
    await resourceDiagnostics?.dumpSummary("deactivate");
    await resourceDiagnostics?.flush();
    resourceDiagnostics?.dispose();
  } catch (e) {
    logger?.debug("Resource diagnostics teardown error", e);
  }
  // Await 250ms to let logger flush. Without the wait the last log messages are not persisted
  await new Promise((resolve) => setTimeout(resolve, 250));
  folderLoreSourceControlMap.clear();
  repositoryIdLoreSourceControlMap.clear();
  logger?.dispose();
  // activate() creates a new channel only when logger is unset.
  logger = null as unknown as vscode.LogOutputChannel;
}

class RepositoryPick implements vscode.QuickPickItem {
  constructor(public readonly loreSourceControl: LoreSourceControl) {}

  get label(): string {
    return this.loreSourceControl.getSourceControl().label;
  }
}
