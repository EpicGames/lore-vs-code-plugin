// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Builds the extension's icons from @epicgames/eds-icons, a dev dependency that is not packaged.
// Only the icons listed here are written, so the rest of the icon set never reaches the .vsix.
//
//   resources/icons/{dark,light}/<name>.svg  themed copies of the EDS icons
//   resources/icons/lore.png                 the Marketplace icon, which has to be a PNG
//
// Run by `pnpm compile` and `pnpm watch`, so a fresh checkout gets the icons before it builds.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initWasm, Resvg } from "@resvg/resvg-wasm";

const require = createRequire(import.meta.url);
const SOURCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const ICONS_DIR = path.join(SOURCE_DIR, "resources", "icons");

// Output name (referenced from package.json) -> EDS icon file.
const ICONS = {
  check: "check.svg",
  copy: "stacked-squares.svg",
  diff: "circle-line-right-down-circle-line-to-left-up.svg",
  "file-audit": "file-code.svg",
  filter: "funnel.svg",
  "go-to-file": "file-magnifier.svg",
  leftright: "arrow-right-arrow-left-horizontal.svg",
  minus: "minus.svg",
  plus: "plus.svg",
  refresh: "arrow-rotate-right.svg",
  revert: "arrow-turn-up-left.svg",
  trash: "trash.svg",
};

// The EDS icons set no fill, so they render black; each theme gets a solid color.
const THEMES = {
  dark: "#C5C5C5",
  light: "#424242",
};

// Matches the previous lore.png: a white mark on a dark rounded square.
const MARKETPLACE_ICON = {
  size: 128,
  cornerRadius: 28,
  background: "#101014",
  foreground: "#FFFFFF",
  markShare: 0.7, // of the icon's size, along the mark's longer side
};

const edsIcon = (file) =>
  readFileSync(require.resolve(`@epicgames/eds-icons/${file}`), "utf8");

// Fills the whole icon by setting `fill` on the root <svg>, which every path inherits.
const withFill = (svg, color) => {
  const root = svg.match(/<svg\b[^>]*>/);
  if (!root) throw new Error("not an SVG document");
  if (/\sfill=/.test(root[0]))
    throw new Error("the root <svg> already sets fill");
  return svg.replace(/<svg\b/, `<svg fill="${color}"`);
};

const innerContent = (svg) => {
  const match = svg.match(/<svg\b[^>]*>([\s\S]*)<\/svg>\s*$/);
  if (!match) throw new Error("not an SVG document");
  return match[1];
};

function buildThemedIcons() {
  for (const [theme, color] of Object.entries(THEMES)) {
    const dir = path.join(ICONS_DIR, theme);
    mkdirSync(dir, { recursive: true });
    for (const [name, file] of Object.entries(ICONS)) {
      writeFileSync(
        path.join(dir, `${name}.svg`),
        withFill(edsIcon(file), color)
      );
    }
  }
}

function buildMarketplaceIcon() {
  const { size, cornerRadius, background, foreground, markShare } =
    MARKETPLACE_ICON;
  const lore = edsIcon("lore.svg");
  const bbox = new Resvg(lore).getBBox();
  if (!bbox) throw new Error("lore.svg has no visible content");
  const scale = (size * markShare) / Math.max(bbox.width, bbox.height);
  const x = size / 2 - (bbox.x + bbox.width / 2) * scale;
  const y = size / 2 - (bbox.y + bbox.height / 2) * scale;
  const composed =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
    `<rect width="${size}" height="${size}" rx="${cornerRadius}" fill="${background}"/>` +
    `<g fill="${foreground}" transform="translate(${x} ${y}) scale(${scale})">${innerContent(lore)}</g>` +
    `</svg>`;
  const png = new Resvg(composed).render().asPng();
  writeFileSync(path.join(ICONS_DIR, "lore.png"), png);
}

await initWasm(
  readFileSync(require.resolve("@resvg/resvg-wasm/index_bg.wasm"))
);
buildThemedIcons();
buildMarketplaceIcon();
console.log(
  `Built ${Object.keys(ICONS).length} icons for ${Object.keys(THEMES).length} themes and lore.png`
);
