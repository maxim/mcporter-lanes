import assert from "node:assert/strict";
import test from "node:test";
import { LaneSetupError, type RuntimeIdentity } from "./core.ts";
import {
	createBashLaneHandler,
	createToolCallLaneAdapter,
	requireActiveBuiltinBash,
	type BashLaneRequest,
	type McporterLanesDependencies,
	type ToolMetadata,
} from "./handler.ts";

const BUILTIN_BASH: ToolMetadata = {
	name: "bash",
	sourceInfo: { source: "builtin" },
};
const MANAGER = {};
const IDENTITY: RuntimeIdentity = {
	processNonce: "AAAAAAAAAAA",
	runtimeId: "000",
};

function request(
	input: { command: unknown } = { command: "echo ok" },
	tools: readonly ToolMetadata[] = [BUILTIN_BASH],
	sessionManager: object = MANAGER,
	sessionId: unknown = "session-id",
): BashLaneRequest {
	return {
		getAllTools: () => tools,
		getSessionId: () => sessionId,
		sessionManager,
		input,
	};
}

function dependencies(calls: string[] = []): McporterLanesDependencies {
	return {
		async ensureSecureRoot() {
			calls.push("root");
			return "/tmp/mcporter-lanes-dx";
		},
		getOrCreateRuntimeIdentity(sessionManager) {
			calls.push("identity");
			assert.equal(sessionManager, MANAGER);
			return IDENTITY;
		},
		buildLaneDirectory(root, sessionId, identity) {
			calls.push("lane");
			assert.equal(root, "/tmp/mcporter-lanes-dx");
			assert.equal(sessionId, "session-id");
			assert.equal(identity, IDENTITY);
			return "/tmp/mcporter-lanes-dx/lane";
		},
		injectDaemonDirectory(command, laneDirectory) {
			calls.push("inject");
			assert.equal(command, "echo ok");
			assert.equal(laneDirectory, "/tmp/mcporter-lanes-dx/lane");
			return "export MCPORTER_DAEMON_DIR=/tmp/lane\necho ok";
		},
		formatLaneError(error) {
			calls.push("format");
			return error instanceof Error ? `blocked: ${error.message}` : "blocked";
		},
	};
}

test("one built-in Bash tool is required", () => {
	assert.doesNotThrow(() => requireActiveBuiltinBash([BUILTIN_BASH]));
	assert.throws(
		() => requireActiveBuiltinBash([]),
		/built-in Bash provenance is missing or ambiguous/,
	);
	assert.throws(
		() => requireActiveBuiltinBash([BUILTIN_BASH, BUILTIN_BASH]),
		/built-in Bash provenance is missing or ambiguous/,
	);
	assert.throws(
		() => requireActiveBuiltinBash([{
			name: "bash",
			sourceInfo: { source: "extension" },
		}]),
		/the active Bash tool is not the local built-in/,
	);
});

test("the handler injects a lane only after every check succeeds", async () => {
	const calls: string[] = [];
	const input = { command: "echo ok" };
	const handleBashLane = createBashLaneHandler(dependencies(calls));

	assert.equal(await handleBashLane(request(input)), undefined);
	assert.equal(
		input.command,
		"export MCPORTER_DAEMON_DIR=/tmp/lane\necho ok",
	);
	assert.deepEqual(calls, ["root", "identity", "lane", "inject"]);
});

test("the default identity, hashing, and injection compose correctly", async () => {
	const handleBashLane = createBashLaneHandler({
		ensureSecureRoot: async () => "/tmp/mcporter-lanes-dx",
	});
	const firstManager = {};
	const secondManager = {};

	const laneFor = async (sessionManager: object): Promise<string> => {
		const input = { command: "echo ok" };
		assert.equal(
			await handleBashLane(request(input, [BUILTIN_BASH], sessionManager)),
			undefined,
		);
		const match = /^export MCPORTER_DAEMON_DIR='(\/tmp\/mcporter-lanes-dx\/[A-Za-z0-9_-]{16})'\necho ok$/.exec(
			input.command,
		);
		assert.ok(match);
		return match[1];
	};

	const firstLane = await laneFor(firstManager);
	assert.equal(await laneFor(firstManager), firstLane);
	assert.notEqual(await laneFor(secondManager), firstLane);
});

test("the tool-call adapter routes only Bash and preserves Pi context", async () => {
	let received: BashLaneRequest | undefined;
	const tools = [BUILTIN_BASH];
	const handleBashLane = async (next: BashLaneRequest) => {
		received = next;
		return undefined;
	};
	const handleToolCall = createToolCallLaneAdapter(() => tools, handleBashLane);
	const sessionManager = {
		getSessionId: () => "adapter-session",
	};

	assert.equal(await handleToolCall(
		{ toolName: "read", input: { command: "ignored" } },
		{ sessionManager },
	), undefined);
	assert.equal(received, undefined);

	const input = { command: "echo routed" };
	assert.equal(await handleToolCall(
		{ toolName: "bash", input },
		{ sessionManager },
	), undefined);
	assert.ok(received);
	assert.equal(received.input, input);
	assert.equal(received.sessionManager, sessionManager);
	assert.equal(received.getSessionId(), "adapter-session");
	assert.equal(received.getAllTools(), tools);
});

test("provenance failures block before setup and preserve the command", async () => {
	for (const tools of [
		[],
		[BUILTIN_BASH, BUILTIN_BASH],
		[{ name: "bash", sourceInfo: { source: "sdk" } }],
	]) {
		const input = { command: "echo unchanged" };
		const handleBashLane = createBashLaneHandler({
			async ensureSecureRoot() {
				assert.fail("setup must not run without verified provenance");
			},
		});
		const result = await handleBashLane(request(input, tools));

		assert.equal(result?.block, true);
		assert.match(result?.reason ?? "", /^MCPorter lane unavailable:/);
		assert.equal(input.command, "echo unchanged");
	}
});

test("every setup failure blocks without partially mutating input", async () => {
	const stages: Array<keyof McporterLanesDependencies> = [
		"ensureSecureRoot",
		"getOrCreateRuntimeIdentity",
		"buildLaneDirectory",
		"injectDaemonDirectory",
	];

	for (const stage of stages) {
		const input = { command: "echo unchanged" };
		const overrides = dependencies();
		overrides[stage] = (() => {
			throw new LaneSetupError(`${stage} failed`);
		}) as never;
		const handleBashLane = createBashLaneHandler(overrides);
		const result = await handleBashLane(request(input));

		assert.deepEqual(result, {
			block: true,
			reason: `blocked: ${stage} failed`,
		});
		assert.equal(input.command, "echo unchanged");
	}
});

test("request metadata failures also fail closed", async () => {
	const input = { command: "echo unchanged" };
	const handleBashLane = createBashLaneHandler(dependencies());
	const brokenRequest = request(input);
	brokenRequest.getAllTools = () => {
		throw new Error("metadata unavailable");
	};

	assert.deepEqual(await handleBashLane(brokenRequest), {
		block: true,
		reason: "blocked: metadata unavailable",
	});
	assert.equal(input.command, "echo unchanged");
});
