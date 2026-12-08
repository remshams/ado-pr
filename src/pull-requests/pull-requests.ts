import { readFile } from "node:fs/promises";
import type { AzureRequester } from "../shared/azure.ts";
import {
	API_VERSION,
	AzureRequestError,
	getAuthenticatedUserId,
	pullRequestApiUrl,
	pullRequestWebUrl,
	reposBaseUrl,
} from "../shared/azure.ts";
import {
	type BranchRef,
	branchName,
	toBranchRef,
} from "../shared/branch-ref.ts";
import { findKnownValue } from "../shared/known-values.ts";
import type { AzureDevOpsRepoContext } from "../shared/lib.ts";
import { getCurrentBranch as defaultGetCurrentBranch } from "../shared/lib.ts";
import type { PreparedImage, PullRequestAttachment } from "./attachments.ts";
import {
	acceptedAttachmentName,
	isRenameableUploadRejection,
	prepareEditImages,
	prepareImages,
	preflightAttachments,
	removeAttachmentMarkdown,
	replaceImagePlaceholder,
	textAttachmentName,
	validateImagePlaceholders,
} from "./attachments.ts";

export interface PullRequestRepository {
	id: string;
	name: string;
}

declare const commitRole: unique symbol;

/** A Git commit ID tagged with the role it plays for a pull request. */
export type CommitId<Role extends "head" | "merge"> = string & {
	readonly [commitRole]: Role;
};
/** The newest commit of the source branch, Azure's `lastMergeSourceCommit`. */
export type HeadCommitId = CommitId<"head">;
/** The commit Azure built on the PR merge ref for the current head, `lastMergeCommit`. */
export type MergeCommitId = CommitId<"merge">;

/** Whether two commit IDs of one role name the same commit; a missing ID matches only a missing one. */
export function sameCommit<Role extends "head" | "merge">(
	left: CommitId<Role> | undefined,
	right: NoInfer<CommitId<Role>> | undefined,
): boolean {
	return (left ?? "").toLowerCase() === (right ?? "").toLowerCase();
}

const PULL_REQUEST_STATES = [
	"notSet",
	"active",
	"abandoned",
	"completed",
] as const;
export type PullRequestState = (typeof PULL_REQUEST_STATES)[number];

/** Matches a pull request state (Azure's `status`) ignoring case; an unknown or missing status gives undefined. */
export function findPullRequestState(
	raw: string | null | undefined,
): PullRequestState | undefined {
	return findKnownValue(PULL_REQUEST_STATES, raw);
}

const MERGE_STATUSES = [
	"notSet",
	"queued",
	"conflicts",
	"succeeded",
	"rejectedByPolicy",
	"failure",
] as const;
export type MergeStatus = (typeof MERGE_STATUSES)[number];

/** Matches a merge status ignoring case; an unknown or missing status gives undefined. */
export function findMergeStatus(
	raw: string | null | undefined,
): MergeStatus | undefined {
	return findKnownValue(MERGE_STATUSES, raw);
}

/** The vote values Azure DevOps stores for a reviewer. */
export type ReviewerVote = -10 | -5 | 0 | 5 | 10;

export interface PullRequest {
	pullRequestId: number;
	title: string;
	description?: string;
	status?: PullRequestState;
	isDraft?: boolean;
	sourceRefName: BranchRef;
	targetRefName?: BranchRef;
	repository?: PullRequestRepository;
	lastMergeCommit?: { commitId: MergeCommitId };
	lastMergeSourceCommit?: { commitId: HeadCommitId };
	mergeStatus?: MergeStatus;
	mergeFailureMessage?: string;
	/** Azure's completion options, kept as sent so a completion can carry them over. */
	completionOptions?: Record<string, unknown>;
	reviewers?: PullRequestReviewer[];
}

export interface PullRequestListOptions {
	reviewing?: boolean;
	all?: boolean;
	target?: string;
}

export interface CreatePullRequestOptions {
	title?: string;
	description?: string;
	sourceBranch?: string;
	targetBranch?: string;
	draft: boolean;
	images?: string[];
	reviewers?: string[];
}

export interface UpdatePullRequestOptions {
	description?: string;
	draft?: boolean;
	/** New target branch; a plain branch name is normalized to `refs/heads/<branch>`. */
	target?: string;
}

export interface EditPullRequestOptions extends UpdatePullRequestOptions {
	images?: string[];
	removeImages?: string[];
	reviewers?: string[];
	removeReviewers?: string[];
}

interface DescriptionEdit {
	description: string;
	originalDescription: string;
	removals: PullRequestAttachment[];
}

export interface PullRequestReadOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	maxResponseBytes?: number;
}

interface AttachOptions {
	/** Attachment filename; defaults to the path basename. */
	name?: string;
	/** Flag named in errors about `name`, for callers that expose it under another flag. */
	nameFlag?: string;
}

interface AzureIdentity {
	id: string;
	customDisplayName?: string;
	providerDisplayName?: string;
	isActive?: boolean;
	properties?: Record<string, unknown>;
}

interface PullRequestReviewer {
	id: string;
	displayName?: string;
	uniqueName?: string;
	vote?: ReviewerVote;
	isRequired?: boolean;
}

const MAX_DESCRIPTION_LENGTH = 4_000;
const GUID_LENGTH = 36;
/** Azure pull request IDs are 32-bit integers; a new PR's ID is unknown before it exists. */
const MAX_PULL_REQUEST_ID = 2_147_483_647;

export interface PullRequestService {
	list(options?: PullRequestListOptions): Promise<PullRequest[]>;
	create(options: CreatePullRequestOptions): Promise<PullRequest>;
	edit(
		requestedPrId: number | undefined,
		options: EditPullRequestOptions,
	): Promise<number>;
	update(prId: number, options: UpdatePullRequestOptions): Promise<PullRequest>;
	get(prId: number, options?: PullRequestReadOptions): Promise<PullRequest>;
	findForCurrentBranch(options?: PullRequestReadOptions): Promise<PullRequest>;
	findActiveForBranch(
		branch: string,
		options?: PullRequestReadOptions,
	): Promise<PullRequest[]>;
	resolve(
		requestedPrId: number | undefined,
		options?: PullRequestReadOptions,
	): Promise<PullRequest>;
	resolveId(requestedPrId: number | undefined): Promise<number>;
	attach(
		requestedPrId: number | undefined,
		path: string,
		options?: AttachOptions,
	): Promise<PullRequestAttachment>;
	format(pr: PullRequest): string;
	formatListItem(pr: PullRequest): string;
}

function assertPullRequestId(
	value: unknown,
	context: string,
): asserts value is number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
		throw new Error(
			`Malformed Azure DevOps response: ${context} must be a positive safe integer.`,
		);
	}
}

function assertDescriptionLength(description: string, generated = false): void {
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
function assertEstimatedImageDescriptionLength(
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

function identityProperty(
	identity: AzureIdentity,
	propertyName: "Account" | "Mail",
): string | undefined {
	const property = Object.entries(identity.properties ?? {}).find(
		([name]) => name.toLowerCase() === propertyName.toLowerCase(),
	)?.[1];
	if (typeof property === "string") return property;
	if (property && typeof property === "object") {
		const propertyValue = property as { $value?: unknown; value?: unknown };
		const value = propertyValue.$value ?? propertyValue.value;
		return typeof value === "string" ? value : undefined;
	}
	return undefined;
}

function identityLabel(identity: AzureIdentity): string {
	return (
		identity.customDisplayName ??
		identity.providerDisplayName ??
		identityProperty(identity, "Mail") ??
		identity.id
	);
}

function reviewerLabel(reviewer: PullRequestReviewer): string {
	return reviewer.displayName ?? reviewer.uniqueName ?? reviewer.id;
}

const VOTE_LABELS: Record<ReviewerVote, string> = {
	[-10]: "rejected",
	[-5]: "waiting for author",
	0: "no vote",
	5: "approved with suggestions",
	10: "approved",
};

export interface ReviewerSummary {
	name: string;
	vote: ReviewerVote;
	voteLabel: string;
	required: boolean;
}

/** One summary per reviewer, in the order Azure returns them. */
export function summarizeReviewers(
	reviewers: PullRequest["reviewers"],
): ReviewerSummary[] {
	return (reviewers ?? []).map((reviewer) => {
		const vote = reviewer.vote ?? 0;
		return {
			name: reviewerLabel(reviewer),
			vote,
			// Azure may add vote values; an unknown one is shown as its number.
			voteLabel: VOTE_LABELS[vote] ?? `vote ${vote}`,
			required: reviewer.isRequired === true,
		};
	});
}

/** One `<reviewer>: <vote>` entry per reviewer, in the order Azure returns them. */
export function formatReviewerVotes(
	reviewers: PullRequest["reviewers"],
): string[] {
	return summarizeReviewers(reviewers).map(
		(reviewer) => `${reviewer.name}: ${reviewer.voteLabel}`,
	);
}

/** Removals change the description later, so only an edit without them can check its length now. */
function assertEditDescriptionLength(
	description: string | undefined,
	removeImageNames: readonly string[],
): void {
	if (description !== undefined && removeImageNames.length === 0) {
		assertDescriptionLength(description);
	}
}

function editStartingDescription(
	options: EditPullRequestOptions,
	current: PullRequest | undefined,
	images: PreparedImage[],
	removeImageNames: string[],
): string {
	const description = options.description ?? current?.description ?? "";
	if (images.length > 0 && options.description === undefined) {
		validateImagePlaceholders(description, images);
		if (removeImageNames.length === 0) {
			assertDescriptionLength(description);
		}
	}
	return description;
}

export function createPullRequestService({
	azure,
	ctx,
	getCurrentBranch = defaultGetCurrentBranch,
}: {
	azure: AzureRequester;
	ctx: AzureDevOpsRepoContext;
	getCurrentBranch?: (options?: { signal?: AbortSignal }) => Promise<string>;
}): PullRequestService {
	async function list(
		options: PullRequestListOptions = {},
	): Promise<PullRequest[]> {
		const searchCriteria: [string, string][] = [];
		if (!options.all) {
			const currentUserId = await getAuthenticatedUserId(
				azure,
				ctx.organization,
			);
			searchCriteria.push([
				options.reviewing
					? "searchCriteria.reviewerId"
					: "searchCriteria.creatorId",
				currentUserId,
			]);
		}
		searchCriteria.push(["searchCriteria.status", "active"]);
		if (options.target)
			searchCriteria.push([
				"searchCriteria.targetRefName",
				toBranchRef(options.target),
			]);
		searchCriteria.push(["api-version", API_VERSION]);
		const query = searchCriteria
			.map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
			.join("&");
		const url = `${reposBaseUrl(ctx)}/pullrequests?${query}`;
		const data = await azure.request<{ value: PullRequest[] }>(url);
		return data.value;
	}

	async function getDefaultBranch(): Promise<string> {
		const url = `${reposBaseUrl(ctx)}?api-version=${API_VERSION}`;
		const data = await azure.request<{ defaultBranch?: string }>(url);
		if (!data.defaultBranch) {
			throw new Error(
				`Could not determine the default branch for ${ctx.organization}/${ctx.project}/${ctx.repository}; pass --target explicitly.`,
			);
		}
		return data.defaultBranch;
	}

	async function resolveReviewer(value: string): Promise<AzureIdentity> {
		if (value === "") {
			throw new Error("Reviewer search value must not be empty.");
		}
		const url =
			`https://vssps.dev.azure.com/${encodeURIComponent(ctx.organization)}/_apis/identities?` +
			`searchFilter=General&filterValue=${encodeURIComponent(value)}&queryMembership=None&api-version=${API_VERSION}`;
		const data = await azure.request<{ value: AzureIdentity[] }>(url);
		const expected = value.toLowerCase();
		const matches = data.value.filter((identity) => {
			if (identity.isActive !== true) return false;
			return [
				identity.customDisplayName,
				identity.providerDisplayName,
				identityProperty(identity, "Account"),
				identityProperty(identity, "Mail"),
			].some((candidate) => candidate?.toLowerCase() === expected);
		});
		const uniqueMatches = [
			...new Map(matches.map((identity) => [identity.id, identity])).values(),
		];

		if (uniqueMatches.length === 0) {
			throw new Error(
				`No active Azure DevOps identity exactly matched reviewer "${value}" by custom display name, display name, account, or mail.`,
			);
		}
		if (uniqueMatches.length > 1) {
			throw new Error(
				`Reviewer "${value}" is ambiguous; exact matches were:\n${uniqueMatches
					.map((identity) => `  ${identityLabel(identity)} (${identity.id})`)
					.join("\n")}`,
			);
		}
		return uniqueMatches[0];
	}

	async function resolveReviewers(values: string[]): Promise<AzureIdentity[]> {
		const identities: AzureIdentity[] = [];
		for (const value of values) {
			identities.push(await resolveReviewer(value));
		}
		const duplicate = identities.find(
			(identity, index) =>
				identities.findIndex((candidate) => candidate.id === identity.id) !==
				index,
		);
		if (duplicate) {
			throw new Error(
				`Duplicate resolved reviewer for addition: ${identityLabel(duplicate)} (${duplicate.id}).`,
			);
		}
		return identities;
	}

	function resolveCurrentReviewers(
		values: string[],
		currentReviewers: PullRequestReviewer[],
		prId: number,
	): PullRequestReviewer[] {
		const resolved = values.map((value) => {
			if (value === "") {
				throw new Error("Reviewer removal value must not be empty.");
			}
			const expected = value.toLowerCase();
			const matches = currentReviewers.filter((reviewer) =>
				[reviewer.displayName, reviewer.uniqueName].some(
					(candidate) => candidate?.toLowerCase() === expected,
				),
			);
			const uniqueMatches = [
				...new Map(
					matches.map((reviewer) => [reviewer.id.toLowerCase(), reviewer]),
				).values(),
			];

			if (uniqueMatches.length === 0) {
				throw new Error(
					`No current reviewer exactly matched "${value}" by display name or unique name on PR #${prId}.`,
				);
			}
			if (uniqueMatches.length > 1) {
				throw new Error(
					`Current reviewer "${value}" is ambiguous on PR #${prId}; exact matches were:\n${uniqueMatches
						.map((reviewer) => `  ${reviewerLabel(reviewer)} (${reviewer.id})`)
						.join("\n")}`,
				);
			}
			return uniqueMatches[0];
		});

		const duplicate = resolved.find(
			(reviewer, index) =>
				resolved.findIndex(
					(candidate) =>
						candidate.id.toLowerCase() === reviewer.id.toLowerCase(),
				) !== index,
		);
		if (duplicate) {
			throw new Error(
				`Duplicate resolved reviewer for removal: ${reviewerLabel(duplicate)} (${duplicate.id}).`,
			);
		}
		return resolved;
	}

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

	async function updateAfterImageUploads(
		prId: number,
		options: UpdatePullRequestOptions,
		hasUploadedImages: boolean,
		context: string,
	): Promise<PullRequest> {
		try {
			return await update(prId, options);
		} catch (error) {
			if (!hasUploadedImages) throw error;
			throw new Error(`${(error as Error).message}\n${context}`);
		}
	}

	async function addReviewer(
		prId: number,
		identity: AzureIdentity,
	): Promise<void> {
		const url = `${pullRequestApiUrl(ctx, prId, `/reviewers/${encodeURIComponent(identity.id)}`)}?api-version=${API_VERSION}`;
		await azure.request(url, {
			method: "PUT",
			body: { id: identity.id, vote: 0 },
			responseType: "none",
		});
	}

	async function listReviewers(prId: number): Promise<PullRequestReviewer[]> {
		const url = `${pullRequestApiUrl(ctx, prId, "/reviewers")}?api-version=${API_VERSION}`;
		const data = await azure.request<{ value: PullRequestReviewer[] }>(url);
		return data.value;
	}

	async function removeReviewer(
		prId: number,
		reviewer: PullRequestReviewer,
	): Promise<void> {
		const url = `${pullRequestApiUrl(ctx, prId, `/reviewers/${encodeURIComponent(reviewer.id)}`)}?api-version=${API_VERSION}`;
		await azure.request(url, { method: "DELETE", responseType: "none" });
	}

	/** Lists the active pull requests whose source is the branch (a short name or a full ref). */
	async function findActiveForBranch(
		branch: string,
		options: PullRequestReadOptions = {},
	): Promise<PullRequest[]> {
		const url = `${reposBaseUrl(ctx)}/pullrequests?searchCriteria.sourceRefName=${encodeURIComponent(toBranchRef(branch))}&searchCriteria.status=active&api-version=${API_VERSION}`;
		const data = await azure.request<{ value: PullRequest[] }>(url, options);
		if (!Array.isArray(data.value)) {
			throw new Error(
				"Malformed Azure DevOps response: pull request collection value must be an array.",
			);
		}
		for (const [index, candidate] of data.value.entries()) {
			assertPullRequestId(
				candidate?.pullRequestId,
				`pull request collection value[${index}].pullRequestId`,
			);
		}
		return data.value;
	}

	async function findForCurrentBranch(
		options: PullRequestReadOptions = {},
	): Promise<PullRequest> {
		let branch: string;
		try {
			branch = await getCurrentBranch({ signal: options.signal });
		} catch (error) {
			if (options.signal?.aborted) {
				throw new AzureRequestError(
					"Pull request resolution was aborted by the caller.",
					"abort",
				);
			}
			throw error;
		}
		if (options.signal?.aborted) {
			throw new AzureRequestError(
				"Pull request resolution was aborted by the caller.",
				"abort",
			);
		}
		const candidates = await findActiveForBranch(branch, options);

		if (candidates.length === 0) {
			throw new Error(
				`No active pull request found for branch "${branch}" in ${ctx.organization}/${ctx.project}/${ctx.repository}.`,
			);
		}
		if (candidates.length > 1) {
			throw new Error(
				`Multiple active pull requests found for branch "${branch}"; pass --pr <id> to disambiguate:\n${candidates
					.map((pr) => `  #${pr.pullRequestId}: ${pr.title}`)
					.join("\n")}`,
			);
		}
		return candidates[0];
	}

	/**
	 * Creates a new pull request. Defaults the source branch to the current branch (which must
	 * already exist on the remote) and the target branch to the repository's default branch.
	 */
	async function create(
		options: CreatePullRequestOptions,
	): Promise<PullRequest> {
		const description = options.description ?? "";
		assertDescriptionLength(description);
		const images = await prepareImages(options.images ?? []);
		validateImagePlaceholders(description, images);
		assertEstimatedImageDescriptionLength(ctx, description, images);
		const reviewers = await resolveReviewers(options.reviewers ?? []);
		const sourceBranch = options.sourceBranch ?? (await getCurrentBranch());
		const targetBranch = options.targetBranch ?? (await getDefaultBranch());

		const url = `${reposBaseUrl(ctx)}/pullrequests?api-version=${API_VERSION}`;
		const created = await azure.request<PullRequest>(url, {
			method: "POST",
			body: {
				sourceRefName: toBranchRef(sourceBranch),
				targetRefName: toBranchRef(targetBranch),
				title: options.title,
				description,
				isDraft: options.draft,
				...(reviewers.length > 0
					? { reviewers: reviewers.map((reviewer) => ({ id: reviewer.id })) }
					: {}),
			},
		});

		if (images.length === 0) return created;

		const attachments = await listAttachments(created.pullRequestId);
		preflightAttachments(attachments, [], images, created.pullRequestId);
		const updatedDescription = await uploadImagesWithCleanup(
			created.pullRequestId,
			description,
			images,
			`PR #${created.pullRequestId} was created with its original placeholder description; successfully uploaded attachments were cleaned up where safe.`,
		);
		return updateAfterImageUploads(
			created.pullRequestId,
			{ description: updatedDescription },
			true,
			`PR #${created.pullRequestId} was created, but the final description update outcome is uncertain. Newly uploaded attachments were left in place to avoid breaking a possibly applied description.`,
		);
	}

	async function prepareReviewerEdits(
		prId: number,
		resolvedAdditions: AzureIdentity[],
		requestedReviewerRemovals: string[],
	): Promise<{
		reviewers: AzureIdentity[];
		removedReviewers: PullRequestReviewer[];
	}> {
		const currentReviewers =
			resolvedAdditions.length > 0 || requestedReviewerRemovals.length > 0
				? await listReviewers(prId)
				: [];
		const removedReviewers = resolveCurrentReviewers(
			requestedReviewerRemovals,
			currentReviewers,
			prId,
		);
		const removedReviewerIds = new Set(
			removedReviewers.map((reviewer) => reviewer.id.toLowerCase()),
		);
		const reviewerConflict = resolvedAdditions.find((identity) =>
			removedReviewerIds.has(identity.id.toLowerCase()),
		);
		if (reviewerConflict) {
			throw new Error(
				`Cannot add and remove reviewer ${identityLabel(reviewerConflict)} (${reviewerConflict.id}) in the same command.`,
			);
		}
		const currentReviewerIds = new Set(
			currentReviewers.map((reviewer) => reviewer.id.toLowerCase()),
		);
		const reviewers = resolvedAdditions.filter(
			(identity) => !currentReviewerIds.has(identity.id.toLowerCase()),
		);
		return { reviewers, removedReviewers };
	}

	/** Reads and checks everything the description edit needs, without changing the PR. */
	async function prepareDescriptionEdit(
		prId: number,
		options: EditPullRequestOptions,
		current: PullRequest | undefined,
		images: PreparedImage[],
		removeImageNames: string[],
	): Promise<DescriptionEdit> {
		let description = editStartingDescription(
			options,
			current,
			images,
			removeImageNames,
		);

		const attachments =
			removeImageNames.length > 0 || images.length > 0
				? await listAttachments(prId)
				: [];
		const removals = preflightAttachments(
			attachments,
			removeImageNames,
			images,
			prId,
		);

		const originalDescription = description;
		for (const attachment of removals) {
			description = removeAttachmentMarkdown(description, attachment);
		}
		if (removeImageNames.length > 0) {
			assertDescriptionLength(description);
		}
		assertEstimatedImageDescriptionLength(ctx, description, images, prId);
		return { description, originalDescription, removals };
	}

	async function editDescription(
		prId: number,
		options: EditPullRequestOptions,
		images: PreparedImage[],
		prepared: DescriptionEdit,
	): Promise<void> {
		let { description } = prepared;
		if (images.length > 0) {
			const outcome =
				options.target !== undefined
					? `PR #${prId} was retargeted, but its other changes were not applied`
					: `PR #${prId} was not updated`;
			description = await uploadImagesWithCleanup(
				prId,
				description,
				images,
				`${outcome}; successfully uploaded attachments were cleaned up where safe.`,
			);
		}

		await applyDescriptionEdit(
			prId,
			options,
			images,
			description,
			prepared.originalDescription,
		);
	}

	async function applyDescriptionEdit(
		prId: number,
		options: EditPullRequestOptions,
		images: PreparedImage[],
		description: string,
		originalDescription: string,
	): Promise<void> {
		const shouldUpdateDescription =
			options.description !== undefined ||
			images.length > 0 ||
			description !== originalDescription;
		if (shouldUpdateDescription || options.draft !== undefined) {
			await updateAfterImageUploads(
				prId,
				{
					...(shouldUpdateDescription ? { description } : {}),
					...(options.draft !== undefined ? { draft: options.draft } : {}),
				},
				images.length > 0,
				"The PR update outcome is uncertain. Newly uploaded attachments were left in place to avoid breaking a possibly applied description.",
			);
		}
	}

	async function edit(
		requestedPrId: number | undefined,
		options: EditPullRequestOptions,
	): Promise<number> {
		const { images, removeImageNames } = await prepareEditImages(options);
		assertEditDescriptionLength(options.description, removeImageNames);

		const requestedReviewerRemovals = options.removeReviewers ?? [];
		const resolvedAdditions = await resolveReviewers(options.reviewers ?? []);

		const needsCurrentDescription =
			(images.length > 0 || removeImageNames.length > 0) &&
			options.description === undefined;
		const current = needsCurrentDescription
			? await resolve(requestedPrId)
			: undefined;
		const prId = current
			? current.pullRequestId
			: await resolveId(requestedPrId);

		const { reviewers, removedReviewers } = await prepareReviewerEdits(
			prId,
			resolvedAdditions,
			requestedReviewerRemovals,
		);

		const prepared = await prepareDescriptionEdit(
			prId,
			options,
			current,
			images,
			removeImageNames,
		);

		// Retarget once every check has passed and before the other changes, so a
		// failed check or a rejected target leaves the PR untouched.
		if (options.target !== undefined) {
			await update(prId, { target: options.target });
		}

		await editDescription(prId, options, images, prepared);

		for (const attachment of prepared.removals) {
			await deleteAttachment(prId, attachment.displayName);
		}
		for (const reviewer of reviewers) {
			await addReviewer(prId, reviewer);
		}
		for (const reviewer of removedReviewers) {
			await removeReviewer(prId, reviewer);
		}

		return prId;
	}

	/** Updates only the explicitly supplied pull request fields. */
	async function update(
		prId: number,
		options: UpdatePullRequestOptions,
	): Promise<PullRequest> {
		if (options.description !== undefined) {
			assertDescriptionLength(options.description);
		}
		const body = {
			...(options.description !== undefined
				? { description: options.description }
				: {}),
			...(options.draft !== undefined ? { isDraft: options.draft } : {}),
			...(options.target !== undefined
				? { targetRefName: toBranchRef(options.target) }
				: {}),
		};
		if (Object.keys(body).length === 0) {
			throw new Error(
				"At least one pull request field is required for an update.",
			);
		}

		const url = `${pullRequestApiUrl(ctx, prId)}?api-version=${API_VERSION}`;
		return azure.request<PullRequest>(url, { method: "PATCH", body });
	}

	/** Fetches a pull request by ID, including its description and other PR-level metadata. */
	async function get(
		prId: number,
		options: PullRequestReadOptions = {},
	): Promise<PullRequest> {
		const url = `${pullRequestApiUrl(ctx, prId)}?api-version=${API_VERSION}`;
		const pr = await azure.request<PullRequest>(url, options);
		assertPullRequestId(
			pr?.pullRequestId,
			"hydrated pull request.pullRequestId",
		);
		if (pr.pullRequestId !== prId) {
			throw new Error(
				`Malformed Azure DevOps response: hydrated pull request ID ${pr.pullRequestId} did not match selected PR #${prId}.`,
			);
		}
		return pr;
	}

	/** Resolves and fully fetches either an explicitly selected PR or the active PR for the branch. */
	async function resolve(
		requestedPrId: number | undefined,
		options: PullRequestReadOptions = {},
	): Promise<PullRequest> {
		if (requestedPrId !== undefined) {
			return get(requestedPrId, options);
		}
		const candidate = await findForCurrentBranch(options);
		// Azure truncates descriptions in pull-request collection responses, so hydrate the selected PR.
		return get(candidate.pullRequestId, options);
	}

	async function resolveId(requestedPrId: number | undefined): Promise<number> {
		if (requestedPrId !== undefined) {
			return requestedPrId;
		}
		const pr = await findForCurrentBranch();
		return pr.pullRequestId;
	}

	async function attach(
		requestedPrId: number | undefined,
		path: string,
		{ name, nameFlag = "--name" }: AttachOptions = {},
	): Promise<PullRequestAttachment> {
		if (name === "") throw new Error(`${nameFlag} must not be empty.`);
		const filename = acceptedAttachmentName(path, name, nameFlag);
		const bytes = new Uint8Array(await readFile(path));
		const prId = await resolveId(requestedPrId);
		try {
			return await uploadAttachment(prId, { filename, bytes });
		} catch (error) {
			if (isRenameableUploadRejection(error)) {
				throw new Error(
					`${error.message}\nTry renaming the file with ${nameFlag}, for example ${nameFlag} "${textAttachmentName(filename)}".`,
				);
			}
			throw error;
		}
	}

	function formatRef(ref: BranchRef | undefined): string {
		return ref === undefined ? "unknown" : branchName(ref);
	}

	function format(pr: PullRequest): string {
		return [
			`PR #${pr.pullRequestId}: ${pr.title}`,
			`Status: ${pr.status ?? "unknown"}`,
			`Draft: ${pr.isDraft === undefined ? "unknown" : pr.isDraft ? "yes" : "no"}`,
			`Source: ${formatRef(pr.sourceRefName)}`,
			`Target: ${formatRef(pr.targetRefName)}`,
			`URL: ${pullRequestWebUrl(ctx, pr.pullRequestId)}`,
			"Description:",
			pr.description?.length ? pr.description : "(empty)",
		].join("\n");
	}

	function formatListItem(pr: PullRequest): string {
		const reviewerVotes = formatReviewerVotes(pr.reviewers);
		return [
			`- PR #${pr.pullRequestId}: ${pr.title}${pr.isDraft ? " [draft]" : ""}`,
			`  ${formatRef(pr.sourceRefName)} -> ${formatRef(pr.targetRefName)}`,
			...(reviewerVotes.length > 0
				? [`  Reviewers: ${reviewerVotes.join(", ")}`]
				: []),
			`  ${pullRequestWebUrl(ctx, pr.pullRequestId)}`,
		].join("\n");
	}

	return {
		list,
		create,
		edit,
		update,
		get,
		findForCurrentBranch,
		findActiveForBranch,
		resolve,
		resolveId,
		attach,
		format,
		formatListItem,
	};
}
