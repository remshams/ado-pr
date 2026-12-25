import minimist from "minimist";
import {
	BOOLEAN_FLAG_NAMES,
	COMMAND_REGISTRY,
	type CommandId,
	type CommandValidationRule,
	type FlagName,
	getCommandId,
	isResourceName,
	type ParsedCommandFlags,
	type ResourceName,
	STRING_FLAG_NAMES,
} from "../shared/command-contracts.ts";
import { buildCliOptions } from "./command-options.ts";
import { formatResourceHelp } from "./command-registry.ts";
import {
	type FlagOccurrence,
	type FlagOccurrences,
	parseFlagValue,
	scanFlags,
	validateKnownFlags,
	validateRouteFlags,
} from "./flags.ts";
import type { CliOptions } from "./operation-types.ts";
import { printUsageAndExit } from "./usage.ts";
import {
	VALIDATION_RULES,
	validateRequiredFlag,
	validateSuppliedRequiredFlags,
} from "./validation.ts";

/** `pr.sh <resource> --help` shows the resource's commands; without --help it's a usage error. */
function printResourceHelpAndExit(
	resource: ResourceName,
	scanned: FlagOccurrence[],
): never {
	const onlyHelp = scanned.length === 1 && scanned[0].name === "help";
	printUsageAndExit(
		onlyHelp ? undefined : `a command is required for resource "${resource}"`,
		formatResourceHelp(resource),
	);
}

function getAttachPath(
	positional: string[],
	isAttachCommand: boolean,
	hasHelp: boolean,
): string | undefined {
	const maxPositionalArguments = isAttachCommand ? 3 : 2;
	if (positional.length > maxPositionalArguments) {
		printUsageAndExit(
			`unexpected positional argument "${positional[maxPositionalArguments]}"`,
		);
	}
	const path = isAttachCommand ? positional[2] : undefined;
	if (isAttachCommand && !path && !hasHelp)
		printUsageAndExit('a file path is required for "pr attach"');
	return path;
}

function parseCommandFlags<Id extends CommandId>(
	commandId: Id,
	route: string,
	occurrences: FlagOccurrences,
	enforceRequired: true,
): ParsedCommandFlags<Id>;
function parseCommandFlags<Id extends CommandId>(
	commandId: Id,
	route: string,
	occurrences: FlagOccurrences,
	enforceRequired: false,
): void;
function parseCommandFlags<Id extends CommandId>(
	commandId: Id,
	route: string,
	occurrences: FlagOccurrences,
	enforceRequired: boolean,
): ParsedCommandFlags<Id> | undefined {
	const definition = COMMAND_REGISTRY[commandId];
	const values: Partial<
		Record<FlagName, string | string[] | number | boolean>
	> = {};
	const requiredFlags = new Set<FlagName>(
		"requiredFlags" in definition ? definition.requiredFlags : [],
	);

	for (const flag of definition.flags) {
		values[flag] = parseFlagValue(occurrences, flag);
		validateRequiredFlag(
			flag,
			values[flag],
			requiredFlags,
			enforceRequired,
			route,
		);
	}
	if (!enforceRequired)
		validateSuppliedRequiredFlags(values, requiredFlags, occurrences, route);

	const validationRules: readonly CommandValidationRule[] =
		"validationRules" in definition ? definition.validationRules : [];
	for (const rule of validationRules)
		VALIDATION_RULES[rule]({
			values,
			flags: definition.flags,
			occurrences,
			enforceRequired,
			route,
		});

	if (enforceRequired) {
		return values as ParsedCommandFlags<Id>;
	}
}

export function parseArgs(args: string[] = process.argv.slice(2)): CliOptions {
	const scanned = scanFlags(args);
	validateKnownFlags(scanned);

	if (args.length === 1 && scanned[0]?.name === "help") {
		printUsageAndExit();
	}

	const argv = minimist(args, {
		// "_" keeps positional arguments as typed; otherwise the path 0123 becomes 123.
		string: [...STRING_FLAG_NAMES, "_"],
		boolean: [...BOOLEAN_FLAG_NAMES],
		alias: { h: "help" },
	});
	const positional = argv._;
	const resource = positional[0];
	const command = positional[1];

	if (!resource) {
		printUsageAndExit("a resource and command are required");
	}
	if (!isResourceName(resource)) {
		printUsageAndExit(`unknown resource "${resource}"`);
	}
	if (!command) {
		printResourceHelpAndExit(resource, scanned);
	}
	const isAttachCommand = resource === "pr" && command === "attach";
	const attachPath = getAttachPath(
		positional,
		isAttachCommand,
		scanned.some((occurrence) => occurrence.name === "help"),
	);

	const route = `${resource} ${command}`;
	const commandId = getCommandId(resource, command);
	if (!commandId) {
		printUsageAndExit(
			`unknown command "${command}" for resource "${resource}"`,
		);
	}
	const definition = COMMAND_REGISTRY[commandId];
	const occurrences = validateRouteFlags(
		route,
		new Set([...definition.flags, "help"]),
		scanned,
	);
	if (occurrences.has("help")) {
		parseCommandFlags(commandId, route, occurrences, false);
		printUsageAndExit();
	}
	const values = parseCommandFlags(commandId, route, occurrences, true);
	return buildCliOptions(commandId, values, attachPath);
}

export function getPat(): string {
	const pat = process.env.AZURE_DEVOPS_PAT;
	if (!pat) {
		console.error(
			"Error: AZURE_DEVOPS_PAT is not set. Export it before running pr.ts, or configure it in .env and run pr.sh.",
		);
		process.exit(1);
	}
	if (pat.startsWith("op://")) {
		console.error(
			"Error: AZURE_DEVOPS_PAT is still an op:// reference. pr.sh resolves references from regular .env files, but a 1Password Environment mount must contain the literal PAT.",
		);
		process.exit(1);
	}
	return pat;
}
