import type { AzureRequester } from "../shared/azure.ts";
import { API_VERSION, pullRequestApiUrl } from "../shared/azure.ts";
import type { AzureDevOpsRepoContext } from "../shared/lib.ts";

/** The vote values Azure DevOps stores for a reviewer. */
export type ReviewerVote = -10 | -5 | 0 | 5 | 10;

export interface PullRequestReviewer {
	id: string;
	displayName?: string;
	uniqueName?: string;
	vote?: ReviewerVote;
	isRequired?: boolean;
}

interface AzureIdentity {
	id: string;
	customDisplayName?: string;
	providerDisplayName?: string;
	isActive?: boolean;
	properties?: Record<string, unknown>;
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
	reviewers: PullRequestReviewer[] | undefined,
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
	reviewers: PullRequestReviewer[] | undefined,
): string[] {
	return summarizeReviewers(reviewers).map(
		(reviewer) => `${reviewer.name}: ${reviewer.voteLabel}`,
	);
}

/** Resolves reviewer names to identities and adds or removes reviewers on a pull request. */
export function createReviewerService({
	azure,
	ctx,
}: {
	azure: AzureRequester;
	ctx: AzureDevOpsRepoContext;
}) {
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

	return {
		resolveReviewers,
		prepareReviewerEdits,
		addReviewer,
		removeReviewer,
	};
}
