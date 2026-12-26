import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildControlEvent, formatControlNoticeMessage, resolveControlConfig } from "../../src/runs/shared/subagent-control.ts";
import { createDefaultChildSessionFactory, type PiCodingAgentModule } from "../../src/runs/shared/child-session.ts";
import {
	DEFAULT_TOOL_TRIAGE,
	TOOL_TRIAGE_LABELS,
	buildToolTriageRequest,
	decideToolTriage,
	formatToolTriageFacts,
	observeToolOutput,
	resolveToolTriageConfig,
	toolTriageCommand,
	toolTriageModelRef,
	toolTriageNoticeTail,
} from "../../src/runs/shared/tool-progress-triage.ts";

const config = resolveToolTriageConfig({ model: "openrouter/typesafe/jev-1.16" })!;
const answer = (probabilities: Record<string, number>, choice?: string) => ({
	stopReason: "stop",
	answers: { status: { type: "choice", choice: choice ?? Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0]![0], probabilities } },
});

describe("tool progress triage config", () => {
	it("is off without a provider/id model", () => {
		assert.equal(resolveToolTriageConfig(undefined), undefined);
		assert.equal(resolveToolTriageConfig({}), undefined);
		assert.equal(resolveToolTriageConfig({ model: 42 }), undefined);
		assert.equal(resolveToolTriageConfig(["openrouter/typesafe/jev-1.16"]), undefined);
		assert.equal(resolveToolTriageConfig({ model: "jev-1.16" }), undefined);
		assert.equal(resolveToolTriageConfig({ model: "openrouter/" }), undefined);
	});

	it("fills defaults and ignores invalid values", () => {
		assert.deepEqual(config, { model: "openrouter/typesafe/jev-1.16", deferThreshold: 0.8, maxDeferrals: 3, timeoutMs: 15_000 });
		assert.deepEqual(
			resolveToolTriageConfig({ model: " openrouter/typesafe/jev-1.16 ", deferThreshold: 1.5, maxDeferrals: -1, timeoutMs: 0, recheckAfterMs: 2.5 }),
			{ model: "openrouter/typesafe/jev-1.16", deferThreshold: 0.8, maxDeferrals: 3, timeoutMs: 15_000 },
		);
		assert.deepEqual(
			resolveToolTriageConfig({ model: "openrouter/typesafe/jev-1.16", deferThreshold: 0.6, maxDeferrals: 0, timeoutMs: 5000, recheckAfterMs: 60_000 }),
			{ model: "openrouter/typesafe/jev-1.16", deferThreshold: 0.6, maxDeferrals: 0, timeoutMs: 5000, recheckAfterMs: 60_000 },
		);
		assert.deepEqual(toolTriageModelRef(config), { provider: "openrouter", id: "typesafe/jev-1.16" });
	});

	it("travels in the resolved control config from settings only", () => {
		assert.equal(resolveControlConfig().toolTriage, undefined);
		assert.equal(resolveControlConfig({ toolTriage: { model: "openrouter/typesafe/jev-1.16" } }).toolTriage?.model, "openrouter/typesafe/jev-1.16");
		assert.equal(resolveControlConfig({ toolTriage: { model: "a/b" } }, { toolTriage: { model: "c/d" } }).toolTriage?.model, "a/b");
		assert.equal(resolveControlConfig(undefined, { toolTriage: { model: "c/d" } }).toolTriage, undefined);
		// A resolved config read back from a runner descriptor resolves to itself.
		const resolved = resolveControlConfig({ toolTriage: { model: "a/b", deferThreshold: 0.7 } });
		assert.deepEqual(resolveControlConfig(resolved).toolTriage, resolved.toolTriage);
	});
});

describe("tool output observation", () => {
	it("keeps a bounded tail and moves changedAt only when the output changes", () => {
		let observed = observeToolOutput(undefined, { content: [] }, 1000);
		assert.deepEqual(observed, { tail: "", length: 0 });
		observed = observeToolOutput(observed, { content: [{ type: "text", text: "a".repeat(10) + "tail" }] }, 2000, 6);
		assert.deepEqual(observed, { tail: "aatail", length: 14, changedAt: 2000 });
		observed = observeToolOutput(observed, { content: [{ type: "text", text: "a".repeat(10) + "tail" }] }, 9000, 6);
		assert.equal(observed?.changedAt, 2000);
		observed = observeToolOutput(observed, { content: [{ type: "text", text: "a".repeat(10) + "tail2" }] }, 9500, 6);
		assert.equal(observed?.changedAt, 9500);
	});

	it("ignores updates without text content", () => {
		const current = { tail: "x", length: 1, changedAt: 5 };
		assert.equal(observeToolOutput(current, undefined, 10), current);
		assert.equal(observeToolOutput(current, { content: "x" }, 10), current);
		assert.equal(observeToolOutput(current, { content: [{ type: "image", data: "" }] }, 10)?.changedAt, 5);
	});

	it("takes the full command and the bash timeout argument", () => {
		assert.deepEqual(toolTriageCommand({ command: "sleep 420; cat log", timeout: 600 }), { command: "sleep 420; cat log", timeoutSeconds: 600 });
		assert.deepEqual(toolTriageCommand({ command: "x".repeat(10) }, 4), { command: "xxxx…" });
		assert.deepEqual(toolTriageCommand({ path: "a.ts" }), { command: "{\"path\":\"a.ts\"}" });
		assert.deepEqual(toolTriageCommand(undefined), { command: "" });
	});
});

describe("tool triage request", () => {
	it("states timings in seconds and marks output that never arrived", () => {
		const request = buildToolTriageRequest({ tool: "bash", command: "sleep 420", commandTimeoutSeconds: 600, openMs: 240_400, now: 500_000 });
		assert.deepEqual(request.state, {
			tool: "bash", command: "sleep 420", open_for_seconds: 240, command_timeout_seconds: 600,
			output_characters_so_far: 0, output_last_changed_seconds_ago: null, output_tail: "",
		});
		const status = request.questions.status as { type: string; criteria: Record<string, string> };
		assert.equal(status.type, "choice");
		assert.deepEqual(Object.keys(status.criteria), [...TOOL_TRIAGE_LABELS]);
	});

	it("includes the output tail, its age, and earlier checks", () => {
		const request = buildToolTriageRequest({
			tool: "bash", command: "npm test", openMs: 480_000, now: 1_000_000,
			output: { tail: "ok 41\n", length: 9000, changedAt: 997_000 },
			previous: [{ label: "progressing", working: 0.95, checkedAt: 760_000, model: "a/b" }],
		});
		assert.equal(request.state.output_last_changed_seconds_ago, 3);
		assert.equal(request.state.output_characters_so_far, 9000);
		assert.equal(request.state.output_tail, "ok 41\n");
		assert.deepEqual(request.state.earlier_checks, [{ label: "progressing", seconds_ago: 240 }]);
	});
});

describe("tool triage decision", () => {
	it("defers only a confident working verdict", () => {
		const progressing = decideToolTriage({ config, result: answer({ progressing: 0.7, expected_wait: 0.2, blocked: 0.05, unclear: 0.05 }), previousDeferrals: 0, now: 7 });
		assert.equal(progressing.action, "defer");
		assert.deepEqual(progressing.verdict, { label: "progressing", working: 0.9, checkedAt: 7, model: config.model });
		const unsure = decideToolTriage({ config, result: answer({ progressing: 0.5, expected_wait: 0.2, blocked: 0.2, unclear: 0.1 }), previousDeferrals: 0, now: 7 });
		assert.equal(unsure.action, "notify");
		assert.equal(unsure.verdict?.label, "progressing");
		assert.equal(decideToolTriage({ config, result: answer({ progressing: 0, expected_wait: 0.05, blocked: 0.95, unclear: 0 }), previousDeferrals: 0, now: 7 }).action, "notify");
	});

	it("stops deferring after maxDeferrals", () => {
		const result = answer({ progressing: 1, expected_wait: 0, blocked: 0, unclear: 0 });
		assert.equal(decideToolTriage({ config, result, previousDeferrals: DEFAULT_TOOL_TRIAGE.maxDeferrals - 1, now: 1 }).action, "defer");
		const capped = decideToolTriage({ config, result, previousDeferrals: DEFAULT_TOOL_TRIAGE.maxDeferrals, now: 1 });
		assert.equal(capped.action, "notify");
		assert.equal(capped.verdict?.label, "progressing");
	});

	it("notifies when the chosen label is not a working one, however the probabilities fall", () => {
		const contradictory = decideToolTriage({ config, result: answer({ progressing: 0.8, expected_wait: 0.1, blocked: 0.05, unclear: 0.05 }, "blocked"), previousDeferrals: 0, now: 1 });
		assert.equal(contradictory.action, "notify");
		assert.equal(contradictory.verdict?.label, "blocked");
		assert.equal(decideToolTriage({ config, result: answer({ progressing: 0.5, expected_wait: 0.45, blocked: 0, unclear: 0.05 }, "unclear"), previousDeferrals: 0, now: 1 }).action, "notify");
	});

	it("rejects a distribution that is not one", () => {
		for (const probabilities of [
			{ progressing: 0.9, expected_wait: 0.9, blocked: 0, unclear: 0 },
			{ progressing: 0.5, expected_wait: 0.2, blocked: 0, unclear: 0 },
			{ progressing: 0.95, expected_wait: 0.05, blocked: -0.01, unclear: 0.01 },
		]) {
			assert.deepEqual(decideToolTriage({ config, result: answer(probabilities, "progressing"), previousDeferrals: 0, now: 1 }), { action: "notify", unavailable: "decision model returned no usable answer" });
		}
		const rounded = decideToolTriage({ config, result: answer({ progressing: 0.97, expected_wait: 0.02, blocked: 0.01, unclear: 0.01 }), previousDeferrals: 0, now: 1 });
		assert.equal(rounded.action, "defer");
		const bool = { stopReason: "stop", answers: { status: { type: "bool", choice: "progressing", probabilities: { progressing: 1 } } } };
		assert.equal(decideToolTriage({ config, result: bool, previousDeferrals: 0, now: 1 }).action, "notify");
	});

	it("notifies without a verdict when the model is unavailable, failed, or malformed", () => {
		assert.deepEqual(decideToolTriage({ config, result: undefined, previousDeferrals: 0, now: 1 }), { action: "notify", unavailable: "decision model unavailable" });
		assert.deepEqual(decideToolTriage({ config, result: { stopReason: "error", errorMessage: "429" }, previousDeferrals: 0, now: 1 }), { action: "notify", unavailable: "decision model error: 429" });
		assert.equal(decideToolTriage({ config, result: { stopReason: "stop", answers: {} }, previousDeferrals: 0, now: 1 }).action, "notify");
		assert.equal(decideToolTriage({ config, result: answer({ progressing: 2 }, "progressing"), previousDeferrals: 0, now: 1 }).action, "notify");
		assert.equal(decideToolTriage({ config, result: answer({ progressing: 1 }, "running"), previousDeferrals: 0, now: 1 }).action, "notify");
	});
});

describe("tool triage notice", () => {
	it("adds the verdict and recent output to a long-open bash notice", () => {
		const event = buildControlEvent({
			to: "needs_attention", runId: "run-1", agent: "worker", reason: "tool_open_threshold", currentTool: "bash",
			currentToolDurationMs: 240_000, currentToolArgs: "python -m http.server 8000",
			toolTriage: { verdict: { label: "blocked", working: 0.01, checkedAt: 1, model: "a/b" }, deferrals: 0, outputQuietMs: 230_000, outputTail: "Serving HTTP on 0.0.0.0 port 8000" },
		});
		const notice = formatControlNoticeMessage(event);
		assert.match(notice, /\nTriage: blocked \(working 1%\) \| output last changed 230s ago\n/);
		assert.match(notice, /\nRecent output:\nServing HTTP on 0\.0\.0\.0 port 8000\n/);
		assert.match(formatControlNoticeMessage({ ...event, toolTriage: undefined }), /\nRunning: python -m http\.server 8000\nHint:/);
	});

	it("adds the verdict to a long-open notice for a tool other than bash", () => {
		const notice = formatControlNoticeMessage(buildControlEvent({
			to: "needs_attention", runId: "run-1", agent: "worker", reason: "tool_open_threshold", currentTool: "ctx_execute",
			toolTriage: { verdict: { label: "unclear", working: 0.4, checkedAt: 1, model: "a/b" }, deferrals: 1, outputQuietMs: 5000, outputTail: "step 3 of 9" },
		}));
		assert.match(notice, /\nTriage: unclear \(working 40%\) \| output last changed 5s ago \| after 1 deferral\nRecent output:\nstep 3 of 9\n/);
	});

	it("names an unavailable verdict and the deferrals already spent", () => {
		assert.equal(formatToolTriageFacts({ unavailable: "decision model failed: timed out after 15000ms", deferrals: 0 }), "unavailable: decision model failed: timed out after 15000ms | no output yet");
		assert.equal(formatToolTriageFacts({ verdict: { label: "progressing", working: 0.97, checkedAt: 1, model: "a/b" }, deferrals: 3, outputQuietMs: 2000 }), "progressing (working 97%) | output last changed 2s ago | after 3 deferrals");
	});

	it("bounds the repeated output tail", () => {
		assert.equal(toolTriageNoticeTail(undefined), undefined);
		assert.equal(toolTriageNoticeTail({ tail: "  \n", length: 3 }), undefined);
		const tail = toolTriageNoticeTail({ tail: `${"x".repeat(700)}end\n`, length: 704 })!;
		assert.ok(tail.startsWith("…") && tail.endsWith("end") && tail.length === 601);
	});
});

describe("child session factory decision-model requests", () => {
	const factoryWith = (runtime: Record<string, unknown>) => createDefaultChildSessionFactory({
		loadPiCodingAgent: async () => ({ ModelRuntime: { create: async () => runtime } }) as unknown as PiCodingAgentModule,
	});
	const context = { state: { command: "npm test" }, questions: {} };

	it("resolves undefined on a Pi without decision models or without the named model", async () => {
		const signal = new AbortController().signal;
		assert.equal(await factoryWith({}).classify!({ provider: "openrouter", id: "typesafe/jev-1.16" }, context, { signal, timeoutMs: 1000 }), undefined);
		const unknown = factoryWith({ getModelOfType: () => undefined, classify: async () => { throw new Error("must not be called"); } });
		assert.equal(await unknown.classify!({ provider: "openrouter", id: "typesafe/jev-1.16" }, context, { signal, timeoutMs: 1000 }), undefined);
	});

	it("asks the runtime once, with the caller's signal and deadline and no retries", async () => {
		const calls: unknown[][] = [];
		const model = { provider: "openrouter", id: "typesafe/jev-1.16" };
		const factory = factoryWith({
			getModelOfType: (type: string, provider: string, id: string) => (type === "classifier" && provider === model.provider && id === model.id ? model : undefined),
			classify: async (...args: unknown[]) => { calls.push(args); return { stopReason: "stop", answers: {} }; },
		});
		const signal = new AbortController().signal;
		assert.deepEqual(await factory.classify!(model, context, { signal, timeoutMs: 1234 }), { stopReason: "stop", answers: {} });
		assert.deepEqual(calls, [[model, context, { signal, timeoutMs: 1234, maxRetries: 0 }]]);
	});
});
