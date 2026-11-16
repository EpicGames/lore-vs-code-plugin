#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// SPDX-grouped third-party licenses bundle from the full prod closure
// (default <repo>/Source/THIRD_PARTY_LICENSES.txt). Node built-ins only.
//   node bundle_licenses.mjs           generate; fails on a rejected/unresolvable license
//   node bundle_licenses.mjs --check   verify only (rejected or stale); writes nothing, for CI

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  findConfigPath,
  readJSON,
  walkDependencies,
  runPnpmList,
  die,
} from "./lib/tps_deps.mjs";

const DEFAULT_OUTPUT = "Source/THIRD_PARTY_LICENSES.txt"; // relative to repo root
// Extra edges to follow beyond deps + optionalDeps. The .vsix ships exactly the
// prod closure vsce resolves, so nothing needs forcing in.
const DEFAULT_ALWAYS_INCLUDE = [];

const LICENSE_FILE_CANDIDATES = [
  "license",
  "license.txt",
  "license.md",
  "license-mit",
  "license-apache",
  "licence",
  "licence.txt",
  "licence.md",
  "copying",
  "copying.txt",
];

// Election order for a dual/multi SPDX expression (lowest attribution burden
// first, with Apache-2.0 preferred). Unlisted licenses are never elected over a
// listed one: "MIT OR WTFPL" → MIT.
const ELECTION_PREFERENCE = [
  "Apache-2.0",
  "Unlicense",
  "BSL-1.0",
  "Zlib",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "MIT-CMU",
  "NCSA",
  "PSF-2.0",
  "Python-2.0",
  "OFL-1.1",
  "MIT",
];

// Copyleft licenses the extension does not ship under.
// "MIT OR GPL" elects MIT and passes; "MIT AND GPL" rejects (see isExpressionRejected).
const REJECTED_PREFIXES = [
  "GPL-",
  "LGPL-",
  "AGPL-",
  "EPL-",
  "CPL-",
  "EUPL-",
  "GPLV",
  "LGPLV",
  "AGPLV",
  "SSPL",
];
const REJECTED_EXACT = new Set([
  "GPL",
  "LGPL",
  "AGPL",
  "EPL",
  "MS-PL",
  "MS-RL",
  "MSPL",
  "SSPL-1.0",
]);

function stripParens(s) {
  return s.trim().replace(/^[()]+|[()]+$/g, "");
}

function isRejected(spdx) {
  const s = stripParens((spdx || "").toUpperCase());
  if (REJECTED_EXACT.has(s)) return true;
  return REJECTED_PREFIXES.some((p) => s.startsWith(p));
}

function electSpdx(licenseExpr) {
  const expr = stripParens(licenseExpr || "UNKNOWN");
  const options = [];
  for (const o of expr.split(/\s+(?:OR|AND)\s+/)) {
    if (o.trim()) options.push(stripParens(o));
  }
  if (options.length <= 1) return options.length ? options[0] : "UNKNOWN";
  for (const pref of ELECTION_PREFERENCE)
    if (options.includes(pref)) return pref;
  return options[0];
}

function isExpressionRejected(licenseExpr) {
  // AND conjoins obligations — every term binds — so reject if any conjunct
  // resolves (after its own OR-election) to a rejected license.
  const expr = stripParens(licenseExpr || "");
  if (!expr) return false;
  return expr.split(/\s+AND\s+/).some((conj) => isRejected(electSpdx(conj)));
}

// pnpm reports virtual-store paths (node_modules/.pnpm/<pkg>/node_modules/<name>)
// that don't exist under `node-linker=hoisted` — which Source/.npmrc requires,
// because vsce validates the dependency tree with npm. Fall back to the hoisted
// location, version-checked so we never attribute a different copy's license.
function resolveInstallPath(dep, pnpmCwd) {
  if (dep.path && fs.existsSync(dep.path)) return dep.path;
  const hoisted = path.join(pnpmCwd, "node_modules", ...dep.name.split("/"));
  const pkg = readJSON(path.join(hoisted, "package.json"));
  return pkg && pkg.version === dep.version ? hoisted : dep.path;
}

function diskLicenseText(installPath) {
  if (!installPath) return null;
  let entries;
  try {
    entries = fs.readdirSync(installPath);
  } catch {
    return null;
  }
  const lower = new Map();
  for (const e of entries) lower.set(e.toLowerCase(), e); // last wins on case collision
  for (const cand of LICENSE_FILE_CANDIDATES) {
    const real = lower.get(cand);
    if (real) {
      const buf = fs.readFileSync(path.join(installPath, real));
      let text;
      try {
        text = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(buf);
      } catch {
        text = buf.toString("latin1");
      }
      return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n"); // universal newlines
    }
  }
  return null;
}

function declaredAuthor(installPath) {
  const pkg = readJSON(path.join(installPath || "", "package.json"));
  if (pkg === null) return null;
  const author = pkg.author;
  if (author && typeof author === "object")
    return (author.name || "").trim() || null;
  if (typeof author === "string")
    return author.split("<")[0].split("(")[0].trim() || null;
  return null;
}

function declaredSourceHint(installPath) {
  const pkg = readJSON(path.join(installPath || "", "package.json"));
  if (pkg === null) return null;
  const home = pkg.homepage;
  if (typeof home === "string" && home.trim()) return `see ${home.trim()}`;
  const repo = pkg.repository;
  const url = repo && typeof repo === "object" ? repo.url : repo;
  if (typeof url === "string" && url.trim()) return `see ${url.trim()}`;
  return null;
}

function declaredLicense(installPath) {
  const pkg = readJSON(path.join(installPath || "", "package.json"));
  if (pkg === null) return null;
  const lic = pkg.license;
  if (typeof lic === "string" && lic.trim()) return lic.trim();
  if (lic && typeof lic === "object" && lic.type)
    return String(lic.type).trim() || null;
  const arr = pkg.licenses;
  if (Array.isArray(arr)) {
    const types = arr
      .filter((x) => x && typeof x === "object" && x.type)
      .map((x) => String(x.type).trim());
    if (types.length) return types.join(" OR ");
  }
  return null;
}

function projectName(config) {
  // No version in the header: the extension version bumps on every release,
  // which would make the committed bundle perpetually "stale" against
  // licenses:check. The bundle is a pure function of the dependency set.
  return (
    (config.product && config.product.name) ||
    (config.pnpm && config.pnpm.filter) ||
    "Application"
  );
}

// Codepoint order (not locale-aware), with a case-insensitive variant.
const byCodepoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byLower = (a, b) => {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  return la < lb ? -1 : la > lb ? 1 : byCodepoint(a, b);
};

function rstripNewlines(s) {
  return s.replace(/\n+$/, "");
}

function groupSize(bucket) {
  let n = 0;
  for (const set of bucket.texts.values()) n += set.size;
  return n + bucket.nofile.length;
}

// Walk the closure → {text, rejected, unresolved, counts}. Writes nothing.
function buildBundle(config, repoRoot, pnpmCfg) {
  const pnpmCwd = path.resolve(repoRoot, pnpmCfg.cwd ?? ".");
  const alwaysInclude = pnpmCfg.alwaysInclude ?? DEFAULT_ALWAYS_INCLUDE;
  const projects = runPnpmList(pnpmCfg.filter, pnpmCwd, "Infinity");
  if (!projects.length) die("No projects matched the filter.");

  const cache = {};
  const walkOpts = {
    ignoredDeps: pnpmCfg.ignoredDependencies ?? [],
    ignoredPrefixes: pnpmCfg.ignoredPrefixes ?? [],
    alwaysInclude,
  };
  for (const project of projects) {
    if (project.dependencies)
      walkDependencies(project.dependencies, walkOpts, null, cache);
  }
  // Dev dependencies whose content ends up in the package anyway, for example files a build step
  // copies out of them. pnpm list --prod leaves them out, so they are named in the config.
  for (const name of pnpmCfg.includeDevDependencies ?? []) {
    const installPath = path.join(pnpmCwd, "node_modules", ...name.split("/"));
    const pkg = readJSON(path.join(installPath, "package.json"));
    if (pkg === null) {
      die(
        `includeDevDependencies: ${name} is not installed in ${pnpmCwd}. Install dependencies first.`
      );
    }
    cache[`${name}@${pkg.version}`] ??= {
      name,
      version: pkg.version,
      license: null,
      path: installPath,
    };
  }

  const groups = new Map(); // spdx -> {texts: Map<text, Set<pkg>>, nofile: [[name,version,author]]}
  const nofile = [];
  const rejected = [];
  const unresolved = []; // no resolvable license — fails closed
  for (const key of Object.keys(cache).sort(byCodepoint)) {
    const dep = cache[key];
    const { name, version } = dep;
    const installPath = resolveInstallPath(dep, pnpmCwd);
    const raw = dep.license || declaredLicense(installPath);
    const spdx = electSpdx(raw);
    if (isExpressionRejected(raw)) rejected.push([name, version, spdx]);
    else if (spdx === "UNKNOWN") unresolved.push([name, version]);
    const text = diskLicenseText(installPath);
    let bucket = groups.get(spdx);
    if (!bucket) {
      bucket = { texts: new Map(), nofile: [] };
      groups.set(spdx, bucket);
    }
    if (text) {
      const tkey = rstripNewlines(text) + "\n";
      let set = bucket.texts.get(tkey);
      if (!set) {
        set = new Set();
        bucket.texts.set(tkey, set);
      }
      set.add(`${name} ${version}`);
    } else {
      const author =
        declaredAuthor(installPath) || declaredSourceHint(installPath);
      bucket.nofile.push([name, version, author]);
      nofile.push([spdx, name, version, author]);
    }
  }

  const product = projectName(config);
  const out = [
    `${product} — Third-Party Software Licenses`,
    "",
    "This extension includes the third-party open-source software listed below,",
    "grouped by license.",
    "",
  ];
  const SEP = "=".repeat(80);
  const SUB = "-".repeat(80);

  const spdxOrder = [...groups.keys()].sort((a, b) => {
    const d = groupSize(groups.get(b)) - groupSize(groups.get(a));
    return d || byCodepoint(a, b);
  });
  for (const spdx of spdxOrder) {
    const bucket = groups.get(spdx);
    out.push(SEP, spdx, SEP, "");
    const textKeys = [...bucket.texts.keys()].sort((ta, tb) => {
      const ka = [...bucket.texts.get(ta)].sort(byCodepoint)[0].toLowerCase();
      const kb = [...bucket.texts.get(tb)].sort(byCodepoint)[0].toLowerCase();
      return byCodepoint(ka, kb);
    });
    for (const tkey of textKeys) {
      const pkgs = [...bucket.texts.get(tkey)].sort(byLower);
      out.push("Components covered by this license text:");
      for (const p of pkgs) out.push(`  - ${p}`);
      out.push("", rstripNewlines(tkey), "", SUB, "");
    }
    if (bucket.nofile.length) {
      const coverage = bucket.texts.size
        ? "covered by the license text above; copyright per author"
        : `no license file shipped; ${spdx} terms apply per its SPDX identifier`;
      out.push(
        `Components declaring ${spdx} that ship no license file (${coverage}):`
      );
      const sorted = [...bucket.nofile].sort((a, b) => byLower(a[0], b[0]));
      for (const [name, version_, author] of sorted) {
        out.push(
          `  - ${name} ${version_} — Copyright (c) ${author || "see package"}`
        );
      }
      out.push("", SUB, "");
    }
  }

  const text = out.join("\n").replace(/\n+$/, "") + "\n";
  return {
    text,
    cacheSize: Object.keys(cache).length,
    groupCount: groups.size,
    nofile,
    rejected,
    unresolved,
  };
}

function reportRejected(rejected) {
  console.error(
    `\nRefusing to generate ${DEFAULT_OUTPUT}: ${rejected.length} package(s) ` +
      "ship a copyleft license this extension does not accept " +
      "(GPL/LGPL/AGPL/EPL/CPL/EUPL/MS-PL/MS-RL/SSPL). Remove or replace them:"
  );
  for (const [name, version, spdx] of [...rejected].sort((a, b) =>
    byCodepoint(a[0], b[0])
  )) {
    console.error(`  - ${name} ${version}  [${spdx}]`);
  }
}

function reportUnresolved(unresolved) {
  console.error(
    `\nRefusing to generate ${DEFAULT_OUTPUT}: ${unresolved.length} package(s) ` +
      "have no resolvable license. Every shipped dependency must carry a known " +
      "license — add a SPDX id / LICENSE file upstream, or replace the package:"
  );
  for (const [name, version] of [...unresolved].sort((a, b) =>
    byCodepoint(a[0], b[0])
  )) {
    console.error(`  - ${name} ${version}`);
  }
}

function main() {
  const argv = process.argv.slice(2);
  const check = argv.includes("--check");
  const outIdx = argv.indexOf("--output");
  const outputArg = outIdx !== -1 ? argv[outIdx + 1] : null;

  const configPath = findConfigPath();
  const config = readJSON(configPath);
  if (config === null) die(`Could not parse ${configPath}`);
  const repoRoot = path.dirname(configPath);
  const pnpmCfg = config.pnpm;

  const { text, cacheSize, groupCount, nofile, rejected, unresolved } =
    buildBundle(config, repoRoot, pnpmCfg);

  if (rejected.length || unresolved.length) {
    if (rejected.length) reportRejected(rejected);
    if (unresolved.length) reportUnresolved(unresolved);
    process.exit(1);
  }

  const outPath = outputArg
    ? path.resolve(outputArg)
    : path.resolve(repoRoot, pnpmCfg.bundleOutputPath || DEFAULT_OUTPUT);

  if (check) {
    // CI mode: verify the committed file is exactly what we'd generate. No write.
    let current = null;
    try {
      current = fs.readFileSync(outPath, "utf-8");
    } catch {
      /* missing */
    }
    if (current !== text) {
      die(
        `${path.relative(repoRoot, outPath)} is out of date.\n` +
          "Run `pnpm licenses:generate` and commit the result."
      );
    }
    console.error(
      `License check passed: ${path.relative(repoRoot, outPath)} is current (${cacheSize} packages).`
    );
    return;
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, text);
  console.error(
    `\nBundled ${cacheSize} production packages across ${groupCount} license group(s)`
  );
  console.error(`  -> ${outPath}`);
  if (nofile.length) {
    console.error(
      `\n${nofile.length} package(s) ship no license file (listed under their SPDX group, copyright per declared author — VERIFY):`
    );
    for (const [spdx, name, version, author] of nofile) {
      console.error(
        `  - ${name} ${version}  [${spdx}]  author: ${author || "UNKNOWN"}`
      );
    }
  }
}

main();
