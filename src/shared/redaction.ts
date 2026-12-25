import { stripTerminalControls } from "./terminal.ts";

export const MAX_ERROR_RESPONSE_BYTES = 4_096;
const MAX_ERROR_SOURCE_BYTES = 1_024;
const MAX_SAFE_URL_BYTES = 2_048;
const SENSITIVE_KEY =
	/(?:authorization|token|secret|password|key|cookie|session|credential|signature|sig)/i;

function isSensitiveKey(value: string): boolean {
	return SENSITIVE_KEY.test(value.replace(/[_-]/g, ""));
}

function boundSanitizationInput(
	value: string,
	pat: string,
	maxBytes: number,
): string {
	const encodedPatLength = Math.ceil(((pat.length + 1) * 4) / 3);
	const maximumCodeUnits = maxBytes * 4 + pat.length + encodedPatLength + 512;
	return value.length <= maximumCodeUnits
		? value
		: value.slice(0, maximumCodeUnits);
}

/** Drops the start of a secret that the end of a truncated text cut off. */
function dropCutSecret(value: string, secret: string): string {
	for (let kept = secret.length - 1; kept > 0; kept -= 1) {
		if (value.endsWith(secret.slice(0, kept))) return value.slice(0, -kept);
	}
	return value;
}

function redactPat(value: string, pat: string, truncated: boolean): string {
	if (pat.length === 0) return value;
	const encodedPat = Buffer.from(`:${pat}`).toString("base64");
	const secrets = [
		pat,
		encodedPat,
		encodeURIComponent(pat),
		encodeURIComponent(encodedPat),
	];
	const redacted = secrets.reduce(
		(text, secret) => text.replaceAll(secret, "<redacted>"),
		value,
	);
	return truncated ? secrets.reduce(dropCutSecret, redacted) : redacted;
}

function redactSensitiveText(
	value: string,
	pat: string,
	truncated = false,
): string {
	// Search before stripping, because an escape sequence can swallow the PAT's first
	// character, and after, because one inside the PAT splits it.
	let redacted = redactPat(
		stripTerminalControls(redactPat(value, pat, truncated)),
		pat,
		truncated,
	);

	redacted = redacted.replace(
		/("(?:\\.|[^"\\])*")(\s*:\s*)"(?:\\.|[^"\\])*(?:"|\\?$)/g,
		(match, encodedKey: string, separator: string) => {
			try {
				const key = JSON.parse(encodedKey) as unknown;
				return typeof key === "string" && isSensitiveKey(key)
					? `${encodedKey}${separator}"<redacted>"`
					: match;
			} catch {
				return match;
			}
		},
	);

	// The lookarounds try each word only once, from its start, which keeps the search linear.
	return redacted.replace(
		/((?<![\w-])(?=[\w-]*(?:authorization|token|secret|password|key|cookie|session|credential|signature|sig))[\w-]+\s*[:=]\s*)(?:basic\s+|bearer\s+)?(?:"(?:\\.|[^"\\])*(?:"|\\?$)|'(?:\\.|[^'\\])*(?:'|\\?$)|[^\n,;}]+)/gi,
		"$1<redacted>",
	);
}

function boundUtf8(value: string, maxBytes: number): string {
	const bytes = Buffer.from(value);
	if (bytes.byteLength <= maxBytes) return value;
	const budget = Math.max(0, maxBytes - 3);
	let prefix = bytes.subarray(0, budget).toString("utf8");
	while (Buffer.byteLength(prefix) > budget) prefix = prefix.slice(0, -1);
	return `${prefix}...`;
}

export function sanitizeBounded(
	value: string,
	pat: string,
	maxBytes: number,
	truncated = false,
): string {
	const boundedInput = boundSanitizationInput(value, pat, maxBytes);
	return boundUtf8(redactSensitiveText(boundedInput, pat, truncated), maxBytes);
}

// Any change counts, including removed escape sequences: one can wrap the PAT and hide it
// from the search in redactSensitiveText.
function exposesSensitiveText(decoded: string, pat: string): boolean {
	return redactSensitiveText(decoded, pat) !== decoded;
}

export function safeRequestUrl(value: string, pat: string): string {
	const boundedValue = boundSanitizationInput(value, pat, MAX_SAFE_URL_BYTES);
	let safeValue: string;
	try {
		const url = new URL(boundedValue);
		if (url.username.length > 0) url.username = "<redacted>";
		if (url.password.length > 0) url.password = "<redacted>";
		url.pathname = url.pathname
			.split("/")
			.map((segment) => {
				try {
					const decoded = decodeURIComponent(segment);
					return exposesSensitiveText(decoded, pat) ? "<redacted>" : segment;
				} catch {
					return "<redacted>";
				}
			})
			.join("/");
		for (const [name, parameterValue] of [...url.searchParams]) {
			if (isSensitiveKey(name) || exposesSensitiveText(parameterValue, pat)) {
				url.searchParams.set(name, "<redacted>");
			}
		}
		if (url.hash.length > 0) {
			try {
				const decodedHash = decodeURIComponent(url.hash.slice(1));
				if (exposesSensitiveText(decodedHash, pat)) url.hash = "<redacted>";
			} catch {
				url.hash = "<redacted>";
			}
		}
		safeValue = url.toString().replaceAll("%3Credacted%3E", "<redacted>");
	} catch {
		safeValue = boundedValue;
	}
	return sanitizeBounded(safeValue, pat, MAX_SAFE_URL_BYTES);
}

export function safeErrorDetail(error: unknown, pat: string): string {
	let detail = "Unknown error";
	try {
		if (error instanceof Error) detail = error.message;
		else if (typeof error === "string") detail = error;
	} catch {
		// Keep the generic detail when an injected error has hostile accessors.
	}
	return sanitizeBounded(detail, pat, MAX_ERROR_SOURCE_BYTES);
}

export function sanitizeErrorBody(
	text: string,
	pat: string,
	truncated: boolean,
): string {
	try {
		const parsed = JSON.parse(text) as unknown;
		const redactJson = (value: unknown, key?: string): unknown => {
			if (key !== undefined && isSensitiveKey(key)) return "<redacted>";
			if (Array.isArray(value)) return value.map((entry) => redactJson(entry));
			if (value !== null && typeof value === "object") {
				const result: Record<string, unknown> = Object.create(null) as Record<
					string,
					unknown
				>;
				for (const [entryKey, entryValue] of Object.entries(value)) {
					result[entryKey] = redactJson(entryValue, entryKey);
				}
				return result;
			}
			return typeof value === "string"
				? redactSensitiveText(value, pat)
				: value;
		};
		return sanitizeBounded(
			JSON.stringify(redactJson(parsed)),
			pat,
			MAX_ERROR_RESPONSE_BYTES,
		);
	} catch {
		return sanitizeBounded(text, pat, MAX_ERROR_RESPONSE_BYTES, truncated);
	}
}

export function sanitizedAzureMessage(
	text: string,
	pat: string,
): string | undefined {
	try {
		// A `null` body throws here and counts as having no message.
		const message = (JSON.parse(text) as { message?: unknown }).message;
		return typeof message === "string"
			? sanitizeBounded(message, pat, MAX_ERROR_RESPONSE_BYTES)
			: undefined;
	} catch {
		return undefined;
	}
}
