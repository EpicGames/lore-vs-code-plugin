# Lore Enhancement Proposals

This directory holds **Lore Enhancement Proposals (LEPs)** for Lore for Visual Studio Code. An LEP is where a design is discussed and agreed before implementation starts. An LEP is required for designs needing agreement from affected teams or owners, such as contested approaches or shared contract changes. LEPs are reviewed and accepted before implementation and are binding. Architecture decision records (ADRs) record narrow decisions made during or after implementation, linking to a parent LEP when relevant.

Without a need for separate design approval, specs and plans are enough, regardless of size. Work within an accepted LEP needs no new proposal unless the design changes.

Examples that need an LEP: renaming or removing commands and settings users rely on, or raising the minimum Visual Studio Code version. Examples that do not: fixing a decoration on the wrong file, refactoring a provider, implementing an agreed view, or adding a diagnostic or developer setting, even when detailed specs are needed.

## Proposals

- [Adopt Lore Enhancement Proposals](2026-09-29-adopt-lore-enhancement-proposals.md)

## Lifecycle

LEPs use a three-state lifecycle:

- **Draft** - being authored or under review.
- **Accepted** - approved; implementation may proceed.
- **Rejected** - evaluated and not pursued. Rejected LEPs stay in-tree as historical record.

Filenames follow the `YYYY-MM-DD-kebab-name.md` convention. Authors open a pull request for review, and the discussion happens there. On merge, the proposal records the Accepted or Rejected outcome. A withdrawn draft's pull request can be closed without merging. Use `replaces` and `superseded-by` to link replacement proposals.

## How to write an LEP

Copy [`lep-template.md`](lep-template.md) to `YYYY-MM-DD-<your-slug>.md` in this directory and fill each section, using the rules below as a guide. Add your proposal to the Proposals list above. Open a pull request when you're ready - reviewers will look for the same things.

### Throughout the proposal

These apply across every section.

- **Active voice.** Write "this proposal rejects approach X", not "approach X was rejected"; "Lore writes the new version", not "the new version is written by Lore". Past-participle adjectives ("the upgraded client", "the proposed design") are fine.
- **Public citations.** LEPs are public. Support every factual claim either with a public link (RFC, code path in the public source tree, a public ADR, an upstream project doc) or by capturing the relevant detail inline. Internal-only resources (internal tickets, chat threads, internal wikis) can't be shared externally and shouldn't be included in the LEP - they don't substitute for support in the body. Set the `discussion` frontmatter field to the pull request where the LEP is reviewed. Proposals reviewed before the repository was public keep a redacted reference to the internal review in the form `https://<hostname>/<review number>`.
- **Ground every claim.** If you can't back something up with research, prior discussion, or the proposal itself, leave it out rather than filling space.

### Summary

- One paragraph.
- Written for a reader unfamiliar with the area.

### Motivation

- Describe the problem this solves and why it matters now: the incident, limitation, user need, or external pressure that prompted the proposal.
- Stay on the problem. Save the solution for Proposed Design.

### Goals / Non-Goals

- Goals are the outcomes you want this proposal to achieve. Each one should be addressed in Proposed Design.
- Non-Goals are adjacent problems explicitly out of scope. They're useful when scope creep comes up during review.
- Skip toothless Non-Goals - items so obvious nobody would expect them.

### Proposed Design

- Aim for the level of detail that makes the case for your Goals. Implementation detail belongs in a downstream spec.
- For each Goal, point to the part of the design that addresses it. If a Goal has no matching design, either move it to Non-Goals or extend the design.
- Every problem you raised in Motivation should be addressed somewhere here. Design content that traces back to neither a Motivation problem nor a Goal is probably over-scoped.

### Compatibility

If your proposal touches an external surface, answer the questions below. They are what a proposal answers, not what makes one necessary: touching a surface listed here is only a reason to write an LEP when the change needs agreement. Use `N/A` when a sub-section doesn't apply (a short reason after the dash helps reviewers but isn't required). Add custom sub-sections for any other compatibility surface your proposal touches (configuration formats, environment variables, third-party library APIs, plugin interfaces).

- **Commands and menus** - What command identifiers change, and what moves between menus or submenus? Command ids are public: users bind keys to them and other extensions invoke them.
- **Settings** - What `lore-vs-code.*` configuration properties are added, renamed, retyped or removed? What happens to a user whose `settings.json` carries the old key or value? Diagnostic and developer settings are exempt: they exist to investigate a problem, carry no compatibility promise, and can be added or dropped without a proposal.
- **VS Code API and minimum version** - Does the change require a newer `engines.vscode` floor, and which users lose the extension by upgrading? Does it depend on a proposed API?
- **Lore SDK and repository state** - Does the change require a different `@lore-vcs/sdk` version, or alter the `lore:` URI scheme or the repository state the extension reads and writes? Can an older installed version still read a repository the new one has touched?
- **Packaging and localization** - What changes in the published extension: VSIX contents, bundled third-party licenses, or `package.nls.*` string keys? A removed or renamed key leaves every locale stale.

Identify the clients and integrations affected by each change.

When a sub-section isn't `N/A`, be concrete - specific bits, specific commands, specific protocol fields. Vague answers like "there will be some impact" don't give reviewers much to work with.

### Non-Functional Considerations

For each property below, answer the question. If your proposal preserves the property, say so in a line. If it changes the property, name the impact and how the design handles it. Add custom sub-sections for any other non-functional concern (latency, throughput, durability, ordering guarantees, backpressure, error budgets).

- **Editor responsiveness and large repositories** - Does the work block the extension host or the editor on large diffs, long histories and large repositories?
- **Memory and background work** - How do memory and background work grow with repository size, and how does the design interact with the existing thread, file-concurrency and branch diff cache limits?
- **Concurrent operations** - What happens when status polling, user commands and background refreshes overlap, or another client changes the repository?
- **Failure recovery** - What happens after a failed SDK call, an unreachable remote or an operation interrupted by a window reload? Can users retry without losing or duplicating work?
- **Accessibility** - Can users complete the affected workflow with a keyboard and assistive technology? Do new views, decorations and colors carry accessible names and sufficient contrast in both themes?

### Migration Plan

- Needed when any Compatibility sub-section flags a breaking change.
- Name the transition phases (e.g. dark launch, early transition, late transition).
- For each phase, describe the read/write compatibility matrix and the tooling, flags, telemetry, and operational guidance users will need. Installed extensions update on their own schedule, so assume old and new versions run against the same repository.
- Cover rollback: what observable signal triggers it, and what state is recoverable.
- If no breaking changes are involved, write `N/A - no breaking changes, no migration required.`

### Security Considerations

- Whether this changes the trust model, including behaviour in an untrusted workspace.
- Whether malicious requests, repository content or rendered user content can abuse the new behavior.
- Whether any new data is integrity- or confidentiality-sensitive.
- If your proposal has no security implications, say so and explain why - bare `N/A` isn't enough.

### Privacy Considerations

- What new user data, identifiers, file paths, or metadata become visible to other parties - server operators, peers, telemetry pipelines, logs.
- Whether the change affects the ability to delete, redact, or expire data.
- If your proposal has no privacy implications, say so and explain why - bare `N/A` isn't enough.

### Risks and Assumptions

Use two sub-headed lists.

- **Assumptions** - premises that, if wrong, would invalidate the proposal. Each carries an `_invalidated if:_` clause.
- **Risks** - things that could go wrong even if the assumptions hold. Each carries a `_mitigation:_` clause (or explicit acceptance).
- Keep these specific to your proposal. Generic risks like "this could have unexpected interactions" or "performance might be worse" don't add much.

### Drawbacks

- Real costs of this approach.
- Not premises that could be wrong (those are Assumptions). Not failure modes (those are Risks).
- One sentence each.
- Skip generic hedges like "more code to maintain" or "may require documentation updates".

### Alternatives Considered

- At least two alternatives, each with a concrete reason for rejection.
- Include the status quo if it's relevant.
- "This would be harder" isn't a reason - be specific about what makes the chosen approach better.

### Prior Art

- How other source control extensions and clients handle this problem, what's worth borrowing, and what's worth avoiding.
- Optional - leave the section out if no precedent applies.

### Unresolved Questions

- Open questions to resolve during review.
- Empty (or down to follow-up tickets) by the time the LEP is `Accepted`.
