import assert from "node:assert/strict";
import test from "node:test";
import {
	assertParsedBeforePat,
	assertSuccessfulHelp,
	assertUsageError,
	parseOptions,
	runCli,
} from "../../tests/support/cli.mjs";
import { parseArgs } from "./cli.ts";

test("--description-file is parsed for pr create and pr edit and excludes --description", () => {
	assert.equal(
		parseOptions([
			"pr",
			"create",
			"--title",
			"T",
			"--description-file",
			"pr.md",
		]).descriptionFile,
		"pr.md",
	);
	assert.equal(
		parseOptions(["pr", "edit", "--description-file", "pr.md"]).descriptionFile,
		"pr.md",
	);
	for (const command of [["create", "--title", "T"], ["edit"]]) {
		assertUsageError(
			runCli(
				"pr",
				...command,
				"--description",
				"x",
				"--description-file",
				"pr.md",
			),
			"Error: --description and --description-file cannot be used together",
		);
		assertUsageError(
			runCli("pr", ...command, "--description-file="),
			"Error: --description-file must not be empty",
		);
	}
	assertUsageError(
		runCli("pr", "show", "--description-file", "pr.md"),
		'Error: --description-file is not valid for "pr show"',
	);
});

test("pr list parses all filters and rejects mutually exclusive modes", () => {
	assert.deepEqual(
		parseOptions(["pr", "list", "--reviewing", "--target", "release/2026"]),
		{
			resource: "pr",
			command: "list",
			reviewing: true,
			all: false,
			target: "release/2026",
			json: false,
		},
	);
	assert.deepEqual(parseOptions(["pr", "list", "--all"]), {
		resource: "pr",
		command: "list",
		reviewing: false,
		all: true,
		target: undefined,
		json: false,
	});
	assertUsageError(
		runCli("pr", "list", "--reviewing", "--all"),
		'Error: --reviewing and --all are mutually exclusive for "pr list"',
	);
	assertUsageError(
		runCli("pr", "list", "--target", ""),
		'Error: --target requires a non-empty branch for "pr list"',
	);
});

test("pr diff parses an optional PR and earlier iteration", () => {
	assert.deepEqual(parseArgs(["pr", "diff"]), {
		resource: "pr",
		command: "diff",
		pr: undefined,
		sinceIteration: undefined,
		sinceLastReview: false,
		nameOnly: false,
		json: false,
	});
	assert.deepEqual(
		parseArgs(["pr", "diff", "--pr", "42", "--since-iteration", "3"]),
		{
			resource: "pr",
			command: "diff",
			pr: 42,
			sinceIteration: 3,
			sinceLastReview: false,
			nameOnly: false,
			json: false,
		},
	);
	assertUsageError(
		runCli("pr", "diff", "--since-iteration", "0"),
		'Error: invalid --since-iteration "0" (pass it once, as a single positive integer)',
	);
	assertUsageError(
		runCli("pr", "show", "--since-iteration", "2"),
		'Error: --since-iteration is not valid for "pr show"',
	);
});

test("pr diff parses --since-last-review, --name-only and --json together", () => {
	assert.deepEqual(
		parseArgs(["pr", "diff", "--since-last-review", "--name-only", "--json"]),
		{
			resource: "pr",
			command: "diff",
			pr: undefined,
			sinceIteration: undefined,
			sinceLastReview: true,
			nameOnly: true,
			json: true,
		},
	);
	assertUsageError(
		runCli("pr", "diff", "--since-last-review", "--since-iteration", "2"),
		'Error: --since-iteration and --since-last-review are mutually exclusive for "pr diff"',
	);
	assertUsageError(
		runCli("pr", "status", "--name-only"),
		'Error: --name-only is not valid for "pr status"',
	);
});

test("pr edit requires an explicit change and supports setting or clearing draft", () => {
	assertUsageError(
		runCli("pr", "edit"),
		'Error: --description, --description-file, --target, --draft, --no-draft, --image, --remove-image, --reviewer, or --remove-reviewer is required for "pr edit"',
	);
	assertUsageError(
		runCli("pr", "edit", "--target", ""),
		'Error: --target requires a non-empty branch for "pr edit"',
	);
	assertUsageError(
		runCli("pr", "edit", "--description"),
		"Error: --description requires an explicit value",
	);
	assertUsageError(
		runCli("pr", "edit", "--draft", "--no-draft"),
		"Error: --draft and --no-draft cannot be used together",
	);
	assertUsageError(
		runCli("pr", "create", "--title", "x", "--no-draft"),
		'Error: --no-draft is not valid for "pr create"',
	);

	for (const args of [
		["pr", "edit", "--description", ""],
		["pr", "edit", "--description="],
		["pr", "edit", "--description", "-"],
		["pr", "edit", "--draft"],
		["pr", "edit", "--no-draft"],
		["pr", "edit", "--target", "main"],
		["pr", "edit", "--image", "flow.png", "--image", "arch.png"],
		["pr", "edit", "--remove-image", "old.png", "--remove-image", "older.png"],
		[
			"pr",
			"edit",
			"--reviewer",
			"Ada Lovelace",
			"--reviewer",
			"grace@example.test",
		],
		["pr", "edit", "--remove-reviewer", "Old Reviewer"],
	]) {
		assertParsedBeforePat(...args);
	}
});

test("pr attach parses its path and optional attachment name", () => {
	assert.deepEqual(
		parseOptions([
			"pr",
			"attach",
			"change.patch",
			"--pr",
			"42",
			"--name",
			"change.txt",
		]),
		{
			resource: "pr",
			command: "attach",
			path: "change.patch",
			pr: 42,
			name: "change.txt",
		},
	);
	assert.deepEqual(parseOptions(["pr", "attach", "change.patch"]), {
		resource: "pr",
		command: "attach",
		path: "change.patch",
		pr: undefined,
		name: undefined,
	});
	assertUsageError(
		runCli("pr", "attach"),
		'Error: a file path is required for "pr attach"',
	);
	assertUsageError(
		runCli("pr", "attach", "one.patch", "two.patch"),
		'Error: unexpected positional argument "two.patch"',
	);
	assertSuccessfulHelp(runCli("pr", "attach", "--help"));
});

test("pr complete requires a merge strategy and parses its options", () => {
	assert.deepEqual(
		parseOptions(["pr", "complete", "--merge-strategy", "squash"]),
		{
			resource: "pr",
			command: "complete",
			pr: undefined,
			mergeStrategy: "squash",
			deleteSourceBranch: false,
			auto: false,
		},
	);
	for (const mergeStrategy of ["merge", "squash", "rebase", "rebase-merge"]) {
		assert.deepEqual(
			parseOptions([
				"pr",
				"complete",
				"--pr",
				"42",
				"--merge-strategy",
				mergeStrategy.toUpperCase(),
				"--delete-source-branch",
				"--auto",
			]),
			{
				resource: "pr",
				command: "complete",
				pr: 42,
				mergeStrategy,
				deleteSourceBranch: true,
				auto: true,
			},
		);
	}
	assertUsageError(
		runCli("pr", "complete"),
		'Error: --merge-strategy is required for "pr complete"',
	);
	assertUsageError(
		runCli("pr", "complete", "--auto"),
		'Error: --merge-strategy is required for "pr complete"',
	);
	assertUsageError(
		runCli("pr", "complete", "--merge-strategy", "noFastForward"),
		'Error: invalid --merge-strategy "noFastForward" (must be one of: merge, squash, rebase, rebase-merge)',
	);
	assertUsageError(
		runCli("pr", "complete", "--merge-strategy"),
		"Error: --merge-strategy requires an explicit value",
	);
	assertUsageError(
		runCli("pr", "complete", "--merge-strategy", "squash", "--yes"),
		'Error: unknown option "--yes"',
	);
	assertUsageError(
		runCli("pr", "edit", "--auto"),
		'Error: --auto is not valid for "pr edit"',
	);
	assertSuccessfulHelp(runCli("pr", "complete", "--help"));
});

test("pr status parses an optional PR and --json, and rejects flags it does not use", () => {
	assert.deepEqual(parseOptions(["pr", "status", "--pr", "42"]), {
		resource: "pr",
		command: "status",
		pr: 42,
		json: false,
	});
	assert.deepEqual(parseOptions(["pr", "status", "--json"]), {
		resource: "pr",
		command: "status",
		pr: undefined,
		json: true,
	});
	assertUsageError(
		runCli("pr", "status", "--history"),
		'Error: --history is not valid for "pr status"',
	);
	assertSuccessfulHelp(runCli("pr", "status", "--help"));
});

test("vote requires a valid vote and accepts any case", () => {
	assertUsageError(
		runCli("pr", "vote"),
		'Error: --vote is required for "pr vote"',
	);
	assertUsageError(
		runCli("pr", "vote", "--vote", "maybe"),
		'Error: invalid --vote "maybe" (must be one of: approve, approve-with-suggestions, wait, reject, reset)',
	);
	assertUsageError(
		runCli("pr", "vote", "--vote", "approve", "--status", "fixed"),
		'Error: --status is not valid for "pr vote"',
	);
	assert.deepEqual(
		parseOptions(["pr", "vote", "--vote", "Wait", "--pr", "7"]),
		{
			resource: "pr",
			command: "vote",
			pr: 7,
			vote: "wait",
		},
	);
	assert.equal(parseOptions(["pr", "vote", "--vote", "approve"]).pr, undefined);
});

test("abandon takes an optional PR and reactivate requires one", () => {
	assert.deepEqual(parseOptions(["pr", "abandon"]), {
		resource: "pr",
		command: "abandon",
		pr: undefined,
	});
	assert.equal(parseOptions(["pr", "abandon", "--pr", "7"]).pr, 7);
	assert.deepEqual(parseOptions(["pr", "reactivate", "--pr", "7"]), {
		resource: "pr",
		command: "reactivate",
		pr: 7,
	});
	assertUsageError(
		runCli("pr", "reactivate"),
		'Error: --pr is required for "pr reactivate" (abandoned pull requests are not found from the current branch)',
	);
});

test("pr attach uses a numeric-looking path as typed", () => {
	for (const path of ["0123", "1.10"]) {
		assert.equal(parseOptions(["pr", "attach", path]).path, path);
	}
});

test("pr create rejects an empty source or target branch", () => {
	for (const flag of ["--source", "--target"]) {
		assertUsageError(
			runCli("pr", "create", "--title", "T", flag, ""),
			`Error: ${flag} requires a non-empty branch for "pr create"`,
		);
	}
});
