import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	createService,
	ctx,
	pullRequest,
	pullRequestsUrl,
	repositoryUrl,
} from "../../tests/support/pull-requests.mjs";
import {
	createPullRequestService,
	findMergeStatus,
	findPullRequestState,
	sameCommit,
} from "./pull-requests.ts";

describe("pull request listing, resolution, creation, and updates", () => {
	test("lists the current identity's active repository pull requests in response order", async (t) => {
		const expected = [
			pullRequest({ pullRequestId: 91, title: "Second by ID" }),
			pullRequest({ pullRequestId: 12, title: "First by ID" }),
		];
		const { service, calls } = createService(t, [
			{ json: { authenticatedUser: { id: "creator/id +?#" } } },
			{ json: { count: expected.length, value: expected } },
		]);

		assert.deepEqual(await service.list(), expected);
		assert.deepEqual(
			calls.map(({ method, url, body }) => ({ method, url, body })),
			[
				{
					method: "GET",
					url:
						"https://dev.azure.com/test-org/_apis/connectionData?" +
						"connectOptions=1&lastChangeId=-1&lastChangeId64=-1&api-version=7.1-preview.1",
					body: null,
				},
				{
					method: "GET",
					url:
						`${repositoryUrl}/pullrequests?` +
						"searchCriteria.creatorId=creator%2Fid%20%2B%3F%23&" +
						"searchCriteria.status=active&api-version=7.1",
					body: null,
				},
			],
		);
	});

	test("lists pull requests assigned to the authenticated reviewer for a target branch", async (t) => {
		const expected = [pullRequest({ reviewers: [{ id: "me", vote: 10 }] })];
		const { service, calls } = createService(t, [
			{ json: { authenticatedUser: { id: "reviewer/id" } } },
			{ json: { value: expected } },
		]);

		assert.deepEqual(
			await service.list({ reviewing: true, target: "release/2026" }),
			expected,
		);
		assert.equal(
			calls.at(-1).url,
			`${repositoryUrl}/pullrequests?searchCriteria.reviewerId=reviewer%2Fid&` +
				"searchCriteria.status=active&searchCriteria.targetRefName=refs%2Fheads%2Frelease%2F2026&api-version=7.1",
		);
	});

	test("lists every active pull request without resolving the authenticated identity", async (t) => {
		const expected = [pullRequest()];
		const { service, calls } = createService(t, [
			{ json: { value: expected } },
		]);

		assert.deepEqual(await service.list({ all: true }), expected);
		assert.equal(calls.length, 1);
		assert.equal(
			calls[0].url,
			`${repositoryUrl}/pullrequests?searchCriteria.status=active&api-version=7.1`,
		);
	});

	test("an explicit pull request ID short-circuits without looking up the branch or fetching", async (t) => {
		const { service, calls } = createService(t);

		assert.equal(await service.resolveId(123), 123);
		assert.deepEqual(calls, []);
	});

	test("fetches full pull request details for an explicit ID", async (t) => {
		const expected = pullRequest({
			description: "Review the account validation changes.",
			status: "active",
			isDraft: true,
			targetRefName: "refs/heads/main",
			repository: { id: "repository-id", name: "test-repository" },
			lastMergeCommit: { commitId: "merge-commit-id" },
		});
		const { service, calls } = createService(t, [{ json: expected }]);

		assert.deepEqual(await service.get(42), expected);
		assert.deepEqual(
			calls.map(({ method, url, body }) => ({ method, url, body })),
			[
				{
					method: "GET",
					url: `${repositoryUrl}/pullRequests/42?api-version=7.1`,
					body: null,
				},
			],
		);
	});

	test("resolves an explicit ID to full pull request details", async (t) => {
		const expected = pullRequest({
			pullRequestId: 123,
			description: "Explicit PR",
		});
		const { service, calls } = createService(t, [{ json: expected }]);

		assert.deepEqual(await service.resolve(123), expected);
		assert.equal(calls.length, 1);
		assert.equal(
			calls[0].url,
			`${repositoryUrl}/pullRequests/123?api-version=7.1`,
		);
	});

	test("forwards bounded read controls through explicit and branch resolution", async () => {
		const controller = new AbortController();
		const controls = {
			signal: controller.signal,
			timeoutMs: 12_345,
			maxResponseBytes: 54_321,
		};
		const requests = [];
		const branchControls = [];
		const azure = {
			async request(url, options) {
				requests.push({ url, options });
				return url.includes("searchCriteria.sourceRefName")
					? { value: [pullRequest()] }
					: pullRequest();
			},
			async requestWithMetadata() {
				assert.fail("Unexpected metadata request");
			},
		};
		const service = createPullRequestService({
			azure,
			ctx,
			async getCurrentBranch(options) {
				branchControls.push(options);
				return "feature/test";
			},
		});

		await service.resolve(42, controls);
		await service.resolve(undefined, controls);

		assert.equal(requests.length, 3);
		assert.ok(requests.every(({ options }) => options === controls));
		assert.deepEqual(branchControls, [{ signal: controller.signal }]);
	});

	test("turns branch-discovery cancellation into a classified abort", async () => {
		const controller = new AbortController();
		controller.abort(new Error("untrusted abort reason"));
		let azureCalls = 0;
		const service = createPullRequestService({
			azure: {
				async request() {
					azureCalls += 1;
					assert.fail("Unexpected Azure request");
				},
				async requestWithMetadata() {
					assert.fail("Unexpected metadata request");
				},
			},
			ctx,
			async getCurrentBranch({ signal }) {
				assert.equal(signal, controller.signal);
				throw signal.reason;
			},
		});

		await assert.rejects(
			service.resolve(undefined, { signal: controller.signal }),
			(error) => {
				assert.equal(error.kind, "abort");
				assert.doesNotMatch(error.message, /untrusted abort reason/);
				return true;
			},
		);
		assert.equal(azureCalls, 0);
	});

	test("binds explicit and branch-selected IDs to their hydrated responses", async (t) => {
		const explicit = createService(t, [
			{ json: pullRequest({ pullRequestId: 999 }) },
		]);
		await assert.rejects(explicit.service.resolve(123), {
			message:
				"Malformed Azure DevOps response: hydrated pull request ID 999 did not match selected PR #123.",
		});

		const branch = createService(
			t,
			[
				{ json: { value: [pullRequest({ pullRequestId: 74 })] } },
				{ json: pullRequest({ pullRequestId: 75 }) },
			],
			async () => "feature/bound-selection",
		);
		await assert.rejects(branch.service.resolve(undefined), {
			message:
				"Malformed Azure DevOps response: hydrated pull request ID 75 did not match selected PR #74.",
		});
	});

	test("rejects malformed branch-search collections before hydrating a candidate", async (t) => {
		const malformedEnvelope = createService(
			t,
			[{ json: { value: {} } }],
			async () => "feature/malformed-collection",
		);
		await assert.rejects(
			malformedEnvelope.service.findForCurrentBranch(),
			/pull request collection value must be an array/,
		);

		const unsafeId = createService(
			t,
			[
				{
					json: {
						value: [
							pullRequest({ pullRequestId: Number.MAX_SAFE_INTEGER + 1 }),
						],
					},
				},
			],
			async () => "feature/unsafe-id",
		);
		await assert.rejects(
			unsafeId.service.findForCurrentBranch(),
			/pull request collection value\[0\]\.pullRequestId must be a positive safe integer/,
		);
		assert.equal(unsafeId.calls.length, 1);
	});

	test("uses the current branch and URL-encodes its full source ref", async (t) => {
		const { service, calls } = createService(
			t,
			[{ json: { value: [pullRequest({ pullRequestId: 73 })] } }],
			async () => "feature/a+b",
		);

		assert.equal(await service.resolveId(undefined), 73);

		assert.equal(calls.length, 1);
		assert.equal(calls[0].method, "GET");
		assert.equal(
			calls[0].url,
			`${repositoryUrl}/pullrequests?searchCriteria.sourceRefName=refs%2Fheads%2Ffeature%2Fa%2Bb&searchCriteria.status=active&api-version=7.1`,
		);
		assert.equal(calls[0].body, null);
	});

	test("lists the active pull requests for a named branch without reading the checkout", async (t) => {
		const { service, calls } = createService(
			t,
			[
				{
					json: {
						value: [
							pullRequest({ pullRequestId: 81 }),
							pullRequest({ pullRequestId: 82 }),
						],
					},
				},
				{ json: { value: [] } },
			],
			async () => {
				throw new Error("must not read the current branch");
			},
		);

		const found = await service.findActiveForBranch("feature/a+b");
		assert.deepEqual(
			found.map((pr) => pr.pullRequestId),
			[81, 82],
		);
		assert.deepEqual(await service.findActiveForBranch("refs/heads/none"), []);
		assert.equal(
			calls[0].url,
			`${repositoryUrl}/pullrequests?searchCriteria.sourceRefName=refs%2Fheads%2Ffeature%2Fa%2Bb&searchCriteria.status=active&api-version=7.1`,
		);
		assert.match(calls[1].url, /sourceRefName=refs%2Fheads%2Fnone&/);
	});

	test("hydrates branch search results so the full description is returned", async (t) => {
		const candidate = pullRequest({
			pullRequestId: 74,
			description: "Truncated collection description",
		});
		const expected = pullRequest({
			pullRequestId: 74,
			description: "Full description ".repeat(30),
			status: "active",
			isDraft: false,
			targetRefName: "refs/heads/main",
		});
		const { service, calls } = createService(
			t,
			[{ json: { value: [candidate] } }, { json: expected }],
			async () => "feature/show-details",
		);

		assert.deepEqual(await service.resolve(undefined), expected);
		assert.deepEqual(
			calls.map(({ method, url }) => ({ method, url })),
			[
				{
					method: "GET",
					url: `${repositoryUrl}/pullrequests?searchCriteria.sourceRefName=refs%2Fheads%2Ffeature%2Fshow-details&searchCriteria.status=active&api-version=7.1`,
				},
				{
					method: "GET",
					url: `${repositoryUrl}/pullRequests/74?api-version=7.1`,
				},
			],
		);
	});

	test("formats human-readable pull request details and strips branch ref prefixes", (t) => {
		const { service } = createService(t);

		assert.equal(
			service.format(
				pullRequest({
					description: "Line one\n\nLine two",
					status: "active",
					isDraft: true,
					targetRefName: "refs/heads/main",
				}),
			),
			"PR #42: Test pull request\n" +
				"Status: active\n" +
				"Draft: yes\n" +
				"Source: feature/test\n" +
				"Target: main\n" +
				"URL: https://dev.azure.com/test-org/test-project/_git/test-repository/pullrequest/42\n" +
				"Description:\n" +
				"Line one\n\nLine two",
		);
	});

	test("formats missing metadata and an empty description explicitly", (t) => {
		const { service } = createService(t);

		assert.equal(
			service.format(pullRequest({ description: "" })),
			"PR #42: Test pull request\n" +
				"Status: unknown\n" +
				"Draft: unknown\n" +
				"Source: feature/test\n" +
				"Target: unknown\n" +
				"URL: https://dev.azure.com/test-org/test-project/_git/test-repository/pullrequest/42\n" +
				"Description:\n" +
				"(empty)",
		);
	});

	test("formats concise list items with refs, links, and draft state", (t) => {
		const { service } = createService(t);

		assert.equal(
			service.formatListItem(
				pullRequest({
					pullRequestId: 17,
					title: "Draft item",
					isDraft: true,
					sourceRefName: "refs/heads/feature/draft-item",
					targetRefName: "refs/heads/main",
				}),
			),
			"- PR #17: Draft item [draft]\n" +
				"  feature/draft-item -> main\n" +
				"  https://dev.azure.com/test-org/test-project/_git/test-repository/pullrequest/17",
		);
		assert.equal(
			service.formatListItem(pullRequest({ targetRefName: undefined })),
			"- PR #42: Test pull request\n" +
				"  feature/test -> unknown\n" +
				"  https://dev.azure.com/test-org/test-project/_git/test-repository/pullrequest/42",
		);
	});

	test("formats every Azure reviewer vote in list items", (t) => {
		const { service } = createService(t);
		const reviewers = [
			{ id: "reject", displayName: "Reject", vote: -10 },
			{ id: "wait", displayName: "Wait", vote: -5 },
			{ id: "none", displayName: "None", vote: 0 },
			{ id: "suggest", displayName: "Suggest", vote: 5 },
			{ id: "approve", displayName: "Approve", vote: 10 },
			{ id: "unknown", displayName: "Unknown", vote: 3 },
		];

		assert.equal(
			service.formatListItem(pullRequest({ reviewers })),
			"- PR #42: Test pull request\n" +
				"  feature/test -> unknown\n" +
				"  Reviewers: Reject: rejected, Wait: waiting for author, None: no vote, " +
				"Suggest: approved with suggestions, Approve: approved, Unknown: vote 3\n" +
				"  https://dev.azure.com/test-org/test-project/_git/test-repository/pullrequest/42",
		);
	});

	test("reports when the current branch has no active pull request", async (t) => {
		const { service, calls } = createService(
			t,
			[{ json: { value: [] } }],
			async () => "feature/missing",
		);

		await assert.rejects(service.resolveId(undefined), {
			message:
				'No active pull request found for branch "feature/missing" in test-org/test-project/test-repository.',
		});

		assert.equal(calls.length, 1);
	});

	test("reports every candidate when the current branch has multiple active pull requests", async (t) => {
		const { service, calls } = createService(
			t,
			[
				{
					json: {
						value: [
							pullRequest({ pullRequestId: 10, title: "First candidate" }),
							pullRequest({ pullRequestId: 20, title: "Second candidate" }),
						],
					},
				},
			],
			async () => "feature/ambiguous",
		);

		await assert.rejects(service.resolveId(undefined), {
			message:
				'Multiple active pull requests found for branch "feature/ambiguous"; pass --pr <id> to disambiguate:\n' +
				"  #10: First candidate\n" +
				"  #20: Second candidate",
		});

		assert.equal(calls.length, 1);
	});

	test("updates only the pull request description", async (t) => {
		const updated = pullRequest({ description: "Updated description" });
		const { service, calls } = createService(t, [{ json: updated }]);

		assert.deepEqual(
			await service.update(42, { description: "Updated description" }),
			updated,
		);
		assert.deepEqual(
			calls.map(({ method, url, body }) => ({
				method,
				url,
				body: JSON.parse(body),
			})),
			[
				{
					method: "PATCH",
					url: `${repositoryUrl}/pullRequests/42?api-version=7.1`,
					body: { description: "Updated description" },
				},
			],
		);
	});

	test("sends an explicitly empty description so an existing description can be cleared", async (t) => {
		const updated = pullRequest({ description: "" });
		const { service, calls } = createService(t, [{ json: updated }]);

		assert.deepEqual(await service.update(42, { description: "" }), updated);
		assert.deepEqual(JSON.parse(calls[0].body), { description: "" });
	});

	test("marks a pull request as draft without sending description", async (t) => {
		const updated = pullRequest({ isDraft: true });
		const { service, calls } = createService(t, [{ json: updated }]);

		assert.deepEqual(await service.update(42, { draft: true }), updated);
		assert.deepEqual(JSON.parse(calls[0].body), { isDraft: true });
	});

	test("updates description and draft state in one request", async (t) => {
		const updated = pullRequest({
			description: "Work in progress",
			isDraft: true,
		});
		const { service, calls } = createService(t, [{ json: updated }]);

		assert.deepEqual(
			await service.update(42, {
				description: "Work in progress",
				draft: true,
			}),
			updated,
		);
		assert.deepEqual(JSON.parse(calls[0].body), {
			description: "Work in progress",
			isDraft: true,
		});
	});

	test("accepts a 4,000-character description and rejects 4,001 before a request", async (t) => {
		const boundaryDescription = "x".repeat(4_000);
		const accepted = createService(t, [
			{ json: pullRequest({ description: boundaryDescription }) },
		]);

		await accepted.service.update(42, { description: boundaryDescription });
		assert.equal(JSON.parse(accepted.calls[0].body).description.length, 4_000);

		const rejected = createService(t);
		await assert.rejects(
			rejected.service.update(42, { description: "x".repeat(4_001) }),
			{
				message:
					"Pull request description exceeds Azure DevOps' 4,000-character limit (received 4001 characters).",
			},
		);
		assert.deepEqual(rejected.calls, []);
	});

	test("rejects an update without fields before making a request", async (t) => {
		const { service, calls } = createService(t);

		await assert.rejects(service.update(42, {}), {
			message: "At least one pull request field is required for an update.",
		});
		assert.deepEqual(calls, []);
	});

	test("retargets a pull request while normalizing only plain branch names", async (t) => {
		const { service, calls } = createService(t, [
			{ json: pullRequest({ targetRefName: "refs/heads/release/2026" }) },
			{ json: pullRequest({ targetRefName: "refs/heads/main" }) },
		]);

		await service.update(42, { target: "release/2026" });
		await service.update(42, { target: "refs/heads/main" });

		assert.deepEqual(
			calls.map(({ method, body }) => ({ method, body: JSON.parse(body) })),
			[
				{
					method: "PATCH",
					body: { targetRefName: "refs/heads/release/2026" },
				},
				{ method: "PATCH", body: { targetRefName: "refs/heads/main" } },
			],
		);
	});

	test("retargets before applying the other edits", async (t) => {
		const { service, calls } = createService(t, [
			{ json: pullRequest({ targetRefName: "refs/heads/main" }) },
			{ json: pullRequest({ description: "Rebased onto main" }) },
		]);

		assert.equal(
			await service.edit(42, {
				target: "main",
				description: "Rebased onto main",
			}),
			42,
		);
		assert.deepEqual(
			calls.map(({ method, body }) => ({ method, body: JSON.parse(body) })),
			[
				{ method: "PATCH", body: { targetRefName: "refs/heads/main" } },
				{ method: "PATCH", body: { description: "Rebased onto main" } },
			],
		);
	});

	test("retargets when the target is the only edit", async (t) => {
		const { service, calls } = createService(t, [
			{ json: pullRequest({ targetRefName: "refs/heads/main" }) },
		]);

		assert.equal(await service.edit(42, { target: "main" }), 42);
		assert.deepEqual(
			calls.map(({ method, body }) => ({ method, body: JSON.parse(body) })),
			[{ method: "PATCH", body: { targetRefName: "refs/heads/main" } }],
		);
	});

	test("does not retarget when the new description is too long", async (t) => {
		const { service, calls } = createService(t);

		await assert.rejects(
			service.edit(42, { target: "main", description: "x".repeat(4_001) }),
			{
				message:
					"Pull request description exceeds Azure DevOps' 4,000-character limit (received 4001 characters).",
			},
		);
		assert.deepEqual(calls, []);
	});

	test("stops the edit when Azure rejects the new target", async (t) => {
		const { service, calls } = createService(t, [
			{
				status: 400,
				statusText: "Bad Request",
				body: '{"message":"The target branch does not exist."}',
			},
		]);

		await assert.rejects(
			service.edit(42, { target: "missing", draft: true }),
			/400 Bad Request[\s\S]*The target branch does not exist\./,
		);
		assert.equal(calls.length, 1);
	});

	test("creates from explicit source and target branches while normalizing only plain refs", async (t) => {
		const created = pullRequest({ pullRequestId: 88 });
		const { service, calls } = createService(t, [{ json: created }]);

		assert.deepEqual(
			await service.create({
				title: "Release fix",
				description: "Ready to merge",
				sourceBranch: "feature/release-fix",
				targetBranch: "refs/heads/release/2026",
				draft: false,
			}),
			created,
		);

		assert.equal(calls.length, 1);
		assert.equal(calls[0].url, pullRequestsUrl);
		assert.equal(calls[0].method, "POST");
		assert.deepEqual(JSON.parse(calls[0].body), {
			sourceRefName: "refs/heads/feature/release-fix",
			targetRefName: "refs/heads/release/2026",
			title: "Release fix",
			description: "Ready to merge",
			isDraft: false,
		});
	});

	test("resolves the current source and default target before posting the creation request", async (t) => {
		const created = pullRequest({ pullRequestId: 91 });
		const { service, calls } = createService(
			t,
			[{ json: { defaultBranch: "refs/heads/main" } }, { json: created }],
			async () => "feature/from-git",
		);

		assert.deepEqual(
			await service.create({
				title: "Detected branches",
				draft: false,
			}),
			created,
		);

		assert.equal(calls.length, 2);
		assert.deepEqual(
			calls.map(({ method, url }) => ({ method, url })),
			[
				{ method: "GET", url: `${repositoryUrl}?api-version=7.1` },
				{ method: "POST", url: pullRequestsUrl },
			],
		);
		assert.deepEqual(JSON.parse(calls[1].body), {
			sourceRefName: "refs/heads/feature/from-git",
			targetRefName: "refs/heads/main",
			title: "Detected branches",
			description: "",
			isDraft: false,
		});
	});

	test("does not post when the repository has no default branch", async (t) => {
		const { service, calls } = createService(t, [{ json: {} }]);

		await assert.rejects(
			service.create({
				title: "Cannot target",
				sourceBranch: "feature/known-source",
				draft: false,
			}),
			{
				message:
					"Could not determine the default branch for test-org/test-project/test-repository; pass --target explicitly.",
			},
		);

		assert.deepEqual(
			calls.map(({ method, url }) => ({ method, url })),
			[{ method: "GET", url: `${repositoryUrl}?api-version=7.1` }],
		);
	});

	test("rejects an over-limit create description before any Azure request", async (t) => {
		const { service, calls } = createService(t);

		await assert.rejects(
			service.create({
				title: "Too much detail",
				description: "x".repeat(4_001),
				sourceBranch: "feature/known",
				targetBranch: "main",
				draft: false,
			}),
			{
				message:
					"Pull request description exceeds Azure DevOps' 4,000-character limit (received 4001 characters).",
			},
		);
		assert.deepEqual(calls, []);
	});

	test("sends an empty description and the requested draft state", async (t) => {
		const { service, calls } = createService(t, [{ json: pullRequest() }]);

		await service.create({
			title: "Draft without description",
			sourceBranch: "refs/heads/feature/draft",
			targetBranch: "main",
			draft: true,
		});

		assert.equal(calls.length, 1);
		assert.deepEqual(JSON.parse(calls[0].body), {
			sourceRefName: "refs/heads/feature/draft",
			targetRefName: "refs/heads/main",
			title: "Draft without description",
			description: "",
			isDraft: true,
		});
	});
});

describe("pull request states and commits", () => {
	test("findPullRequestState matches ignoring case and rejects unknown values", () => {
		assert.equal(findPullRequestState("Active"), "active");
		assert.equal(findPullRequestState("COMPLETED"), "completed");
		assert.equal(findPullRequestState("draft"), undefined);
		assert.equal(findPullRequestState(undefined), undefined);
	});

	test("findMergeStatus matches ignoring case and rejects unknown values", () => {
		assert.equal(findMergeStatus("Conflicts"), "conflicts");
		assert.equal(findMergeStatus("rejectedbypolicy"), "rejectedByPolicy");
		assert.equal(findMergeStatus("merged"), undefined);
		assert.equal(findMergeStatus(null), undefined);
	});

	test("sameCommit compares commit IDs ignoring case", () => {
		assert.equal(sameCommit("ABC123", "abc123"), true);
		assert.equal(sameCommit("abc123", "def456"), false);
		assert.equal(sameCommit(undefined, undefined), true);
		assert.equal(sameCommit("abc123", undefined), false);
	});
});
