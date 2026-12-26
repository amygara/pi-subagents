import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { events, makeAgent } from "../support/helpers.ts";
import { resolveControlConfig } from "../../src/runs/shared/subagent-control.ts";
import {
	installAsyncExecutionHooks, available, isAsyncAvailable, executeAsyncSingle, ASYNC_DIR, tempDir, mockPi, readAsyncPayload,
} from "../support/async-execution-fixture.ts";

const verdict = (probabilities: Record<string, number>) => ({
	stopReason: "stop",
	answers: { status: { type: "choice", choice: Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0]![0], probabilities } },
});
const PROGRESSING = verdict({ progressing: 0.95, expected_wait: 0.03, blocked: 0.01, unclear: 0.01 });
const BLOCKED = verdict({ progressing: 0.01, expected_wait: 0.01, blocked: 0.97, unclear: 0.01 });

function longBash(command: string, output: string, openMs: number) {
	return [
		{ jsonl: [
			{ type: "tool_execution_start", toolCallId: "bash-1", toolName: "bash", args: { command, timeout: 900 } },
			{ type: "tool_execution_update", toolCallId: "bash-1", toolName: "bash", args: { command }, partialResult: { content: [{ type: "text", text: output }] } },
		] },
		{ delay: openMs, jsonl: [{ type: "tool_execution_end", toolCallId: "bash-1", toolName: "bash" }, events.toolResult("bash", output), events.assistantMessage("Done")] },
	];
}

async function run(id: string, control: Parameters<typeof resolveControlConfig>[0]) {
	await executeAsyncSingle(id, {
		agent: "worker", task: "Run the command", agentConfig: makeAgent("worker"),
		ctx: { pi: { events: { emit() {} } }, cwd: tempDir, currentSessionId: "session-1" },
		artifactConfig: { enabled: false, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: false, cleanupDays: 7 },
		shareEnabled: false, sessionRoot: path.join(tempDir, "sessions"), maxSubagentDepth: 2,
		controlConfig: resolveControlConfig({ enabled: true, needsAttentionAfterMs: 999_999, activeNoticeAfterMs: 100, notifyOn: ["needs_attention"], notifyChannels: ["event", "async"], ...control }),
	});
	const result = await readAsyncPayload(id);
	assert.equal(result.success, true);
	const rows = fs.readFileSync(path.join(ASYNC_DIR, id, "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
	return {
		notices: rows.filter((row) => row.type === "subagent.control" && row.event?.reason === "tool_open_threshold"),
		triage: rows.filter((row) => row.type === "subagent.control.tool_triage"),
	};
}

describe("open-tool triage in the background runner", { skip: !available ? "pi packages not available" : undefined }, () => {
	installAsyncExecutionHooks();
	const skip = !isAsyncAvailable() ? "jiti not available" : undefined;
	const triage = (extra: Record<string, unknown> = {}) => ({ toolTriage: { model: "test/judge", recheckAfterMs: 600_000, ...extra } });

	it("defers the notice for a call the decision model judges to be progressing", { skip }, async () => {
		mockPi.onCall({ steps: longBash("npm test", "ok 1 - parses\nok 2 - renders\n", 1800) });
		mockPi.onClassify([PROGRESSING]);
		const { notices, triage: rows } = await run(`triage-defer-${Date.now().toString(36)}`, triage());
		assert.equal(notices.length, 0);
		assert.deepEqual(rows.map((row) => [row.action, row.verdict?.label, row.toolCallId, row.deferrals]), [["defer", "progressing", "bash-1", 0]]);
		const requests = mockPi.classifyRequests();
		assert.equal(requests.length, 1);
		assert.deepEqual(requests[0]!.model, { provider: "test", id: "judge" });
		assert.equal(requests[0]!.context.state.command, "npm test");
		assert.equal(requests[0]!.context.state.command_timeout_seconds, 900);
		assert.equal(requests[0]!.context.state.output_tail, "ok 1 - parses\nok 2 - renders\n");
	});

	it("sends the notice with the verdict and recent output when the call looks blocked", { skip }, async () => {
		mockPi.onCall({ steps: longBash("python -m http.server 8000", "Serving HTTP on 0.0.0.0 port 8000\n", 1800) });
		mockPi.onClassify([BLOCKED]);
		const { notices, triage: rows } = await run(`triage-blocked-${Date.now().toString(36)}`, triage());
		assert.equal(notices.length, 1);
		assert.equal(notices[0].event.toolTriage.verdict.label, "blocked");
		assert.equal(notices[0].event.toolTriage.deferrals, 0);
		assert.match(notices[0].noticeText, /\nTriage: blocked \(working 2%\) \| output last changed \d+s ago\n/);
		assert.match(notices[0].noticeText, /\nRecent output:\nServing HTTP on 0\.0\.0\.0 port 8000\n/);
		assert.deepEqual(rows.map((row) => row.action), ["notify"]);
	});

	it("sends the notice as without triage when the decision model fails or is unknown", { skip }, async () => {
		mockPi.onCall({ steps: longBash("make", "cc -c a.c\n", 1800) });
		mockPi.onClassify([{ throw: "429 rate limited" }]);
		const failed = await run(`triage-failed-${Date.now().toString(36)}`, triage());
		assert.equal(failed.notices.length, 1);
		assert.match(failed.notices[0].event.toolTriage.unavailable, /decision model failed: 429 rate limited/);
		assert.match(failed.notices[0].noticeText, /\nTriage: unavailable: decision model failed: 429 rate limited \|/);

		mockPi.reset();
		mockPi.onCall({ steps: longBash("make", "cc -c a.c\n", 1800) });
		mockPi.onClassify([{ unavailable: true }]);
		const unknown = await run(`triage-unknown-${Date.now().toString(36)}`, triage());
		assert.equal(unknown.notices.length, 1);
		assert.equal(unknown.notices[0].event.toolTriage.unavailable, "decision model unavailable");
	});

	it("sends the notice at the runner's deadline when the decision model never answers", { skip }, async () => {
		mockPi.onCall({ steps: longBash("make", "cc -c a.c\n", 2200) });
		mockPi.onClassify([{ hang: true }]);
		const { notices, triage: rows } = await run(`triage-hang-${Date.now().toString(36)}`, triage({ timeoutMs: 400 }));
		assert.equal(notices.length, 1);
		assert.equal(notices[0].event.toolTriage.unavailable, "decision model failed: timed out after 400ms");
		assert.deepEqual(rows.map((row) => row.action), ["notify"]);
	});

	it("notifies once the call has used its deferrals", { skip }, async () => {
		mockPi.onCall({ steps: longBash("npm test", "ok 1\n", 2500) });
		mockPi.onClassify([PROGRESSING]);
		const { notices, triage: rows } = await run(`triage-cap-${Date.now().toString(36)}`, triage({ maxDeferrals: 1, recheckAfterMs: 300 }));
		assert.deepEqual(rows.map((row) => row.action), ["defer", "notify"]);
		assert.equal(notices.length, 1);
		assert.equal(notices[0].event.toolTriage.deferrals, 1);
		assert.match(notices[0].noticeText, /\| after 1 deferral\n/);
		assert.deepEqual(mockPi.classifyRequests()[1]!.context.state.earlier_checks?.map((check: { label: string }) => check.label), ["progressing"]);
	});

	it("cancels the request and sends nothing when the call closes while the model answers", { skip }, async () => {
		mockPi.onCall({ steps: longBash("npm test", "ok 1\n", 1200) });
		mockPi.onClassify([{ ...PROGRESSING, delayMs: 12_000 }]);
		const { notices, triage: rows } = await run(`triage-closed-${Date.now().toString(36)}`, triage({ timeoutMs: 20_000 }));
		assert.equal(notices.length, 0);
		assert.equal(rows.length, 0);
		assert.equal(mockPi.classifyRequests().length, 1);
		assert.equal(fs.readFileSync(path.join(mockPi.dir, "classifier-aborts.jsonl"), "utf8").trim().split("\n").length, 1);
	});

	it("makes no decision-model request when triage is not configured", { skip }, async () => {
		mockPi.onCall({ steps: longBash("npm test", "ok 1\n", 1500) });
		mockPi.onClassify([PROGRESSING]);
		const { notices, triage: rows } = await run(`triage-off-${Date.now().toString(36)}`, {});
		assert.equal(notices.length, 1);
		assert.equal(notices[0].event.toolTriage, undefined);
		assert.equal(rows.length, 0);
		assert.equal(mockPi.classifyRequests().length, 0);
	});
});
