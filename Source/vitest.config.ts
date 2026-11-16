// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as path from "path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // The `vscode` module only exists inside the extension host; alias it to
      // a mock so provider/util code can be unit/integration tested in Node.
      vscode: path.resolve(__dirname, "src/test/vscodeMock.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["src/test/**/*.test.ts"],
    // @lore-vcs/sdk is a native addon with process-global state (logConfigure,
    // shutdown). Run tests in a single forked process rather than worker threads.
    pool: "forks",
    poolOptions: { forks: { singleFork: true } },
  },
});
