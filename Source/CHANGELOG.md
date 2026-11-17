# Changelog

All notable changes to Lore for Visual Studio Code are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

### Added

- Source control view for Lore workspaces:
  - Pending changes, grouped into staged, changed and untracked files, with a diff for each file.
  - Stage and unstage files, folders or whole groups, and commit the staged changes as a revision.
  - Revert local changes.
  - Push committed revisions to the remote and sync to the latest revision.
  - Moved and copied files shown as their own change types, with diffs against the file they came from.
- Revision History and File History views: browse earlier revisions of the repository or of a
  single file, and compare a file with an earlier revision.
- File Audit: from the Lore menu in the file explorer, or for a file in the Revision History or
  File History view, open a file as it was committed at that revision, with the author, date and message of
  the revision that last changed each block of lines.
- Branches view: create, switch to and archive branches, and compare the active branch with
  another branch in the Branch Diff view.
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
