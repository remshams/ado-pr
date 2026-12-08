import assert from "node:assert/strict";
import { test } from "node:test";
import {
	branchName,
	isBranchHead,
	pullRequestMergeRef,
	toBranchRef,
} from "./branch-ref.ts";

test("toBranchRef qualifies a plain branch name and keeps a full ref", () => {
	assert.equal(toBranchRef("feature/x"), "refs/heads/feature/x");
	assert.equal(toBranchRef("refs/heads/main"), "refs/heads/main");
	assert.equal(toBranchRef("refs/pull/42/merge"), "refs/pull/42/merge");
});

test("branchName strips refs/heads/ and keeps other refs", () => {
	assert.equal(branchName(toBranchRef("feature/x")), "feature/x");
	assert.equal(branchName(pullRequestMergeRef(42)), "refs/pull/42/merge");
});

test("isBranchHead tells branch refs from pull request merge refs", () => {
	assert.equal(isBranchHead(toBranchRef("main")), true);
	assert.equal(isBranchHead(pullRequestMergeRef(7)), false);
	assert.equal(pullRequestMergeRef(7), "refs/pull/7/merge");
});
