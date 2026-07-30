import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createBashLaneHandler,
	createToolCallLaneAdapter,
	type McporterLanesDependencies,
} from "./handler.ts";

export {
	requireActiveBuiltinBash,
	type BashLaneBlock,
	type BashLaneRequest,
	type McporterLanesDependencies,
	type ToolMetadata,
} from "./handler.ts";

export function createMcporterLanesExtension(
	overrides: Partial<McporterLanesDependencies> = {},
) {
	const handleBashLane = createBashLaneHandler(overrides);

	return function mcporterLanes(pi: ExtensionAPI): void {
		pi.on("tool_call", createToolCallLaneAdapter(
			() => pi.getAllTools(),
			handleBashLane,
		));
	};
}

export default createMcporterLanesExtension();
