/**
 * Creates, lists, inspects, edits, and completes Azure DevOps pull requests, and manages their comment threads
 * from a git checkout whose origin remote points at Azure Repos.
 *
 * Auth: requires an AZURE_DEVOPS_PAT env var. Code (Read) is enough for PR/comment reads; Code
 * (Read & Write) is needed for PR/comment mutations. Build queries need Build (Read), also named
 * vso.build; build retries and queueing additionally need Build (Read & execute, vso.build_execute). Build commands cover
 * YAML/classic Build API validations only, never Releases, external checks, or individual retries.
 * Reviewer additions additionally need Identity (Read), while reviewer removal resolves the PR's
 * current reviewers using Code access only.
 * Run this via pr.sh, which accepts an exported PAT or loads one from .env.
 *
 * Images use a bidirectional placeholder contract: every upload needs a matching
 * {{image:<basename>}}, and every such placeholder needs an upload. Create/edit uploads replace
 * every exact match with marked image Markdown; edit removal strips only exact marked references.
 */
import { readFile } from "node:fs/promises";
import {
	createAzureRequester,
	getAuthenticatedUserId,
	pullRequestWebUrl,
} from "./shared/azure.ts";
import { safeJson } from "./shared/json.ts";
import { createBatchRunner } from "./comments/batch.ts";
import { createBuildService } from "./builds/builds.ts";
import { getPat, parseArgs } from "./cli/cli.ts";
import type { CliOptions } from "./cli/operation-types.ts";
import { createFileAnchorService } from "./comments/file-anchors.ts";
import { getRepoContext, type AzureDevOpsRepoContext } from "./shared/lib.ts";
import {
	buildWaitExitCode,
	toCommentLocation,
} from "./shared/operation-types.ts";
import { createPullRequestCompletionService } from "./pull-requests/completion.ts";
import { createPullRequestDiffService } from "./pull-requests/diff.ts";
import {
	acceptedAttachmentName,
	attachmentMarkdownLink,
} from "./pull-requests/attachments.ts";
import { createPullRequestService } from "./pull-requests/pull-requests.ts";
import { latestReviewActivity } from "./comments/review-activity.ts";
import {
	createThreadService,
	ReplyStatusError,
	type ResolvedStatus,
} from "./comments/threads.ts";
import { createPullRequestStateChangeService } from "./pull-requests/state-changes.ts";
import { createStatusService } from "./status/status.ts";

function assertNever(value: never): never {
	throw new Error(`Unhandled command: ${JSON.stringify(value)}`);
}

/** Drops trailing LF and CRLF line ends in one backward pass. */
function dropTrailingNewlines(text: string): string {
	let end = text.length;
	while (text[end - 1] === "\n") end -= text[end - 2] === "\r" ? 2 : 1;
	return text.slice(0, end);
}

/** Like shell command substitution, drops trailing newlines so a file matches inline text. */
async function readDescriptionFile(path: string): Promise<string> {
	try {
		return dropTrailingNewlines(await readFile(path, "utf8"));
	} catch (error) {
		throw new Error(
			`Could not read --description-file "${path}": ${(error as Error).message}`,
		);
	}
}

async function withDescriptionFile<
	Options extends { description?: string; descriptionFile?: string },
>(options: Options): Promise<Options> {
	if (options.descriptionFile === undefined) return options;
	return {
		...options,
		description: await readDescriptionFile(options.descriptionFile),
	};
}

async function runBuildWait(
	options: Extract<CliOptions, { resource: "build"; command: "wait" }>,
	builds: ReturnType<typeof createBuildService>,
): Promise<void> {
	const controller = new AbortController();
	let signalNumber: number | undefined;
	let signalCount = 0;
	const onSignal = (number: number) => {
		signalCount += 1;
		if (signalCount > 1) {
			process.exit(number);
		}
		signalNumber = number;
		controller.abort();
	};
	const onInterrupt = () => onSignal(130);
	const onTerminate = () => onSignal(143);
	process.on("SIGINT", onInterrupt);
	process.on("SIGTERM", onTerminate);
	try {
		const result = await builds.wait(options.pr, options.build ?? "latest", {
			intervalSeconds: options.intervalSeconds,
			timeoutSeconds: options.timeoutSeconds,
			signal: controller.signal,
			onProgress: (event) => console.error(builds.formatWaitProgress(event)),
		});
		if (signalNumber !== undefined) {
			process.exitCode = signalNumber;
			return;
		}
		console.log(
			options.json ? safeJson(result) : builds.formatWaitResult(result),
		);
		process.exitCode = buildWaitExitCode(result);
	} catch (error) {
		if (signalNumber !== undefined || controller.signal.aborted) {
			process.exitCode = signalNumber ?? 130;
			return;
		}
		throw error;
	} finally {
		process.removeListener("SIGINT", onInterrupt);
		process.removeListener("SIGTERM", onTerminate);
	}
}

async function runBuildQueue(
	options: Extract<CliOptions, { resource: "build"; command: "queue" }>,
	builds: ReturnType<typeof createBuildService>,
): Promise<void> {
	if (options.branch !== undefined) {
		const build = await builds.queueBranch(options.branch, options.definition);
		let prId: number | undefined;
		let lookupFailed = false;
		try {
			prId = await builds.branchPullRequestId(options.branch);
		} catch (error) {
			lookupFailed = true;
			console.error((error as Error).message);
		}
		console.log(builds.formatQueue(build, prId));
		if (prId === undefined && !lookupFailed) {
			console.log(
				`\`build wait\` needs a pull request for the branch, and none was found for ${options.branch}.`,
			);
		}
		return;
	}
	if (options.pr === undefined)
		throw new Error("Exactly one of --pr or --branch is required.");
	const result = await builds.queuePr(options.pr, options.definition);
	console.log(
		"build" in result
			? builds.formatQueue(
					result.build,
					options.pr,
					options.definition === undefined,
				)
			: builds.formatRequeue(result.evaluationId, options.pr),
	);
}

async function runBuildShow(
	options: Extract<CliOptions, { resource: "build"; command: "show" }>,
	builds: ReturnType<typeof createBuildService>,
): Promise<void> {
	const result = await builds.show(options.pr, options.build ?? "latest", {
		fullLogs: options.fullLogs,
	});
	console.log(
		options.json ? JSON.stringify(result, null, 2) : builds.formatShow(result),
	);
	if (builds.hasLogErrors(result) || (options.latest && !result.current))
		process.exitCode = 1;
}

async function runBuildCommand(
	options: Extract<CliOptions, { resource: "build" }>,
	builds: ReturnType<typeof createBuildService>,
): Promise<void> {
	switch (options.command) {
		case "wait":
			return runBuildWait(options, builds);
		case "queue":
			return runBuildQueue(options, builds);
		case "list": {
			const result = await builds.list(options.pr, {
				history: options.history,
			});
			console.log(
				options.json
					? JSON.stringify(result, null, 2)
					: builds.formatList(result),
			);
			return;
		}
		case "show":
			await runBuildShow(options, builds);
			return;
		case "retry": {
			const result = await builds.retry(options.pr, options.build);
			console.log(builds.formatRetry(result));
			return;
		}
	}
	return assertNever(options);
}

const STATE_CHANGE_COMMANDS = ["vote", "abandon", "reactivate"] as const;
type StateChangeOptions = Extract<
	CliOptions,
	{ resource: "pr"; command: (typeof STATE_CHANGE_COMMANDS)[number] }
>;

function isStateChange(options: CliOptions): options is StateChangeOptions {
	return (
		options.resource === "pr" &&
		(STATE_CHANGE_COMMANDS as readonly string[]).includes(options.command)
	);
}

async function runStateChangeCommand(
	options: StateChangeOptions,
	stateChanges: ReturnType<typeof createPullRequestStateChangeService>,
): Promise<void> {
	switch (options.command) {
		case "vote": {
			const prId = await stateChanges.vote(options.pr, options.vote);
			console.log(`Set your vote on PR #${prId} to ${options.vote}.`);
			return;
		}
		case "abandon": {
			const prId = await stateChanges.abandon(options.pr);
			console.log(`Abandoned PR #${prId}.`);
			return;
		}
		case "reactivate": {
			const prId = await stateChanges.reactivate(options.pr);
			console.log(`Reactivated PR #${prId}.`);
			return;
		}
	}
	return assertNever(options);
}

async function runPullRequestCommand(
	options: Exclude<Extract<CliOptions, { resource: "pr" }>, StateChangeOptions>,
	pullRequests: ReturnType<typeof createPullRequestService>,
	status: ReturnType<typeof createStatusService>,
	diffs: ReturnType<typeof createPullRequestDiffService>,
	lastReviewOf: (prId: number) => Promise<Date | null>,
	completions: ReturnType<typeof createPullRequestCompletionService>,
	ctx: AzureDevOpsRepoContext,
): Promise<void> {
	switch (options.command) {
		case "list": {
			await runPullRequestList(options, pullRequests);
			return;
		}
		case "create": {
			const pr = await pullRequests.create(await withDescriptionFile(options));
			console.log(`Created PR #${pr.pullRequestId}: ${pr.title}`);
			console.log(pullRequestWebUrl(ctx, pr.pullRequestId));
			return;
		}
		case "show": {
			const pr = await pullRequests.resolve(options.pr);
			console.log(
				options.json ? JSON.stringify(pr, null, 2) : pullRequests.format(pr),
			);
			return;
		}
		case "status": {
			const result = await status.get(options.pr);
			console.log(options.json ? safeJson(result) : status.format(result));
			return;
		}
		case "diff":
			return runPullRequestDiff(options, pullRequests, diffs, lastReviewOf);
		case "edit": {
			const prId = await pullRequests.edit(
				options.pr,
				await withDescriptionFile(options),
			);
			console.log(`Updated PR #${prId}.`);
			console.log(pullRequestWebUrl(ctx, prId));
			return;
		}
		case "complete": {
			const result = await completions.complete(options.pr, options);
			console.log(completions.format(result));
			return;
		}
		case "attach": {
			const attachment = await pullRequests.attach(options.pr, options.path, {
				name: options.name,
			});
			console.log(`Attachment URL: ${attachment.url}`);
			console.log(`Markdown: ${attachmentMarkdownLink(attachment)}`);
			return;
		}
	}
	return assertNever(options);
}

async function runPullRequestDiff(
	options: Extract<CliOptions, { resource: "pr"; command: "diff" }>,
	pullRequests: ReturnType<typeof createPullRequestService>,
	diffs: ReturnType<typeof createPullRequestDiffService>,
	lastReviewOf: (prId: number) => Promise<Date | null>,
): Promise<void> {
	const prId = await pullRequests.resolveId(options.pr);
	const diffOptions = {
		sinceIteration: options.sinceIteration,
		lastReview: options.sinceLastReview ? await lastReviewOf(prId) : undefined,
		nameOnly: options.nameOnly,
	};
	if (options.json) {
		console.log(safeJson(await diffs.diffJson(prId, diffOptions)));
		return;
	}
	process.stdout.write(await diffs.diff(prId, diffOptions));
}

async function runPullRequestList(
	options: Extract<CliOptions, { resource: "pr"; command: "list" }>,
	pullRequests: ReturnType<typeof createPullRequestService>,
): Promise<void> {
	const prs = await pullRequests.list(options);
	if (options.json) {
		console.log(JSON.stringify(prs, null, 2));
		return;
	}
	if (prs.length === 0) {
		console.log(
			options.reviewing
				? "No active pull requests assigned to you for review."
				: options.all
					? "No active pull requests in this repository."
					: "No active pull requests created by you in this repository.",
		);
		return;
	}
	console.log(
		options.reviewing
			? "Active pull requests assigned to you for review:\n"
			: options.all
				? "All active pull requests:\n"
				: "Active pull requests created by you:\n",
	);
	console.log(prs.map((pr) => pullRequests.formatListItem(pr)).join("\n\n"));
}

function markedSuffix(status: ResolvedStatus | undefined): string {
	return status ? ` and marked it as ${status}` : "";
}

/**
 * Uploads the optional attachment, appends its Markdown link to the message and posts it.
 * Comments cannot import pull requests, so the entrypoint joins the two. Nothing is posted if
 * the upload fails; if posting fails, the error carries the link so the upload can be reused.
 * A reply whose status update failed was posted, so that error keeps its wording.
 * `note` extends the confirmation line when a file was attached.
 */
async function postWithAttachment<T>(
	pullRequests: ReturnType<typeof createPullRequestService>,
	prId: number,
	options: { message: string; attachment?: string; attachmentName?: string },
	post: (message: string) => Promise<T>,
): Promise<{ result: T; note: string }> {
	if (options.attachment === undefined)
		return { result: await post(options.message), note: "" };
	const attachment = await pullRequests.attach(prId, options.attachment, {
		name: options.attachmentName,
		nameFlag: "--attachment-name",
	});
	const link = attachmentMarkdownLink(attachment);
	try {
		return {
			result: await post(`${options.message}\n\n${link}`),
			note: ` with attachment ${attachment.displayName}`,
		};
	} catch (error) {
		const detail = (error as Error).message;
		throw new Error(
			error instanceof ReplyStatusError
				? `${detail}\nThe reply includes the uploaded attachment: ${link}`
				: `${detail}\nThe attachment was uploaded but the comment was not posted. Reuse this link: ${link}`,
			{ cause: error },
		);
	}
}

/** Rejects a refused attachment before the PR lookup, which is already an Azure request. */
function assertAcceptedCommentAttachment(
	options: Extract<CliOptions, { resource: "comment" }>,
): void {
	if ("attachment" in options && options.attachment !== undefined)
		acceptedAttachmentName(
			options.attachment,
			options.attachmentName,
			"--attachment-name",
		);
}

async function runCommentCommand(
	options: Extract<CliOptions, { resource: "comment" }>,
	pullRequests: ReturnType<typeof createPullRequestService>,
	threads: ReturnType<typeof createThreadService>,
	batch: ReturnType<typeof createBatchRunner>,
): Promise<void> {
	assertAcceptedCommentAttachment(options);
	const prId = await pullRequests.resolveId(options.pr);

	switch (options.command) {
		case "list": {
			const commentThreads = await threads.list(prId, options);

			if (options.json) {
				console.log(JSON.stringify(commentThreads, null, 2));
				return;
			}
			if (commentThreads.length === 0) {
				console.log(`No matching review threads on PR #${prId}.`);
				return;
			}
			console.log(`Review threads on PR #${prId}:\n`);
			console.log(
				commentThreads
					.map((thread) => threads.format(thread, prId))
					.join("\n\n"),
			);
			console.log("\n---\n\nSummary:\n");
			console.log(threads.formatSummary(commentThreads, prId));
			return;
		}
		case "create": {
			const location = toCommentLocation(options);
			const { result: thread, note } = await postWithAttachment(
				pullRequests,
				prId,
				options,
				(message) => threads.comment(prId, message, location),
			);
			console.log(
				`Posted new review thread ${thread.id} on PR #${prId}${note}.`,
			);
			console.log(threads.webUrl(prId, thread.id));
			return;
		}
		case "reply": {
			const { note } = await postWithAttachment(
				pullRequests,
				prId,
				options,
				(message) =>
					threads.reply(prId, options.thread, message, options.status),
			);
			console.log(
				`Posted reply to review thread ${options.thread} on PR #${prId}${note}${markedSuffix(options.status)}.`,
			);
			return;
		}
		case "edit": {
			await threads.edit(
				prId,
				options.thread,
				options.comment,
				options.message,
			);
			console.log(
				`Edited comment ${options.comment} in review thread ${options.thread} on PR #${prId}.`,
			);
			return;
		}
		case "delete": {
			await threads.delete(prId, options.thread, options.comment);
			console.log(
				`Deleted comment ${options.comment} from review thread ${options.thread} on PR #${prId}.`,
			);
			return;
		}
		case "resolve": {
			await threads.resolve(prId, options.thread, options.status);
			console.log(
				`Marked review thread ${options.thread} on PR #${prId} as ${options.status}.`,
			);
			return;
		}
		case "reopen": {
			await threads.reopen(prId, options.thread);
			console.log(`Reopened review thread ${options.thread} on PR #${prId}.`);
			return;
		}
		case "batch": {
			await batch.run(prId);
			return;
		}
	}

	return assertNever(options);
}

async function main(): Promise<void> {
	const options = parseArgs();
	const pat = getPat();
	const ctx = await getRepoContext();

	const azure = createAzureRequester({ pat });
	const pullRequests = createPullRequestService({ azure, ctx });
	const fileAnchors = createFileAnchorService({ azure, ctx });
	const threads = createThreadService({ azure, ctx, fileAnchors });
	const batch = createBatchRunner({ threads });
	const builds = createBuildService({ azure, ctx, pullRequests });
	const status = createStatusService({
		azure,
		ctx,
		pullRequests,
		builds,
		threads,
	});
	const diffs = createPullRequestDiffService({ azure, ctx, pullRequests });
	const lastReviewOf = async (prId: number): Promise<Date | null> => {
		const userId = await getAuthenticatedUserId(azure, ctx.organization);
		return latestReviewActivity(await threads.listAll(prId), userId) ?? null;
	};
	const completions = createPullRequestCompletionService({
		azure,
		ctx,
		pullRequests,
	});

	const stateChanges = createPullRequestStateChangeService({
		azure,
		ctx,
		pullRequests,
	});

	if (options.resource === "build") return runBuildCommand(options, builds);
	if (isStateChange(options))
		return runStateChangeCommand(options, stateChanges);
	if (options.resource === "pr")
		return runPullRequestCommand(
			options,
			pullRequests,
			status,
			diffs,
			lastReviewOf,
			completions,
			ctx,
		);
	return runCommentCommand(options, pullRequests, threads, batch);
}

main().catch((error) => {
	console.error((error as Error).message);
	process.exit(1);
});
