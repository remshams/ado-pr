import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
	createService,
	pullRequest,
	pullRequestsUrl,
	repositoryUrl,
} from "../../tests/support/pull-requests.mjs";

// Mirrors the service's longest expected attachment URL: GUID-length project and repository.
function estimatedAttachmentUrl(filename, prId = 42) {
	return `https://dev.azure.com/test-org/${"test-project".padEnd(36, "0")}/_apis/git/repositories/${"test-repository".padEnd(36, "0")}/pullRequests/${prId}/attachments/${filename}`;
}

function imageMarkdown(filename, url) {
	return `![${filename}](<${url}>)<!-- ado-pr-image:${filename} -->`;
}

/** A description whose estimated length is exactly the limit, so only a longer real URL overflows. */
function descriptionAtEstimatedLimit(filename) {
	const markdown = imageMarkdown(filename, estimatedAttachmentUrl(filename));
	return `${"x".repeat(4_000 - markdown.length)}{{image:${filename}}}`;
}

function createTempImage(t, filename, bytes = [0, 255, 16]) {
	const directory = mkdtempSync(join(tmpdir(), "ado-pr-image-test-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, filename);
	writeFileSync(path, Buffer.from(bytes));
	return path;
}

describe("pull request attachments and description images", () => {
	test("uploads any file using the shared attachment upload request", async (t) => {
		const path = createTempImage(t, "change.patch", [65, 66]);
		const { service, calls } = createService(t, [
			{
				json: {
					displayName: "review.txt",
					url: "https://files.test/review.txt",
				},
			},
		]);
		assert.deepEqual(await service.attach(42, path, { name: "review.txt" }), {
			displayName: "review.txt",
			url: "https://files.test/review.txt",
		});
		assert.equal(calls[0].method, "POST");
		assert.match(calls[0].url, /pullRequests\/42\/attachments\/review.txt/);
		assert.deepEqual(calls[0].body, { encoding: "base64", data: "QUI=" });
	});

	test("rejects an empty attachment name before any request", async (t) => {
		const path = createTempImage(t, "change.patch");
		const { service, calls } = createService(t);
		await assert.rejects(
			service.attach(42, path, { name: "" }),
			/--name must not be empty\./,
		);
		assert.equal(calls.length, 0);
	});

	test("rejects .patch and .diff attachments before any request and suggests a .txt name", async (t) => {
		const { service, calls } = createService(t);
		await assert.rejects(
			service.attach(42, createTempImage(t, "change.patch")),
			{
				message:
					'Azure DevOps rejects ".patch" attachments. Rename the file with --name, for example --name "change.patch.txt".',
			},
		);
		await assert.rejects(
			service.attach(42, createTempImage(t, "trace.bin"), {
				name: "fix.DIFF",
				nameFlag: "--attachment-name",
			}),
			{
				message:
					'Azure DevOps rejects ".diff" attachments. Rename the file with --attachment-name, for example --attachment-name "fix.DIFF.txt".',
			},
		);
		assert.equal(calls.length, 0);
	});

	test("reads the attachment file before resolving the branch pull request", async (t) => {
		const { service, calls } = createService(t, [], async () =>
			assert.fail("Unexpected current branch lookup"),
		);
		await assert.rejects(
			service.attach(undefined, join(tmpdir(), "ado-pr-missing", "trace.bin")),
			{ code: "ENOENT" },
		);
		assert.equal(calls.length, 0);
	});

	test("suggests a generic name when Azure rejects a .txt attachment", async (t) => {
		const { service } = createService(t, [
			{
				status: 400,
				statusText: "Bad Request",
				body: '{"message":"Unsupported file"}',
			},
		]);
		await assert.rejects(
			service.attach(42, createTempImage(t, "notes.TXT")),
			/--name "attachment\.txt"/,
		);
	});

	test("names the caller's flag in attachment name errors", async (t) => {
		const path = createTempImage(t, "trace.bin");
		const { service, calls } = createService(t, [
			{
				status: 400,
				statusText: "Bad Request",
				body: '{"message":"Unsupported file"}',
			},
		]);
		await assert.rejects(
			service.attach(42, path, {
				name: "",
				nameFlag: "--attachment-name",
			}),
			/--attachment-name must not be empty\./,
		);
		assert.equal(calls.length, 0);
		await assert.rejects(
			service.attach(42, path, { nameFlag: "--attachment-name" }),
			/Try renaming the file with --attachment-name, for example --attachment-name "trace.bin.txt"/,
		);
	});

	test("adds a rename suggestion to Azure upload rejection details", async (t) => {
		const path = createTempImage(t, "trace.bin");
		const { service } = createService(t, [
			{
				status: 400,
				statusText: "Bad Request",
				body: '{"message":"Unsupported file"}',
			},
		]);
		await assert.rejects(
			service.attach(42, path),
			/400 Bad Request[\s\S]*Unsupported file[\s\S]*--name "trace.bin.txt"/,
		);
	});

	test("does not suggest renaming after an unauthorized upload rejection", async (t) => {
		const path = createTempImage(t, "trace.bin");
		const { service } = createService(t, [
			{
				status: 401,
				statusText: "Unauthorized",
				body: '{"message":"Invalid PAT"}',
			},
		]);
		await assert.rejects(service.attach(42, path), (error) => {
			assert.match(error.message, /401 Unauthorized/);
			assert.doesNotMatch(error.message, /Try renaming/);
			return true;
		});
	});

	test("does not suggest renaming after a server upload failure", async (t) => {
		const path = createTempImage(t, "trace.bin");
		const { service } = createService(t, [
			{
				status: 500,
				statusText: "Internal Server Error",
				body: '{"message":"Unavailable"}',
			},
		]);
		await assert.rejects(service.attach(42, path), (error) => {
			assert.match(error.message, /500 Internal Server Error/);
			assert.doesNotMatch(error.message, /Try renaming/);
			return true;
		});
	});

	test("create rejects a description whose image links would exceed the limit before any request", async (t) => {
		const path = createTempImage(t, "flow.png");
		const markdown = imageMarkdown(
			"flow.png",
			estimatedAttachmentUrl("flow.png", 2_147_483_647),
		);
		const description = `${"x".repeat(4_001 - markdown.length)}{{image:flow.png}}`;
		const { service, calls } = createService(t);

		await assert.rejects(
			service.create({
				title: "Images",
				description,
				sourceBranch: "feature/test",
				targetBranch: "main",
				draft: false,
				images: [path],
			}),
			{
				message: `Pull request description with image links would exceed Azure DevOps' 4,000-character limit (estimated 4001 characters, ${4_001 - description.length} of them for image links). Shorten the description; nothing was changed.`,
			},
		);
		assert.deepEqual(calls, []);
	});

	test("edit rejects a description whose image links would exceed the limit before retargeting or uploading", async (t) => {
		const path = createTempImage(t, "flow.png");
		const markdown = imageMarkdown(
			"flow.png",
			estimatedAttachmentUrl("flow.png"),
		);
		const description = `${"x".repeat(4_001 - markdown.length)}{{image:flow.png}}`;
		const { service, calls } = createService(t, [{ json: { value: [] } }]);

		await assert.rejects(
			service.edit(42, { target: "main", description, images: [path] }),
			{
				message:
					/^Pull request description with image links would exceed Azure DevOps' 4,000-character limit \(estimated 4001 characters/,
			},
		);
		assert.deepEqual(
			calls.map(({ method, url }) => ({ method, url })),
			[
				{
					method: "GET",
					url: `${repositoryUrl}/pullRequests/42/attachments?api-version=7.1`,
				},
			],
		);
	});

	test("edit estimates the current description's image links when no description is given", async (t) => {
		const path = createTempImage(t, "flow.png");
		const markdown = imageMarkdown(
			"flow.png",
			estimatedAttachmentUrl("flow.png"),
		);
		const description = `${"x".repeat(4_001 - markdown.length)}{{image:flow.png}}`;
		assert.ok(description.length <= 4_000);
		const { service, calls } = createService(t, [
			{ json: pullRequest({ description }) },
			{ json: { value: [] } },
		]);

		await assert.rejects(service.edit(42, { images: [path] }), {
			message:
				/^Pull request description with image links would exceed Azure DevOps' 4,000-character limit \(estimated 4001 characters/,
		});
		assert.deepEqual(
			calls.map(({ method }) => method),
			["GET", "GET"],
		);
	});

	test("reports the retarget when generated Markdown exceeds the limit", async (t) => {
		const path = createTempImage(t, "flow.png");
		const description = descriptionAtEstimatedLimit("flow.png");
		const { service, calls } = createService(t, [
			{ json: { value: [] } },
			{ json: pullRequest({ targetRefName: "refs/heads/main" }) },
			{
				json: {
					displayName: "flow.png",
					url: `${estimatedAttachmentUrl("flow.png")}?token=longer`,
				},
			},
			{ status: 204 },
		]);

		await assert.rejects(
			service.edit(42, { target: "main", description, images: [path] }),
			/\nPR #42 was retargeted, but its other changes were not applied; successfully uploaded attachments were cleaned up where safe\.$/,
		);
		assert.deepEqual(
			calls.map(({ method }) => method),
			["GET", "PATCH", "POST", "DELETE"],
		);
	});

	test("does not retarget when an image removal fails its check", async (t) => {
		const { service, calls } = createService(t, [
			{ json: pullRequest({ description: "No images" }) },
			{ json: { value: [] } },
		]);

		await assert.rejects(
			service.edit(42, { target: "main", removeImages: ["missing.png"] }),
			{ message: 'Attachment "missing.png" was not found on PR #42.' },
		);
		assert.deepEqual(
			calls.map(({ method }) => method),
			["GET", "GET"],
		);
	});

	test("checks a newly created PR for attachment collisions before its first image upload", async (t) => {
		const path = createTempImage(t, "flow.png");
		const created = pullRequest({ pullRequestId: 93 });
		const { service, calls } = createService(t, [
			{ json: created },
			{
				json: {
					value: [
						{
							displayName: "flow.png",
							url: "https://attachments.test/existing.png",
						},
					],
				},
			},
		]);

		await assert.rejects(
			service.create({
				title: "Collision",
				description: "{{image:flow.png}}",
				sourceBranch: "feature/collision",
				targetBranch: "main",
				draft: false,
				images: [path],
			}),
			/Cannot upload attachment filename "flow\.png" because it already exists on PR #93\..*\nPR #93 was created with its original placeholder description/,
		);
		assert.deepEqual(
			calls.map(({ method, url }) => ({ method, url })),
			[
				{ method: "POST", url: pullRequestsUrl },
				{
					method: "GET",
					url: `${repositoryUrl}/pullRequests/93/attachments?api-version=7.1`,
				},
			],
		);
	});

	test("names the created PR when listing its attachments fails", async (t) => {
		const path = createTempImage(t, "flow.png");
		const { service } = createService(t, [
			{ json: pullRequest({ pullRequestId: 93 }) },
			{ status: 503, statusText: "Service Unavailable", body: "try later" },
		]);

		await assert.rejects(
			service.create({
				title: "Unavailable",
				description: "{{image:flow.png}}",
				sourceBranch: "feature/unavailable",
				targetBranch: "main",
				draft: false,
				images: [path],
			}),
			/503 Service Unavailable\ntry later\nPR #93 was created with its original placeholder description; no attachments were uploaded\.$/,
		);
	});

	test("adds an image using the current full description and escapes its Markdown alt text", async (t) => {
		const path = createTempImage(t, "flow[1].png", [0, 255, 16, 32]);
		const attachmentUrl = "https://attachments.test/flow(1).png?token=x";
		const current = pullRequest({ description: "Flow {{image:flow[1].png}}" });
		const updated = pullRequest({
			description:
				`Flow ![flow\\[1\\].png](<${attachmentUrl}>)` +
				"<!-- ado-pr-image:flow%5B1%5D.png -->",
		});
		const { service, calls } = createService(t, [
			{ json: current },
			{ json: { value: [] } },
			{ json: { displayName: "flow[1].png", url: attachmentUrl } },
			{ json: updated },
		]);

		assert.equal(await service.edit(42, { images: [path] }), 42);
		assert.deepEqual(
			calls.map(({ method, url, body }) => ({ method, url, body })),
			[
				{
					method: "GET",
					url: `${repositoryUrl}/pullRequests/42?api-version=7.1`,
					body: null,
				},
				{
					method: "GET",
					url: `${repositoryUrl}/pullRequests/42/attachments?api-version=7.1`,
					body: null,
				},
				{
					method: "POST",
					url: `${repositoryUrl}/pullRequests/42/attachments/flow%5B1%5D.png?api-version=7.1`,
					body: { encoding: "base64", data: "AP8QIA==" },
				},
				{
					method: "PATCH",
					url: `${repositoryUrl}/pullRequests/42?api-version=7.1`,
					body: JSON.stringify({ description: updated.description }),
				},
			],
		);
	});

	test("rejects an over-limit description without removals before attachment mutation", async (t) => {
		const path = createTempImage(t, "flow.png");
		const { service, calls } = createService(t, [
			{
				json: pullRequest({
					description: `${"x".repeat(4_001)}{{image:flow.png}}`,
				}),
			},
		]);

		await assert.rejects(service.edit(42, { images: [path] }), {
			message:
				"Pull request description exceeds Azure DevOps' 4,000-character limit (received 4019 characters).",
		});
		assert.deepEqual(
			calls.map(({ method, url }) => ({ method, url })),
			[
				{
					method: "GET",
					url: `${repositoryUrl}/pullRequests/42?api-version=7.1`,
				},
			],
		);
	});

	test("cleans up its uploaded attachment when generated Markdown exceeds the limit", async (t) => {
		const path = createTempImage(t, "flow.png");
		const placeholder = "{{image:flow.png}}";
		const description = descriptionAtEstimatedLimit("flow.png");
		const attachmentUrl = `${estimatedAttachmentUrl("flow.png")}?token=generated-overflow`;
		const generatedLength =
			description.length -
			placeholder.length +
			imageMarkdown("flow.png", attachmentUrl).length;
		const { service, calls } = createService(t, [
			{ json: { value: [] } },
			{ json: { displayName: "flow.png", url: attachmentUrl } },
			{ status: 204 },
		]);

		await assert.rejects(service.edit(42, { description, images: [path] }), {
			message:
				`Generated pull request description exceeds Azure DevOps' 4,000-character limit (received ${generatedLength} characters).\n` +
				"PR #42 was not updated; successfully uploaded attachments were cleaned up where safe.",
		});
		assert.deepEqual(
			calls.map(({ method, url }) => ({ method, url })),
			[
				{
					method: "GET",
					url: `${repositoryUrl}/pullRequests/42/attachments?api-version=7.1`,
				},
				{
					method: "POST",
					url: `${repositoryUrl}/pullRequests/42/attachments/flow.png?api-version=7.1`,
				},
				{
					method: "DELETE",
					url: `${repositoryUrl}/pullRequests/42/attachments/flow.png?api-version=7.1`,
				},
			],
		);
	});

	test("applies the final length limit after combined removals and placeholder expansion", async (t) => {
		const path = createTempImage(t, "new.png");
		const oldUrl = "https://attachments.test/old.png?token=old";
		const newUrl = estimatedAttachmentUrl("new.png");
		const oldMarked = imageMarkdown("old.png", oldUrl);
		const newMarked = imageMarkdown("new.png", newUrl);
		const placeholder = "{{image:new.png}}";
		const finalDescription = `${"x".repeat(4_000 - newMarked.length)}${newMarked}`;
		const intermediateDescription = `${"x".repeat(4_000 - newMarked.length)}${oldMarked}${placeholder}`;
		assert.ok(
			intermediateDescription.replace(placeholder, newMarked).length > 4_000,
		);

		const { service, calls } = createService(t, [
			{ json: { value: [{ displayName: "old.png", url: oldUrl }] } },
			{ json: { displayName: "new.png", url: newUrl } },
			{ json: pullRequest({ description: finalDescription }) },
			{ status: 204 },
		]);

		assert.equal(
			await service.edit(42, {
				description: intermediateDescription,
				images: [path],
				removeImages: ["old.png"],
			}),
			42,
		);
		assert.deepEqual(
			calls.map(({ method, body }) => ({ method, body })),
			[
				{ method: "GET", body: null },
				{ method: "POST", body: { encoding: "base64", data: "AP8Q" } },
				{
					method: "PATCH",
					body: JSON.stringify({ description: finalDescription }),
				},
				{ method: "DELETE", body: null },
			],
		);
	});

	test("rejects every existing upload basename before any edit mutation", async (t) => {
		const newImage = createTempImage(t, "new.png");
		const flow = createTempImage(t, "flow.png");
		const architecture = createTempImage(t, "architecture.png");
		const { service, calls } = createService(t, [
			{
				json: {
					value: [
						{
							displayName: "flow.png",
							url: "https://attachments.test/flow.png",
						},
						{
							displayName: "architecture.png",
							url: "https://attachments.test/architecture.png",
						},
					],
				},
			},
		]);

		await assert.rejects(
			service.edit(42, {
				description:
					"{{image:new.png}} {{image:flow.png}} {{image:architecture.png}}",
				images: [newImage, flow, architecture],
			}),
			{
				message:
					'Cannot upload attachment filenames "flow.png", "architecture.png" because they already exist on PR #42. ' +
					"Attachment filename collisions are case-sensitive; remove existing attachments in a separate command because replacement is not supported.",
			},
		);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].method, "GET");
	});

	test("allows a case-distinct upload basename under Azure displayName semantics", async (t) => {
		const path = createTempImage(t, "flow.png");
		const attachmentUrl = "https://attachments.test/new-flow.png";
		const { service, calls } = createService(t, [
			{
				json: {
					value: [
						{
							displayName: "Flow.png",
							url: "https://attachments.test/existing.png",
						},
					],
				},
			},
			{ json: { displayName: "flow.png", url: attachmentUrl } },
			{
				json: pullRequest({
					description: `![flow.png](<${attachmentUrl}>)<!-- ado-pr-image:flow.png -->`,
				}),
			},
		]);

		assert.equal(
			await service.edit(42, {
				description: "{{image:flow.png}}",
				images: [path],
			}),
			42,
		);
		assert.deepEqual(
			calls.map(({ method }) => method),
			["GET", "POST", "PATCH"],
		);
	});

	test("does not mask generated overflow when cleanup also fails", async (t) => {
		const path = createTempImage(t, "flow.png");
		const description = descriptionAtEstimatedLimit("flow.png");
		const attachmentUrl = `${estimatedAttachmentUrl("flow.png")}?token=cleanup-failure`;
		const { service, calls } = createService(t, [
			{ json: { value: [] } },
			{ json: { displayName: "flow.png", url: attachmentUrl } },
			{ status: 503, statusText: "Service Unavailable", body: "delete failed" },
		]);

		await assert.rejects(
			service.edit(42, { description, images: [path] }),
			(error) => {
				assert.match(
					error.message,
					/^Generated pull request description exceeds Azure DevOps' 4,000-character limit/,
				);
				assert.match(error.message, /cleanup failed for "flow\.png"/);
				assert.match(error.message, /503 Service Unavailable/);
				return true;
			},
		);
		assert.deepEqual(
			calls.map(({ method }) => method),
			["GET", "POST", "DELETE"],
		);
	});

	test("cleans up earlier uploads when a later upload fails", async (t) => {
		const first = createTempImage(t, "first.png", [1]);
		const second = createTempImage(t, "second.png", [2]);
		const firstUrl = "https://attachments.test/first.png";
		const { service, calls } = createService(t, [
			{ json: { value: [] } },
			{ json: { displayName: "first.png", url: firstUrl } },
			{ status: 503, statusText: "Service Unavailable", body: "upload failed" },
			{ status: 204 },
		]);

		await assert.rejects(
			service.edit(42, {
				description: "{{image:first.png}} {{image:second.png}}",
				images: [first, second],
			}),
			/Azure DevOps API request .* failed: 503 Service Unavailable[\s\S]*PR #42 was not updated/,
		);
		assert.deepEqual(
			calls.map(({ method, url }) => ({ method, url })),
			[
				{
					method: "GET",
					url: `${repositoryUrl}/pullRequests/42/attachments?api-version=7.1`,
				},
				{
					method: "POST",
					url: `${repositoryUrl}/pullRequests/42/attachments/first.png?api-version=7.1`,
				},
				{
					method: "POST",
					url: `${repositoryUrl}/pullRequests/42/attachments/second.png?api-version=7.1`,
				},
				{
					method: "DELETE",
					url: `${repositoryUrl}/pullRequests/42/attachments/first.png?api-version=7.1`,
				},
			],
		);
	});

	test("does not clean up an upload after an uncertain description PATCH failure", async (t) => {
		const path = createTempImage(t, "flow.png");
		const attachmentUrl = "https://attachments.test/flow.png";
		const { service, calls } = createService(t, [
			{ json: { value: [] } },
			{ json: { displayName: "flow.png", url: attachmentUrl } },
			{ status: 503, statusText: "Service Unavailable", body: "patch failed" },
		]);

		await assert.rejects(
			service.edit(42, { description: "{{image:flow.png}}", images: [path] }),
			/The PR update outcome is uncertain\. Newly uploaded attachments were left in place/,
		);
		assert.deepEqual(
			calls.map(({ method }) => method),
			["GET", "POST", "PATCH"],
		);
	});

	test("rejects duplicate image basenames before any Azure request", async (t) => {
		const first = createTempImage(t, "same.png", [1]);
		const second = createTempImage(t, "same.png", [2]);
		const { service, calls } = createService(t);

		await assert.rejects(service.edit(42, { images: [first, second] }), {
			message: 'Duplicate image basename "same.png".',
		});
		assert.deepEqual(calls, []);
	});

	test("rejects adding and removing the same image filename before any Azure request", async (t) => {
		const path = createTempImage(t, "same.png", [1]);
		const { service, calls } = createService(t);

		await assert.rejects(
			service.edit(42, { images: [path], removeImages: ["same.png"] }),
			{
				message: 'Cannot add and remove image "same.png" in the same command.',
			},
		);
		assert.deepEqual(calls, []);
	});

	test("requires one exact attachment match before any edit mutation", async (t) => {
		const { service, calls } = createService(t, [{ json: { value: [] } }]);

		await assert.rejects(
			service.edit(42, {
				description: "Replacement",
				removeImages: ["missing.png"],
			}),
			{ message: 'Attachment "missing.png" was not found on PR #42.' },
		);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].method, "GET");
		assert.match(calls[0].url, /\/attachments\?api-version=7\.1$/);
	});

	test("rejects ambiguous exact attachment matches before any edit mutation", async (t) => {
		const attachment = {
			displayName: "duplicate.png",
			url: "https://attachments.test/one",
		};
		const { service, calls } = createService(t, [
			{
				json: {
					value: [
						attachment,
						{ ...attachment, url: "https://attachments.test/two" },
					],
				},
			},
		]);

		await assert.rejects(
			service.edit(42, {
				description: "Replacement",
				removeImages: ["duplicate.png"],
			}),
			{ message: 'Attachment "duplicate.png" is ambiguous on PR #42.' },
		);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].method, "GET");
	});

	test("fetches the current description, patches exact references, then deletes the attachment", async (t) => {
		const url = "https://attachments.test/remove.png?token=exact";
		const { service, calls } = createService(t, [
			{
				json: pullRequest({
					description:
						`Before ![remove.png](<${url}>)` +
						"<!-- ado-pr-image:remove.png --> After",
				}),
			},
			{ json: { value: [{ displayName: "remove.png", url }] } },
			{ json: pullRequest({ description: "Before  After" }) },
			{ status: 204 },
		]);

		assert.equal(await service.edit(42, { removeImages: ["remove.png"] }), 42);
		assert.deepEqual(
			calls.map(({ method, url: requestUrl, body }) => ({
				method,
				url: requestUrl,
				body,
			})),
			[
				{
					method: "GET",
					url: `${repositoryUrl}/pullRequests/42?api-version=7.1`,
					body: null,
				},
				{
					method: "GET",
					url: `${repositoryUrl}/pullRequests/42/attachments?api-version=7.1`,
					body: null,
				},
				{
					method: "PATCH",
					url: `${repositoryUrl}/pullRequests/42?api-version=7.1`,
					body: JSON.stringify({ description: "Before  After" }),
				},
				{
					method: "DELETE",
					url: `${repositoryUrl}/pullRequests/42/attachments/remove.png?api-version=7.1`,
					body: null,
				},
			],
		);
	});

	test("intentionally leaves a custom-edited reference unchanged when deleting its attachment", async (t) => {
		const url = "https://attachments.test/custom.png";
		const description = `Keep ![custom label](<${url}>)`;
		const { service, calls } = createService(t, [
			{ json: pullRequest({ description }) },
			{ json: { value: [{ displayName: "custom.png", url }] } },
			{ status: 204 },
		]);

		assert.equal(await service.edit(42, { removeImages: ["custom.png"] }), 42);
		assert.deepEqual(
			calls.map(({ method, url: requestUrl }) => ({ method, url: requestUrl })),
			[
				{
					method: "GET",
					url: `${repositoryUrl}/pullRequests/42?api-version=7.1`,
				},
				{
					method: "GET",
					url: `${repositoryUrl}/pullRequests/42/attachments?api-version=7.1`,
				},
				{
					method: "DELETE",
					url: `${repositoryUrl}/pullRequests/42/attachments/custom.png?api-version=7.1`,
				},
			],
		);
	});
});
