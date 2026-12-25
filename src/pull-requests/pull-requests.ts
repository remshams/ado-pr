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
	textAttachmentName,
	validateImagePlaceholders,
} from "./attachments.ts";
import { createAttachmentService } from "./azure-attachments.ts";
import {
	assertDescriptionLength,
	assertEstimatedImageDescriptionLength,
} from "./description-length.ts";
import {
	createReviewerService,
	formatReviewerVotes,
	type PullRequestReviewer,
} from "./reviewers.ts";

export interface PullRequestRepository {
	id: string;
	name: string;
}

declare const commitRole: unique symbol;

/** A Git commit ID tagged with the role it plays for a pull request. */
type CommitId<Role extends "head" | "merge"> = string & {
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
	const {
		uploadAttachment,
		listAttachments,
		deleteAttachment,
		uploadImagesWithCleanup,
	} = createAttachmentService({ azure, ctx });
	const {
		resolveReviewers,
		prepareReviewerEdits,
		addReviewer,
		removeReviewer,
	} = createReviewerService({ azure, ctx });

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

		try {
			const attachments = await listAttachments(created.pullRequestId);
			preflightAttachments(attachments, [], images, created.pullRequestId);
		} catch (error) {
			throw new Error(
				`${(error as Error).message}\nPR #${created.pullRequestId} was created with its original placeholder description; no attachments were uploaded.`,
			);
		}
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
