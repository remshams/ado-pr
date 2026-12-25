import type { ResolvedStatus } from "../comments/threads.ts";
import type { MergeStrategy } from "../pull-requests/completion.ts";
import type { VoteName } from "../pull-requests/state-changes.ts";
import type {
	CommandId,
	ParsedCommandFlags,
} from "../shared/command-contracts.ts";
import type { CliOptions } from "./operation-types.ts";

type CliOptionsFor<Id extends CommandId> =
	Id extends `${infer Resource}.${infer Command}`
		? Extract<CliOptions, { resource: Resource; command: Command }>
		: never;
type CommandOptionBuilders = {
	[Id in CommandId]: (
		values: ParsedCommandFlags<Id>,
		positionalPath?: string,
	) => CliOptionsFor<Id>;
};

const COMMAND_OPTION_BUILDERS: CommandOptionBuilders = {
	"pr.list": (values) => ({
		resource: "pr",
		command: "list",
		reviewing: values.reviewing,
		all: values.all,
		target: values.target,
		json: values.json,
	}),
	"pr.attach": (values, positionalPath) => ({
		resource: "pr",
		command: "attach",
		pr: values.pr,
		name: values.name,
		path: positionalPath ?? "",
	}),
	"pr.show": (values) => ({
		resource: "pr",
		command: "show",
		pr: values.pr,
		json: values.json,
	}),
	"pr.status": (values) => ({
		resource: "pr",
		command: "status",
		pr: values.pr,
		json: values.json,
	}),
	"pr.diff": (values) => ({
		resource: "pr",
		command: "diff",
		pr: values.pr,
		sinceIteration: values["since-iteration"],
		sinceLastReview: values["since-last-review"],
		nameOnly: values["name-only"],
		json: values.json,
	}),
	"pr.vote": (values) => ({
		resource: "pr",
		command: "vote",
		pr: values.pr,
		vote: values.vote as VoteName,
	}),
	"pr.abandon": (values) => ({
		resource: "pr",
		command: "abandon",
		pr: values.pr,
	}),
	"pr.reactivate": (values) => ({
		resource: "pr",
		command: "reactivate",
		pr: values.pr,
	}),
	"pr.complete": (values) => ({
		resource: "pr",
		command: "complete",
		pr: values.pr,
		mergeStrategy: values["merge-strategy"] as MergeStrategy,
		deleteSourceBranch: values["delete-source-branch"],
		auto: values.auto,
	}),
	"pr.create": (values) => ({
		resource: "pr",
		command: "create",
		title: values.title,
		description: values.description,
		descriptionFile: values["description-file"],
		sourceBranch: values.source,
		targetBranch: values.target,
		draft: values.draft,
		images: values.image,
		reviewers: values.reviewer,
	}),
	"pr.edit": (values) => {
		const draft = values.draft ? true : values["no-draft"] ? false : undefined;
		return {
			resource: "pr",
			command: "edit",
			pr: values.pr,
			description: values.description,
			descriptionFile: values["description-file"],
			target: values.target,
			draft,
			images: values.image,
			removeImages: values["remove-image"],
			reviewers: values.reviewer,
			removeReviewers: values["remove-reviewer"],
		};
	},
	"build.list": (values) => ({
		resource: "build",
		command: "list",
		pr: values.pr,
		history: values.history,
		json: values.json,
	}),
	"build.show": (values) => ({
		resource: "build",
		command: "show",
		build: values.build,
		latest: values.latest,
		pr: values.pr,
		fullLogs: values["full-logs"],
		json: values.json,
	}),
	"build.retry": (values) => ({
		resource: "build",
		command: "retry",
		build: values.build,
		pr: values.pr,
	}),
	"build.queue": (values) => ({
		resource: "build",
		command: "queue",
		pr: values.pr,
		branch: values.branch,
		definition: values.definition,
	}),
	"build.wait": (values) => ({
		resource: "build",
		command: "wait",
		build: values.build,
		latest: values.latest,
		pr: values.pr,
		intervalSeconds: values.interval ?? 60,
		timeoutSeconds: values.timeout ?? 3600,
		json: values.json,
	}),
	"comment.list": (values) => ({
		resource: "comment",
		command: "list",
		pr: values.pr,
		json: values.json,
		excludeOwn: values["exclude-own"],
		excludeResolved: values["exclude-resolved"],
	}),
	"comment.create": (values) => ({
		resource: "comment",
		command: "create",
		pr: values.pr,
		message: values.message,
		file: values.file,
		line: values.line,
		endLine: values["end-line"],
		attachment: values.attachment,
		attachmentName: values["attachment-name"],
	}),
	"comment.reply": (values) => ({
		resource: "comment",
		command: "reply",
		pr: values.pr,
		thread: values.thread,
		message: values.message,
		status: values.status as ResolvedStatus | undefined,
		attachment: values.attachment,
		attachmentName: values["attachment-name"],
	}),
	"comment.edit": (values) => ({
		resource: "comment",
		command: "edit",
		pr: values.pr,
		thread: values.thread,
		comment: values.comment,
		message: values.message,
	}),
	"comment.delete": (values) => ({
		resource: "comment",
		command: "delete",
		pr: values.pr,
		thread: values.thread,
		comment: values.comment,
	}),
	"comment.resolve": (values) => ({
		resource: "comment",
		command: "resolve",
		pr: values.pr,
		thread: values.thread,
		status: (values.status as ResolvedStatus | undefined) ?? "fixed",
	}),
	"comment.reopen": (values) => ({
		resource: "comment",
		command: "reopen",
		pr: values.pr,
		thread: values.thread,
	}),
	"comment.batch": (values) => ({
		resource: "comment",
		command: "batch",
		pr: values.pr,
	}),
};

export function buildCliOptions<Id extends CommandId>(
	commandId: Id,
	values: ParsedCommandFlags<Id>,
	positionalPath?: string,
): CliOptionsFor<Id> {
	return COMMAND_OPTION_BUILDERS[commandId](values, positionalPath);
}
