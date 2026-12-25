import type { AzureRequester } from "../shared/azure.ts";
import { API_VERSION, pullRequestApiUrl } from "../shared/azure.ts";
import type { AzureDevOpsRepoContext } from "../shared/lib.ts";
import {
	type PreparedImage,
	type PullRequestAttachment,
	replaceImagePlaceholder,
} from "./attachments.ts";
import { assertDescriptionLength } from "./description-length.ts";

/** Uploads, lists and deletes the attachments of a pull request. */
export function createAttachmentService({
	azure,
	ctx,
}: {
	azure: AzureRequester;
	ctx: AzureDevOpsRepoContext;
}) {
	async function uploadAttachment(
		prId: number,
		image: PreparedImage,
	): Promise<PullRequestAttachment> {
		const url = `${pullRequestApiUrl(ctx, prId, `/attachments/${encodeURIComponent(image.filename)}`)}?api-version=${API_VERSION}`;
		return azure.request<PullRequestAttachment>(url, {
			method: "POST",
			rawBody: image.bytes,
			contentType: "application/octet-stream",
		});
	}

	async function listAttachments(
		prId: number,
	): Promise<PullRequestAttachment[]> {
		const url = `${pullRequestApiUrl(ctx, prId, "/attachments")}?api-version=${API_VERSION}`;
		const data = await azure.request<{ value: PullRequestAttachment[] }>(url);
		return data.value;
	}

	async function deleteAttachment(
		prId: number,
		filename: string,
	): Promise<void> {
		const url = `${pullRequestApiUrl(ctx, prId, `/attachments/${encodeURIComponent(filename)}`)}?api-version=${API_VERSION}`;
		await azure.request(url, { method: "DELETE", responseType: "none" });
	}

	async function uploadImagesWithCleanup(
		prId: number,
		description: string,
		images: PreparedImage[],
		context: string,
	): Promise<string> {
		const uploadedAttachments: PullRequestAttachment[] = [];
		try {
			let updatedDescription = description;
			for (const image of images) {
				const attachment = await uploadAttachment(prId, image);
				uploadedAttachments.push(attachment);
				updatedDescription = replaceImagePlaceholder(
					updatedDescription,
					attachment,
				);
			}
			assertDescriptionLength(updatedDescription, true);
			return updatedDescription;
		} catch (error) {
			const cleanupProblems: string[] = [];
			for (const attachment of [...uploadedAttachments].reverse()) {
				try {
					await deleteAttachment(prId, attachment.displayName);
				} catch (cleanupError) {
					cleanupProblems.push(
						`cleanup failed for "${attachment.displayName}": ${(cleanupError as Error).message}`,
					);
				}
			}

			const cleanupSummary =
				cleanupProblems.length > 0
					? `\nBest-effort upload cleanup was incomplete: ${cleanupProblems.join("; ")}.`
					: "";
			throw new Error(
				`${(error as Error).message}\n${context}${cleanupSummary}`,
			);
		}
	}

	return {
		uploadAttachment,
		listAttachments,
		deleteAttachment,
		uploadImagesWithCleanup,
	};
}
