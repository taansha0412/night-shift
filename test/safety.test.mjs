import assert from "node:assert/strict";
import test from "node:test";
import { agentText, approveModelRecommendation, classifyIssue, createAgentSpecs, DEFAULT_ALLOWED_RULES, parseAgentJson, parseAllowedRules } from "../src/safety.mjs";
import { safeIssue } from "./helpers.mjs";

test("strict allowlist accepts only listed low-risk rules", () => {
  assert.equal(classifyIssue(safeIssue).decision, "candidate");
  assert.equal(classifyIssue({ ...safeIssue, rule: "javascript:S2068" }).decision, "review"); // hard-coded credentials
  assert.equal(classifyIssue({ ...safeIssue, rule: "javascript:S9999" }).decision, "review"); // right family, not on list
  assert.equal(classifyIssue({ ...safeIssue, type: "VULNERABILITY" }).decision, "review");
  assert.equal(classifyIssue({ ...safeIssue, severity: "MAJOR" }).decision, "review");
  assert.equal(classifyIssue({ ...safeIssue, message: "Remove this unused import of the password helper" }).decision, "review");
  assert.equal(classifyIssue({ ...safeIssue, key: undefined }).decision, "review");
  assert.equal(classifyIssue(null).decision, "review");
  assert.equal(classifyIssue("nope").decision, "review");
});

test("impacts must be low-severity maintainability only", () => {
  const ok = { ...safeIssue, impacts: [{ softwareQuality: "MAINTAINABILITY", severity: "LOW" }] };
  assert.equal(classifyIssue(ok).decision, "candidate");
  assert.equal(classifyIssue({ ...safeIssue, impacts: [{ softwareQuality: "SECURITY", severity: "LOW" }] }).decision, "review");
  assert.equal(classifyIssue({ ...safeIssue, impacts: [{ softwareQuality: "MAINTAINABILITY", severity: "HIGH" }] }).decision, "review");
});

test("allowlist can be overridden and parsed from env", () => {
  assert.deepEqual(parseAllowedRules(""), [...DEFAULT_ALLOWED_RULES]);
  assert.deepEqual(parseAllowedRules(" a:S1 , b:S2 ,"), ["a:S1", "b:S2"]);
  assert.equal(classifyIssue({ ...safeIssue, rule: "x:S1" }, { allowedRules: ["x:S1"] }).decision, "candidate");
});

test("model can only downgrade, never upgrade, the host decision", () => {
  assert.equal(approveModelRecommendation(safeIssue, { decision: "safe" }).decision, "candidate");
  assert.equal(approveModelRecommendation(safeIssue, { decision: "review" }).decision, "review");
  assert.equal(approveModelRecommendation(safeIssue, null).decision, "review");
  assert.equal(approveModelRecommendation({ ...safeIssue, type: "BUG" }, { decision: "safe" }).decision, "review");
});

test("agent JSON parser and text extraction", () => {
  assert.deepEqual(parseAgentJson('```json\n{"decision":"safe"}\n```'), { decision: "safe" });
  assert.throws(() => parseAgentJson("nope"), /not valid JSON/);
  assert.throws(() => parseAgentJson("[]"), /JSON object/);
  assert.throws(() => parseAgentJson(5), /not text/);
  assert.equal(agentText({ content: "hi" }), "hi");
  assert.equal(agentText({ answer: "a" }), "a");
  assert.throws(() => agentText({}), /no textual/);
  const specs = createAgentSpecs("m");
  assert.equal(specs.triager.model, "m");
  assert.match(specs.handover.instructions, /fix-ready/);
});
