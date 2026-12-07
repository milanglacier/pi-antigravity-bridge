import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Adds `/e2e-tree <entry id>`, which moves the session to that entry like `/tree` does. */
export default function treeCommand(pi: ExtensionAPI): void {
	pi.registerCommand("e2e-tree", {
		description: "Move the session leaf to an entry (end-to-end tests only)",
		handler: async (args, ctx) => {
			await ctx.navigateTree(args.trim(), { summarize: false });
		},
	});
}
