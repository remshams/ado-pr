import { RESOLVED_STATUSES } from "../comments/threads.ts";
import { MERGE_STRATEGIES } from "../pull-requests/completion.ts";
import {
	findVoteName,
	VOTE_NAMES,
	type VoteName,
} from "../pull-requests/state-changes.ts";
import {
	BOOLEAN_FLAG_NAMES,
	FLAG_DEFINITIONS,
	type FlagName,
	type PositiveIntegerFlagName,
	REPEATABLE_STRING_FLAG_NAMES,
	type RepeatableStringFlagName,
	STRING_FLAG_NAMES,
	type TextFlagName,
} from "../shared/command-contracts.ts";
import { findKnownValue } from "../shared/known-values.ts";
import { isPositiveInteger } from "../shared/operation-types.ts";
import { printUsageAndExit } from "./usage.ts";

const KNOWN_FLAGS = new Set<string>(Object.keys(FLAG_DEFINITIONS));
const STRING_FLAG_SET = new Set<string>(STRING_FLAG_NAMES);
const BOOLEAN_FLAG_SET = new Set<string>(BOOLEAN_FLAG_NAMES);
const REPEATABLE_STRING_FLAG_SET = new Set<string>(
	REPEATABLE_STRING_FLAG_NAMES,
);

export interface FlagOccurrence {
	name: string;
	display: string;
	value?: string;
	hasInlineValue: boolean;
}

export type FlagOccurrences = Map<string, FlagOccurrence[]>;

function looksLikeOption(token: string): boolean {
	return token.startsWith("--") || /^-[A-Za-z]/.test(token);
}

function scanLongFlag(
	token: string,
	nextToken: string | undefined,
): FlagOccurrence {
	const equalsIndex = token.indexOf("=");
	const hasInlineValue = equalsIndex !== -1;
	const name = token.slice(2, hasInlineValue ? equalsIndex : undefined);
	let value = hasInlineValue ? token.slice(equalsIndex + 1) : undefined;
	if (
		STRING_FLAG_SET.has(name) &&
		!hasInlineValue &&
		nextToken !== undefined &&
		!looksLikeOption(nextToken)
	) {
		value = nextToken;
	}
	return { name, display: `--${name}`, value, hasInlineValue };
}

export function scanFlags(args: string[]): FlagOccurrence[] {
	const occurrences: FlagOccurrence[] = [];

	for (let index = 0; index < args.length; index += 1) {
		const token = args[index];
		if (token === "--") {
			break;
		}
		if (token === "-h") {
			occurrences.push({
				name: "help",
				display: "-h",
				hasInlineValue: false,
			});
			continue;
		}
		if (!token.startsWith("--")) {
			if (token.startsWith("-") && token !== "-") {
				occurrences.push({
					name: token,
					display: token,
					hasInlineValue: false,
				});
			}
			continue;
		}

		const occurrence = scanLongFlag(token, args[index + 1]);
		if (!occurrence.hasInlineValue && occurrence.value !== undefined)
			index += 1;
		occurrences.push(occurrence);
	}

	return occurrences;
}

export function validateKnownFlags(occurrences: FlagOccurrence[]): void {
	for (const occurrence of occurrences) {
		if (!KNOWN_FLAGS.has(occurrence.name)) {
			printUsageAndExit(`unknown option "${occurrence.display}"`);
		}
		if (BOOLEAN_FLAG_SET.has(occurrence.name) && occurrence.hasInlineValue) {
			printUsageAndExit(`${occurrence.display} does not take a value`);
		}
	}
}

export function validateRouteFlags(
	route: string,
	allowed: ReadonlySet<string>,
	occurrences: FlagOccurrence[],
): FlagOccurrences {
	const byName: FlagOccurrences = new Map();
	for (const occurrence of occurrences) {
		if (!allowed.has(occurrence.name)) {
			printUsageAndExit(`${occurrence.display} is not valid for "${route}"`);
		}
		const previous = byName.get(occurrence.name);
		if (previous && !REPEATABLE_STRING_FLAG_SET.has(occurrence.name)) {
			printUsageAndExit(`${occurrence.display} may only be passed once`);
		}
		if (previous) {
			previous.push(occurrence);
		} else {
			byName.set(occurrence.name, [occurrence]);
		}
	}
	return byName;
}

function parseStringFlag(
	occurrences: FlagOccurrences,
	flag: TextFlagName | PositiveIntegerFlagName,
): string | undefined {
	const occurrence = occurrences.get(flag)?.[0];
	if (!occurrence) {
		return undefined;
	}
	if (occurrence.value === undefined) {
		printUsageAndExit(`--${flag} requires an explicit value`);
	}
	return occurrence.value;
}

function parseRepeatedStringFlag(
	occurrences: FlagOccurrences,
	flag: RepeatableStringFlagName,
): string[] | undefined {
	const matches = occurrences.get(flag);
	if (!matches) {
		return undefined;
	}
	for (const occurrence of matches) {
		if (occurrence.value === undefined) {
			printUsageAndExit(`--${flag} requires an explicit value`);
		}
		if (occurrence.value === "") {
			printUsageAndExit(`--${flag} must not be empty`);
		}
	}
	return matches.map((occurrence) => occurrence.value as string);
}

function parsePositiveIntFlag(
	occurrences: FlagOccurrences,
	flag: PositiveIntegerFlagName,
): number | undefined {
	const raw = parseStringFlag(occurrences, flag);
	if (raw === undefined) {
		return undefined;
	}
	const value = Number(raw);
	if (!/^[1-9]\d*$/.test(raw) || !isPositiveInteger(value)) {
		printUsageAndExit(
			`invalid --${flag} "${raw}" (pass it once, as a single positive integer)`,
		);
	}
	return value;
}

export type FlagValues = Partial<
	Record<FlagName, string | string[] | number | boolean>
>;

const CHOICE_FLAG_VALUES: Partial<Record<TextFlagName, readonly string[]>> = {
	status: RESOLVED_STATUSES,
	"merge-strategy": MERGE_STRATEGIES,
};

/** Matches a choice case-insensitively and returns its canonical spelling. */
function parseChoiceFlag(
	raw: string | undefined,
	flag: TextFlagName,
	allowed: readonly string[],
): string | undefined {
	if (raw === undefined) return undefined;
	const value = findKnownValue(allowed, raw);
	if (value === undefined) {
		printUsageAndExit(
			`invalid --${flag} "${raw}" (must be one of: ${allowed.join(", ")})`,
		);
	}
	return value;
}

function parseVote(raw: string | undefined): VoteName | undefined {
	if (raw === undefined) return undefined;
	const vote = findVoteName(raw);
	if (!vote) {
		printUsageAndExit(
			`invalid --vote "${raw}" (must be one of: ${VOTE_NAMES.join(", ")})`,
		);
	}
	return vote;
}

export function parseFlagValue(
	occurrences: FlagOccurrences,
	flag: FlagName,
): FlagValues[FlagName] {
	const kind = FLAG_DEFINITIONS[flag].kind;
	if (kind === "boolean") return occurrences.has(flag);
	if (kind === "positiveInteger")
		return parsePositiveIntFlag(occurrences, flag as PositiveIntegerFlagName);
	if (kind === "repeatableString")
		return parseRepeatedStringFlag(
			occurrences,
			flag as RepeatableStringFlagName,
		);
	const raw = parseStringFlag(occurrences, flag as TextFlagName);
	if (flag === "vote") return parseVote(raw);
	const choices = CHOICE_FLAG_VALUES[flag as TextFlagName];
	return choices ? parseChoiceFlag(raw, flag as TextFlagName, choices) : raw;
}
