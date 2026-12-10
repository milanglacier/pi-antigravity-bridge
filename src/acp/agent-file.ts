import * as fs from "node:fs";
import * as path from "node:path";

/** Name of the custom agent that `agy acp` runs for Pi. */
export const MANAGED_AGENT_NAME = "pi-bridge";

// No built-in tools, components, customizations, or MCP servers: the model
// gets Pi's tools, served through the extension's own MCP server. `agy` still
// adds `list_resources`, `read_resource`, and `manage_task` to any session
// with an MCP server, and no agent setting removes them. The body stays empty
// so that `agy` keeps its own system prompt; Pi's instructions travel in the
// prompts.
const MANAGED_AGENT_FILE = `---
name: ${MANAGED_AGENT_NAME}
description: Model-only agent for the Pi Antigravity bridge. Pi provides every tool.
mainAgent: true
subagent: false
tools: []
excludeDefaultComponents: true
inheritCustomizations: false
inheritMcp: false
---
`;

/** Write the managed agent definition under `<geminiDir>/config/agents` when it is missing or different. */
export function ensureManagedAgent(geminiDir: string): void {
	const file = path.join(geminiDir, "config", "agents", MANAGED_AGENT_NAME, "agent.md");
	try {
		if (fs.readFileSync(file, "utf8") === MANAGED_AGENT_FILE) return;
	} catch {
		// Missing or unreadable: write it below.
	}
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, MANAGED_AGENT_FILE, "utf8");
}
