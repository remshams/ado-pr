import { formatHelp } from "./command-registry.ts";

export function printUsageAndExit(
	message?: string,
	help = formatHelp(),
): never {
	if (message) {
		console.error(`Error: ${message}\n`);
	}
	console.error(help);
	process.exit(message ? 1 : 0);
}
