<!-- Mirrors Lore SECURITY.md §"Reporting a vulnerability" as of 2026-11 -->

# Security policy

**Do not open a public GitHub Issue, Discussion, or pull request to report a
security vulnerability.** Public disclosure before a fix is available puts every
user of the extension at risk.

## Reporting a vulnerability

Report through Epic Games' security channels:

- **Primary — Epic Games HackerOne program:** https://hackerone.com/epicgames
- **Alternative — email:** security@epicgames.com

Use the subject line "Lore for Visual Studio Code security" when reporting by email.

## Safe harbor

Epic doesn't pursue legal action against researchers acting in good faith under this policy.

## What to include

- A description of the vulnerability and how it can be exploited
- Step-by-step reproduction, or a minimal repository or workspace that reproduces it
- The affected extension version (shown on the extension's page in the Extensions view)
- Your Visual Studio Code version, OS and CPU architecture
- Impact assessment — what can an attacker do?
- Your name and affiliation for credit (or note if you prefer anonymity)

## Scope

This file covers Lore for Visual Studio Code, including:

- The extension's handling of repository content, file paths and `lore:` URIs
- Authentication and credential handling in the extension
- Behaviour in untrusted workspaces
- Content the extension renders from repositories or servers, such as commit messages and file names

Vulnerabilities in Lore itself — the Lore CLI, Lore Server, or the Lore SDK the
extension is built on — are also in scope; mention which component is affected.
Report vulnerabilities in Visual Studio Code itself to Microsoft.

## Response, disclosure, supported versions, and bug bounty

The full response timeline, disclosure policy, supported-version policy, and
bug bounty terms are governed by the Lore project security policy and apply
uniformly to the extension:

→ [Lore SECURITY.md](https://github.com/EpicGames/lore/blob/main/SECURITY.md)

If you do not receive an acknowledgement within 7 business days, follow up at
security@epicgames.com with "Lore for Visual Studio Code security" in the subject line.
