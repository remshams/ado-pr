# ado-pr

A TypeScript CLI, `pr.sh`, that developers' coding agents use to manage Azure DevOps pull requests, review threads and PR validation builds. Node >= 22.6 strips the types; there is no build step. The [azure-pr skill](skills/azure-pr/SKILL.md) covers installing and using it. When a CLI change makes the skill wrong or incomplete, update it in the same change.

## Architecture documentation

Start with [the architecture document](docs/architecture/architecture.md). Use the `architecture-docs` skill to change it, and update it in the same change when modules, dependencies, processes or external systems change. The [ADR index](docs/architecture/adr/README.md) records decisions.

## Design

- Keep the project small and simple. Handle realistic failure modes only, and don't harden against speculative edge cases or race conditions ([ADR 0003](docs/architecture/adr/0003-keep-the-tool-small.md)).
- Azure DevOps owns the domain. The response types, holding only the fields the tool uses, are the model. Don't add entities, repositories, a mapping layer, or interfaces and folders just to match a pattern.
- Use the words of the [domain language](docs/architecture/architecture.md#domain-language) in code, docs and command output, one word per concept.
- Parse an identifier or branch name once, where it enters the tool, into its value type, such as `BranchRef` or `HeadCommitId`. Type a closed set of states as a union in the feature module that owns it ([ADR 0010](docs/architecture/adr/0010-parse-identifiers-once-and-type-known-states.md)).
- Split code by feature. When Fallow reports a boundary violation, connect the features in `src/pr.ts` or `src/cli/`, or move what they share to `src/shared/`. A new allowed dependency needs an ADR ([ADR 0002](docs/architecture/adr/0002-organise-code-by-feature.md)).

## Checks

Run `pnpm check` before committing. CI also runs `pnpm mutation`; locally it is optional.

End-to-end tests are `src/pr-*.test.mjs` and `tests/pr-sh.test.mjs`. They run the CLI and check only what a caller can observe.

## Commits

Use Conventional Commits with one of these types: `feat`, `fix`, `refactor`, `chore`, `build`, `docs`, `perf`, `test`, `style`, `ci`, `revert`. A repository move or codebase formatting may be one commit.

## Pull requests

- Don't request CodeRabbit reviews.
- A change to the launcher `pr.sh` or to module boundaries also needs the `human review required` label.
- Merge a PR with the label only after the maintainer approves it, through a GitHub review or a message, and leave the label on. Merge a PR without it once CI passes.
