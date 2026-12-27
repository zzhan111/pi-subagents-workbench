import { appendFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import register from "../../index.ts";

export default function (pi: ExtensionAPI) {
	const log = (value: unknown) => {
		if (process.env.PI_WORKBENCH_FINISH_LOG) appendFileSync(process.env.PI_WORKBENCH_FINISH_LOG, JSON.stringify(value) + "\n");
	};
	const observe = <T extends ExtensionContext>(ctx: T) => ({
		...ctx,
		ui: new Proxy(ctx.ui, {
			get(target, key) {
				if (key === "setStatus") return (name: string, text: string | undefined) => {
					log({ type: "status", name, text: text ?? null });
					target.setStatus(name, text);
				};
				if (key === "onTerminalInput") return (handler: Parameters<typeof target.onTerminalInput>[0]) => {
					const remove = target.onTerminalInput(handler);
					log({ type: "input-open" });
					return () => { remove(); log({ type: "input-close" }); };
				};
				return Reflect.get(target, key);
			},
		}),
	});
	let failNextAttach = false;
	register(new Proxy(pi, {
		get(target, key) {
			if (key === "getActiveTools") return () => {
				if (failNextAttach) { failNextAttach = false; throw new Error("injected attach failure"); }
				return target.getActiveTools();
			};
			if (key === "registerTool") return (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => {
				target.registerTool(tool);
				if (tool.name !== "workbench_finish") return;
				target.registerCommand("workbench-finish-tool-test", {
					description: "Exercise tool cancellation without a model turn.",
					async handler(_args, ctx) {
						const observed = observe(ctx);
						const controller = new AbortController();
						const remove = observed.ui.onTerminalInput(data => {
							if (data === "\x03") { controller.abort(); return { consume: true }; }
						});
						try { await tool.execute("finish-test", { taskComplete: true }, controller.signal, undefined, observed); }
						finally { remove(); }
					},
				});
			};
			if (key !== "registerCommand") return Reflect.get(target, key);
			return (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
				target.registerCommand(name, name === "workbench-finish" ? { ...command, handler: (args, ctx) => command.handler(args, observe(ctx)) } : command);
				if (name !== "workbench") return;
				target.registerCommand("workbench-test", {
					description: "Inject activation failures without a model turn.",
					async handler(mode, ctx) {
						if (mode === "reload") return ctx.reload();
						let error: string | undefined;
						const herdrEnv = process.env.HERDR_ENV;
						// failure: plan validation rejects before any state changes; attach-failure: rollback after the env switch.
						if (mode === "failure") process.env.HERDR_ENV = "0";
						failNextAttach = mode === "attach-failure";
						try {
							await command.handler("", {
								...ctx,
								reload: async () => { throw new Error("hot start must not reload"); },
							});
						} catch (failure) { error = String(failure); }
						finally {
							process.env.HERDR_ENV = herdrEnv;
							failNextAttach = false;
						}
						appendFileSync(process.env.PI_WORKBENCH_RELOAD_LOG!, JSON.stringify({
							type: "activation-test", mode, error,
							backend: process.env.PI_SUBAGENT_LOCAL_BACKEND_MODULE ?? null,
						}) + "\n");
					},
				});
			};
		},
	}));
}
