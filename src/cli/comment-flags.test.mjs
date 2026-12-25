import assert from "node:assert/strict";
import test from "node:test";
import {
	assertSuccessfulHelp,
	assertUsageError,
	parseOptions,
	runCli,
} from "../../tests/support/cli.mjs";

test("comment attachment flags are validated for create and reply", () => {
	for (const prefix of [
		["comment", "create", "--message", "x"],
		["comment", "reply", "--thread", "1", "--message", "x"],
	]) {
		assertUsageError(
			runCli(...prefix, "--attachment="),
			"Error: --attachment must not be empty",
		);
		assertUsageError(
			runCli(...prefix, "--attachment", "a.txt", "--attachment-name="),
			"Error: --attachment-name must not be empty",
		);
		assertUsageError(
			runCli(...prefix, "--attachment-name", "a.txt"),
			"Error: --attachment-name requires --attachment",
		);
	}
	assertUsageError(
		runCli(
			"comment",
			"edit",
			"--thread",
			"1",
			"--comment",
			"2",
			"--message",
			"x",
			"--attachment",
			"a.txt",
		),
		'Error: --attachment is not valid for "comment edit"',
	);
});

test("comment create preserves file line-range validation", () => {
	assertUsageError(
		runCli("comment", "create", "--message", "x", "--file", ""),
		"Error: --file must not be empty",
	);
	assertUsageError(
		runCli("comment", "create", "--message", "x", "--line", "2"),
		"Error: --line requires --file",
	);
	assertUsageError(
		runCli(
			"comment",
			"create",
			"--message",
			"x",
			"--file",
			"a.ts",
			"--end-line",
			"3",
		),
		"Error: --end-line requires --line",
	);
	assertUsageError(
		runCli(
			"comment",
			"create",
			"--message",
			"x",
			"--file",
			"a.ts",
			"--line",
			"5",
			"--end-line",
			"3",
		),
		"Error: --end-line must be >= --line",
	);
	assertUsageError(
		runCli(
			"comment",
			"create",
			"--message",
			"x",
			"--file",
			"a.ts",
			"--line",
			"-1",
		),
		'Error: invalid --line "-1" (pass it once, as a single positive integer)',
	);
});

test("resolve normalizes all supported statuses and defaults to fixed", () => {
	for (const status of ["fixed", "wontFix", "byDesign", "closed"]) {
		for (const value of [status, status.toUpperCase(), status.toLowerCase()]) {
			assert.deepEqual(
				parseOptions([
					"comment",
					"resolve",
					"--thread",
					"9",
					"--status",
					value,
				]),
				{
					resource: "comment",
					command: "resolve",
					pr: undefined,
					thread: 9,
					status,
				},
			);
		}
	}
	assert.equal(
		parseOptions(["comment", "resolve", "--thread", "9"]).status,
		"fixed",
	);
});

test("reply normalizes supported statuses and leaves the status unset by default", () => {
	for (const status of ["fixed", "wontFix", "byDesign", "closed"]) {
		assert.deepEqual(
			parseOptions([
				"comment",
				"reply",
				"--thread",
				"9",
				"--message",
				"Done",
				"--status",
				status.toUpperCase(),
			]),
			{
				resource: "comment",
				command: "reply",
				pr: undefined,
				thread: 9,
				message: "Done",
				status,
				attachment: undefined,
				attachmentName: undefined,
			},
		);
	}
	assert.equal(
		parseOptions(["comment", "reply", "--thread", "9", "--message", "Done"])
			.status,
		undefined,
	);
});

test("reply rejects statuses outside the resolution set", () => {
	for (const value of ["active", "unknown"]) {
		assertUsageError(
			runCli(
				"comment",
				"reply",
				"--thread",
				"9",
				"--message",
				"Done",
				`--status=${value}`,
			),
			`Error: invalid --status "${value}" (must be one of: fixed, wontFix, byDesign, closed)`,
		);
	}
});

test("resolve rejects invalid and missing status values", () => {
	for (const value of ["active", "pending", "unknown", ""]) {
		assertUsageError(
			runCli("comment", "resolve", "--thread", "9", `--status=${value}`),
			`Error: invalid --status "${value}" (must be one of: fixed, wontFix, byDesign, closed)`,
		);
	}
	assertUsageError(
		runCli("comment", "resolve", "--thread", "9", "--status"),
		"Error: --status requires an explicit value",
	);
	assertUsageError(
		runCli("comment", "resolve", "--help", "--status", "active"),
		'Error: invalid --status "active" (must be one of: fixed, wontFix, byDesign, closed)',
	);
});

test("reopen requires a thread and accepts only thread and PR flags", () => {
	assert.deepEqual(
		parseOptions(["comment", "reopen", "--thread", "9", "--pr", "42"]),
		{
			resource: "comment",
			command: "reopen",
			pr: 42,
			thread: 9,
		},
	);
	assert.deepEqual(parseOptions(["comment", "reopen", "--thread", "9"]), {
		resource: "comment",
		command: "reopen",
		pr: undefined,
		thread: 9,
	});
	assertUsageError(
		runCli("comment", "reopen"),
		'Error: --thread is required for "comment reopen"',
	);
	assertUsageError(
		runCli("comment", "reopen", "--thread", "9", "--status", "fixed"),
		'Error: --status is not valid for "comment reopen"',
	);
	const result = runCli("comment", "reopen", "--help");
	assertSuccessfulHelp(result);
	assert.ok(result.stderr.includes("comment reopen --thread <id> [--pr <id>]"));
});
