/**
 * Matches a value from Azure DevOps or the command line against a closed set, ignoring case, and
 * returns the set's spelling. An unknown or missing value gives undefined.
 */
export function findKnownValue<Value extends string>(
	values: readonly Value[],
	raw: string | null | undefined,
): Value | undefined {
	if (typeof raw !== "string") return undefined;
	const lower = raw.toLowerCase();
	return values.find((value) => value.toLowerCase() === lower);
}
