// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import {
  toBranchCategory,
  LoreBranch,
  LoreBranchDiff,
  LoreBranchCategory,
  LoreChange,
  LoreChangeType,
  LoreFileAuditOutcome,
  LoreFileAuditRange,
  LoreRepositoryState,
  LoreRevision,
  LoreRevisionAsset,
  LoreRevisionDetails,
} from "./loreProvider";
import { allZeros, LoreEventsByType } from "../util/loreAsyncIterator";
import {
  LoreBranchLocation,
  LoreFileAction,
  LoreFileAuditOutcome as LoreLibFileAuditOutcome,
  LoreEventTag,
  LoreMetadataType,
} from "@lore-vcs/sdk/types/enums";
import {
  LoreBranchInfoEventData,
  LoreBranchListEntryEventData,
  LoreEvent,
  LoreFileAuditEventData,
} from "@lore-vcs/sdk/types/events";
import { LoreBranchDiffNodeData, LoreMetadata } from "@lore-vcs/sdk/types";

const actionToChangeTypeMap: Record<LoreFileAction, LoreChangeType> = {
  [LoreFileAction.KEEP]: LoreChangeType.MODIFY,
  [LoreFileAction.ADD]: LoreChangeType.ADD,
  [LoreFileAction.DELETE]: LoreChangeType.DELETE,
  [LoreFileAction.MOVE]: LoreChangeType.MOVE,
  [LoreFileAction.COPY]: LoreChangeType.COPY,
};

/**
 * Change types whose path is new to the repository: it holds no committed content, so
 * history and diffs for it have nothing on the "before" side. A move or a copy is a
 * tracked change, unlike a plain add, but its destination path is just as new.
 */
export const isNewPathChangeType = (type: LoreChangeType) =>
  type === LoreChangeType.ADD ||
  type === LoreChangeType.MOVE ||
  type === LoreChangeType.COPY;

/**
 * Build a change, attaching the origin path only when the library reported one — the
 * field is an empty string for everything that is not a move or a copy, and the property
 * is left off entirely rather than set to `""` so that consumers can test it for truth.
 */
const toLoreChange = (
  type: LoreChangeType,
  changePath: string,
  fromPath?: string
): LoreChange =>
  fromPath ? { type, path: changePath, fromPath } : { type, path: changePath };

export const parseLoreStatus = (
  statusEvents: LoreEventsByType
): LoreRepositoryState => {
  const revisionEvent =
    statusEvents[LoreEventTag.REPOSITORY_STATUS_REVISION]?.[0];
  const fileEvents = statusEvents[LoreEventTag.REPOSITORY_STATUS_FILE] || [];
  const stagedChanges: LoreChange[] = [];
  const unstagedChanges: LoreChange[] = [];
  const untrackedChanges: LoreChange[] = [];

  for (const fileEvent of fileEvents) {
    const changeType: LoreChangeType =
      fileEvent.data.flagConflict && fileEvent.data.flagConflictUnresolved
        ? LoreChangeType.CONFLICT
        : actionToChangeTypeMap[fileEvent.data.action];
    const change = toLoreChange(
      changeType,
      fileEvent.data.path,
      fileEvent.data.fromPath
    );
    if (fileEvent.data.flagStaged) {
      stagedChanges.push(change);
    } else if (changeType === LoreChangeType.ADD) {
      // A move or a copy is a tracked change even before it is staged, so it belongs in
      // the working tree group rather than with the untracked files.
      untrackedChanges.push(change);
    } else {
      unstagedChanges.push(change);
    }
  }
  if (!revisionEvent) throw Error("Revision event not received");

  const revisionMergedParentBranch = allZeros(
    revisionEvent.data.revisionMergedParentBranch
  )
    ? undefined
    : revisionEvent.data.revisionMergedParentBranch;

  return {
    repositoryId: revisionEvent.data.repository,
    branch: revisionEvent.data.branchName,
    branchCategory: LoreBranchCategory.DEFAULT,
    localRevision: {
      hash: revisionEvent.data.revision,
      revisionNumber: revisionEvent.data.revisionNumber,
    },
    remoteRevision: {
      hash: revisionEvent.data.revisionRemote,
      revisionNumber: revisionEvent.data.revisionRemoteNumber,
    },
    stagedRevision: { hash: revisionEvent.data.revisionStaged },
    stagedChanges,
    unstagedChanges,
    untrackedChanges,
    revisionMergedParentBranch,
  };
};

/**
 * Flatten a branch diff's change and conflict events, keeping which kind each
 * entry came from — a conflict is described by its source-side change, plus the
 * target side's action, which decides whether the target tip still has content.
 */
const branchDiffNodes = (
  events: LoreEventsByType
): {
  node: LoreBranchDiffNodeData;
  conflict: boolean;
  targetAction?: LoreFileAction;
}[] => {
  const changeEvents = events[LoreEventTag.BRANCH_DIFF_CHANGE] || [];
  const conflictEvents = events[LoreEventTag.BRANCH_DIFF_CONFLICT] || [];
  return [
    ...changeEvents.map((event) => ({
      node: event.data.change,
      conflict: false,
    })),
    ...conflictEvents.map((event) => ({
      node: event.data.sourceChange,
      conflict: true,
      targetAction: event.data.targetChange.action,
    })),
  ];
};

/**
 * A conflict's effective change type relative to the target tip, from both
 * sides' actions — i.e. which tips still hold content for the path:
 * - source deleted it -> only the target tip has content -> DELETE
 * - target deleted it -> only the source tip has content -> ADD
 * - otherwise (modify/modify, add/add, ...) both tips have content -> MODIFY
 * This matches the semantics the plain (non-conflict) entries already carry, so
 * the same type -> diff-shape mapping holds for every row.
 */
const conflictChangeType = (
  sourceAction: LoreFileAction,
  targetAction: LoreFileAction
): LoreChangeType => {
  if (sourceAction === LoreFileAction.DELETE) {
    return LoreChangeType.DELETE;
  }
  if (targetAction === LoreFileAction.DELETE) {
    return LoreChangeType.ADD;
  }
  return LoreChangeType.MODIFY;
};

/**
 * Changes for the Branch Diff view. A conflict is marked with the flag rather
 * than a CONFLICT change type: the flag renders it as a conflict, while the type
 * carries the change relative to the target tip so the diff command opens the
 * right shape of diff (see {@link LoreChange.conflict}).
 * Exported for tests.
 */
export const parseBranchDiffChanges = (
  events: LoreEventsByType
): LoreChange[] =>
  branchDiffNodes(events).map(({ node, conflict, targetAction }) => {
    const change = toLoreChange(
      conflict
        ? conflictChangeType(node.action, targetAction!)
        : actionToChangeTypeMap[node.action],
      node.path,
      node.fromPath
    );
    return conflict ? { ...change, conflict } : change;
  });

/**
 * A branch diff for the Branch Diff view: the file changes plus the revisions
 * the library actually compared.
 */
export const parseBranchDiff = (events: LoreEventsByType): LoreBranchDiff => {
  const begin = events[LoreEventTag.BRANCH_DIFF_BEGIN]?.[0];
  if (!begin) {
    throw new Error("branchDiff emitted no begin event");
  }
  // Lore reports directories as first-class nodes, but they carry no diffable
  // content, so only files are returned here. The trailing "/" is the only
  // directory marker, the change event data carries no flag for it.
  const changes = parseBranchDiffChanges(events).filter(
    (change) => !change.path.endsWith("/")
  );
  return {
    changes,
    sourceRevision: begin.data.sourceRevision,
    targetRevision: begin.data.targetRevision,
  };
};

export const parsePersonalBranchDiff = (events: LoreEventsByType) => {
  const added: LoreChange[] = [];
  const modified: LoreChange[] = [];
  const deleted: LoreChange[] = [];

  // A conflict buckets by its source-side action here, like any other change —
  // the personal-branch status merge has no separate conflict group.
  for (const { node } of branchDiffNodes(events)) {
    const changeType: LoreChangeType = actionToChangeTypeMap[node.action];
    // Moves and copies bucket with the adds — their destination path is absent from the
    // branch point either way — but keep the change type so the UI still shows V or C,
    // and the origin so that reverting a move can put the original path back.
    if (isNewPathChangeType(changeType)) {
      added.push(toLoreChange(changeType, node.path, node.fromPath));
    } else if (changeType === LoreChangeType.MODIFY) {
      modified.push(toLoreChange(changeType, node.path));
    } else if (changeType === LoreChangeType.DELETE) {
      deleted.push(toLoreChange(changeType, node.path));
    }
  }

  return {
    added,
    modified,
    deleted,
  };
};

/**
 * Keyed in a Map rather than a plain object: a path is arbitrary text, and on an object
 * `constructor` would find the inherited function and `__proto__` would set the
 * prototype instead of adding a key.
 */
const changeArrayToPathChangeMap = (changes: LoreChange[]) =>
  new Map(changes.map((change) => [change.path, change]));

export const mergePersonalBranchDiffWithLoreStatus = (
  loreStatus: LoreRepositoryState,
  diffAdded: LoreChange[],
  diffModified: LoreChange[],
  diffDeleted: LoreChange[],
  personalBranchDescription: LoreBranchInfoEventData
): LoreRepositoryState => {
  const added: LoreChange[] = [];
  const modified: LoreChange[] = [];
  const deleted: LoreChange[] = [];

  // A local move or copy sits in the unstaged changes, but relative to the branch point
  // its destination path is new, so it belongs with the adds here.
  const localAdded: LoreChange[] = [
    ...loreStatus.untrackedChanges,
    ...loreStatus.unstagedChanges.filter(
      (change) =>
        change.type === LoreChangeType.MOVE ||
        change.type === LoreChangeType.COPY
    ),
  ];
  const localModified: LoreChange[] = loreStatus.unstagedChanges.filter(
    (change) => change.type === LoreChangeType.MODIFY
  );
  const localDeleted: LoreChange[] = loreStatus.unstagedChanges.filter(
    (change) => change.type === LoreChangeType.DELETE
  );

  const diffAddedMap = changeArrayToPathChangeMap(diffAdded);
  const diffModifiedMap = changeArrayToPathChangeMap(diffModified);
  const diffDeletedMap = changeArrayToPathChangeMap(diffDeleted);
  const localAddedMap = changeArrayToPathChangeMap(localAdded);
  const localModifiedMap = changeArrayToPathChangeMap(localModified);
  const localDeletedMap = changeArrayToPathChangeMap(localDeleted);

  const uniquePaths = [
    ...new Set([
      ...diffAddedMap.keys(),
      ...diffModifiedMap.keys(),
      ...diffDeletedMap.keys(),
      ...localAddedMap.keys(),
      ...localModifiedMap.keys(),
      ...localDeletedMap.keys(),
    ]),
  ];

  // Cases:
  // 1) added in branch diff, deleted locally -> skip
  // 2) added in branch diff, modified locally -> add
  // 3) added in branch diff, added locally -> not possible
  // 4) added in branch diff, nothing locally -> add
  // 5) deleted in branch diff, added locally -> modify
  // 6) deleted in branch diff, deleted locally -> not possible
  // 7) deleted in branch diff, modified locally -> not possible
  // 8) deleted in branch diff, nothing locally -> delete
  // 9) modified in branch diff, deleted locally -> delete
  // 10) modified in branch diff, added locally -> not possible
  // 11) modified in branch diff, modified locally -> modify
  // 12) modified in branch diff, nothing locally -> modify
  // 13) not in branch diff, added locally -> add
  // 14) not in branch diff, modified locally -> modify
  // 15) not in branch diff, deleted locally -> delete
  for (const path of uniquePaths) {
    const changedInDiff =
      diffAddedMap.has(path) ||
      diffModifiedMap.has(path) ||
      diffDeletedMap.has(path);
    const changedLocally =
      localAddedMap.has(path) ||
      localModifiedMap.has(path) ||
      localDeletedMap.has(path);

    if (diffAddedMap.has(path)) {
      if (localModifiedMap.has(path) || !changedLocally) {
        // 2, 4
        added.push(diffAddedMap.get(path)!);
      }
    } else if (diffDeletedMap.has(path)) {
      if (localAddedMap.has(path)) {
        // 5 — reclassified against the branch point, where the path does exist, so any
        // origin from the local move no longer describes this change and is dropped.
        modified.push(toLoreChange(LoreChangeType.MODIFY, path));
      } else if (!changedLocally) {
        // 8
        deleted.push(diffDeletedMap.get(path)!);
      }
    } else if (diffModifiedMap.has(path)) {
      if (localDeletedMap.has(path)) {
        // 9
        deleted.push(localDeletedMap.get(path)!);
      } else if (localModifiedMap.has(path) || !changedLocally) {
        // 11, 12
        modified.push(diffModifiedMap.get(path)!);
      }
    } else if (!changedInDiff) {
      if (localAddedMap.has(path)) {
        // 13
        added.push(localAddedMap.get(path)!);
      } else if (localModifiedMap.has(path)) {
        // 14
        modified.push(localModifiedMap.get(path)!);
      } else if (localDeletedMap.has(path)) {
        // 15
        deleted.push(localDeletedMap.get(path)!);
      }
    }
  }

  return {
    ...loreStatus,
    localRevision: {
      hash:
        loreStatus.revisionMergedParentBranch ??
        personalBranchDescription.branchPoint,
    },
    syncedRevision: loreStatus.localRevision,
    syncedUntrackedChanges: loreStatus.untrackedChanges,
    syncedUnstagedChanges: loreStatus.unstagedChanges,
    untrackedChanges: added,
    unstagedChanges: [...modified, ...deleted],
  };
};

/**
 * Converts a numeric or string metadata value to a JS number. Numeric
 * metadata is a uint64 in the native layer. The FFI returns it as a
 * `bigint` only when it exceeds `Number.MAX_SAFE_INTEGER`. We can
 * expect the numbers to be below this e.g. for timestamps, so the
 * conversion is lossless. Returns NaN for other metadata types.
 */
const metadataToNumber = (value: LoreMetadata): number => {
  switch (value.tag) {
    case LoreMetadataType.NUMERIC:
      return Number(value.data);
    case LoreMetadataType.STRING:
      return Number(value.data);
    default:
      return NaN;
  }
};

export const parseLoreHistory = (events: LoreEvent[]): LoreRevision[] => {
  const revisions: LoreRevision[] = [];
  let latestRevision: LoreRevision | null = null;

  for (const event of events) {
    if (event.tag === LoreEventTag.REVISION_HISTORY_ENTRY) {
      const revision: LoreRevision = {
        hash: event.data.revision,
        revisionNumber: event.data.revisionNumber,
      };
      revisions.push(revision);
      latestRevision = revision;
    } else if (event.tag === LoreEventTag.METADATA && latestRevision) {
      if (
        event.data.key === "message" &&
        event.data.value.tag === LoreMetadataType.STRING
      ) {
        latestRevision.message = event.data.value.data;
      } else if (event.data.key === "timestamp") {
        latestRevision.date = new Date(metadataToNumber(event.data.value));
      }
    }
  }

  return revisions;
};

const fileAuditOutcomeMap: Record<
  LoreLibFileAuditOutcome,
  LoreFileAuditOutcome
> = {
  [LoreLibFileAuditOutcome.ATTRIBUTED]: LoreFileAuditOutcome.ATTRIBUTED,
  [LoreLibFileAuditOutcome.UNCOMMITTED]: LoreFileAuditOutcome.UNCOMMITTED,
  [LoreLibFileAuditOutcome.BUDGET_EXHAUSTED]:
    LoreFileAuditOutcome.BUDGET_EXHAUSTED,
  [LoreLibFileAuditOutcome.OBLITERATED]: LoreFileAuditOutcome.OBLITERATED,
  [LoreLibFileAuditOutcome.BINARY_IN_HISTORY]:
    LoreFileAuditOutcome.BINARY_IN_HISTORY,
  [LoreLibFileAuditOutcome.LINK_UNAVAILABLE]:
    LoreFileAuditOutcome.LINK_UNAVAILABLE,
  [LoreLibFileAuditOutcome.CONTENT_UNAVAILABLE]:
    LoreFileAuditOutcome.CONTENT_UNAVAILABLE,
  [LoreLibFileAuditOutcome.UNRESOLVED]: LoreFileAuditOutcome.UNRESOLVED,
};

export const parseFileAuditRange = (
  data: LoreFileAuditEventData
): LoreFileAuditRange => {
  // An outcome added by a newer library has no meaning to us yet.
  const outcome =
    fileAuditOutcomeMap[data.outcome] ?? LoreFileAuditOutcome.UNRESOLVED;
  return {
    lineFirst: data.lineFirst,
    lineLast: data.lineLast,
    repository: data.repository,
    outcome,
    revision:
      outcome === LoreFileAuditOutcome.ATTRIBUTED ? data.revision : undefined,
  };
};

const metadataString = (value: LoreMetadata): string | undefined =>
  value.tag === LoreMetadataType.STRING && value.data ? value.data : undefined;

export const parseRevisionDetails = (
  events: LoreEvent[]
): LoreRevisionDetails | undefined => {
  let details: LoreRevisionDetails | undefined;
  let mergedBy: string | undefined;
  let createdBy: string | undefined;
  for (const event of events) {
    if (event.tag === LoreEventTag.REVISION_INFO) {
      details = {
        hash: event.data.revision,
        revisionNumber: event.data.revisionNumber,
      };
    } else if (event.tag === LoreEventTag.METADATA && details) {
      switch (event.data.key) {
        case "message":
          details.message = metadataString(event.data.value);
          break;
        case "timestamp":
          details.date = new Date(metadataToNumber(event.data.value));
          break;
        case "authored-by":
          details.authorId = metadataString(event.data.value);
          break;
        case "merged-by":
          mergedBy = metadataString(event.data.value);
          break;
        case "created-by":
          createdBy = metadataString(event.data.value);
          break;
      }
    }
  }
  // A revision merged through a change request is created by the merge service
  // account, so `created-by` names a person only for a direct commit. `merged-by`
  // is whoever pressed merge, the nearest person when `authored-by` is missing.
  if (details && !details.authorId) {
    details.authorId = mergedBy ?? createdBy;
  }
  return details;
};

/**
 * Some entries report a creation time of 0 or otherwise near the epoch — a
 * placeholder for an unknown value, not a real date, which would render as
 * "57 years ago". Anything before this cutoff is treated as unknown instead.
 */
export const MIN_VALID_BRANCH_CREATED_MS = Date.UTC(2000, 0, 1);

const toLoreBranch = (data: LoreBranchListEntryEventData): LoreBranch => ({
  id: data.id,
  name: data.name,
  category: toBranchCategory(data.category),
  latest: data.latest,
  // The branch-point stack is the ancestry chain, immediate parent on top; a
  // root branch has an empty stack.
  ancestorIds: data.stack.map((branchPoint) => branchPoint.branch),
  creator: data.creator,
  created:
    data.created >= MIN_VALID_BRANCH_CREATED_MS
      ? new Date(data.created)
      : undefined,
  archived: data.archived,
  local: data.location === LoreBranchLocation.LOCAL,
  remote: data.location === LoreBranchLocation.REMOTE,
});

/**
 * The list streams local and remote entries, so the same branch can appear twice.
 * Dedupe by id, preferring the local entry — it reflects the local working state —
 * while recording every location the branch was listed at, and sort by branch name
 * for display and storage.
 *
 * Exported for tests: an offline repository only ever produces local entries, so the
 * local/remote dedupe cannot be exercised through branchList() itself.
 */
export const parseBranchList = (events: LoreEvent[]): LoreBranch[] => {
  const branchesById = new Map<
    string,
    { branch: LoreBranch; location: LoreBranchLocation }
  >();
  for (const event of events) {
    if (event.tag !== LoreEventTag.BRANCH_LIST_ENTRY) {
      continue;
    }
    const existing = branchesById.get(event.data.id);
    const keepExisting = existing?.location === LoreBranchLocation.LOCAL;
    const branch = keepExisting ? existing.branch : toLoreBranch(event.data);
    if (existing) {
      branch.local ||= existing.branch.local;
      branch.remote ||= existing.branch.remote;
      branch.local ||= event.data.location === LoreBranchLocation.LOCAL;
      branch.remote ||= event.data.location === LoreBranchLocation.REMOTE;
    }
    branchesById.set(event.data.id, {
      branch,
      location: keepExisting ? existing.location : event.data.location,
    });
  }
  return [...branchesById.values()]
    .map((entry) => entry.branch)
    .sort((a, b) => a.name.localeCompare(b.name));
};

export const combineHistory = (
  oldHistory: LoreRevision[] | undefined,
  newHistory: LoreRevision[]
) => {
  const history = oldHistory ? [...oldHistory] : [];
  // A Set rather than an object: the hashes come from the server, and on an object
  // `constructor` or `__proto__` would look already known.
  const knownHashes = new Set(history.map((entry) => entry.hash));
  for (const entry of newHistory) {
    if (!knownHashes.has(entry.hash)) {
      history.push(entry);
    }
  }
  return history.sort(
    (a, b) => (b.revisionNumber ?? 0) - (a.revisionNumber ?? 0)
  );
};

/**
 * Merge a refetch from the branch head into the cached history. The refetch is the
 * chain back from the head, so cached revisions older than it are still on the branch
 * only when the oldest refetched revision has the same hash in the cache: a matching
 * hash means matching ancestry below it. A branch reset rewrites revisions in place
 * (new hashes, the same revision numbers), so when the hashes differ the cache is
 * dropped instead of keeping the replaced revisions next to their replacements.
 */
export const refreshHistory = (
  oldHistory: LoreRevision[] | undefined,
  newHistory: LoreRevision[]
) => {
  const history = [...newHistory].sort(
    (a, b) => (b.revisionNumber ?? 0) - (a.revisionNumber ?? 0)
  );
  const oldest = history[history.length - 1];
  const oldestNumber = oldest?.revisionNumber;
  if (!oldHistory || oldestNumber === undefined) {
    return history;
  }
  const cached = oldHistory.find(
    (entry) => entry.revisionNumber === oldestNumber
  );
  if (cached?.hash !== oldest.hash) {
    return history;
  }
  return history.concat(
    oldHistory.filter((entry) => (entry.revisionNumber ?? 0) < oldestNumber)
  );
};

export const parseLoreFileHistory = (
  events: LoreEvent[]
): LoreRevisionAsset[] => {
  const revisions: LoreRevisionAsset[] = [];
  let latestRevision: LoreRevisionAsset | null = null;

  for (const event of events) {
    if (event.tag === LoreEventTag.FILE_HISTORY) {
      const revisionHash = event.data.revision;
      const revision: LoreRevisionAsset = {
        id: `${event.data.path}:${revisionHash}`,
        path: event.data.path,
        date: undefined,
        size: event.data.size,
        name: "",
        class: "",
        type: actionToChangeTypeMap[event.data.action],
        revision: revisionHash,
        hash: "",
        fromPath: event.data.fromPath,
      };
      revisions.push(revision);
      latestRevision = revision;
    } else if (event.tag === LoreEventTag.METADATA && latestRevision) {
      if (
        event.data.key === "message" &&
        event.data.value.tag === LoreMetadataType.STRING
      ) {
        latestRevision.revisionMessage = event.data.value.data;
      } else if (event.data.key === "timestamp") {
        latestRevision.date = new Date(metadataToNumber(event.data.value));
      } else if (
        event.data.key === "asset-name" &&
        event.data.value.tag === LoreMetadataType.STRING
      ) {
        latestRevision.name = event.data.value.data;
      } else if (
        event.data.key === "asset-class" &&
        event.data.value.tag === LoreMetadataType.STRING
      ) {
        latestRevision.class = event.data.value.data;
      }
    }
  }

  return revisions;
};

export const parseRevisionDiff = (
  events: LoreEvent[],
  revision: LoreRevision
): LoreRevisionAsset[] => {
  const assets: LoreRevisionAsset[] = [];
  let latestAsset: LoreRevisionAsset | null = null;

  for (const event of events) {
    if (event.tag === LoreEventTag.REVISION_INFO_DELTA) {
      if (event.data.flagFile) {
        const asset: LoreRevisionAsset = {
          id: `${event.data.path}:${revision.hash}`,
          path: event.data.path,
          date: revision.date,
          size: event.data.size,
          name: "",
          class: "",
          type: actionToChangeTypeMap[event.data.action],
          revision: revision.hash,
          hash: "",
          fromPath: event.data.fromPath,
        };
        assets.push(asset);
        latestAsset = asset;
      } else {
        latestAsset = null;
      }
    } else if (event.tag === LoreEventTag.METADATA && latestAsset) {
      if (
        event.data.key === "asset-name" &&
        event.data.value.tag === LoreMetadataType.STRING
      ) {
        latestAsset.name = event.data.value.data;
      } else if (
        event.data.key === "asset-class" &&
        event.data.value.tag === LoreMetadataType.STRING
      ) {
        latestAsset.class = event.data.value.data;
      }
    }
  }
  return assets;
};
