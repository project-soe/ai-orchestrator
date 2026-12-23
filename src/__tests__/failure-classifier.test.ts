import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyFailure } from "../failure-classifier.js";

test("Codex approval-policy rejection is classified as permission, not quota", () => {
  const output = [
    "2026-12-23T04:37:22.891991Z ERROR codex_core::tools::router:",
    "approval policy is Never; reject command — you cannot ask for escalated permissions if the approval policy is Never"
  ].join("\n");

  assert.equal(classifyFailure(output), "permission");
});

test("permission rejection takes precedence over unrelated 429 text in mixed logs", () => {
  const output = [
    "web search returned status 429 in an unrelated diagnostic",
    "approval policy is Never; reject command"
  ].join("\n");

  assert.equal(classifyFailure(output), "permission");
});

test("FreeLLMAPI 429 free-tier key pause remains a quota failure", () => {
  assert.equal(
    classifyFailure("Request rejected (429): 2 keys are paused by provider free limits"),
    "quota"
  );
});

test("ordinary authentication failure remains auth", () => {
  assert.equal(classifyFailure("401 unauthorized: invalid API key"), "auth");
});
