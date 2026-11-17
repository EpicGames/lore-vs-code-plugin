// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { LogOutputChannel } from "vscode";
import {
  LoreEvent,
  LoreEventTagLoreEventMap,
} from "@lore-vcs/sdk/types/events";
import { LoreEventTag, LoreLogLevel } from "@lore-vcs/sdk/types/enums";

const LORE_LIB_MESSAGE_PREFIX = "lore-lib:";

export type LoreEventsByType = Partial<{
  [K in LoreEventTag]: LoreEventTagLoreEventMap[K][];
}>;

const addEventByType = <K extends LoreEventTag>(
  eventsByType: { [P in K]?: LoreEventTagLoreEventMap[P][] },
  tag: K,
  event: LoreEventTagLoreEventMap[K]
) => {
  (eventsByType[tag] ??= []).push(event);
};

export const logLoreLibEvent = (
  event: LoreEventTagLoreEventMap[LoreEventTag.LOG],
  logger: LogOutputChannel
) => {
  if (event.data.level === LoreLogLevel.ERROR) {
    logger.debug(LORE_LIB_MESSAGE_PREFIX, event);
  } else if (event.data.level === LoreLogLevel.WARN) {
    logger.warn(LORE_LIB_MESSAGE_PREFIX, event);
  } else {
    logger.trace(LORE_LIB_MESSAGE_PREFIX, event);
  }
};

export interface LoreFilteredResults {
  eventsByType: LoreEventsByType;
  events: LoreEvent[];
  status: number;
}

export const filterEvents = async (
  iterable: AsyncIterable<LoreEvent>,
  eventTypes?: LoreEventTag[],
  logger?: LogOutputChannel
) => {
  const result: LoreFilteredResults = {
    eventsByType: {},
    events: [],
    status: -1,
  };
  const returnAllEventTypes = !eventTypes;

  for await (const event of iterable) {
    switch (event.tag) {
      case LoreEventTag.LOG:
        if (logger) {
          logLoreLibEvent(event, logger);
        }
        break;
      case LoreEventTag.COMPLETE:
        result.status = event.data.status;
        break;
      default:
        if (returnAllEventTypes || eventTypes.includes(event.tag)) {
          addEventByType(result.eventsByType, event.tag, event);
          result.events.push(event);
        }
    }
  }
  return result;
};

export const allZeros = (hash: string) => /^0+$/.test(hash);
