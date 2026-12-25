import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	createService,
	repositoryUrl,
} from "../../tests/support/pull-requests.mjs";
import { formatReviewerVotes, summarizeReviewers } from "./reviewers.ts";

describe("pull request reviewers", () => {
	test("formatReviewerVotes labels reviewers by name and tolerates a missing list", () => {
		assert.deepEqual(formatReviewerVotes(undefined), []);
		assert.deepEqual(
			formatReviewerVotes([
				{ id: "a", displayName: "Ada", vote: 10 },
				{ id: "b", uniqueName: "bob@example.test" },
				{ id: "c" },
			]),
			["Ada: approved", "bob@example.test: no vote", "c: no vote"],
		);
	});

	test("summarizeReviewers reports the vote, its label and the required flag", () => {
		assert.deepEqual(summarizeReviewers(undefined), []);
		assert.deepEqual(
			summarizeReviewers([
				{ id: "a", displayName: "Ada", vote: -10, isRequired: true },
				{ id: "b", uniqueName: "bob@example.test", isRequired: false },
				{ id: "c", vote: 3 },
			]),
			[
				{ name: "Ada", vote: -10, voteLabel: "rejected", required: true },
				{
					name: "bob@example.test",
					vote: 0,
					voteLabel: "no vote",
					required: false,
				},
				{ name: "c", vote: 3, voteLabel: "vote 3", required: false },
			],
		);
	});

	test("resolves an active reviewer by exact Account property and uses the dedicated endpoint", async (t) => {
		const { service, calls } = createService(t, [
			{
				json: {
					value: [
						{
							id: "reviewer/id +?#",
							providerDisplayName: "Ada Lovelace",
							isActive: true,
							properties: { Account: { $value: "ada@example.test" } },
						},
						{
							id: "inactive",
							providerDisplayName: "ada@example.test",
							isActive: false,
						},
					],
				},
			},
			{ json: { value: [] } },
			{ body: "" },
		]);

		assert.equal(
			await service.edit(42, { reviewers: ["ADA@EXAMPLE.TEST"] }),
			42,
		);
		assert.deepEqual(
			calls.map(({ method, url, body }) => ({ method, url, body })),
			[
				{
					method: "GET",
					url:
						"https://vssps.dev.azure.com/test-org/_apis/identities?" +
						"searchFilter=General&filterValue=ADA%40EXAMPLE.TEST&queryMembership=None&api-version=7.1",
					body: null,
				},
				{
					method: "GET",
					url: `${repositoryUrl}/pullRequests/42/reviewers?api-version=7.1`,
					body: null,
				},
				{
					method: "PUT",
					url:
						`${repositoryUrl}/pullRequests/42/reviewers/` +
						"reviewer%2Fid%20%2B%3F%23?api-version=7.1",
					body: JSON.stringify({ id: "reviewer/id +?#", vote: 0 }),
				},
			],
		);
	});

	test("does not reset the vote when adding an existing reviewer", async (t) => {
		const identity = {
			id: "existing-reviewer",
			providerDisplayName: "Ada Lovelace",
			isActive: true,
		};
		const { service, calls } = createService(t, [
			{ json: { value: [identity] } },
			{
				json: {
					value: [
						{
							id: "EXISTING-REVIEWER",
							displayName: "Ada Lovelace",
							uniqueName: "ada@example.test",
							vote: 10,
						},
					],
				},
			},
		]);

		assert.equal(await service.edit(42, { reviewers: ["Ada Lovelace"] }), 42);
		assert.deepEqual(
			calls.map(({ method, url }) => ({ method, url })),
			[
				{
					method: "GET",
					url:
						"https://vssps.dev.azure.com/test-org/_apis/identities?" +
						"searchFilter=General&filterValue=Ada%20Lovelace&queryMembership=None&api-version=7.1",
				},
				{
					method: "GET",
					url: `${repositoryUrl}/pullRequests/42/reviewers?api-version=7.1`,
				},
			],
		);
	});

	test("accepts an exact case-insensitive custom display name and prefers it in labels", async (t) => {
		const identity = {
			id: "custom-reviewer",
			customDisplayName: "Ada Team Alias",
			providerDisplayName: "Provider Name",
			isActive: true,
		};
		const { service, calls } = createService(t, [
			{ json: { value: [identity] } },
			{ json: { value: [] } },
			{ body: "" },
		]);

		assert.equal(await service.edit(42, { reviewers: ["ADA TEAM ALIAS"] }), 42);
		assert.deepEqual(
			calls.map(({ method }) => method),
			["GET", "GET", "PUT"],
		);

		const ambiguous = createService(t, [
			{
				json: {
					value: [identity, { ...identity, id: "other-reviewer" }],
				},
			},
		]);
		await assert.rejects(
			ambiguous.service.edit(42, { reviewers: ["ada team alias"] }),
			{
				message:
					'Reviewer "ada team alias" is ambiguous; exact matches were:\n' +
					"  Ada Team Alias (custom-reviewer)\n" +
					"  Ada Team Alias (other-reviewer)",
			},
		);
	});

	test("rejects zero and ambiguous exact active reviewer matches", async (t) => {
		const zero = createService(t, [
			{
				json: {
					value: [
						{ id: "inactive", providerDisplayName: "Ada", isActive: false },
						{
							id: "partial",
							providerDisplayName: "Ada Example",
							isActive: true,
						},
					],
				},
			},
		]);
		await assert.rejects(zero.service.edit(42, { reviewers: ["Ada"] }), {
			message:
				'No active Azure DevOps identity exactly matched reviewer "Ada" by custom display name, display name, account, or mail.',
		});

		const ambiguous = createService(t, [
			{
				json: {
					value: [
						{ id: "one", providerDisplayName: "Ada", isActive: true },
						{ id: "two", providerDisplayName: "ADA", isActive: true },
					],
				},
			},
		]);
		await assert.rejects(
			ambiguous.service.edit(42, { reviewers: ["ada"] }),
			/Reviewer "ada" is ambiguous; exact matches were:/,
		);
	});

	test("removes an inactive current reviewer without an identity lookup", async (t) => {
		const { service, calls } = createService(t, [
			{
				json: {
					value: [
						{
							id: "inactive/id",
							displayName: "Former Reviewer",
							uniqueName: "former@example.test",
							inactive: true,
							vote: 10,
						},
					],
				},
			},
			{ status: 204 },
		]);

		assert.equal(
			await service.edit(42, { removeReviewers: ["FORMER@EXAMPLE.TEST"] }),
			42,
		);
		assert.deepEqual(
			calls.map(({ method, url }) => ({ method, url })),
			[
				{
					method: "GET",
					url: `${repositoryUrl}/pullRequests/42/reviewers?api-version=7.1`,
				},
				{
					method: "DELETE",
					url: `${repositoryUrl}/pullRequests/42/reviewers/inactive%2Fid?api-version=7.1`,
				},
			],
		);
	});

	test("rejects zero and ambiguous current reviewer removal matches before mutation", async (t) => {
		const zero = createService(t, [{ json: { value: [] } }]);
		await assert.rejects(
			zero.service.edit(42, { removeReviewers: ["Missing"] }),
			{
				message:
					'No current reviewer exactly matched "Missing" by display name or unique name on PR #42.',
			},
		);
		assert.ok(zero.calls.every((call) => call.method === "GET"));

		const ambiguous = createService(t, [
			{
				json: {
					value: [
						{ id: "one", displayName: "Ada", uniqueName: "one@example.test" },
						{ id: "two", displayName: "ADA", uniqueName: "two@example.test" },
					],
				},
			},
		]);
		await assert.rejects(
			ambiguous.service.edit(42, { removeReviewers: ["ada"] }),
			/Current reviewer "ada" is ambiguous on PR #42; exact matches were:/,
		);
		assert.ok(ambiguous.calls.every((call) => call.method === "GET"));
	});

	test("rejects the same resolved reviewer in add and remove sets before mutation", async (t) => {
		const identity = { id: "same", providerDisplayName: "Ada", isActive: true };
		const { service, calls } = createService(t, [
			{ json: { value: [identity] } },
			{
				json: {
					value: [
						{
							id: "same",
							displayName: "ADA",
							uniqueName: "ada@example.test",
							vote: 5,
						},
					],
				},
			},
		]);

		await assert.rejects(
			service.edit(42, { reviewers: ["Ada"], removeReviewers: ["ada"] }),
			{
				message:
					"Cannot add and remove reviewer Ada (same) in the same command.",
			},
		);
		assert.equal(calls.length, 2);
		assert.ok(calls.every((call) => call.method === "GET"));
	});
});
