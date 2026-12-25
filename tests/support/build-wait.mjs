import { createBuildService } from "../../src/builds/builds.ts";
import { AzureRequestError } from "../../src/shared/azure.ts";
import { ctx, pullRequest } from "./builds.mjs";

export function transientError(kind, status, retryAfterMs) {
	return new AzureRequestError(`safe ${kind} failure`, kind, {
		status,
		retryAfterMs,
	});
}

export function createWaitHarness(
	responses,
	{ resolvedPr = pullRequest(), refreshedPr = resolvedPr, start = 0 } = {},
) {
	const clock = { value: start };
	const calls = [];
	const sleeps = [];
	const pullRequestCalls = [];
	let responseIndex = 0;
	const azure = {
		async request(url, options) {
			calls.push({ url, options, at: clock.value });
			if (responseIndex >= responses.length)
				throw new Error("Unexpected build poll");
			const response = responses[responseIndex++];
			if (typeof response === "function")
				return response({ clock, options, calls });
			if (response instanceof Error) throw response;
			return response;
		},
		async requestWithMetadata(url, options) {
			return {
				data: await azure.request(url, options),
				metadata: { headers: new Headers() },
			};
		},
	};
	const pullRequests = {
		async resolve(requestedPrId) {
			pullRequestCalls.push({ method: "resolve", requestedPrId });
			return resolvedPr;
		},
		async get(prId, options) {
			pullRequestCalls.push({ method: "get", prId });
			if (refreshedPr instanceof Error) throw refreshedPr;
			if (typeof refreshedPr === "function") return refreshedPr(options);
			return refreshedPr;
		},
	};
	const sleep = async (milliseconds, signal) => {
		if (signal?.aborted) throw new AzureRequestError("sleep aborted", "abort");
		sleeps.push({ at: clock.value, milliseconds });
		clock.value += milliseconds;
	};
	const service = createBuildService({
		azure,
		ctx,
		pullRequests,
		now: () => clock.value,
		sleep,
	});
	return { service, clock, calls, sleeps, pullRequestCalls };
}
