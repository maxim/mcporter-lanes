import {
	buildLaneDirectory,
	ensureSecureRoot,
	formatLaneError,
	getOrCreateRuntimeIdentity,
	injectDaemonDirectory,
	LaneSetupError,
	type RuntimeIdentity,
} from "./core.ts";

export interface ToolMetadata {
	name: string;
	sourceInfo: {
		source: string;
	};
}

export interface McporterLanesDependencies {
	ensureSecureRoot(): Promise<string>;
	getOrCreateRuntimeIdentity(sessionManager: object): RuntimeIdentity;
	buildLaneDirectory(root: string, sessionId: unknown, identity: RuntimeIdentity): string;
	injectDaemonDirectory(command: unknown, laneDirectory: string): string;
	formatLaneError(error: unknown): string;
}

export interface BashLaneRequest {
	getAllTools(): readonly ToolMetadata[];
	getSessionId(): unknown;
	sessionManager: object;
	input: {
		command: unknown;
	};
}

export interface BashLaneBlock {
	block: true;
	reason: string;
}

export interface ToolCallEventLike {
	toolName: string;
	input: unknown;
}

export interface ToolCallContextLike {
	sessionManager: object & {
		getSessionId(): unknown;
	};
}

export type BashLaneHandler = (
	request: BashLaneRequest,
) => Promise<BashLaneBlock | undefined>;

const defaultDependencies: McporterLanesDependencies = {
	ensureSecureRoot,
	getOrCreateRuntimeIdentity,
	buildLaneDirectory,
	injectDaemonDirectory,
	formatLaneError,
};

export function requireActiveBuiltinBash(tools: readonly ToolMetadata[]): void {
	// A local /tmp lane is safe only when Pi's local built-in owns execution;
	// SDK, extension, and remote Bash implementations have unverified locality.
	const bashTools = tools.filter((tool) => tool.name === "bash");
	if (bashTools.length !== 1) {
		throw new LaneSetupError("built-in Bash provenance is missing or ambiguous");
	}
	if (bashTools[0].sourceInfo.source !== "builtin") {
		throw new LaneSetupError("the active Bash tool is not the local built-in");
	}
}

export function createBashLaneHandler(
	overrides: Partial<McporterLanesDependencies> = {},
): BashLaneHandler {
	const dependencies = { ...defaultDependencies, ...overrides };

	return async (request) => {
		// Gate every built-in Bash call: parsing for MCPorter commands would
		// create bypasses, so lane isolation deliberately outranks availability.
		try {
			requireActiveBuiltinBash(request.getAllTools());
			const root = await dependencies.ensureSecureRoot();
			const sessionId = request.getSessionId();
			const identity = dependencies.getOrCreateRuntimeIdentity(request.sessionManager);
			const laneDirectory = dependencies.buildLaneDirectory(root, sessionId, identity);
			const command = dependencies.injectDaemonDirectory(request.input.command, laneDirectory);

			// Assign only after every fail-closed check so blocked calls retain their input.
			request.input.command = command;
			return undefined;
		} catch (error) {
			return {
				block: true,
				reason: dependencies.formatLaneError(error),
			};
		}
	};
}

export function createToolCallLaneAdapter(
	getAllTools: () => readonly ToolMetadata[],
	handleBashLane: BashLaneHandler,
) {
	return async (
		event: ToolCallEventLike,
		ctx: ToolCallContextLike,
	): Promise<BashLaneBlock | undefined> => {
		if (event.toolName !== "bash") return undefined;

		return handleBashLane({
			getAllTools,
			getSessionId: () => ctx.sessionManager.getSessionId(),
			sessionManager: ctx.sessionManager,
			// Pi validates built-in tool input before dispatching tool_call.
			input: event.input as { command: unknown },
		});
	};
}
