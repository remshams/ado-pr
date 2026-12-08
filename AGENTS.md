# ado-pr

A TypeScript CLI for developers' coding agents to manage Azure DevOps pull requests,
comments and review threads, and PR build pipelines. Node >= 22.6 strips the types;
there is no build step.

Install the launcher with `mkdir -p ~/.local/bin && ln -s <checkout>/pr.sh ~/.local/bin/pr.sh`.
Add `~/.local/bin` to PATH if your shell doesn't include it.
As an alternative, run `pnpm add --global link:<checkout>` (pnpm 10 and older:
`pnpm link --global` in the checkout). The pnpm global bin directory must be on PATH.
Run `pr.sh --help` from an Azure Repos checkout. Export `AZURE_DEVOPS_PAT` or copy
`.env.tpl` to `.env` beside `pr.sh`. The launcher accepts a literal PAT or resolves
an `op://` reference with the 1Password CLI. For help without authentication, run
`node --experimental-strip-types src/pr.ts --help`.

## Architecture documentation

Start with [the architecture document](docs/architecture/architecture.md). Use the
`architecture-docs` skill to change it, and update it in the same change when
modules, dependencies, processes or external systems change. The
[ADR index](docs/architecture/adr/README.md) records decisions.

## Domain language

The tool is a thin client over Azure DevOps, which owns the real domain. Keep these
rules and no more:

- Use the project's ubiquitous language: the words the domain uses, such as
  `pull request`, `review thread`, `comment` and `build pipeline`. Use the same
  word in code, docs, command output and conversation, and don't switch between
  synonyms for one concept.
- Split code by feature: `src/pull-requests/`, `comments/`, `builds/` and `status/`,
  with `shared/` and `cli/` beside them. The Fallow boundary zones in
  `.fallowrc.json` enforce which feature may import which (ADR 0002, ADR 0007
  for `status/`).
- Parse an identifier or branch name once, where it enters the tool, into its value
  type, such as `BranchRef` or a head or merge `CommitId`, and pass the typed value
  from there on.
- Type a closed set of states, such as a review thread status, a build status or a
  merge status, as a union in the feature module that owns it. Compare against the
  union, not raw strings.
- The response types, holding only the fields the tool uses, are the model. Don't
  add entities, aggregates, repositories or a separate mapping layer, and don't add
  layers, interfaces or folders just to match a pattern; keeping the project small
  wins.

## Development

Keep the project small and simple. Split by feature where it doesn't complicate
things. Handle realistic failure modes only; avoid speculative edge-case and
race-condition hardening.

Use pnpm. Run `pnpm check` before committing. It covers typecheck, lint, formatting,
tests and all Fallow gates with fresh V8 coverage. Mutation testing is optional locally:
`pnpm mutation` checks changed code against `origin/main`, configurable through
`MUTATION_BASE`; `pnpm mutation:all` reports the full score.

## End-to-end tests

- Write E2E tests as black-box tests. Drive the application only through its public
  interface (CLI, HTTP API, or UI) and assert only on externally observable results
  such as output, exit codes, responses, persisted files, or rendered UI.
- Do not import internal modules, call internal functions, mock internal components,
  or inspect internal state from E2E tests. Set up preconditions through the public
  interface where possible. Test harness code that starts real external dependencies
  (servers, databases, proxies) is fine.

## GitHub issues

Follow the [GitHub issue guide](docs/github-issues.md) when creating or updating an
issue. Apply the `unslop` skill to the title and body before publishing.

## Pull request descriptions

Follow the [pull request description guide](docs/pull-request-descriptions.md)
when creating or updating a PR description. Apply the `unslop` skill before
publishing it. When you open a PR, decide whether it needs the `human review required`
label, as the guide describes, and set it.

Merge a PR with the label only after the maintainer approves it, through a GitHub review
or a message. Merge a PR without the label once CI passes and its CodeRabbit review is
handled. Leave the label on after approval.

## CodeRabbit reviews

- CodeRabbit does not review pull requests automatically. Each PR gets one CodeRabbit
  review.
- Request it only when the PR is finished: your own review rounds are done, CI
  passes, and the branch is rebased onto its base. For a stack, wait until every
  layer is finished, then request one review per layer. Use
  `gh pr comment <n> --body "@coderabbitai review"`.
- Fix all actionable findings in one push and add a regression test for every fix
  that changes behavior. Reply on each thread with the commit that fixes it, or the
  reason for declining.
- Before replying, review the fix commits against the commit CodeRabbit reviewed, and
  check that each "Fixed in <sha>" reply points to a commit that addresses that
  finding.
- Do not request another review, except when a fix changes production behavior for a
  Major or Critical finding. Then request one incremental review with
  `@coderabbitai review`.
- If CodeRabbit replies that the rate limit is exceeded, wait the stated time, then
  trigger the request again. Count from when its message was posted; the number in it
  does not count down.

## Commits

- Use Conventional Commits: `<type>(<scope>): <description>`, e.g. `feat(NxSelect): ...`.
  Valid types: `feat`, `fix`, `refactor`, `chore`, `build`, `docs`, `perf`, `test`,
  `style`, `ci`, `revert`.
- Include the affected component or module name as the scope, in PascalCase.
- For e2e changes, prefix the component/module scope with `e2e-`, e.g.
  `feat(e2e-NxSelect): ...`.
- Unless instructed otherwise, commit changes in meaningful implementation chunks.
- Never mix files from different components or modules in one commit. Each commit
  must have a single component/module scope. Split changes across modules into
  separate commits. Repository moves and codebase formatting may each use one commit.
