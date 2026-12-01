# Lore for Visual Studio Code

Lore for Visual Studio Code adds [Lore](https://github.com/EpicGames/lore) version control to VS
Code. It shows your changes in the Source Control view, and lets you stage and commit them, push and
sync revisions, browse revision and file history, and work with branches. The extension is written in
TypeScript and uses [lore-js](https://github.com/EpicGames/lore-js), the Lore SDK for JavaScript
(`@lore-vcs/sdk`), which includes the native Lore library. It runs on Windows (x64), macOS (Apple
silicon), and Linux (x64 or Arm64).

Install the extension from the
[Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=EpicGames.lore-vs-code-plugin),
or search for **Lore Version Control System** in the Extensions view in VS Code. To get started
with it, see [Source/README.md](Source/README.md). To learn about Lore itself, see the
[Lore documentation](https://epicgames.github.io/lore/).

## Quick start

You need [Node.js](https://nodejs.org/en/download) and pnpm for development. To enable pnpm, run `corepack enable`.

1. Clone this repository and open a terminal in its root folder.
2. Build the extension:

   ```bash
   pnpm build
   ```

   This installs the dependencies, runs the tests, and packages the extension as
   `Source/lore-vs-code-plugin-<version>.vsix`. To only run the tests, use `pnpm test`.

3. Install the package in VS Code:

   ```bash
   code --install-extension Source/lore-vs-code-plugin-<version>.vsix
   ```

   Or, in the Extensions view, open the **...** menu and choose **Install from VSIX...**.

## Running the extension

To run the extension from source and debug it:

1. Open the repository in VS Code: `code Default.code-workspace`.
2. In `Source/`, run `pnpm install` and `pnpm compile`.
3. Press F5, or choose **Run Extension** in the **Run and Debug** view. This opens a second VS Code
   window with the extension loaded.
4. In that window, open a folder that is part of a Lore repository. The extension only starts in
   folders that contain Lore repository data.

## Documentation

- [Source/README.md](Source/README.md) — what the extension does, and how to get started with it.
- [Advanced settings and diagnostics](docs/advanced.md) — settings for large repositories, and
  measuring resource usage.
- [Lore Enhancement Proposals](docs/proposals/README.md) — designs agreed before they are built.

## Contributing

We welcome contributions. Read [CONTRIBUTING.md](CONTRIBUTING.md) before you open a pull request, and
see [GOVERNANCE.md](GOVERNANCE.md) for how the project makes decisions. To report a security
vulnerability, follow [SECURITY.md](SECURITY.md) — don't open a public issue. Everyone taking part
follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

Lore for Visual Studio Code is licensed under the MIT License. See [LICENSE](LICENSE) and [NOTICE.md](Source/NOTICE.md).
