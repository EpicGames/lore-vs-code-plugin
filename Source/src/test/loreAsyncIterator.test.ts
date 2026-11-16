// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { allZeros, filterEvents } from "../util/loreAsyncIterator";
import { LoreEvent } from "@lore-vcs/sdk/types/events";

async function* stream(events: any[]) {
  for (const e of events) yield e;
}

const complete = (status: number) => ({
  tag: LoreEventTag.COMPLETE,
  data: { status },
});

describe("filterEvents", () => {
  it("groups requested event types and reports success", async () => {
    const res = await filterEvents(
      stream([
        { tag: LoreEventTag.REPOSITORY_STATUS_FILE, data: { path: "a" } },
        { tag: LoreEventTag.REPOSITORY_STATUS_FILE, data: { path: "b" } },
        complete(0),
      ]),
      [LoreEventTag.REPOSITORY_STATUS_FILE]
    );

    expect(res.status).toBe(0);
    expect(res.eventsByType[LoreEventTag.REPOSITORY_STATUS_FILE]).toHaveLength(
      2
    );
    expect(res.events).toHaveLength(2);
  });

  it("excludes event types that were not requested", async () => {
    const res = await filterEvents(
      stream([
        { tag: LoreEventTag.REPOSITORY_STATUS_FILE, data: { path: "a" } },
        { tag: LoreEventTag.REPOSITORY_STATUS_REVISION, data: {} },
        complete(0),
      ]),
      [LoreEventTag.REPOSITORY_STATUS_FILE]
    );

    expect(res.events).toHaveLength(1);
    expect(
      res.eventsByType[LoreEventTag.REPOSITORY_STATUS_REVISION]
    ).toBeUndefined();
  });

  it("propagates errors thrown by the underlying iterable", async () => {
    async function* throwingStream() {
      yield { tag: LoreEventTag.REPOSITORY_STATUS_FILE, data: { path: "a" } };
      throw new Error("boom");
    }

    await expect(
      filterEvents(throwingStream() as AsyncIterable<LoreEvent>, [])
    ).rejects.toThrow("boom");
  });
});

describe("allZeros", () => {
  it("is true only for an all-zero hash", () => {
    expect(allZeros("0000")).toBe(true);
    expect(allZeros("00a0")).toBe(false);
    expect(allZeros("")).toBe(false);
  });
});
