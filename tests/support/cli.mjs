import assert from "node:assert/strict";
import { mock } from "node:test";
import { getPat, parseArgs } from "../../src/cli/cli.ts";

const usageFirstLine =
	"Usage: pr.sh pr list [--reviewing | --all] [--target <branch>] [--json]";
export const missingPatError =
	"Error: AZURE_DEVOPS_PAT is not set. Export it before running pr.ts, or configure it in .env and run pr.sh.\n";

export function captureCli(args, pat) {
	const stdout = [];
	const stderr = [];
	const exited = new Error("CLI exited");
	let status;
	let options;
	const previousPat = process.env.AZURE_DEVOPS_PAT;
	if (pat === undefined) delete process.env.AZURE_DEVOPS_PAT;
	else process.env.AZURE_DEVOPS_PAT = pat;
	const logMock = mock.method(console, "log", (...values) => {
		stdout.push(`${values.join(" ")}\n`);
	});
	const errorMock = mock.method(console, "error", (...values) => {
		stderr.push(`${values.join(" ")}\n`);
	});
	const exitMock = mock.method(process, "exit", (code) => {
		status = code;
		throw exited;
	});
	try {
		options = parseArgs(args);
		getPat();
	} catch (error) {
		if (error !== exited) throw error;
	} finally {
		exitMock.mock.restore();
		errorMock.mock.restore();
		logMock.mock.restore();
		if (previousPat === undefined) delete process.env.AZURE_DEVOPS_PAT;
		else process.env.AZURE_DEVOPS_PAT = previousPat;
	}
	return { status, stdout: stdout.join(""), stderr: stderr.join(""), options };
}

export function runCli(...args) {
	return captureCli(args);
}

export function parseOptions(args) {
	const result = captureCli(args, "literal-token");
	assert.equal(result.status, undefined, result.stderr);
	assert.equal(result.stderr, "");
	return result.options;
}

function firstLine(output) {
	return output.split(/\r?\n/, 1)[0];
}

export function assertUsageError(result, expectedError) {
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.equal(firstLine(result.stderr), expectedError);
	assert.ok(
		result.stderr.startsWith(`${expectedError}\n\n${usageFirstLine}\n`),
	);
}

export function assertParsedBeforePat(...args) {
	const result = runCli(...args);
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, missingPatError);
}

export function assertSuccessfulHelp(result) {
	assert.equal(result.status, 0);
	assert.equal(result.stdout, "");
	assert.equal(firstLine(result.stderr), usageFirstLine);
}
