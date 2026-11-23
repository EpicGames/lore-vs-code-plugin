// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
/**
 * Minimal `vscode` API mock, sufficient to import and drive the Lore provider
 * classes in a plain Node (Vitest) process. Wired in via the `vscode` alias in
 * vitest.config.ts. Extend as tests exercise more of the extension surface.
 */

export class ThemeColor {
  constructor(public readonly id: string) {}
}
export class ThemeIcon {
  static readonly File = new ThemeIcon("file");
  static readonly Folder = new ThemeIcon("folder");
  constructor(public readonly id: string) {}
}
export class TreeItem {
  constructor(
    public label: unknown,
    public collapsibleState?: number
  ) {}
}
export class FileDecoration {
  constructor(
    public badge?: string,
    public tooltip?: string,
    public color?: ThemeColor
  ) {}
}
export class EventEmitter<T> {
  private listeners: Array<(e: T) => void> = [];
  get event() {
    return (fn: (e: T) => void) => {
      this.listeners.push(fn);
      return { dispose: () => {} };
    };
  }
  fire(e: T) {
    this.listeners.forEach((fn) => fn(e));
  }
  dispose() {
    this.listeners = [];
  }
}
export class RelativePattern {
  constructor(
    public base: unknown,
    public pattern: string
  ) {}
}
export class Disposable {
  dispose() {}
}

const noopDisposable = { dispose() {} };

export const Uri = {
  file: (p: string) => ({
    scheme: "file",
    fsPath: p,
    path: p.replace(/\\/g, "/"),
    toString() {
      return "file://" + this.path;
    },
  }),
  from: (o: any) => ({
    ...o,
    toString() {
      return `${o.scheme}://${o.authority ?? ""}${o.path ?? ""}`;
    },
  }),
};

export const TreeItemCollapsibleState = {
  None: 0,
  Collapsed: 1,
  Expanded: 2,
} as const;
export const ProgressLocation = {
  SourceControl: 1,
  Window: 10,
  Notification: 15,
} as const;
export const FileSystemError = {
  FileNotFound: () => new Error("FileNotFound"),
  FileExists: () => new Error("FileExists"),
  FileIsADirectory: () => new Error("EISDIR"),
  NoPermissions: () => new Error("EPERM"),
};

export const l10n = {
  t: (s: string, ...args: unknown[]) =>
    s.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)] ?? "")),
};

export const env = {
  language: "en",
  clipboard: { writeText: async (_text: string) => {} },
};

export function createNullLogger() {
  const noop = () => {};
  return {
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    trace: noop,
    append: noop,
    appendLine: noop,
    dispose: noop,
  };
}

export const window = {
  state: { focused: true },
  showErrorMessage: async () => undefined,
  setStatusBarMessage: (_text: string, _timeout?: number) => ({
    dispose: () => {},
  }),
  showInformationMessage: async () => undefined,
  createOutputChannel: () => createNullLogger(),
  withProgress: (
    _opts: unknown,
    task: (p: { report: () => void }) => unknown
  ) => task({ report() {} }),
  onDidChangeWindowState: () => noopDisposable,
  activeTextEditor: undefined,
};

export const commands = {
  executeCommand: async () => undefined,
  registerCommand: () => noopDisposable,
};

export const extensions = {
  // Returns undefined by default (no other extension installed); tests spy on this.
  getExtension: (_id: string): unknown => undefined,
};

export const workspace = {
  getConfiguration: () => ({ get: (_k: string, d: unknown) => d }),
  createFileSystemWatcher: () => ({
    onDidChange: () => noopDisposable,
    onDidCreate: () => noopDisposable,
    onDidDelete: () => noopDisposable,
    dispose() {},
  }),
  onDidChangeConfiguration: () => noopDisposable,
  // The real implementation strips the workspace folder prefix; tests that care about
  // the folder set workspaceRoot, the rest get the path back unchanged.
  workspaceRoot: "",
  asRelativePath: (p: string) =>
    workspace.workspaceRoot && p.startsWith(workspace.workspaceRoot)
      ? p.slice(workspace.workspaceRoot.length).replace(/^[/\\]/, "")
      : p,
};

export const scm = {
  createSourceControl: () => {
    // Groups are kept by id so tests can inspect what landed in which one.
    const groups: Record<string, unknown> = {};
    return {
      inputBox: {} as Record<string, unknown>,
      count: 0,
      statusBarCommands: [] as unknown[],
      quickDiffProvider: undefined as unknown,
      groups,
      createResourceGroup: (id: string, label: string) => {
        const group = {
          id,
          label,
          hideWhenEmpty: false,
          resourceStates: [] as unknown[],
        };
        groups[id] = group;
        return group;
      },
      dispose() {},
    };
  },
};
