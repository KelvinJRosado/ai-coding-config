import {
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	keyHint,
	type ExtensionAPI,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

const BUILTIN_FACTORIES: Record<string, (cwd: string) => ToolDefinition<any, any, any>> = {
	read: createReadToolDefinition as any,
	bash: createBashToolDefinition as any,
	edit: createEditToolDefinition as any,
	write: createWriteToolDefinition as any,
};

function collapsedResultLabel(theme: any, isError: boolean): Text {
	const label = isError ? "Tool result hidden (error)" : "Tool result hidden";
	return new Text(theme.italic(theme.fg("muted", `${label}; ${keyHint("app.tools.expand", "to expand")}`)), 0, 0);
}

function withCollapsedFinalResult(tool: ToolDefinition<any, any, any>): ToolDefinition<any, any, any> {
	const originalRenderResult = tool.renderResult;

	return {
		...tool,
		renderResult(result, options, theme, context) {
			// Keep live/streaming output visible. Once the tool finishes, collapse
			// the result until the normal tool expansion toggle is enabled.
			if (!options.isPartial && !options.expanded) {
				// Still call the original renderer once so built-in renderers can clean
				// up row-local timers/state (notably bash elapsed-time intervals).
				try {
					originalRenderResult?.(result, options, theme, context);
				} catch {
					// Ignore renderer errors; the collapsed label is the fallback UI.
				}
				return collapsedResultLabel(theme, result.isError ?? context.isError ?? false);
			}

			if (originalRenderResult) {
				return originalRenderResult(result, options, theme, context);
			}

			const text = result.content
				.filter((block: any) => block.type === "text" && typeof block.text === "string")
				.map((block: any) => block.text)
				.join("\n");
			return new Text(theme.fg("toolOutput", text), 0, 0);
		},
	};
}

export default function collapseToolResults(pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		const activeTools = new Set(pi.getActiveTools());

		for (const [name, createDefinition] of Object.entries(BUILTIN_FACTORIES)) {
			// Register only tools already active for this session so this extension
			// does not accidentally enable extra tools.
			if (!activeTools.has(name)) continue;
			pi.registerTool(withCollapsedFinalResult(createDefinition(ctx.cwd)));
		}
	});
}
