import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	createWaitHarness,
	transientError,
} from "../../tests/support/build-wait.mjs";
import { build, headPr, pullRequest } from "../../tests/support/builds.mjs";

describe("build wait --latest follows the PR head", () => {
	const newHead = () =>
		pullRequest({
			...headPr(),
			lastMergeSourceCommit: { commitId: "HEAD-2" },
			lastMergeCommit: { commitId: "new-merge" },
		});
	const noBuilds = () => [{ value: [] }, { value: [] }];
	const listed = (candidate) => [{ value: [candidate] }, { value: [] }];

	function followHarness(responses, refreshed = [], options = {}) {
		let reads = 0;
		const harness = createWaitHarness(responses, {
			resolvedPr: headPr(),
			refreshedPr: () => {
				const next = refreshed[Math.min(reads++, refreshed.length - 1)];
				if (next instanceof Error) throw next;
				return next;
			},
			...options,
		});
		const events = [];
		const wait = (waitOptions = {}) =>
			harness.service.wait(42, "latest", {
				onProgress: (event) => events.push(event),
				...waitOptions,
			});
		return { ...harness, events, wait };
	}

	test("waits for a build to appear, then follows it to the end", async () => {
		const { service, events, pullRequestCalls, wait } = followHarness(
			[
				...noBuilds(),
				...listed(build({ status: "inProgress" })),
				build({ status: "inProgress" }),
				build({ result: "succeeded" }),
			],
			[headPr()],
		);
		const result = await wait();
		assert.equal(result.outcome, "succeeded");
		assert.equal(result.buildId, 700);
		assert.equal(result.validatesHead, true);
		assert.equal(result.alreadyCompleted, false);
		assert.equal(result.pollCount, 3);
		assert.deepEqual(
			events.map(({ type }) => type),
			["waiting-for-build", "build-selected", "state", "state"],
		);
		assert.equal(
			service.formatWaitProgress(events[0]),
			"PR #42: no build validates head HEAD-1 yet; waiting for one.",
		);
		assert.equal(
			service.formatWaitProgress(events[1]),
			"PR #42, build 700: selected for head HEAD-1.",
		);
		assert.deepEqual(pullRequestCalls, [
			{ method: "resolve", requestedPrId: 42 },
			{ method: "get", prId: 42 },
			{ method: "get", prId: 42 },
		]);
	});

	test("ends with no-build when no build validates the head within 10 minutes", async () => {
		const { service, wait } = followHarness(
			[...noBuilds(), ...noBuilds(), ...noBuilds()],
			[headPr()],
		);
		const result = await wait({ intervalSeconds: 300 });
		assert.equal(result.outcome, "no-build");
		assert.equal(result.buildId, null);
		assert.equal(result.build, null);
		assert.equal(result.timedOut, false);
		assert.equal(result.elapsedSeconds, 600);
		assert.equal(
			service.formatWaitResult(result),
			"No build validated the head of PR #42 (commit HEAD-1) within 10 minutes; 600.0s elapsed; 3 poll(s); 0 transient failure(s).\n" +
				"Draft: yes. Check that the build policy runs for this pull request, or queue a build with `pr.sh build queue --pr 42`.",
		);
	});

	test("times out instead when the timeout is shorter than the wait for a build", async () => {
		const { service, wait } = followHarness(
			[...noBuilds(), ...noBuilds()],
			[headPr()],
		);
		const result = await wait({ intervalSeconds: 30, timeoutSeconds: 60 });
		assert.equal(result.outcome, "timeout");
		assert.equal(result.buildId, null);
		assert.match(
			service.formatWaitResult(result),
			/^build wait for PR #42 timed out before a build validated head HEAD-1;/,
		);
	});

	test("switches to the build for the new head when the head moves", async () => {
		const next = build({ id: 701, sourceVersion: "new-merge" });
		const { service, events, wait } = followHarness(
			[
				...listed(build({ status: "inProgress" })),
				build({ status: "inProgress" }),
				...listed({ ...next, status: "inProgress" }),
				{ ...next, result: "succeeded" },
			],
			[newHead()],
		);
		const result = await wait();
		assert.equal(result.outcome, "succeeded");
		assert.equal(result.buildId, 701);
		assert.equal(result.validatesHead, true);
		assert.equal(result.pullRequest.currentHeadCommit, "HEAD-2");
		const switched = events.filter(({ type }) => type === "build-selected");
		assert.deepEqual(
			switched.map(({ buildId, previousBuildId }) => [
				buildId,
				previousBuildId,
			]),
			[
				[700, null],
				[701, 700],
			],
		);
		assert.equal(
			service.formatWaitProgress(switched[1]),
			"PR #42, build 701: selected for head HEAD-2. The head moved, so build 700 no longer counts.",
		);
	});

	test("ends with no-build when the head moves and no build follows", async () => {
		const { events, wait } = followHarness(
			[
				...listed(build({ status: "inProgress" })),
				build({ status: "inProgress" }),
				...noBuilds(),
				...noBuilds(),
				...noBuilds(),
			],
			[newHead()],
		);
		const result = await wait({ intervalSeconds: 300 });
		assert.equal(result.outcome, "no-build");
		assert.equal(result.elapsedSeconds, 900);
		const waiting = events.filter(({ type }) => type === "waiting-for-build");
		assert.equal(waiting.length, 1);
		assert.equal(waiting[0].pullRequest.currentHeadCommit, "HEAD-2");
	});

	test("keeps the selected build when only the merge commit changes", async () => {
		const { wait } = followHarness(
			[
				...listed(build({ status: "inProgress" })),
				build({ status: "inProgress" }),
				build({ result: "succeeded" }),
			],
			[
				pullRequest({
					...headPr(),
					lastMergeCommit: { commitId: "new-merge" },
				}),
			],
		);
		const result = await wait();
		assert.equal(result.buildId, 700);
		assert.equal(result.outcome, "succeeded");
		assert.equal(result.validatesHead, false);
	});

	test("ends with no-build after 10 minutes even with a longer interval", async () => {
		const { wait } = followHarness([...noBuilds(), ...noBuilds()], [headPr()]);
		const result = await wait({ intervalSeconds: 3600, timeoutSeconds: 7200 });
		assert.equal(result.outcome, "no-build");
		assert.equal(result.elapsedSeconds, 600);
		assert.equal(result.pollCount, 2);
	});

	test("ends with no-build on time after a transient failure", async () => {
		const { wait } = followHarness(
			[...noBuilds(), transientError("http", 503), ...noBuilds()],
			[headPr()],
		);
		const result = await wait({ intervalSeconds: 3600, timeoutSeconds: 7200 });
		assert.equal(result.outcome, "no-build");
		assert.equal(result.transientFailureCount, 1);
		assert.equal(result.elapsedSeconds, 600);
	});

	test("caps a retry after a transient failure at the end of the wait for a build", async () => {
		const { wait } = followHarness(
			[transientError("http", 503), ...noBuilds()],
			[headPr()],
		);
		const result = await wait({ intervalSeconds: 3600, timeoutSeconds: 7200 });
		assert.equal(result.outcome, "no-build");
		assert.equal(result.elapsedSeconds, 600);
		assert.equal(result.pollCount, 2);
	});

	test("follows the head through two moves", async () => {
		const third = pullRequest({
			...headPr(),
			lastMergeSourceCommit: { commitId: "HEAD-3" },
			lastMergeCommit: { commitId: "third-merge" },
		});
		const last = build({ id: 702, sourceVersion: "third-merge" });
		const { events, wait } = followHarness(
			[
				...listed(build({ status: "inProgress" })),
				build({ status: "inProgress" }),
				...noBuilds(),
				...listed({ ...last, status: "inProgress" }),
				{ ...last, result: "succeeded" },
			],
			[newHead(), third],
		);
		const result = await wait();
		assert.equal(result.buildId, 702);
		assert.equal(result.outcome, "succeeded");
		assert.deepEqual(
			events
				.filter(({ type }) => type === "build-selected")
				.map(({ buildId, previousBuildId }) => [buildId, previousBuildId]),
			[
				[700, null],
				[702, 700],
			],
		);
	});

	test("retries a transient failure while rereading the PR", async () => {
		const { wait } = followHarness(
			[
				...listed(build({ status: "inProgress" })),
				build({ status: "inProgress" }),
				build({ result: "succeeded" }),
			],
			[transientError("http", 503), headPr()],
		);
		const result = await wait();
		assert.equal(result.outcome, "succeeded");
		assert.equal(result.transientFailureCount, 1);
	});

	test("stops with an error when the PR is not active and no build is selected", async () => {
		const completed = pullRequest({ ...headPr(), status: "completed" });
		const atStart = followHarness([], [completed], { resolvedPr: completed });
		await assert.rejects(atStart.wait(), /PR #42 is completed/);
		assert.equal(atStart.calls.length, 0);

		const whileWaiting = followHarness([...noBuilds()], [completed]);
		await assert.rejects(whileWaiting.wait(), /PR #42 is completed/);
	});

	test("keeps --build pinned when the head moves", async () => {
		const { service } = createWaitHarness(
			[build({ status: "inProgress" }), build({ result: "succeeded" })],
			{ resolvedPr: headPr(), refreshedPr: newHead() },
		);
		const result = await service.wait(42, 700, { intervalSeconds: 10 });
		assert.equal(result.buildId, 700);
		assert.equal(result.validatesHead, false);
	});
});
