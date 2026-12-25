import assert from "node:assert/strict";
import test from "node:test";
import {
	assertParsedBeforePat,
	assertUsageError,
	runCli,
} from "../../tests/support/cli.mjs";
import { buildWaitExitCode } from "../shared/operation-types.ts";
import { parseArgs } from "./cli.ts";

test("build wait maps completed and timeout outcomes to stable exit codes", () => {
	assert.equal(buildWaitExitCode({ timedOut: false, outcome: "succeeded" }), 0);
	assert.equal(
		buildWaitExitCode({
			timedOut: false,
			outcome: "succeeded",
			validatesHead: false,
		}),
		0,
	);
	for (const outcome of [
		"partiallySucceeded",
		"failed",
		"canceled",
		"unknown",
		"no-build",
	]) {
		assert.equal(buildWaitExitCode({ timedOut: false, outcome }), 1);
	}
	assert.equal(buildWaitExitCode({ timedOut: true, outcome: "timeout" }), 124);
	assert.equal(
		buildWaitExitCode({ timedOut: true, outcome: "succeeded" }),
		124,
	);
});

test("build wait defaults, accepts bounds, and validates its parser contract", () => {
	assertParsedBeforePat("build", "wait", "--build", "7");
	assertParsedBeforePat(
		"build",
		"wait",
		"--build=7",
		"--pr=42",
		"--interval=10",
		"--timeout",
		"86400",
	);
	for (const [args, expected] of [
		[
			["build", "wait", "--build", "7", "--interval", "9"],
			"Error: --interval must be between 10 and 3600 seconds",
		],
		[
			["build", "wait", "--build", "7", "--interval", "3601"],
			"Error: --interval must be between 10 and 3600 seconds",
		],
		[
			["build", "wait", "--build", "7", "--timeout", "9"],
			"Error: --timeout must be between 10 and 86400 seconds",
		],
		[
			["build", "wait", "--build", "7", "--timeout", "86401"],
			"Error: --timeout must be between 10 and 86400 seconds",
		],
		[
			["build", "wait", "--build", "7", "--interval"],
			"Error: --interval requires an explicit value",
		],
		[
			["build", "wait", "--build", "7", "--timeout"],
			"Error: --timeout requires an explicit value",
		],
		[
			["build", "wait", "--build", "7", "--timeout="],
			'Error: invalid --timeout "" (pass it once, as a single positive integer)',
		],
		[
			["build", "wait", "--build", "7", "--interval", "9007199254740993"],
			'Error: invalid --interval "9007199254740993" (pass it once, as a single positive integer)',
		],
		[
			["build", "wait", "--build", "7", "--timeout", "9007199254740993"],
			'Error: invalid --timeout "9007199254740993" (pass it once, as a single positive integer)',
		],
		[
			["build", "wait", "--build", "7", "--interval", "10", "--interval", "20"],
			"Error: --interval may only be passed once",
		],
		[
			["build", "wait", "--build", "7", "--timeout", "10", "--timeout", "20"],
			"Error: --timeout may only be passed once",
		],
		[
			["build", "wait", "--build", "7", "--json", "--interval", "9"],
			"Error: --interval must be between 10 and 3600 seconds",
		],
		[
			["build", "wait", "--build", "7", "--history"],
			'Error: --history is not valid for "build wait"',
		],
	])
		assertUsageError(runCli(...args), expected);
});

test("build flags parse with registry-derived types and reject missing or foreign options", () => {
	assertParsedBeforePat("build", "list", "--history");
	assertParsedBeforePat("build", "show", "--build", "7", "--full-logs");
	assertParsedBeforePat("build", "retry", "--build", "7", "--pr", "42");

	for (const command of ["show", "retry", "wait"]) {
		assertUsageError(
			runCli("build", command),
			command === "retry"
				? `Error: --build is required for "build ${command}"`
				: `Error: exactly one of --build or --latest is required for "build ${command}"`,
		);
		assertUsageError(
			runCli("build", command, "--build", "0"),
			'Error: invalid --build "0" (pass it once, as a single positive integer)',
		);
	}
	for (const [args, expected] of [
		[
			["build", "list", "--build", "7"],
			'Error: --build is not valid for "build list"',
		],
		[
			["build", "show", "--build", "7", "--history"],
			'Error: --history is not valid for "build show"',
		],
		[
			["build", "retry", "--build", "7", "--json"],
			'Error: --json is not valid for "build retry"',
		],
		[
			["build", "list", "--full-logs"],
			'Error: --full-logs is not valid for "build list"',
		],
	]) {
		assertUsageError(runCli(...args), expected);
	}
});

test("build queue accepts exactly one PR or branch target", () => {
	const byPr = parseArgs(["build", "queue", "--pr", "42"]);
	assert.deepEqual(byPr, {
		resource: "build",
		command: "queue",
		pr: 42,
		branch: undefined,
		definition: undefined,
	});
	const byBranch = parseArgs(["build", "queue", "--branch", "release/next"]);
	assert.deepEqual(byBranch, {
		resource: "build",
		command: "queue",
		pr: undefined,
		branch: "release/next",
		definition: undefined,
	});
	assert.deepEqual(
		parseArgs(["build", "queue", "--pr", "42", "--definition", "9"]),
		{
			resource: "build",
			command: "queue",
			pr: 42,
			branch: undefined,
			definition: 9,
		},
	);
	assert.deepEqual(
		parseArgs(["build", "queue", "--branch", "main", "--definition", "9"]),
		{
			resource: "build",
			command: "queue",
			pr: undefined,
			branch: "main",
			definition: 9,
		},
	);
	assertUsageError(
		runCli("build", "queue"),
		'Error: exactly one of --pr or --branch is required for "build queue"',
	);
	assertUsageError(
		runCli("build", "queue", "--pr", "42", "--branch", "main"),
		'Error: --pr and --branch are mutually exclusive for "build queue"',
	);
	assertUsageError(
		runCli("build", "queue", "--branch", ""),
		"Error: --branch must not be empty",
	);
	assertUsageError(
		runCli("build", "queue", "--definition", "9"),
		'Error: exactly one of --pr or --branch is required for "build queue"',
	);
	assertUsageError(
		runCli("build", "queue", "--pr", "42", "--definition", "0"),
		'Error: invalid --definition "0" (pass it once, as a single positive integer)',
	);
	assertUsageError(
		runCli("build", "show", "--latest", "--definition", "9"),
		'Error: --definition is not valid for "build show"',
	);
});

test("latest selection parses for show/wait and keeps help validation consistent", () => {
	for (const command of ["show", "wait"]) {
		const parsed = parseArgs(["build", command, "--latest", "--pr=42"]);
		assert.equal(parsed.latest, true);
		assert.equal(parsed.build, undefined);
		assert.equal(parsed.pr, 42);
		assert.equal(parsed.command, command);
		assert.equal(runCli("build", command, "--help").status, 0);
		assertUsageError(
			runCli("build", command, "--build=7", "--latest", "--help"),
			`Error: --build and --latest are mutually exclusive for "build ${command}"`,
		);
		assertUsageError(
			runCli("build", command, "--latest=false"),
			"Error: --latest does not take a value",
		);
	}
	assertUsageError(
		runCli("build", "list", "--latest"),
		'Error: --latest is not valid for "build list"',
	);
	assertUsageError(
		runCli("build", "retry", "--build=7", "--latest"),
		'Error: --latest is not valid for "build retry"',
	);
});
