// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as os from "os";
import * as path from "path";
import { mkdtempSync, readFileSync, writeFileSync } from "fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNullLogger } from "./vscodeMock";
import {
  ResourceDiagnostics,
  formatSample,
  rotateKeepingHead,
  takeSample,
} from "../util/resourceDiagnostics";

const logger = () => createNullLogger() as any;

/** Captures the lines the diagnostics push through the log channel. */
const capturingLogger = () => {
  const lines: string[] = [];
  const base = createNullLogger() as any;
  base.info = (msg: string) => lines.push(msg);
  return { logger: base, lines };
};

describe("takeSample", () => {
  it("reports the standard counters in MB", () => {
    const s = takeSample();
    // Any live Node process has a non-zero heap and RSS; the point is that the
    // conversion happened and nothing is NaN.
    expect(s.rssMB).toBeGreaterThan(0);
    expect(s.heapUsedMB).toBeGreaterThan(0);
    expect(Number.isFinite(s.externalMB)).toBe(true);
    expect(Number.isFinite(s.arrayBuffersMB)).toBe(true);
  });

  it("leaves commit undefined, since it is sampled separately", () => {
    expect(takeSample().commitMB).toBeUndefined();
  });
});

describe("formatSample", () => {
  it("emits greppable key=value pairs with the label", () => {
    const line = formatSample("baseline", {
      heapUsedMB: 1,
      heapTotalMB: 2,
      externalMB: 3,
      arrayBuffersMB: 4,
      rssMB: 5,
    });
    expect(line).toContain("[resource] baseline");
    expect(line).toContain("rss=5MB");
    expect(line).toContain("external=3MB");
    expect(line).not.toContain("commit=");
  });

  it("includes commit only when it was sampled", () => {
    const line = formatSample("periodic", {
      heapUsedMB: 1,
      heapTotalMB: 2,
      externalMB: 3,
      arrayBuffersMB: 4,
      rssMB: 5,
      commitMB: 4096,
    });
    expect(line).toContain("commit=4096MB");
  });
});

describe("rotateKeepingHead", () => {
  it("returns content untouched when under the line budget", () => {
    const content = "a\nb\nc";
    expect(rotateKeepingHead(content, 10, 10)).toBe(content);
  });

  it("preserves the head, which is the part a growth investigation needs", () => {
    const content = Array.from({ length: 500 }, (_, i) => `line${i}`).join(
      "\n"
    );
    const rotated = rotateKeepingHead(content, 5, 5).split("\n");
    expect(rotated.slice(0, 5)).toEqual([
      "line0",
      "line1",
      "line2",
      "line3",
      "line4",
    ]);
  });

  it("preserves the tail and records how much was dropped", () => {
    const content = Array.from({ length: 500 }, (_, i) => `line${i}`).join(
      "\n"
    );
    const rotated = rotateKeepingHead(content, 5, 5).split("\n");
    expect(rotated.slice(-5)).toEqual([
      "line495",
      "line496",
      "line497",
      "line498",
      "line499",
    ]);
    expect(rotated[5]).toContain("490 lines dropped");
    expect(rotated).toHaveLength(11);
  });
});

describe("ResourceDiagnostics when disabled", () => {
  it("passes the call through and records nothing", async () => {
    const d = new ResourceDiagnostics(logger());
    const result = await d.measure("repositoryStatus", async () => "value");
    expect(result).toBe("value");
    expect(d.getOpStats()).toEqual({});
    expect(d.isEnabled()).toBe(false);
  });

  it("still propagates errors from the wrapped call", async () => {
    const d = new ResourceDiagnostics(logger());
    await expect(
      d.measure("boom", async () => {
        throw new Error("inner");
      })
    ).rejects.toThrow("inner");
  });

  it("says so rather than emitting an empty summary", async () => {
    const { logger: l, lines } = capturingLogger();
    const d = new ResourceDiagnostics(l);
    await d.dumpSummary();
    expect(lines.join("\n")).toContain("diagnostics are disabled");
  });
});

describe("ResourceDiagnostics when enabled", () => {
  it("aggregates calls per operation name", async () => {
    const d = new ResourceDiagnostics(logger());
    d.setEnabled(true);
    await d.measure("repositoryStatus", async () => 1);
    await d.measure("repositoryStatus", async () => 2);
    await d.measure("branchDiff", async () => 3);

    const stats = d.getOpStats();
    expect(stats.repositoryStatus.calls).toBe(2);
    expect(stats.branchDiff.calls).toBe(1);
    expect(stats.repositoryStatus.errors).toBe(0);
  });

  it("counts a failed call and still rethrows", async () => {
    const d = new ResourceDiagnostics(logger());
    d.setEnabled(true);
    await expect(
      d.measure("branchDiff", async () => {
        throw new Error("nope");
      })
    ).rejects.toThrow("nope");

    const stats = d.getOpStats();
    expect(stats.branchDiff.calls).toBe(1);
    expect(stats.branchDiff.errors).toBe(1);
  });

  it("records event counts when a counter is supplied", async () => {
    const d = new ResourceDiagnostics(logger());
    d.setEnabled(true);
    await d.measure(
      "repositoryStatus",
      async () => ({ events: [1, 2, 3] }),
      (r) => r.events.length
    );
    expect(d.getOpStats().repositoryStatus.totalEvents).toBe(3);
  });

  it("resets accumulated stats when re-enabled, so deltas start fresh", async () => {
    const d = new ResourceDiagnostics(logger());
    d.setEnabled(true);
    await d.measure("repositoryStatus", async () => 1);
    d.setEnabled(false);
    d.setEnabled(true);
    expect(d.getOpStats()).toEqual({});
  });

  it("reports every recorded operation in the summary", async () => {
    const { logger: l, lines } = capturingLogger();
    const d = new ResourceDiagnostics(l);
    d.setEnabled(true);
    await d.measure("repositoryStatus", async () => 1);
    await d.measure("branchDiff", async () => 2);
    await d.dumpSummary("test");

    const out = lines.join("\n");
    expect(out).toContain("summary (test)");
    expect(out).toContain("op=repositoryStatus calls=1");
    expect(out).toContain("op=branchDiff calls=1");
    expect(out).toContain("growth rss=");
  });

  it("stamps the resolved configuration into the summary", async () => {
    // A collected dump has to say what was in force when it was recorded: the automatic
    // thread count depends on the machine, and every tunable needs a reload, so a summary
    // without its configuration cannot be attributed to one.
    const { logger: l, lines } = capturingLogger();
    const d = new ResourceDiagnostics(l);
    d.setConfiguration({ maxThreads: 12, cpuCount: 16, nativeArgs: "{}" });
    d.setEnabled(true);
    await d.dumpSummary("test");

    const out = lines.join("\n");
    expect(out).toContain("config maxThreads=12 cpuCount=16 nativeArgs={}");
  });

  it("reports the configuration as unknown when none was supplied", async () => {
    const { logger: l, lines } = capturingLogger();
    const d = new ResourceDiagnostics(l);
    d.setEnabled(true);
    await d.dumpSummary("test");

    expect(lines.join("\n")).toContain("config not recorded");
  });

  it("does not start a second commit query while one is in flight", async () => {
    // Each query spawns a child process, so a slow or hung one must not queue more
    // behind it. The sampler is injected because the real one resolves immediately off
    // Windows, which would never exercise the guard.
    let running = 0;
    let maxConcurrent = 0;
    let calls = 0;
    const slowSampler = async () => {
      calls++;
      running++;
      maxConcurrent = Math.max(maxConcurrent, running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running--;
      return 1048576;
    };

    const d = new ResourceDiagnostics(logger(), slowSampler);
    d.setEnabled(true);

    await Promise.all([
      d.dumpSummary("a"),
      d.dumpSummary("b"),
      d.dumpSummary("c"),
    ]);

    expect(calls).toBeGreaterThan(0); // the injected sampler really ran
    expect(maxConcurrent).toBe(1); // never two at once
  });

  it("notes explicitly when no operations were recorded", async () => {
    const { logger: l, lines } = capturingLogger();
    const d = new ResourceDiagnostics(l);
    d.setEnabled(true);
    await d.dumpSummary();
    expect(lines.join("\n")).toContain("no operations recorded");
  });
});

describe("ResourceDiagnostics mirror file", () => {
  const dirs: string[] = [];
  const tempDir = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "lore-diag-"));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => vi.restoreAllMocks());

  it("writes samples to the mirror when a log directory is given", async () => {
    const dir = tempDir();
    const d = new ResourceDiagnostics(logger());
    d.setEnabled(true, dir);
    await d.dumpSummary("mirror");
    await d.flush();

    const written = readFileSync(
      path.join(dir, "lore-vs-code-resources.log"),
      "utf8"
    );
    expect(written).toContain("[resource]");
    expect(written).toContain("summary (mirror)");
  });

  it("exposes the mirror path so it can be surfaced at startup", () => {
    const dir = tempDir();
    const d = new ResourceDiagnostics(logger());
    d.setEnabled(true, dir);
    expect(d.getMirrorPath()).toBe(
      path.join(dir, "lore-vs-code-resources.log")
    );
  });

  it("has no mirror when no log directory is configured", () => {
    const d = new ResourceDiagnostics(logger());
    d.setEnabled(true);
    expect(d.getMirrorPath()).toBeUndefined();
  });

  it("survives an unwritable mirror path without throwing", async () => {
    const d = new ResourceDiagnostics(logger());
    d.setEnabled(true, path.join(os.tmpdir(), "definitely", "not", "there"));
    await d.dumpSummary("unwritable");
    await expect(d.flush()).resolves.toBeUndefined();
  });

  it("rotates an oversized mirror while keeping the head", async () => {
    const dir = tempDir();
    const target = path.join(dir, "lore-vs-code-resources.log");
    // Seed past the 8 MB cap so the next append triggers rotation.
    const seed = Array.from(
      { length: 200_000 },
      (_, i) => `[resource] seeded line ${i} ${"x".repeat(40)}`
    ).join("\n");
    writeFileSync(target, seed, "utf8");

    const d = new ResourceDiagnostics(logger());
    d.setEnabled(true, dir);
    await d.dumpSummary("after-rotation");
    await d.flush();

    const written = readFileSync(target, "utf8");
    expect(written).toContain("seeded line 0");
    expect(written).toContain("lines dropped by rotation");
    expect(written).toContain("after-rotation");
    expect(written.length).toBeLessThan(seed.length);
  });
});
