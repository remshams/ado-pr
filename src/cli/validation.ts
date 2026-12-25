import type {
	CommandValidationRule,
	FlagName,
} from "../shared/command-contracts.ts";
import type { FlagOccurrences, FlagValues } from "./flags.ts";
import { printUsageAndExit } from "./usage.ts";

function validatePullRequestEdit(
	values: FlagValues,
	flags: readonly FlagName[],
	occurrences: FlagOccurrences,
	enforceRequired: boolean,
	route: string,
): void {
	const setDraft = values.draft === true;
	const clearDraft = values["no-draft"] === true;
	if (setDraft && clearDraft) {
		printUsageAndExit(`--draft and --no-draft cannot be used together`);
	}
	const editFlags = flags.filter((flag) => flag !== "pr");
	if (enforceRequired && !editFlags.some((flag) => occurrences.has(flag))) {
		const choices = editFlags
			.map(
				(flag, index) =>
					`${index === editFlags.length - 1 ? "or " : ""}--${flag}`,
			)
			.join(", ");
		printUsageAndExit(`${choices} is required for "${route}"`);
	}
}

function validatePullRequestBranches(values: FlagValues, route: string): void {
	for (const flag of ["source", "target"] as const) {
		if (values[flag] === "") {
			printUsageAndExit(`--${flag} requires a non-empty branch for "${route}"`);
		}
	}
}

function validatePullRequestDescription(values: FlagValues): void {
	if (values["description-file"] === "") {
		printUsageAndExit("--description-file must not be empty");
	}
	if (
		values.description !== undefined &&
		values["description-file"] !== undefined
	) {
		printUsageAndExit(
			"--description and --description-file cannot be used together",
		);
	}
}

function validateBuildWaitBounds(values: FlagValues): void {
	const interval = values.interval as number | undefined;
	const timeout = values.timeout as number | undefined;
	if (interval !== undefined && (interval < 10 || interval > 3600)) {
		printUsageAndExit(`--interval must be between 10 and 3600 seconds`);
	}
	if (timeout !== undefined && (timeout < 10 || timeout > 86400)) {
		printUsageAndExit(`--timeout must be between 10 and 86400 seconds`);
	}
}

function validateCommentLocation(values: FlagValues): void {
	const file = values.file as string | undefined;
	const line = values.line as number | undefined;
	const endLine = values["end-line"] as number | undefined;
	if (file === "") {
		printUsageAndExit(`--file must not be empty`);
	}
	if (line !== undefined && file === undefined) {
		printUsageAndExit(`--line requires --file`);
	}
	if (endLine !== undefined && line === undefined) {
		printUsageAndExit(`--end-line requires --line`);
	}
	if (endLine !== undefined && line !== undefined && endLine < line) {
		printUsageAndExit(`--end-line must be >= --line`);
	}
}

function validateCommentAttachment(values: FlagValues): void {
	const attachment = values.attachment as string | undefined;
	const name = values["attachment-name"] as string | undefined;
	if (attachment === "") {
		printUsageAndExit(`--attachment must not be empty`);
	}
	if (name === "") {
		printUsageAndExit(`--attachment-name must not be empty`);
	}
	if (name !== undefined && attachment === undefined) {
		printUsageAndExit(`--attachment-name requires --attachment`);
	}
}

const REQUIRED_FLAG_HINTS: Record<string, string> = {
	"pr reactivate":
		" (abandoned pull requests are not found from the current branch)",
};

export function validateRequiredFlag(
	flag: FlagName,
	value: FlagValues[FlagName],
	requiredFlags: ReadonlySet<FlagName>,
	enforceRequired: boolean,
	route: string,
): void {
	if (enforceRequired && requiredFlags.has(flag) && !value) {
		printUsageAndExit(
			`--${flag} is required for "${route}"${REQUIRED_FLAG_HINTS[route] ?? ""}`,
		);
	}
}

export function validateSuppliedRequiredFlags(
	values: FlagValues,
	requiredFlags: ReadonlySet<FlagName>,
	occurrences: FlagOccurrences,
	route: string,
): void {
	for (const flag of requiredFlags) {
		if (occurrences.has(flag) && !values[flag]) {
			printUsageAndExit(`--${flag} is required for "${route}"`);
		}
	}
}

function validateBuildSelection(
	values: Partial<Record<FlagName, unknown>>,
	enforceRequired: boolean,
	route: string,
): void {
	if (values.build !== undefined && values.latest === true) {
		printUsageAndExit(
			`--build and --latest are mutually exclusive for "${route}"`,
		);
	}
	if (enforceRequired && values.build === undefined && values.latest !== true) {
		printUsageAndExit(
			`exactly one of --build or --latest is required for "${route}"`,
		);
	}
}

function validatePullRequestList(values: FlagValues): void {
	if (values.reviewing === true && values.all === true) {
		printUsageAndExit(
			'--reviewing and --all are mutually exclusive for "pr list"',
		);
	}
}

function validatePullRequestDiff(values: FlagValues): void {
	if (
		values["since-iteration"] !== undefined &&
		values["since-last-review"] === true
	) {
		printUsageAndExit(
			'--since-iteration and --since-last-review are mutually exclusive for "pr diff"',
		);
	}
}

function validateBuildQueueTarget(
	values: Partial<Record<FlagName, unknown>>,
	enforceRequired: boolean,
	route: string,
): void {
	const hasPr = values.pr !== undefined;
	const hasBranch = values.branch !== undefined;
	if (hasPr && hasBranch) {
		printUsageAndExit(
			`--pr and --branch are mutually exclusive for "${route}"`,
		);
	}
	if (!hasPr && !hasBranch && enforceRequired) {
		printUsageAndExit(
			`exactly one of --pr or --branch is required for "${route}"`,
		);
	}
	if (
		hasBranch &&
		typeof values.branch === "string" &&
		values.branch.trim() === ""
	) {
		printUsageAndExit("--branch must not be empty");
	}
}

interface ValidationContext {
	values: FlagValues;
	flags: readonly FlagName[];
	occurrences: FlagOccurrences;
	enforceRequired: boolean;
	route: string;
}

export const VALIDATION_RULES: Record<
	CommandValidationRule,
	(context: ValidationContext) => void
> = {
	pullRequestEdit: ({ values, flags, occurrences, enforceRequired, route }) =>
		validatePullRequestEdit(values, flags, occurrences, enforceRequired, route),
	pullRequestBranches: ({ values, route }) =>
		validatePullRequestBranches(values, route),
	pullRequestDescription: ({ values }) =>
		validatePullRequestDescription(values),
	pullRequestList: ({ values }) => validatePullRequestList(values),
	pullRequestDiff: ({ values }) => validatePullRequestDiff(values),
	buildSelection: ({ values, enforceRequired, route }) =>
		validateBuildSelection(values, enforceRequired, route),
	buildQueueTarget: ({ values, enforceRequired, route }) =>
		validateBuildQueueTarget(values, enforceRequired, route),
	buildWaitBounds: ({ values }) => validateBuildWaitBounds(values),
	commentLocation: ({ values }) => validateCommentLocation(values),
	commentAttachment: ({ values }) => validateCommentAttachment(values),
};
