import type { AzureDevOpsRepoContext } from "../shared/lib.ts";
import { type PreparedImage, replaceImagePlaceholder } from "./attachments.ts";

const MAX_DESCRIPTION_LENGTH = 4_000;
const GUID_LENGTH = 36;
/** Azure pull request IDs are 32-bit integers; a new PR's ID is unknown before it exists. */
const MAX_PULL_REQUEST_ID = 2_147_483_647;

export function assertDescriptionLength(
	description: string,
	generated = false,
): void {
	if (description.length <= MAX_DESCRIPTION_LENGTH) return;
	throw new Error(
		`${generated ? "Generated pull request description" : "Pull request description"} exceeds Azure DevOps' 4,000-character limit (received ${description.length} characters).`,
	);
}

/**
 * The longest attachment URL Azure is expected to return. Azure may name the project and the
 * repository by GUID instead of by name, so each segment counts at least a GUID's length.
 */
function longestAttachmentUrl(
	ctx: AzureDevOpsRepoContext,
	prId: number,
	filename: string,
): string {
	const segment = (name: string) =>
		encodeURIComponent(name).padEnd(GUID_LENGTH, "0");
	return `https://dev.azure.com/${encodeURIComponent(ctx.organization)}/${segment(ctx.project)}/_apis/git/repositories/${segment(ctx.repository)}/pullRequests/${prId}/attachments/${encodeURIComponent(filename)}`;
}

/** Rejects a description whose image links would push it over the limit, before Azure is changed. */
export function assertEstimatedImageDescriptionLength(
	ctx: AzureDevOpsRepoContext,
	description: string,
	images: readonly PreparedImage[],
	prId = MAX_PULL_REQUEST_ID,
): void {
	const estimated = images.reduce(
		(text, image) =>
			replaceImagePlaceholder(text, {
				displayName: image.filename,
				url: longestAttachmentUrl(ctx, prId, image.filename),
			}),
		description,
	);
	if (estimated.length <= MAX_DESCRIPTION_LENGTH) return;
	throw new Error(
		`Pull request description with image links would exceed Azure DevOps' 4,000-character limit (estimated ${estimated.length} characters, ${estimated.length - description.length} of them for image links). Shorten the description; nothing was changed.`,
	);
}
