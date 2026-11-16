# Lore for Visual Studio Code

Use [Lore](https://lore.org/) version control from VS Code. The extension adds Lore to the
Source Control view: see your pending changes, stage and commit them, push and sync revisions,
browse history and work with branches, without leaving the editor.

## Getting started

1. Install the extension from the Extensions view. It requires VS Code 1.101 or later. The Lore
   library it uses is included.
2. Open a folder that is part of a Lore repository. The extension activates when it finds the
   repository's `.lore` directory in the folder or a parent folder. If you don't have a
   repository yet, clone one with the [Lore](https://lore.org/) client.
3. Sign in to Lore when asked, or run **Lore: Authenticate** from the Command Palette.
4. Open the Source Control view to see your changes.

Settings are under **Settings > Extensions > Lore**.

## Features

- Editor windows
  - Highlighting of changed rows: Shows added, deleted and modified rows. Click the indicator in the margin to see a quick diff of the changes.
- File explorer
  - Highlighting of changed files: Tags added, modified and conflicting files in file explorer.
  - Grays out ignored files.
- Source control view
  - Pending changes: Lists files that are waiting to be committed to version control. Click a file to see detailed diff of changes.
  - Stage and unstage: Choose which files to stage for a commit.
  - Create revision: Click a button to commit a revision.
  - Push and sync: Push committed revisions to the remote and sync to the latest revision.
  - Revision history: Browse the list of previous revisions.
  - File history: Browse the previous revisions that have modified the current file, and diff a file against an earlier revision.
  - Revert changes: Revert uncommitted changes.
  - Branches: Create, switch to and archive branches, and compare the active branch with another branch.
  - Authentication: Sign in to Lore from the editor.

## Supported platforms

This extension ships a native Lore SDK binary and is therefore platform-specific. Supported
platforms:

- Windows (x64)
- Linux (x64)
- Linux (ARM64)
- macOS (Apple Silicon / ARM64)

Other platforms — including Intel macOS (x64) and Windows on ARM — are not currently supported.

## Lore Documentation

- [Lore](https://lore.org/)

## Feedback and source code

The extension is open source. Report bugs and request features in the
[GitHub repository](https://github.com/EpicGames/lore-vs-code-plugin), where you can also
contribute.

# License

This extension is licensed under the MIT License. See `LICENSE.txt` and `NOTICE.md` in the
extension package. Third-party components bundled with the extension are listed in
`THIRD_PARTY_LICENSES.txt`.
