// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { LoreEventTag, LoreMetadataType } from "@lore-vcs/sdk/types/enums";
import { LoreEvent } from "@lore-vcs/sdk/types/events";
import { parseRevisionDetails } from "../loreProvider/loreLibParsers";

const revisionInfo = {
  tag: LoreEventTag.REVISION_INFO,
  data: { revision: "r1", revisionNumber: 7 },
};

const metadata = (key: string, value: string) => ({
  tag: LoreEventTag.METADATA,
  data: { key, value: { tag: LoreMetadataType.STRING, data: value } },
});

const authorOf = (...keys: [string, string][]) =>
  parseRevisionDetails([
    revisionInfo,
    ...keys.map(([key, value]) => metadata(key, value)),
  ] as unknown as LoreEvent[])?.authorId;

describe("parseRevisionDetails author", () => {
  it("prefers authored-by over merged-by and created-by", () => {
    expect(
      authorOf(
        ["created-by", "service"],
        ["merged-by", "merger"],
        ["authored-by", "author"]
      )
    ).toBe("author");
  });

  it("uses merged-by rather than the service account that created a merge", () => {
    expect(authorOf(["created-by", "service"], ["merged-by", "merger"])).toBe(
      "merger"
    );
  });

  it("falls back to created-by for a direct commit", () => {
    expect(authorOf(["created-by", "committer"])).toBe("committer");
  });
});
