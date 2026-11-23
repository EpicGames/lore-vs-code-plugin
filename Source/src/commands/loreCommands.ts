// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as path from "path";
import * as vscode from "vscode";
import { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { LoreDocumentContentProvider } from "../documentContentProvider/loreDocumentContentProvider";
import { LoreCommitHistoryNode } from "../commitHistoryProvider/loreCommitHistoryProvider";
import { LoreCommitHistoryTreeItem } from "../commitHistoryProvider/loreCommitHistoryTreeItem";
import { LoreAssetHistoryProvider } from "../commitHistoryProvider/loreAssetHistoryProvider";
import {
  LoreProvider,
  LoreRevision,
  LoreRevisionAsset,
} from "../loreProvider/loreProvider";
import { LoreBranchListTreeItem } from "../branchListProvider/loreBranchListTreeItem";
import {
  LoreBranchListFilter,
  LoreBranchListProvider,
} from "../branchListProvider/loreBranchListProvider";
import { LoreBranchDiffProvider } from "../branchListProvider/loreBranchDiffProvider";
import { LoreBranchDiffTreeItem } from "../branchListProvider/loreBranchDiffTreeItem";
import { getResourceDiagnostics } from "../util/resourceDiagnostics";
import { overlay } from "../overlay/overlay";
import { isInsideRepository } from "../util/util";
import { LoreFileAuditController } from "../blame/loreFileAuditController";
import {
  ExtraCommandContext,
  LoreVSCodeCommand,
} from "../overlay/overlayTypes";

/**
 * State from extension.ts that the commands read. The providers and tree views are created once
 * per extension host, but logger is re-created after a deactivate, so activate() passes these in
 * each time it registers the commands.
 */
export interface LoreCommandDeps extends ExtraCommandContext {
  folderLoreSourceControlMap: Map<string, LoreSourceControl>;
  repositoryIdLoreSourceControlMap: Map<string, LoreSourceControl>;
  logger: vscode.LogOutputChannel;
  loreDocumentContentProvider: LoreDocumentContentProvider;
  loreAssetHistoryProvider: LoreAssetHistoryProvider;
  loreBranchDiffProvider: LoreBranchDiffProvider;
  loreFileAuditController: LoreFileAuditController;
  loreBranchListProvider: LoreBranchListProvider;
  loreCommitHistoryTreeView: vscode.TreeView<LoreCommitHistoryNode>;
  loreAssetHistoryTreeView: vscode.TreeView<LoreCommitHistoryTreeItem>;
  loreBranchDiffTreeView: vscode.TreeView<LoreBranchDiffTreeItem>;
}

let deps: LoreCommandDeps;

export const buildLoreCommands = (
  commandDeps: LoreCommandDeps
): LoreVSCodeCommand[] => {
  deps = commandDeps;
  return loreVSCodeCommands;
};

async function pickFile(
  loreSourceControl?: LoreSourceControl
): Promise<vscode.Uri | undefined> {
  const selected = await vscode.window.showOpenDialog({
    canSelectFolders: false,
    canSelectMany: false,
    defaultUri: loreSourceControl?.getWorkspaceFolder().uri,
  });
  if (!selected || selected.length <= 0) {
    return;
  }
  const file = selected[0];
  return file;
}

/** `file` is the explorer selection; without one the user picks a file. */
async function fileWithSourceControl(
  file?: vscode.Uri
): Promise<{ file: vscode.Uri; sourceControl: LoreSourceControl } | undefined> {
  const selectedFile = file ?? (await pickFile());
  if (!selectedFile) {
    deps.logger.debug("No selectedFile", selectedFile);
    return;
  }
  const workspace = vscode.workspace.getWorkspaceFolder(selectedFile);
  if (!workspace) {
    return;
  }
  const sourceControl =
    deps.folderLoreSourceControlMap.get(workspace.uri.toString()) ||
    (await deps.pickSourceControl());
  if (!sourceControl) {
    return;
  }
  return { file: selectedFile, sourceControl };
}

async function pickFileRevision(
  assetHistory: LoreRevisionAsset[]
): Promise<LoreRevisionAsset | undefined> {
  const picks = assetHistory.map((historyAsset) => {
    return new AssetHistoryPick(historyAsset);
  });
  const pick = await vscode.window.showQuickPick(picks, {
    placeHolder: vscode.l10n.t("Select revision"),
  });
  return pick && pick.loreRevisionAsset;
}

const commitFn = async (sourceControlPane: vscode.SourceControl) => {
  const sourceControl = await deps.pickSourceControl(sourceControlPane);
  if (sourceControl) {
    const message =
      sourceControl.getSourceControl().inputBox.value || undefined;
    const stagedPaths = sourceControl
      .getLoreProvider()
      .status()
      .stagedChanges.map((change) => change.path);
    await sourceControl.commitStaged(message);
    stagedPaths.forEach((filePath) => {
      deps.loreDocumentContentProvider.updated(
        sourceControl.getRepositoryId(),
        filePath
      );
    });
    sourceControl.getSourceControl().inputBox.value = "";
  }
};

const MAX_CONFIRM_PATHS = 10;

/**
 * Ask before reverting, listing the paths that will actually be touched. A path outside
 * the repository is shown in full rather than relative to the root, so it cannot pass
 * for a file in the repository.
 */
const confirmRevert = async (
  message: string,
  repoRootPath: string,
  paths: string[]
): Promise<boolean> => {
  const shown = paths
    .slice(0, MAX_CONFIRM_PATHS)
    .map((filePath) =>
      isInsideRepository(repoRootPath, filePath)
        ? path.relative(repoRootPath, filePath)
        : filePath
    );
  if (paths.length > MAX_CONFIRM_PATHS) {
    shown.push(
      vscode.l10n.t("…and {0} more", paths.length - MAX_CONFIRM_PATHS)
    );
  }
  const revertButton = vscode.l10n.t("Revert");
  const selection = await vscode.window.showInformationMessage(
    message,
    { modal: true, detail: shown.join("\n") },
    revertButton
  );
  return selection === revertButton;
};

const revertFn = async (
  ...resourceStates: (vscode.SourceControlResourceState & {
    repositoryId: string;
  })[]
) => {
  const repositoryIdResourceMap = resourcesByRepositoryId(resourceStates);

  for (const repositoryId of repositoryIdResourceMap.keys()) {
    const sourceControl =
      deps.repositoryIdLoreSourceControlMap.get(repositoryId);
    const resources = repositoryIdResourceMap.get(repositoryId);
    if (sourceControl && resources) {
      const paths = resources.map((resource) => resource.resourceUri.fsPath);
      if (
        await confirmRevert(
          vscode.l10n.t(
            "Are you sure you want to revert the selected changes?"
          ),
          sourceControl.getRepoRootPath(),
          sourceControl.revertTargets(paths)
        )
      ) {
        await sourceControl.revertPath(paths);
      }
    }
  }
};

type LoreSourceControlResourceState = vscode.SourceControlResourceState & {
  repositoryId: string;
};

const stageFn = async (...resourceStates: LoreSourceControlResourceState[]) => {
  const repositoryIdResourceMap = resourcesByRepositoryId(resourceStates);

  for (const repositoryId of repositoryIdResourceMap.keys()) {
    const sourceControl =
      deps.repositoryIdLoreSourceControlMap.get(repositoryId);
    const resources = repositoryIdResourceMap.get(repositoryId);
    if (sourceControl && resources) {
      await sourceControl.stagePath(
        resources.map((resource) => resource.resourceUri.fsPath)
      );
    }
  }
};

const unstageFn = async (
  ...resourceStates: LoreSourceControlResourceState[]
) => {
  const repositoryIdResourceMap = resourcesByRepositoryId(resourceStates);

  for (const repositoryId of repositoryIdResourceMap.keys()) {
    const sourceControl =
      deps.repositoryIdLoreSourceControlMap.get(repositoryId);
    const resources = repositoryIdResourceMap.get(repositoryId);
    if (sourceControl && resources) {
      await sourceControl.unstagePath(
        resources.map((resource) => resource.resourceUri.fsPath)
      );
    }
  }
};

const goToFileFn = async (
  ...args: LoreSourceControlResourceState[] | vscode.Uri[]
) => {
  const fsPaths: string[] = [];
  const resourceStates: LoreSourceControlResourceState[] = [];
  args.forEach((arg) => {
    if (arg instanceof vscode.Uri) {
      fsPaths.push(arg.fsPath);
    } else {
      resourceStates.push(arg);
    }
  });
  if (resourceStates.length > 0) {
    const repositoryIdResourceMap = resourcesByRepositoryId(resourceStates);

    for (const repositoryId of repositoryIdResourceMap.keys()) {
      const sourceControl =
        deps.repositoryIdLoreSourceControlMap.get(repositoryId);
      const resources = repositoryIdResourceMap.get(repositoryId);
      if (sourceControl && resources) {
        fsPaths.push(
          ...resources.map((resource) => resource.resourceUri.fsPath)
        );
      }
    }
  }

  await Promise.all(
    fsPaths.map(async (fsPath) => {
      const doc = await vscode.workspace.openTextDocument(
        vscode.Uri.file(fsPath)
      );
      await vscode.window.showTextDocument(doc, { preview: false });
    })
  );
};

const loreVSCodeCommands: LoreVSCodeCommand[] = [
  {
    name: "extension.lore-vs-code.diagnostics.dump",
    fn: async () => {
      await getResourceDiagnostics().dumpSummary("command");
      deps.logger.show(true);
    },
  },
  {
    name: "extension.lore-vs-code.go-to-file",
    fn: goToFileFn,
  },
  {
    name: "extension.lore-vs-code.stage",
    fn: stageFn,
  },
  {
    name: "extension.lore-vs-code.unstage",
    fn: unstageFn,
  },
  {
    name: "extension.lore-vs-code.stage-all",
    fn: async (sourceControlPane: vscode.SourceControl) => {
      const sourceControl = await deps.pickSourceControl(sourceControlPane);
      if (sourceControl) {
        await sourceControl.stageAllChanges();
      }
    },
  },
  {
    name: "extension.lore-vs-code.unstage-all",
    fn: async (sourceControlPane: vscode.SourceControl) => {
      const sourceControl = await deps.pickSourceControl(sourceControlPane);
      if (sourceControl) {
        await sourceControl.unstageAllStaged();
      }
    },
  },
  {
    name: "extension.lore-vs-code.stage-all-group",
    fn: async (sourceControlGroup: vscode.SourceControlResourceGroup) => {
      const resourceStates =
        sourceControlGroup.resourceStates as LoreSourceControlResourceState[];
      await stageFn(...resourceStates);
    },
  },
  {
    name: "extension.lore-vs-code.unstage-all-group",
    fn: async (sourceControlGroup: vscode.SourceControlResourceGroup) => {
      const resourceStates =
        sourceControlGroup.resourceStates as LoreSourceControlResourceState[];
      await unstageFn(...resourceStates);
    },
  },
  {
    name: "extension.lore-vs-code.stage-all-folder",
    fn: stageFn,
  },
  {
    name: "extension.lore-vs-code.unstage-all-folder",
    fn: unstageFn,
  },
  {
    name: "extension.lore-vs-code.commit",
    fn: commitFn,
  },
  {
    name: "extension.lore-vs-code.push",
    fn: async (sourceControlPane: vscode.SourceControl) => {
      const sourceControl = await deps.pickSourceControl(sourceControlPane);
      if (sourceControl) {
        await sourceControl.pushCommits();
      }
    },
  },
  {
    name: "extension.lore-vs-code.pull",
    fn: async (sourceControlPane: vscode.SourceControl) => {
      const sourceControl = await deps.pickSourceControl(sourceControlPane);
      if (sourceControl) {
        await sourceControl.pullCommits();
      }
    },
  },
  {
    name: "extension.lore-vs-code.revert",
    fn: revertFn,
  },
  {
    name: "extension.lore-vs-code.revert-all-folder",
    fn: revertFn,
  },
  {
    name: "extension.lore-vs-code.revert-all-group",
    fn: async (sourceControlGroup: vscode.SourceControlResourceGroup) => {
      const resourceStates =
        sourceControlGroup.resourceStates as LoreSourceControlResourceState[];
      await revertFn(...resourceStates);
    },
  },
  {
    name: "extension.lore-vs-code.revert-all",
    fn: async (sourceControlPane: vscode.SourceControl) => {
      const sourceControl = await deps.pickSourceControl(sourceControlPane);
      if (sourceControl) {
        const paths = sourceControl.getAllChangedPaths();
        if (
          paths.length > 0 &&
          (await confirmRevert(
            vscode.l10n.t("Are you sure you want to revert all local changes?"),
            sourceControl.getRepoRootPath(),
            sourceControl.revertTargets(paths)
          ))
        ) {
          await sourceControl.revertPath(paths);
        }
      }
    },
  },
  {
    name: "extension.lore-vs-code.history",
    fn: async () => {
      const sourceControl = await deps.pickSourceControl();
      if (sourceControl) {
        await sourceControl.tryRefreshHistory();
        vscode.commands.executeCommand("workbench.scm.focus");
        revealTreeRoot(deps.loreCommitHistoryTreeView);
      }
    },
  },
  {
    name: "extension.lore-vs-code.auth",
    fn: async (loreProvider?: LoreProvider) => {
      const selectedLoreProvider =
        loreProvider ?? (await deps.pickSourceControl())?.getLoreProvider();
      if (selectedLoreProvider) {
        await selectedLoreProvider.login();
      }
    },
  },
  {
    name: "extension.lore-vs-code.revision-diff",
    fn: async (
      loreSourceControl?: LoreSourceControl,
      filePath?: string,
      revision?: LoreRevisionAsset
    ) => {
      const sourceControl =
        loreSourceControl ?? (await deps.pickSourceControl());
      if (!sourceControl) {
        deps.logger.debug("No sourceControl", loreSourceControl);
        return;
      }

      const selectedFilePath =
        filePath ?? (await pickFile(sourceControl))?.fsPath;
      if (!selectedFilePath) {
        deps.logger.debug("No selectedFilePath", filePath);
        return;
      }

      const assetHistory = await sourceControl
        .getLoreProvider()
        .assetHistory(selectedFilePath);
      const selectedRevision =
        revision ?? (await pickFileRevision(assetHistory));
      if (!selectedRevision) {
        deps.logger.debug("No selectedRevision", revision);
        return;
      }

      const selectedRevisionIdx = assetHistory.findIndex(
        (historyItem) => historyItem.revision === selectedRevision.revision
      );
      if (selectedRevisionIdx < 0) {
        deps.logger.debug(
          "No matching revision found",
          selectedRevision,
          assetHistory
        );
        return;
      }

      const prevRevisionIdx = selectedRevisionIdx + 1;
      const prevRevision =
        assetHistory.length > prevRevisionIdx
          ? assetHistory[prevRevisionIdx]
          : null;

      const diffCommand = sourceControl.selectAssetRevisionDiffCommand(
        selectedRevision,
        prevRevision
      );

      deps.logger.debug("diffCommand", diffCommand);
      if (diffCommand) {
        vscode.commands.executeCommand(
          diffCommand.command,
          ...(diffCommand.arguments ?? [])
        );
      }
    },
  },
  {
    name: "extension.lore-vs-code.file-history",
    fn: async (file?: vscode.Uri) => {
      const selected = await fileWithSourceControl(file);
      if (!selected) {
        return;
      }
      deps.loreAssetHistoryProvider.emitFilePathChanged(
        selected.file.fsPath,
        selected.sourceControl,
        vscode.TreeItemCollapsibleState.Expanded
      );
      vscode.commands.executeCommand("workbench.scm.focus");
      revealTreeRoot(deps.loreAssetHistoryTreeView);
    },
  },
  {
    name: "extension.lore-vs-code.file-audit",
    fn: async (file?: vscode.Uri) => {
      const selected = await fileWithSourceControl(file);
      if (!selected) {
        return;
      }
      await deps.loreFileAuditController.openFileAudit(
        selected.sourceControl,
        selected.file
      );
    },
  },
  {
    name: "extension.lore-vs-code.show-revision-file-changes",
    fn: async (treeItem?: LoreCommitHistoryTreeItem) => {
      const command = treeItem?.command;
      if (command) {
        await vscode.commands.executeCommand(
          command.command,
          ...(command.arguments ?? [])
        );
      }
    },
  },
  {
    name: "extension.lore-vs-code.file-audit-revision",
    fn: async (treeItem?: LoreCommitHistoryTreeItem) => {
      const asset = treeItem?.getAsset();
      if (!treeItem || !asset) {
        return;
      }
      const sourceControl = treeItem.loreSourceControl;
      // The path the file had at that revision, which a later move may have changed.
      const fileUri = vscode.Uri.file(
        path.join(sourceControl.getRepoRootPath(), asset.path)
      );
      await deps.loreFileAuditController.openFileAudit(
        sourceControl,
        fileUri,
        asset.revision
      );
    },
  },
  {
    name: "extension.lore-vs-code.create-branch",
    fn: async () => {
      const sourceControl = await deps.pickSourceControl();
      if (!sourceControl) {
        return;
      }
      const currentBranch = sourceControl.getLoreProvider().status().branch;
      const branchName = await vscode.window.showInputBox({
        prompt: vscode.l10n.t(
          "The new branch will be created under {0}",
          currentBranch
        ),
        placeHolder: vscode.l10n.t("Branch name"),
        validateInput: (value) =>
          value.trim()
            ? undefined
            : vscode.l10n.t("Branch name cannot be empty"),
      });
      if (!branchName?.trim()) {
        return;
      }
      await sourceControl.createBranch(branchName.trim());
    },
  },
  {
    name: "extension.lore-vs-code.refresh-branches",
    fn: async () => {
      const sourceControls = new Set(deps.folderLoreSourceControlMap.values());
      await vscode.window.withProgress(
        { location: { viewId: overlay.branchesViewId } },
        () =>
          Promise.all(
            [...sourceControls].map((sourceControl) =>
              sourceControl.refreshBranchList()
            )
          )
      );
    },
  },
  // Extensions can't declare `toggled` on a command, so each filter has an `.on` and an
  // `.off` menu entry, shown by its `lore.branchFilter.<key>` context key, with the checkbox in the title.
  ...(["local", "remote", "archived"] as const).flatMap(
    (key: keyof LoreBranchListFilter) =>
      ["on", "off"].map((state) => ({
        name: `extension.lore-vs-code.branch-filter.${key}.${state}`,
        fn: () => deps.loreBranchListProvider.toggleFilter(key),
      }))
  ),
  {
    name: "extension.lore-vs-code.copy-branch-name",
    fn: async (treeItem?: LoreBranchListTreeItem) => {
      if (!treeItem?.branch) {
        return;
      }
      await vscode.env.clipboard.writeText(treeItem.branch.name);
      vscode.window.setStatusBarMessage(
        vscode.l10n.t("Copied {0}", treeItem.branch.name),
        3000
      );
    },
  },
  {
    name: "extension.lore-vs-code.switch-branch",
    fn: async (treeItem?: LoreBranchListTreeItem) => {
      if (!treeItem?.branch || treeItem.isActiveBranch) {
        return;
      }
      await treeItem.loreSourceControl.switchToBranch(treeItem.branch.name);
    },
  },
  {
    name: "extension.lore-vs-code.branch-diff",
    fn: async (treeItem?: LoreBranchListTreeItem) => {
      if (!treeItem?.branch || treeItem.isActiveBranch) {
        return;
      }
      const sourceControl = treeItem.loreSourceControl;
      const loreProvider = sourceControl.getLoreProvider();
      const status = loreProvider.status();
      const { changes, sourceRevision, targetRevision } =
        await loreProvider.branchDiff(status.branch, treeItem.branch.name);

      deps.loreBranchDiffProvider.emitBranchDiffChanged(
        changes,
        sourceRevision,
        targetRevision,
        sourceControl
      );
      deps.loreBranchDiffTreeView.description = `${status.branch} ↔ ${treeItem.branch.name}`;
      deps.loreBranchDiffTreeView.message =
        changes.length === 0
          ? vscode.l10n.t("No changes between the branches.")
          : undefined;
      await vscode.commands.executeCommand(
        "setContext",
        "lore.branchDiffVisible",
        true
      );
      await vscode.commands.executeCommand(`${overlay.branchDiffViewId}.focus`);
    },
  },
  {
    name: "extension.lore-vs-code.archive-branch",
    fn: async (treeItem?: LoreBranchListTreeItem) => {
      if (!treeItem?.branch || treeItem.isActiveBranch) {
        return;
      }
      const archiveButton = vscode.l10n.t("Archive");
      const selection = await vscode.window.showInformationMessage(
        vscode.l10n.t(
          "Are you sure you want to archive branch {0}?",
          treeItem.branch.name
        ),
        { modal: true },
        archiveButton
      );
      if (selection === archiveButton) {
        await treeItem.loreSourceControl.archiveBranch(treeItem.branch.name);
      }
    },
  },
  {
    name: "extension.lore-vs-code.history-load-more",
    fn: async (
      lastRevision: LoreRevision,
      loreSourceControl?: LoreSourceControl
    ) => {
      // The load-more node names its repository. Fall back to a pick only when
      // invoked without one.
      const sourceControl =
        loreSourceControl ?? (await deps.pickSourceControl());
      if (sourceControl && lastRevision) {
        const historyProvider = sourceControl.getCommitHistoryProvider();
        historyProvider.setLoadingMore(true, sourceControl);
        await sourceControl.tryRefreshHistory({ loadMoreFrom: lastRevision });
        historyProvider.setLoadingMore(false, sourceControl);
        vscode.commands.executeCommand("workbench.scm.focus");
        revealTreeRoot(deps.loreCommitHistoryTreeView);
      }
    },
  },
];

function resourcesByRepositoryId(
  resourceStates: (vscode.SourceControlResourceState & {
    repositoryId: string;
  })[]
) {
  const repositoryIdResourceMap = new Map<
    string,
    vscode.SourceControlResourceState[]
  >();
  resourceStates.forEach((resourceState) => {
    if (!repositoryIdResourceMap.has(resourceState.repositoryId)) {
      repositoryIdResourceMap.set(resourceState.repositoryId, []);
    }
    repositoryIdResourceMap
      .get(resourceState.repositoryId)
      ?.push(resourceState);
  });
  return repositoryIdResourceMap;
}

// reveal() is typed to take an element, but null reveals the root, expanding the view if it
// is collapsed.
const revealTreeRoot = <T>(view: vscode.TreeView<T> | undefined) =>
  view?.reveal(null as unknown as T);

class AssetHistoryPick implements vscode.QuickPickItem {
  constructor(public readonly loreRevisionAsset: LoreRevisionAsset) {}

  get label(): string {
    return this.loreRevisionAsset.revision;
  }
}
