// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
// eslint-disable-next-line no-undef
const js = require("@eslint/js");
// eslint-disable-next-line no-undef
const tseslint = require("@typescript-eslint/eslint-plugin");

// eslint-disable-next-line no-undef
module.exports = [
  {
    ignores: ["dist/**", "node_modules/**"],
  },
  js.configs.recommended,
  tseslint.configs["flat/eslint-recommended"],
  ...tseslint.configs["flat/recommended"],
  {
    files: ["src/**/*.ts"],
    rules: {
      semi: [2, "always"],
      "@typescript-eslint/no-unused-vars": [2, { argsIgnorePattern: "^_" }],
    },
  },
  {
    files: ["src/test/**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": 0,
    },
  },
];
