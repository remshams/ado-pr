import assert from "node:assert/strict";
import { createPullRequestService } from "../../src/pull-requests/pull-requests.ts";
import { createAzureRequester } from "../../src/shared/azure.ts";
import { createMockFetch } from "../test-helpers.mjs";

export const ctx = {
	organization: "test-org",
	project: "test-project",
	repository: "test-repository",
};
const pat = "test-only-fake-pat";
export const repositoryUrl =
	"https://dev.azure.com/test-org/test-project/_apis/git/repositories/test-repository";
export const pullRequestsUrl = `${repositoryUrl}/pullrequests?api-version=7.1`;

export function pullRequest(overrides = {}) {
	return {
		pullRequestId: 42,
		title: "Test pull request",
		sourceRefName: "refs/heads/feature/test",
		...overrides,
	};
}

export function createService(
	t,
	responses = [],
	getCurrentBranch = async () =>
		assert.fail("Unexpected current branch lookup"),
) {
	const { fetch, calls } = createMockFetch(t, responses);
	const azure = createAzureRequester({ pat, fetch });
	const service = createPullRequestService({ azure, ctx, getCurrentBranch });
	return { service, calls };
}
