# Changelog

All notable changes to Lore for Visual Studio Code are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

## [0.16.0] - 2026-12-16

### Changed

- Updated the bundled Lore library (`@lore-vcs/sdk`) to 0.16.0.

## [0.15.0] - 2026-12-03

### Changed

- Updated the bundled Lore library (`@lore-vcs/sdk`) to 0.15.0.

### Fixed

- File History no longer shows an "invalid path" error for files in the `.lore` or `.urc`
  directory, such as `.lore/config.toml`.

## [0.14.4] - 2026-11-27

### Fixed

- The Marketplace page shows the extension's description and command names instead of
  placeholders such as `%lore-vs-code.description%`.

## [0.14.3] - 2026-11-27

### Changed

- The extension is now listed as "Lore Version Control System" in VS Code and on the
  Marketplace.

## [0.14.2] - 2026-11-27

### Added

- Branches view: a copy button on each branch copies its name to the clipboard.

## [0.14.1] - 2026-11-19

### Added

- Source control view for Lore workspaces:
  - Pending changes, grouped into staged, changed and untracked files, with a diff for each file.
  - Stage and unstage files, folders or whole groups, and commit the staged changes as a revision.
  - Revert local changes.
  - Push committed revisions to the remote and sync to the latest revision.
  - Moved and copied files shown as their own change types, with diffs against the file they came from.
- Status bar: shows the active branch, with the revision in the tooltip. Clicking it opens the
  Source Control view.
- Revision History and File History views: browse earlier revisions of the repository or of a
  single file, and compare a file with an earlier revision.
- File Audit: open a file with the author, date and message of the revision that last changed
  each block of lines. From the Lore menu in the file explorer, the file is shown as saved, and
  lines changed locally show as not committed. From the Revision History or File History view, it
  is shown as committed at that revision. File Audit and current-line blame share their results.
- Current-line blame (`lore-vs-code.blame.currentLine`): the author, date and message of the
  revision that last changed the cursor's line, shown at the end of the line, with the full
  details in a hover. Lines changed locally show as not committed. A file with unsaved changes
  shows nothing until it is saved. Turn it off if auditing is slow in a large repository.
- Branches view: create, switch to and archive branches, and compare the active branch with
  another branch in the Branch Diff view.
- Branches view filter: in the view's title bar, choose to list local, remote or archived
  branches, in any combination. Only local branches are listed by default, the active branch is
  always listed, and archived branches get an archive icon. The choice is kept per workspace.
- Branches view: a refresh button in the title bar lists branches created or archived outside
  VS Code, for example from the command line.
- Editor: added, modified and deleted lines are marked in the gutter, with an inline quick diff.
- File explorer: decorations for added, modified, moved, copied and conflicting files, and ignored
  files shown grayed out.
- Workspaces with several Lore repositories: each view lists every repository under its own node.
- Sign in to Lore from the editor.
- Settings for tuning performance on large repositories, and opt-in resource diagnostics.
- Translations into 12 languages. They are partial, and untranslated text is shown in English.

### Notes

- The extension ships the native Lore SDK, so each package is built for one platform: Windows
  (x64), Linux (x64 and ARM64) and macOS (Apple Silicon). See the README for details.
- The extension runs only in trusted workspaces on the local file system.
