import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	apiBase,
	assertSucceeded,
	createRepo,
	request,
	semanticRequest,
	webBase,
} from "../tests/pr-cli-helpers.mjs";
import { runPr } from "../tests/test-helpers.mjs";

test("pr attach uploads a file and prints its URL and Markdown link", (t) => {
	const cwd = createRepo(t);
	const path = join(cwd, "change.patch");
	writeFileSync(path, "patch bytes");
	const result = runPr(
		t,
		["pr", "attach", path, "--pr", "42", "--name", "change.txt"],
		{
			cwd,
			responses: [
				{
					json: {
						displayName: "change.txt",
						url: "https://files.test/change.txt",
					},
				},
			],
		},
	);
	assertSucceeded(result);
	assert.equal(
		result.stdout,
		"Attachment URL: https://files.test/change.txt\nMarkdown: [change.txt](<https://files.test/change.txt>)\n",
	);
	assert.equal(result.calls[0].method, "POST");
});

test("pr attach reports Azure's rejection body and suggests --name", (t) => {
	const cwd = createRepo(t);
	const path = join(cwd, "trace.bin");
	writeFileSync(path, "patch bytes");
	const result = runPr(t, ["pr", "attach", path, "--pr", "42"], {
		cwd,
		responses: [
			{
				status: 400,
				statusText: "Bad Request",
				body: '{"message":"Unsupported file type"}',
			},
		],
	});
	assert.equal(result.status, 1);
	assert.match(
		result.stderr,
		/400 Bad Request[\s\S]*Unsupported file type[\s\S]*--name "trace.bin.txt"/,
	);
});

test("pr attach rejects a .patch file before any Azure request", (t) => {
	const cwd = createRepo(t);
	const path = join(cwd, "change.patch");
	writeFileSync(path, "patch bytes");
	const result = runPr(t, ["pr", "attach", path, "--pr", "42"], {
		cwd,
		responses: [],
	});
	assert.equal(result.status, 1);
	assert.deepEqual(result.calls, []);
	assert.equal(
		result.stderr,
		'Azure DevOps rejects ".patch" attachments. Rename the file with --name, for example --name "change.patch.txt".\n',
	);
});

test("pr list requests the current identity then prints active pull requests in response order", (t) => {
	const cwd = createRepo(t);
	const pullRequests = [
		{
			pullRequestId: 91,
			title: "Draft API cleanup",
			status: "active",
			isDraft: true,
			sourceRefName: "refs/heads/feature/api-cleanup",
			targetRefName: "refs/heads/main",
			reviewers: [
				{ id: "reviewer-1", displayName: "Ada Reviewer", vote: 10 },
				{ id: "reviewer-2", displayName: "Lin Reviewer", vote: -5 },
			],
		},
		{
			pullRequestId: 12,
			title: "Release fix",
			status: "active",
			isDraft: false,
			sourceRefName: "refs/heads/fix/release",
			targetRefName: "refs/heads/release/2026",
		},
	];
	const result = runPr(t, ["pr", "list"], {
		cwd,
		responses: [
			{ json: { authenticatedUser: { id: "creator/id +?#" } } },
			{ json: { count: pullRequests.length, value: pullRequests } },
		],
	});

	assertSucceeded(result);
	assert.deepEqual(result.calls.map(request), [
		{
			url:
				"https://dev.azure.com/acme/_apis/connectionData?" +
				"connectOptions=1&lastChangeId=-1&lastChangeId64=-1&api-version=7.1-preview.1",
			method: "GET",
			body: null,
		},
		{
			url:
				`${apiBase}/pullrequests?` +
				"searchCriteria.creatorId=creator%2Fid%20%2B%3F%23&" +
				"searchCriteria.status=active&api-version=7.1",
			method: "GET",
			body: null,
		},
	]);
	assert.equal(
		result.stdout,
		"Active pull requests created by you:\n\n" +
			"- PR #91: Draft API cleanup [draft]\n" +
			"  feature/api-cleanup -> main\n" +
			"  Reviewers: Ada Reviewer: approved, Lin Reviewer: waiting for author\n" +
			`  ${webBase}/91\n\n` +
			"- PR #12: Release fix\n" +
			"  fix/release -> release/2026\n" +
			`  ${webBase}/12\n`,
	);
});

test("pr list sends reviewer, all, and target search criteria", (t) => {
	const cases = [
		{
			args: ["--reviewing"],
			identity: true,
			criteria:
				"searchCriteria.reviewerId=me&searchCriteria.status=active&api-version=7.1",
		},
		{
			args: ["--reviewing", "--target", "release/2026"],
			identity: true,
			criteria:
				"searchCriteria.reviewerId=me&searchCriteria.status=active&searchCriteria.targetRefName=refs%2Fheads%2Frelease%2F2026&api-version=7.1",
		},
		{
			args: ["--all"],
			identity: false,
			criteria: "searchCriteria.status=active&api-version=7.1",
		},
		{
			args: ["--all", "--target", "main"],
			identity: false,
			criteria:
				"searchCriteria.status=active&searchCriteria.targetRefName=refs%2Fheads%2Fmain&api-version=7.1",
		},
		{
			args: ["--target", "main"],
			identity: true,
			criteria:
				"searchCriteria.creatorId=me&searchCriteria.status=active&searchCriteria.targetRefName=refs%2Fheads%2Fmain&api-version=7.1",
		},
	];
	for (const { args, identity, criteria } of cases) {
		const cwd = createRepo(t);
		const result = runPr(t, ["pr", "list", ...args, "--json"], {
			cwd,
			responses: [
				...(identity ? [{ json: { authenticatedUser: { id: "me" } } }] : []),
				{ json: { value: [] } },
			],
		});
		assertSucceeded(result);
		assert.equal(
			result.calls.at(-1).url,
			`${apiBase}/pullrequests?${criteria}`,
		);
	}
});

test("pr list rejects --reviewing with --all", (t) => {
	const result = runPr(t, ["pr", "list", "--reviewing", "--all"], {
		cwd: createRepo(t),
		responses: [],
	});
	assert.equal(result.status, 1);
	assert.match(result.stderr, /--reviewing and --all are mutually exclusive/);
	assert.equal(result.calls.length, 0);
});

test("pr list --json prints the collection value as a pretty JSON array", (t) => {
	const cwd = createRepo(t);
	const pullRequests = [
		{
			pullRequestId: 44,
			title: "Raw collection entry",
			sourceRefName: "refs/heads/feature/raw",
			targetRefName: "refs/heads/main",
			repository: { id: "repository-metadata-is-preserved" },
		},
	];
	const result = runPr(t, ["pr", "list", "--json"], {
		cwd,
		responses: [
			{ json: { authenticatedUser: { id: "me" } } },
			{ json: { value: pullRequests } },
		],
	});

	assertSucceeded(result);
	assert.equal(result.stdout, `${JSON.stringify(pullRequests, null, 2)}\n`);
	assert.equal(result.calls.length, 2);
	assert.match(result.calls[1].url, /searchCriteria\.creatorId=me/);
});

test("pr list reports an empty active collection as a successful result", (t) => {
	const cwd = createRepo(t);
	const result = runPr(t, ["pr", "list"], {
		cwd,
		responses: [
			{ json: { authenticatedUser: { id: "me" } } },
			{ json: { count: 0, value: [] } },
		],
	});

	assertSucceeded(result);
	assert.equal(result.calls.length, 2);
	assert.equal(
		result.stdout,
		"No active pull requests created by you in this repository.\n",
	);
});

test("create dispatches directly without resolving an existing pull request", (t) => {
	const cwd = createRepo(t);
	const result = runPr(
		t,
		[
			"pr",
			"create",
			"--title",
			"Dispatch coverage",
			"--description",
			"Regression test",
			"--source",
			"feature/source",
			"--target",
			"main",
			"--draft",
		],
		{
			cwd,
			responses: [
				{
					json: {
						pullRequestId: 101,
						title: "Dispatch coverage",
						sourceRefName: "refs/heads/feature/source",
					},
				},
			],
		},
	);

	assertSucceeded(result);
	assert.deepEqual(result.calls.map(request), [
		{
			url: `${apiBase}/pullrequests?api-version=7.1`,
			method: "POST",
			body: JSON.stringify({
				sourceRefName: "refs/heads/feature/source",
				targetRefName: "refs/heads/main",
				title: "Dispatch coverage",
				description: "Regression test",
				isDraft: true,
			}),
		},
	]);
	assert.equal(
		result.stdout,
		`Created PR #101: Dispatch coverage\n${webBase}/101\n`,
	);
});

test("create resolves reviewers, uploads binary images, and patches every matching placeholder", (t) => {
	const cwd = createRepo(t);
	writeFileSync(join(cwd, "flow[1].png"), Buffer.from([0, 255, 16, 32]));
	const placeholderDescription =
		"Flow {{image:flow[1].png}} and repeated {{image:flow[1].png}}";
	const attachmentUrl = "https://attachments.test/flow(1).png?token=x";
	const finalDescription =
		`Flow ![flow\\[1\\].png](<${attachmentUrl}>)<!-- ado-pr-image:flow%5B1%5D.png --> and repeated ` +
		`![flow\\[1\\].png](<${attachmentUrl}>)<!-- ado-pr-image:flow%5B1%5D.png -->`;
	const result = runPr(
		t,
		[
			"pr",
			"create",
			"--title",
			"Illustrated flow",
			"--description",
			placeholderDescription,
			"--source",
			"feature/dispatch",
			"--target",
			"main",
			"--image",
			"flow[1].png",
			"--reviewer",
			"Ada Lovelace",
		],
		{
			cwd,
			responses: [
				{
					json: {
						value: [
							{
								id: "reviewer/id",
								providerDisplayName: "ADA LOVELACE",
								isActive: true,
							},
						],
					},
				},
				{
					json: {
						pullRequestId: 102,
						title: "Illustrated flow",
						sourceRefName: "refs/heads/feature/dispatch",
					},
				},
				{ json: { value: [] } },
				{ json: { displayName: "flow[1].png", url: attachmentUrl } },
				{
					json: {
						pullRequestId: 102,
						title: "Illustrated flow",
						description: finalDescription,
						sourceRefName: "refs/heads/feature/dispatch",
					},
				},
			],
		},
	);

	assertSucceeded(result);
	assert.deepEqual(result.calls.map(semanticRequest), [
		{
			url:
				"https://vssps.dev.azure.com/acme/_apis/identities?" +
				"searchFilter=General&filterValue=Ada%20Lovelace&queryMembership=None&api-version=7.1",
			method: "GET",
			body: null,
		},
		{
			url: `${apiBase}/pullrequests?api-version=7.1`,
			method: "POST",
			body: {
				sourceRefName: "refs/heads/feature/dispatch",
				targetRefName: "refs/heads/main",
				title: "Illustrated flow",
				description: placeholderDescription,
				isDraft: false,
				reviewers: [{ id: "reviewer/id" }],
			},
		},
		{
			url: `${apiBase}/pullRequests/102/attachments?api-version=7.1`,
			method: "GET",
			body: null,
		},
		{
			url: `${apiBase}/pullRequests/102/attachments/flow%5B1%5D.png?api-version=7.1`,
			method: "POST",
			body: { encoding: "base64", data: "AP8QIA==" },
		},
		{
			url: `${apiBase}/pullRequests/102?api-version=7.1`,
			method: "PATCH",
			body: { description: finalDescription },
		},
	]);
	assert.equal(
		result.stdout,
		`Created PR #102: Illustrated flow\n${webBase}/102\n`,
	);
});

test("create rejects an image placeholder mismatch before creating a pull request", (t) => {
	const cwd = createRepo(t);
	writeFileSync(join(cwd, "flow.png"), Buffer.from([1, 2, 3]));
	const result = runPr(
		t,
		[
			"pr",
			"create",
			"--title",
			"Mismatch",
			"--description",
			"{{image:other.png}}",
			"--source",
			"feature/dispatch",
			"--target",
			"main",
			"--image",
			"flow.png",
		],
		{ cwd },
	);

	assert.equal(result.status, 1);
	assert.deepEqual(result.calls, []);
	assert.equal(
		result.stderr,
		"Image placeholder mismatch: missing {{image:flow.png}} for --image flow.png; " +
			"no --image was supplied for {{image:other.png}}.\n",
	);
});

test("show fetches an explicit PR and prints human-readable details", (t) => {
	const cwd = createRepo(t);
	const pr = {
		pullRequestId: 42,
		title: "Account validation",
		description: "Validate accounts before saving.",
		status: "active",
		isDraft: true,
		sourceRefName: "refs/heads/feature/account-validation",
		targetRefName: "refs/heads/main",
	};
	const result = runPr(t, ["pr", "show", "--pr", "42"], {
		cwd,
		responses: [{ json: pr }],
	});

	assertSucceeded(result);
	assert.deepEqual(result.calls.map(request), [
		{
			url: `${apiBase}/pullRequests/42?api-version=7.1`,
			method: "GET",
			body: null,
		},
	]);
	assert.equal(
		result.stdout,
		"PR #42: Account validation\n" +
			"Status: active\n" +
			"Draft: yes\n" +
			"Source: feature/account-validation\n" +
			"Target: main\n" +
			`URL: ${webBase}/42\n` +
			"Description:\n" +
			"Validate accounts before saving.\n",
	);
});

test("show prints an explicit PR as JSON", (t) => {
	const cwd = createRepo(t);
	const pr = {
		pullRequestId: 42,
		title: "JSON details",
		description: "Machine readable",
		status: "active",
		isDraft: false,
		sourceRefName: "refs/heads/feature/json",
		targetRefName: "refs/heads/main",
	};
	const result = runPr(t, ["pr", "show", "--pr", "42", "--json"], {
		cwd,
		responses: [{ json: pr }],
	});

	assertSucceeded(result);
	assert.equal(result.stdout, `${JSON.stringify(pr, null, 2)}\n`);
});

test("show hydrates the active PR found for the current branch", (t) => {
	const cwd = createRepo(t, "feature/branch-details");
	const candidate = {
		pullRequestId: 73,
		title: "Branch details",
		description: "Truncated collection description",
		sourceRefName: "refs/heads/feature/branch-details",
	};
	const pr = {
		...candidate,
		description: "Found from the current branch with the full description.",
		status: "active",
		isDraft: false,
		targetRefName: "refs/heads/main",
	};
	const result = runPr(t, ["pr", "show", "--json"], {
		cwd,
		responses: [{ json: { value: [candidate] } }, { json: pr }],
	});

	assertSucceeded(result);
	assert.deepEqual(result.calls.map(request), [
		{
			url:
				`${apiBase}/pullrequests?` +
				"searchCriteria.sourceRefName=refs%2Fheads%2Ffeature%2Fbranch-details&" +
				"searchCriteria.status=active&api-version=7.1",
			method: "GET",
			body: null,
		},
		{
			url: `${apiBase}/pullRequests/73?api-version=7.1`,
			method: "GET",
			body: null,
		},
	]);
	assert.equal(result.stdout, `${JSON.stringify(pr, null, 2)}\n`);
});

test("pr edit replaces the description for an explicit PR without fetching it first", (t) => {
	const cwd = createRepo(t);
	const result = runPr(
		t,
		[
			"pr",
			"edit",
			"--pr",
			"42",
			"--description",
			"Updated from the command line",
		],
		{
			cwd,
			responses: [
				{
					json: {
						pullRequestId: 42,
						title: "Updated PR",
						description: "Updated from the command line",
						sourceRefName: "refs/heads/feature/dispatch",
					},
				},
			],
		},
	);

	assertSucceeded(result);
	assert.deepEqual(result.calls.map(semanticRequest), [
		{
			url: `${apiBase}/pullRequests/42?api-version=7.1`,
			method: "PATCH",
			body: { description: "Updated from the command line" },
		},
	]);
	assert.equal(result.stdout, `Updated PR #42.\n${webBase}/42\n`);
});

test("pr create and pr edit read the description from --description-file", (t) => {
	const cwd = createRepo(t);
	const path = join(cwd, "description.md");
	writeFileSync(path, "## Motivation\n\nLong `$(text)` body\n\n");

	const created = runPr(
		t,
		[
			"pr",
			"create",
			"--title",
			"From file",
			"--description-file",
			path,
			"--source",
			"feature/source",
			"--target",
			"main",
		],
		{
			cwd,
			responses: [
				{
					json: {
						pullRequestId: 101,
						title: "From file",
						sourceRefName: "refs/heads/feature/source",
					},
				},
			],
		},
	);
	assertSucceeded(created);
	assert.equal(
		JSON.parse(created.calls[0].body).description,
		"## Motivation\n\nLong `$(text)` body",
	);

	const edited = runPr(
		t,
		["pr", "edit", "--pr", "42", "--description-file", path],
		{
			cwd,
			responses: [
				{
					json: {
						pullRequestId: 42,
						title: "Updated PR",
						sourceRefName: "refs/heads/feature/dispatch",
					},
				},
			],
		},
	);
	assertSucceeded(edited);
	assert.deepEqual(edited.calls.map(semanticRequest), [
		{
			url: `${apiBase}/pullRequests/42?api-version=7.1`,
			method: "PATCH",
			body: { description: "## Motivation\n\nLong `$(text)` body" },
		},
	]);
});

test("pr edit drops trailing CRLF and LF line ends from --description-file", (t) => {
	const cwd = createRepo(t);
	const path = join(cwd, "description.md");
	writeFileSync(path, "\r\nFirst\r\n\nSecond\r\n\n\r\n");
	const result = runPr(
		t,
		["pr", "edit", "--pr", "42", "--description-file", path],
		{
			cwd,
			responses: [
				{
					json: {
						pullRequestId: 42,
						title: "Updated PR",
						sourceRefName: "refs/heads/feature/dispatch",
					},
				},
			],
		},
	);
	assertSucceeded(result);
	assert.equal(
		JSON.parse(result.calls[0].body).description,
		"\r\nFirst\r\n\nSecond",
	);
});

test("pr edit trims a --description-file with a long newline run before text promptly", (t) => {
	const cwd = createRepo(t);
	const path = join(cwd, "description.md");
	writeFileSync(path, `${"\n".repeat(200_000)}x`);
	const result = runPr(
		t,
		["pr", "edit", "--pr", "42", "--description-file", path],
		{ cwd, responses: [], timeout: 5_000 },
	);
	assert.equal(result.status, 1);
	assert.deepEqual(result.calls, []);
	assert.match(
		result.stderr,
		/Pull request description exceeds Azure DevOps' 4,000-character limit \(received 200001 characters\)/,
	);
});

test("pr edit reports an unreadable --description-file before any Azure request", (t) => {
	const cwd = createRepo(t);
	const path = join(cwd, "missing.md");
	const result = runPr(
		t,
		["pr", "edit", "--pr", "42", "--description-file", path],
		{ cwd, responses: [] },
	);
	assert.equal(result.status, 1);
	assert.deepEqual(result.calls, []);
	assert.match(
		result.stderr,
		new RegExp(`Could not read --description-file "${path}": ENOENT`),
	);
});

test("pr edit marks an explicit PR as draft without fetching it first", (t) => {
	const cwd = createRepo(t);
	const result = runPr(t, ["pr", "edit", "--pr", "42", "--draft"], {
		cwd,
		responses: [
			{
				json: {
					pullRequestId: 42,
					title: "Draft PR",
					isDraft: true,
					sourceRefName: "refs/heads/feature/dispatch",
				},
			},
		],
	});

	assertSucceeded(result);
	assert.deepEqual(result.calls.map(semanticRequest), [
		{
			url: `${apiBase}/pullRequests/42?api-version=7.1`,
			method: "PATCH",
			body: { isDraft: true },
		},
	]);
	assert.equal(result.stdout, `Updated PR #42.\n${webBase}/42\n`);
});

test("pr edit clears draft state with --no-draft", (t) => {
	const cwd = createRepo(t);
	const result = runPr(t, ["pr", "edit", "--pr", "42", "--no-draft"], {
		cwd,
		responses: [
			{
				json: {
					pullRequestId: 42,
					title: "Ready PR",
					isDraft: false,
					sourceRefName: "refs/heads/feature/dispatch",
				},
			},
		],
	});

	assertSucceeded(result);
	assert.deepEqual(result.calls.map(semanticRequest), [
		{
			url: `${apiBase}/pullRequests/42?api-version=7.1`,
			method: "PATCH",
			body: { isDraft: false },
		},
	]);
	assert.equal(result.stdout, `Updated PR #42.\n${webBase}/42\n`);
});

test("pr edit combines description and draft changes in one request", (t) => {
	const cwd = createRepo(t);
	const result = runPr(
		t,
		[
			"pr",
			"edit",
			"--pr",
			"42",
			"--description",
			"Work in progress",
			"--draft",
		],
		{
			cwd,
			responses: [
				{
					json: {
						pullRequestId: 42,
						title: "Combined update",
						description: "Work in progress",
						isDraft: true,
						sourceRefName: "refs/heads/feature/dispatch",
					},
				},
			],
		},
	);

	assertSucceeded(result);
	assert.deepEqual(result.calls.map(semanticRequest), [
		{
			url: `${apiBase}/pullRequests/42?api-version=7.1`,
			method: "PATCH",
			body: { description: "Work in progress", isDraft: true },
		},
	]);
	assert.equal(result.stdout, `Updated PR #42.\n${webBase}/42\n`);
});

test("pr edit retargets a pull request before changing its draft state", (t) => {
	const cwd = createRepo(t);
	const result = runPr(
		t,
		["pr", "edit", "--pr", "42", "--target", "main", "--no-draft"],
		{
			cwd,
			responses: [
				{
					json: {
						pullRequestId: 42,
						title: "Retargeted PR",
						sourceRefName: "refs/heads/feature/dispatch",
						targetRefName: "refs/heads/main",
					},
				},
				{
					json: {
						pullRequestId: 42,
						title: "Retargeted PR",
						isDraft: false,
						sourceRefName: "refs/heads/feature/dispatch",
						targetRefName: "refs/heads/main",
					},
				},
			],
		},
	);

	assertSucceeded(result);
	assert.deepEqual(result.calls.map(semanticRequest), [
		{
			url: `${apiBase}/pullRequests/42?api-version=7.1`,
			method: "PATCH",
			body: { targetRefName: "refs/heads/main" },
		},
		{
			url: `${apiBase}/pullRequests/42?api-version=7.1`,
			method: "PATCH",
			body: { isDraft: false },
		},
	]);
	assert.equal(result.stdout, `Updated PR #42.\n${webBase}/42\n`);
});

test("pr edit preflights and applies image and reviewer additions and removals in safe order", (t) => {
	const cwd = createRepo(t);
	writeFileSync(join(cwd, "new.png"), Buffer.from("new-image-bytes"));
	const oldUrl = "https://attachments.test/old.png?token=exact";
	const newUrl = "https://attachments.test/new.png?token=new";
	const replacement =
		`New {{image:new.png}}\nOld ![old.png](<${oldUrl}>)` +
		"<!-- ado-pr-image:old.png -->";
	const finalDescription = `New ![new.png](<${newUrl}>)<!-- ado-pr-image:new.png -->\nOld `;
	const result = runPr(
		t,
		[
			"pr",
			"edit",
			"--pr",
			"42",
			"--description",
			replacement,
			"--image",
			"new.png",
			"--remove-image",
			"old.png",
			"--reviewer",
			"New Reviewer",
			"--remove-reviewer",
			"old@example.test",
			"--draft",
		],
		{
			cwd,
			responses: [
				{
					json: {
						value: [
							{
								id: "new/id",
								providerDisplayName: "New Reviewer",
								isActive: true,
							},
						],
					},
				},
				{
					json: {
						value: [
							{
								id: "old/id",
								displayName: "Old Reviewer",
								uniqueName: "OLD@EXAMPLE.TEST",
								inactive: true,
								vote: 10,
							},
						],
					},
				},
				{ json: { value: [{ displayName: "old.png", url: oldUrl }] } },
				{ json: { displayName: "new.png", url: newUrl } },
				{
					json: {
						pullRequestId: 42,
						title: "Updated assets",
						description: finalDescription,
						sourceRefName: "refs/heads/feature/dispatch",
					},
				},
				{ status: 204 },
				{ body: "" },
				{ status: 204 },
			],
		},
	);

	assertSucceeded(result);
	assert.deepEqual(result.calls.map(semanticRequest), [
		{
			url:
				"https://vssps.dev.azure.com/acme/_apis/identities?" +
				"searchFilter=General&filterValue=New%20Reviewer&queryMembership=None&api-version=7.1",
			method: "GET",
			body: null,
		},
		{
			url: `${apiBase}/pullRequests/42/reviewers?api-version=7.1`,
			method: "GET",
			body: null,
		},
		{
			url: `${apiBase}/pullRequests/42/attachments?api-version=7.1`,
			method: "GET",
			body: null,
		},
		{
			url: `${apiBase}/pullRequests/42/attachments/new.png?api-version=7.1`,
			method: "POST",
			body: {
				encoding: "base64",
				data: Buffer.from("new-image-bytes").toString("base64"),
			},
		},
		{
			url: `${apiBase}/pullRequests/42?api-version=7.1`,
			method: "PATCH",
			body: { description: finalDescription, isDraft: true },
		},
		{
			url: `${apiBase}/pullRequests/42/attachments/old.png?api-version=7.1`,
			method: "DELETE",
			body: null,
		},
		{
			url: `${apiBase}/pullRequests/42/reviewers/new%2Fid?api-version=7.1`,
			method: "PUT",
			body: { id: "new/id", vote: 0 },
		},
		{
			url: `${apiBase}/pullRequests/42/reviewers/old%2Fid?api-version=7.1`,
			method: "DELETE",
			body: null,
		},
	]);
	assert.equal(result.stdout, `Updated PR #42.\n${webBase}/42\n`);
});

test("pr edit resolves the branch PR and can clear its description", (t) => {
	const cwd = createRepo(t, "feature/clear-description");
	const result = runPr(t, ["pr", "edit", "--description", ""], {
		cwd,
		responses: [
			{
				json: {
					value: [
						{
							pullRequestId: 73,
							title: "Clear description",
							sourceRefName: "refs/heads/feature/clear-description",
						},
					],
				},
			},
			{
				json: {
					pullRequestId: 73,
					title: "Clear description",
					description: "",
					sourceRefName: "refs/heads/feature/clear-description",
				},
			},
		],
	});

	assertSucceeded(result);
	assert.deepEqual(result.calls.map(semanticRequest), [
		{
			url:
				`${apiBase}/pullrequests?` +
				"searchCriteria.sourceRefName=refs%2Fheads%2Ffeature%2Fclear-description&" +
				"searchCriteria.status=active&api-version=7.1",
			method: "GET",
			body: null,
		},
		{
			url: `${apiBase}/pullRequests/73?api-version=7.1`,
			method: "PATCH",
			body: { description: "" },
		},
	]);
	assert.equal(result.stdout, `Updated PR #73.\n${webBase}/73\n`);
});

test("pr vote puts the vote for the authenticated user and names it", (t) => {
	const cwd = createRepo(t);
	const result = runPr(
		t,
		["pr", "vote", "--vote", "approve-with-suggestions", "--pr", "42"],
		{
			cwd,
			responses: [
				{ json: { authenticatedUser: { id: "user-1" } } },
				{ json: { id: "user-1", vote: 5 } },
			],
		},
	);

	assertSucceeded(result);
	assert.deepEqual(result.calls.map(semanticRequest), [
		{
			url:
				"https://dev.azure.com/acme/_apis/connectionData?" +
				"connectOptions=1&lastChangeId=-1&lastChangeId64=-1&api-version=7.1-preview.1",
			method: "GET",
			body: null,
		},
		{
			url: `${apiBase}/pullRequests/42/reviewers/user-1?api-version=7.1`,
			method: "PUT",
			body: { vote: 5 },
		},
	]);
	assert.equal(
		result.stdout,
		"Set your vote on PR #42 to approve-with-suggestions.\n",
	);
});

test("pr vote sends each vote value and defaults to the branch's active PR", (t) => {
	const cases = [
		["approve", 10],
		["wait", -5],
		["reject", -10],
		["reset", 0],
	];
	for (const [vote, value] of cases) {
		const cwd = createRepo(t);
		const result = runPr(t, ["pr", "vote", "--vote", vote], {
			cwd,
			responses: [
				{ json: { value: [{ pullRequestId: 7, title: "Branch PR" }] } },
				{ json: { authenticatedUser: { id: "user-1" } } },
				{ json: {} },
			],
		});

		assertSucceeded(result);
		assert.deepEqual(semanticRequest(result.calls[2]), {
			url: `${apiBase}/pullRequests/7/reviewers/user-1?api-version=7.1`,
			method: "PUT",
			body: { vote: value },
		});
		assert.equal(result.stdout, `Set your vote on PR #7 to ${vote}.\n`);
	}
});

test("pr vote rejects a missing or unknown vote before any Azure request", (t) => {
	const cwd = createRepo(t);
	for (const [args, error] of [
		[["pr", "vote"], '--vote is required for "pr vote"'],
		[
			["pr", "vote", "--vote", "maybe"],
			'invalid --vote "maybe" (must be one of: approve, approve-with-suggestions, wait, reject, reset)',
		],
	]) {
		const result = runPr(t, args, { cwd, responses: [] });
		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
		assert.ok(result.stderr.startsWith(`Error: ${error}\n`), result.stderr);
		assert.deepEqual(result.calls, []);
	}
});

test("pr abandon patches the status of an explicit PR", (t) => {
	const cwd = createRepo(t);
	const result = runPr(t, ["pr", "abandon", "--pr", "42"], {
		cwd,
		responses: [{ json: { pullRequestId: 42, status: "abandoned" } }],
	});

	assertSucceeded(result);
	assert.deepEqual(result.calls.map(semanticRequest), [
		{
			url: `${apiBase}/pullRequests/42?api-version=7.1`,
			method: "PATCH",
			body: { status: "abandoned" },
		},
	]);
	assert.equal(result.stdout, "Abandoned PR #42.\n");
});

test("pr abandon resolves the branch's active PR", (t) => {
	const cwd = createRepo(t);
	const result = runPr(t, ["pr", "abandon"], {
		cwd,
		responses: [
			{ json: { value: [{ pullRequestId: 7, title: "Branch PR" }] } },
			{ json: { pullRequestId: 7, status: "abandoned" } },
		],
	});

	assertSucceeded(result);
	assert.deepEqual(semanticRequest(result.calls[1]), {
		url: `${apiBase}/pullRequests/7?api-version=7.1`,
		method: "PATCH",
		body: { status: "abandoned" },
	});
	assert.equal(result.stdout, "Abandoned PR #7.\n");
});

test("pr reactivate patches an abandoned PR back to active", (t) => {
	const cwd = createRepo(t);
	const result = runPr(t, ["pr", "reactivate", "--pr", "42"], {
		cwd,
		responses: [{ json: { pullRequestId: 42, status: "active" } }],
	});

	assertSucceeded(result);
	assert.deepEqual(result.calls.map(semanticRequest), [
		{
			url: `${apiBase}/pullRequests/42?api-version=7.1`,
			method: "PATCH",
			body: { status: "active" },
		},
	]);
	assert.equal(result.stdout, "Reactivated PR #42.\n");
});

test("pr reactivate requires --pr before any Azure request", (t) => {
	const cwd = createRepo(t);
	const result = runPr(t, ["pr", "reactivate"], { cwd, responses: [] });

	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.ok(
		result.stderr.startsWith(
			'Error: --pr is required for "pr reactivate" (abandoned pull requests are not found from the current branch)\n',
		),
		result.stderr,
	);
	assert.deepEqual(result.calls, []);
});

test("pr abandon and reactivate report Azure's status and message", (t) => {
	const cwd = createRepo(t);
	for (const [command, message] of [
		["reactivate", "Pull request 42 is completed and cannot be reactivated."],
		["abandon", "Pull request 42 is already abandoned."],
	]) {
		const result = runPr(t, ["pr", command, "--pr", "42"], {
			cwd,
			responses: [{ status: 400, statusText: "Bad Request", body: message }],
		});

		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr,
			`Azure DevOps API request (PATCH ${apiBase}/pullRequests/42?api-version=7.1) failed: 400 Bad Request\n${message}\n`,
		);
	}
});
