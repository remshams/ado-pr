import assert from "node:assert/strict";
import { test } from "node:test";
import { findKnownValue } from "./known-values.ts";

const STATES = ["inProgress", "completed"];

test("findKnownValue matches ignoring case and returns the set's spelling", () => {
	assert.equal(findKnownValue(STATES, "INPROGRESS"), "inProgress");
	assert.equal(findKnownValue(STATES, "completed"), "completed");
});

test("findKnownValue gives undefined for unknown or missing values", () => {
	assert.equal(findKnownValue(STATES, "postponed"), undefined);
	assert.equal(findKnownValue(STATES, undefined), undefined);
	assert.equal(findKnownValue(STATES, null), undefined);
});
