// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as vscode from "vscode";
import { LoreFileAuditOutcome } from "../loreProvider/loreProvider";
import { LoreBlameBlock } from "./loreBlame";

export const outcomeLabel = (outcome: LoreFileAuditOutcome): string => {
  switch (outcome) {
    case LoreFileAuditOutcome.UNCOMMITTED:
      return vscode.l10n.t("Not committed");
    case LoreFileAuditOutcome.BUDGET_EXHAUSTED:
      return vscode.l10n.t("Older than the audited history");
    case LoreFileAuditOutcome.OBLITERATED:
      return vscode.l10n.t("History obliterated");
    case LoreFileAuditOutcome.BINARY_IN_HISTORY:
      return vscode.l10n.t("Binary content in history");
    case LoreFileAuditOutcome.LINK_UNAVAILABLE:
      return vscode.l10n.t("Linked repository unavailable");
    case LoreFileAuditOutcome.CONTENT_UNAVAILABLE:
      return vscode.l10n.t("Content unavailable");
    default:
      return vscode.l10n.t("Unresolved");
  }
};

const isValidDate = (date?: Date): date is Date =>
  !!date && !isNaN(date.getTime());

const pad2 = (n: number) => String(n).padStart(2, "0");

/** YYYY-MM-DD in local time; locale formats differ in width and order. */
export const formatDate = (date?: Date) =>
  isValidDate(date)
    ? `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
    : "";

/** YYYY-MM-DD HH:MM in local time, 24-hour clock. */
export const formatDateTime = (date?: Date) =>
  isValidDate(date)
    ? `${formatDate(date)} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
    : "";

export const shortHash = (hash: string) => hash.substring(0, 12);

/**
 * The full blame of a block: revision number and hash, author, date and time, and the
 * whole message. `pendingText` stands in for details that have not arrived.
 */
export const blameHoverContent = (
  block: LoreBlameBlock,
  pendingText: string
): vscode.MarkdownString => {
  const content = new vscode.MarkdownString();
  const details = block.details;
  if (!block.revision) {
    content.appendText(outcomeLabel(block.outcome));
    return content;
  }
  if (details?.revisionNumber !== undefined) {
    content.appendMarkdown(
      `**${vscode.l10n.t("Revision {0}", details.revisionNumber)}**  \n`
    );
  }
  content.appendMarkdown(`\`${block.revision}\`\n\n`);
  if (block.linked) {
    content.appendText(
      vscode.l10n.t("From linked repository {0}", block.repository)
    );
    return content;
  }
  if (!details) {
    content.appendText(pendingText);
    return content;
  }

  const byLine = [details.author, formatDateTime(details.date)]
    .filter(Boolean)
    .join(", ");
  if (byLine) {
    content.appendText(byLine);
    content.appendMarkdown("\n\n");
  }
  if (details.message) {
    content.appendText(details.message);
  }
  return content;
};
