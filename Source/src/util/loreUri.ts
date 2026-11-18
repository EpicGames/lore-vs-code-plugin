// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { Uri } from "vscode";
import { removePrefix } from "./util";
import { LoreChangeType } from "../loreProvider/loreProvider";

export const URI_SCHEME = "lore";
export const URI_SCHEME_TECHNICAL = "__lore_internal__";
export const URI_SCHEME_TECHNICAL_EMPTY = "empty";

const createParamsString = (params?: LoreUriParam[]) => {
  if (!params) {
    return undefined;
  }
  const urlParams = new URLSearchParams();
  params.forEach(({ key, value }) => {
    urlParams.append(key, value);
  });
  return urlParams.toString();
};

export const loreUri = (
  repositoryId: string,
  filePath: string,
  revision?: string,
  params?: LoreUriParam[]
) =>
  Uri.from({
    scheme: URI_SCHEME,
    authority: repositoryId,
    path: `/${removePrefix(filePath, "/")}`,
    fragment: revision,
    query: createParamsString(params),
  });

export const loreEmptyResourceUri = (params?: LoreUriParam[]) =>
  Uri.from({
    scheme: URI_SCHEME,
    authority: URI_SCHEME_TECHNICAL,
    path: `/${URI_SCHEME_TECHNICAL_EMPTY}`,
    query: createParamsString(params),
  });

export enum LoreUriType {
  EMPTY,
  FILE,
  REVISION,
}

export interface LoreUriTypeParam {
  key: "type";
  value: LoreChangeType;
}

export interface LoreUriActiveRevisionParam {
  key: "activeRevision";
  value: "latest" | "rewound";
}

export interface LoreUriActiveBranchParam {
  key: "activeBranch";
  value: "true";
}

export type LoreUriParam = {
  key: string;
  value: string;
};

export interface LoreUriParsed {
  repositoryId: string;
  path: string;
  revision: string;
  type: LoreUriType;
  params: LoreUriParam[];
}

export const parseLoreUri = (uri: Uri): LoreUriParsed | null => {
  if (uri.scheme !== URI_SCHEME) {
    return null;
  }

  const repositoryId = uri.authority;
  const path = removePrefix(uri.path, "/");
  const revision = uri.fragment;
  if (!repositoryId) {
    return null;
  }

  const params: LoreUriParam[] = [];
  if (uri.query) {
    const queryParams = new URLSearchParams(uri.query);
    queryParams.forEach((value, key) => {
      params.push({ key, value });
    });
  }

  if (repositoryId === URI_SCHEME_TECHNICAL) {
    if (path === URI_SCHEME_TECHNICAL_EMPTY) {
      return {
        repositoryId,
        path,
        revision,
        params,
        type: LoreUriType.EMPTY,
      };
    }
    return null;
  }

  if (!path) {
    return {
      repositoryId,
      path: "",
      revision,
      params,
      type: LoreUriType.REVISION,
    };
  }

  return {
    repositoryId,
    path,
    revision,
    params,
    type: LoreUriType.FILE,
  };
};

export const isLoreUriTypeParam = (
  param: LoreUriParam
): param is LoreUriTypeParam => param.key === "type";

export const isLoreUriActiveRevisionParam = (
  param: LoreUriParam
): param is LoreUriActiveRevisionParam => param.key === "activeRevision";

export const isLoreUriActiveBranchParam = (
  param: LoreUriParam
): param is LoreUriActiveBranchParam => param.key === "activeBranch";

export interface LoreUriAuditParam {
  key: "audit";
  value: "1";
}

export const loreUriAuditParam: LoreUriAuditParam = {
  key: "audit",
  value: "1",
};

export const isLoreUriAuditParam = (
  param: LoreUriParam
): param is LoreUriAuditParam => param.key === "audit";

/**
 * Marks a File Audit document of the file as saved on disk, not at a revision. The
 * value is a hash of the content when it was opened, so a file changed since opens as
 * a new document instead of the old one, which VS Code keeps while it is open.
 */
export interface LoreUriDiskParam {
  key: "disk";
  value: string;
}

export const loreUriDiskParam = (contentHash: string): LoreUriDiskParam => ({
  key: "disk",
  value: contentHash,
});

export const isLoreUriDiskParam = (
  param: LoreUriParam
): param is LoreUriDiskParam => param.key === "disk";
