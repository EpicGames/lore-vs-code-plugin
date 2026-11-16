---
lep: 2026-09-29-adopt-lore-enhancement-proposals
title: Adopt Lore Enhancement Proposals for the Lore VS Code extension
authors:
  - Kris Bulman
status: Accepted
created: 2026-09-29
updated: 2026-11-09
discussion: https://<hostname>/28
---

# Adopt Lore Enhancement Proposals for the Lore VS Code extension

## Summary

We propose adopting Lore Enhancement Proposals (LEPs) for design review before implementation in the Lore VS Code extension. LEPs replace human-readable technical design proposals and the RFC workflow; RFCs are retired as a separate proposal type. We will use Lore's proposal format and Draft, Accepted and Rejected states, with checklists adapted for this repo. LEPs will define the agreed design; PRDs supply product requirements, ADRs record narrow architecture decisions made during or after implementation, and specs and plans describe implementation.

## Motivation

This repository records no design documents, so a design is agreed in a pull request or not recorded at all. Reviewers need a consistent place to discuss a design, its alternatives and its effect on users before implementation begins. The extension also contributes commands, settings and a URI scheme that users and other extensions depend on, and installed versions update on their own schedule, so changes to those surfaces need agreement before implementation rather than after.

Contributors should be able to understand decisions without Epic access. Lore already has a [proposal process](https://github.com/EpicGames/lore/blob/main/docs/proposals/README.md) we can use, with public citations and explicit compatibility, migration, security and privacy sections.

## Goals / Non-Goals

### Goals

- Review changes that meet the LEP bar before implementation, with a recorded acceptance or rejection.
- Give authors and reviewers the same format and vocabulary as Lore, adapted for our extension and its contributed surfaces.
- Keep proposals and their reasoning readable by future external contributors.
- Give each document type a defined home in the repo.

### Non-Goals

- Replace PRDs, ADRs or AI-generated implementation specs and plans with LEPs.
- Add authoring skills, automated structure checks or extra lifecycle states.
- Record decisions already shipped, adopt the process for other Lore clients, or change authoring tools in this proposal.

## Proposed Design

We will add a README and template under `docs/proposals/`, adapting Lore's compatibility and non-functional checklists for our extension and its contributed surfaces. Diagnostic and developer settings are exempt from the settings checklist: they exist to investigate a problem, carry no compatibility promise, and can be added or dropped without a proposal. Authors copy the template to `YYYY-MM-DD-<slug>.md` and open a pull request. An LEP starts as Draft; on merge it records Accepted or Rejected. Acceptance is binding and required before implementation. Both outcomes remain in the repo. Authors can withdraw drafts by closing their pull requests; replacement proposals use `replaces` and `superseded-by`. People and agents follow the README; we add no skill.

An LEP is required for designs needing agreement from affected teams or owners, such as contested approaches or shared contract changes. Without a need for separate design approval, specs and plans are enough, regardless of size. Work within an accepted LEP needs no new proposal unless the design changes. Proposals support factual claims with public sources or enough detail in the body to assess them; internal review links belong in `discussion`. The document layout is below. `docs/requirements/` and `docs/decisions/` are created with their first document.

- **PRD**: what users need and why, not how
  - Repo: `docs/requirements/<project>-prd.md`
  - When a proposed change meets the LEP bar, its PRD informs an LEP that must be accepted before implementation
- **LEP**: the design proposal for changes that meet the LEP bar
  - Repo: `docs/proposals/YYYY-MM-DD-<slug>.md`
  - Describes compatibility, rollout and alternatives considered
- **ADR**: records a narrow ruling made during or after implementation, often under an LEP. ADRs continue.
  - Repo: `docs/decisions/<NNNNN>-<slug>.md`
- **Spec and plan**: AI feature design and execution below the LEP bar
  - Repo: not committed; agents may use local working copies

## Compatibility

- **Commands and menus:** N/A - no command identifiers, menus or submenus change.
- **Settings:** N/A - no `lore-vscode.*` configuration properties change.
- **VS Code API and minimum version:** N/A - the `engines.vscode` floor is unchanged and the proposal depends on no API.
- **Lore SDK and repository state:** N/A - no SDK version, URI scheme or repository state changes.
- **Packaging and localization:** N/A - `docs/` is repository documentation and is not published in the extension. No string keys change.

## Non-Functional Considerations

- **Editor responsiveness and large repositories:** Unchanged; no runtime code changes.
- **Memory and background work:** Unchanged; no new allocations, watchers or background tasks.
- **Concurrent operations:** Unchanged; no command or event handling changes.
- **Failure recovery:** Unchanged; no recovery, connection or update handling changes.
- **Accessibility:** Unchanged in the extension. Proposals use headings, lists and descriptive links.

## Migration Plan

N/A - no breaking changes, no migration required. This repository has no existing design documents to move.

After acceptance, technical proposals that meet the approval bar will use LEPs. A separate follow-up will add pull request guidance to prompt LEP use and suggest ADRs for narrow architecture decisions, linking a parent LEP when relevant.

## Security Considerations

This proposal changes no runtime trust boundary or authentication path. Proposal authors must keep credentials and confidential material out of documents intended for public release. A public citation rule does not authorize publishing private source material.

## Privacy Considerations

LEPs include author identifiers and review references in frontmatter. Authors should use an identifier suitable for publication and avoid including personal data from internal discussions. This process adds no collection of application user data.

## Risks and Assumptions

**Assumptions**

- **Assumption:** Reviewers apply the LEP bar before implementation. _invalidated if:_ changes meeting it routinely land without an accepted proposal.

**Risks**

- **Risk:** Authors write an LEP for every small change, in a repo where most changes need none. _mitigation:_ apply the stated LEP bar and keep narrower decisions on the ADR or spec path.

## Drawbacks

- Authors and reviewers must prepare and resolve a proposal before implementing changes that meet the LEP bar.
- We must maintain our README and template as Lore's guidance evolves.

## Alternatives Considered

### Keep recording design in pull request descriptions

_Rejected because:_ a pull request description is tied to one change, is not indexed, and has no status, so a reader cannot tell an agreed design from a discarded one. It requires no compatibility, migration, security or privacy analysis.

### Adopt LEPs with authoring and review skills

_Rejected because:_ the README already provides the authoring rules, and reviewers can check the format directly. We do not need additional skills to introduce the process.

### Share one template with the other Lore clients

_Rejected because:_ the checklists are the substance of the format, and this repo shares almost no surfaces with a web application or a desktop client. A shared file would read as `N/A` in most sections for every repo using it.

## Prior Art

Lore introduced its process through a [founding LEP](https://github.com/EpicGames/lore/blob/main/docs/proposals/2026-04-27-lore-enhancement-proposals.md), README and template. This proposal follows that structure, adapts the checklists for the extension, and omits the authoring and review skills. The [Lore README](https://github.com/EpicGames/lore/blob/main/docs/proposals/README.md) defines the section guidance and public citation rules we adopt. Retiring our RFC workflow and keeping AI specs and plans out of the repository are our adaptations.

## Unresolved Questions

None.
