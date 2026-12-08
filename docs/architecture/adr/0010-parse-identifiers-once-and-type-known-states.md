# 0010: parse identifiers once and type known states

## Status

Accepted

## Date

2026-12-08

## Context

ado-pr is a thin client over Azure DevOps, which owns the real domain. The code
used a full tactical Domain-Driven Design vocabulary: application and domain
services, an anti-corruption layer, entities and aggregates. For about 10,000
lines, most of that added words without adding safety. Some real mistakes did go
untyped: three copies turned a branch name into `refs/heads/<name>`, the PR head
and the merge commit were both plain strings although builds must match the right
one ([ADR 0006](0006-match-builds-to-the-pr-head.md),
[ADR 0009](0009-build-wait-follows-the-pr-head.md)), and states such as a build
status were compared as raw strings, some lowercased first.

## Decision

Keep only this part of DDD:

- Organise code by feature ([ADR 0002](0002-organise-code-by-feature.md)) and use one
  word per concept in code, docs and output.
- Parse an identifier or branch name once, where it enters the tool, into a value
  type, and pass the typed value. `BranchRef` in `src/shared/` turns a branch name
  into a full ref and back. `HeadCommitId` and `MergeCommitId` in
  `src/pull-requests/` are branded strings that can't be swapped.
- Type each closed set of states as a union in the feature module that owns it: the
  review thread status in `comments/`, the build status and result in `builds/`, and
  the pull request state, merge status and reviewer vote in `pull-requests/`. Where
  the code accepted any casing before, a `find*` function matches the union ignoring
  case. An unknown value gives undefined, so it is handled as before.
- Response types that hold only the fields the tool uses are the model. Their
  fields carry these types directly. There is no separate mapping layer.

Drop entities, aggregates, repositories, domain events, bounded-context maps,
specification objects and a blanket anti-corruption layer.

## Consequences

The compiler catches a swapped head and merge commit, a misspelled state and a
missing `refs/heads/` prefix. Docs describe modules by what their code does instead
of by DDD role. Response field types state what Azure documents, not what was
checked at runtime, so an unexpected value from Azure still reaches the code. The
`find*` functions and the existing comparisons handle that the same way as before.
Timeline record results and policy evaluation statuses are still plain strings.
