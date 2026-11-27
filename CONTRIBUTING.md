<!-- Mirrors Lore CONTRIBUTING.md as of 2026-11 -->

# Contributing

Lore for Visual Studio Code follows the Lore project contribution process. Issues
and pull requests are welcome in this repository.

## Build and test

You need [Node.js](https://nodejs.org/en/download), pnpm (enable it with `corepack enable`; on
Windows, run PowerShell as Administrator) and Visual Studio Code. From the repository root:

```sh
pnpm test    # install dependencies and run the tests
pnpm build   # run the tests, check bundled licenses and package Source/lore-vs-code-plugin-<version>.vsix
```

To run the extension from source, see [Running the Extension](README.md#running-the-extension) in
the README.

## Checks

Tests, linting, formatting and type checks must pass before any PR is merged. Run these from
`Source/`:

```sh
pnpm lint      # ESLint
pnpm format    # Prettier
pnpm compile   # TypeScript type check and build
```

Each pull request runs two checks. **CI** runs ESLint, Prettier and the TypeScript check, then runs
the tests and checks the bundled licenses on Linux (x64). **DCO** checks the sign-off on every
commit.

## Before you code

For anything beyond a trivial fix, open a GitHub Issue and wait for a maintainer to weigh in before
investing significant effort. Bugs and changes in Lore itself — the `lore` CLI, the server, or the
native SDK the extension is built on — belong in the
[Lore repository](https://github.com/EpicGames/lore). If you are unsure which side is at fault,
open the issue here.

Lore for Visual Studio Code uses Lore's
[LEP process](https://github.com/EpicGames/lore/blob/main/CONTRIBUTING.md#lore-enhancement-proposals)
for changes that need agreement before implementation, such as renaming commands or settings users
rely on, raising the minimum Visual Studio Code version, or changing the `lore:` URI scheme.
Proposals for the extension live in [`docs/proposals/`](docs/proposals/README.md), whose README
defines when one is required.

## Changes users see

- If the change affects what users see, add an entry under `Unreleased` in
  [`Source/CHANGELOG.md`](Source/CHANGELOG.md).
- Add the English text of new or changed user-facing strings to `Source/package.nls.json`
  (commands, views and settings) or `Source/l10n/bundle.l10n.json` (messages shown while the
  extension runs). Translations can follow in a later pull request.
- Name `Source/package.nls.json` keys with letters, digits and dots only, such as
  `loreVsCode.commands.stageAll`. `vsce` leaves a `%key%` placeholder with a hyphen unresolved, and
  the Marketplace then shows the placeholder instead of the text.

## Translations

The extension is translated into 12 languages besides English, but the translations are partial,
and any string without a translation is shown in English. Native speakers can add missing strings or
correct existing ones in `Source/package.nls.<locale>.json` and `Source/l10n/bundle.l10n.<locale>.json`,
using `Source/package.nls.json` and `Source/l10n/bundle.l10n.json` as the English reference.

## DCO sign-off

Every commit must include a `Signed-off-by:` line. Add it with `git commit -s`. The
[DCO](DCO), patent affirmation, and license compatibility policy are defined in the canonical
contributing doc.

## Copyright headers

Preserve your own copyright on the code you contribute. For new files, add a copyright line and an
SPDX identifier at the top:

```text
// SPDX-FileCopyrightText: 2026 Jane Smith
// SPDX-License-Identifier: MIT
```

When modifying existing files, leave Epic's copyright line in place and add your own below it.

## Versioning

The extension version follows the Lore SDK it is built on. For `@lore-vcs/sdk` X.Y.Z, releases are
numbered X.Y.(Z × 100 + n), where n counts the extension's releases on that SDK version from 0, so the SDK
version can be read from the extension version. Between releases, `Source/package.json` holds the
next release's version with a `-nightly` suffix. When you update `@lore-vcs/sdk`, set the version to
X.Y.(Z × 100)-nightly. `pnpm test` checks this.

## Third-party licenses

Third-party packages bundled into the extension are listed in `Source/THIRD_PARTY_LICENSES.txt`. If
you add or update a runtime dependency, run `pnpm licenses:generate` from the repository root and
commit the result; `pnpm build` fails when the file is out of date.

## Full contribution policy

The full PR process, commit message conventions, review process, AI assistance policy, legal terms,
and community channels are published in the Lore repository:

→ [Lore CONTRIBUTING.md](https://github.com/EpicGames/lore/blob/main/CONTRIBUTING.md)
