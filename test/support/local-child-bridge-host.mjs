import { appendFileSync } from "node:fs";
import { Socket } from "node:net";
import { serveLocalChildSession } from "../../src/runs/shared/local-child-bridge.ts";

const [descriptorPath, logPath, mode] = process.argv.slice(2);
const log = (value) => appendFileSync(logPath, JSON.stringify(value) + "\n");
if (mode === "large-transcript") {
	const write = Socket.prototype.write;
	Socket.prototype.write = function (data, ...args) {
		if (Buffer.isBuffer(data)) {
			const frame = JSON.parse(data.toString("utf8"));
			log({ wire: frame.type, bytes: data.length, ...(frame.snapshot ? { delta: frame.snapshot.transcript } : {}) });
		}
		return write.call(this, data, ...args);
	};
}
try {
	await serveLocalChildSession(descriptorPath, async (invocation, context) => {
		if (mode === "captures") context.capture({ kind: "startup", value: 1 });
		process.stdout.write("creating\n");
		if (mode === "slow-create") await new Promise((resolve) => setTimeout(resolve, 150));
		if (mode === "fail-create") throw new Error("literal startup failure");
		const listeners = new Set();
		const messages = [];
		let queued = false;
		let abortPrompt;
		const emit = (event) => { for (const listener of listeners) listener(event); };
		log({ created: invocation.instanceId, pid: process.pid });
		return {
			sessionId: `session-${invocation.instanceId}`, modelId: "openai-codex/gpt-6.1-sol", messages,
			subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
			async prompt(text) {
				if (mode === "captures") context.capture({ kind: "prompt", value: text });
				if (text === "large") {
					messages.push({ role: "assistant", content: [{ type: "text", text: '🧪\\"\n'.repeat(200000) }] });
					emit({ type: "message_end", message: messages.at(-1) });
					return;
				}
				if (text === "replace") {
					messages.splice(0, messages.length, { role: "user", content: "replacement" });
					return;
				}
				if (text === "truncate") { messages.length = 0; return; }
				if (text === "mutate") { messages[0].content = "mutated"; return; }
				if (text === "fail") throw new Error("literal prompt failure");
				if (text === "wait") {
					await new Promise((resolve) => { abortPrompt = resolve; emit({ type: "waiting" }); });
					return;
				}
				messages.push({ role: "assistant", content: [{ type: "text", text: `HOST:${text}` }] });
				emit({ type: "message_end", message: messages.at(-1) });
			},
			async steer(text) { messages.push({ role: "user", content: `STEER:${text}` }); },
			async followUp(text) { messages.push({ role: "user", content: `FOLLOW:${text}` }); queued = true; },
			async abort() { if (mode === "fail-abort") throw new Error("literal abort failure"); queued = false; abortPrompt?.(); log("aborted"); },
			async settle() { log("settling"); },
			async dispose() { if (mode === "captures") context.capture({ kind: "shutdown", value: 3 }); if (mode === "fail-dispose") throw new Error("literal cleanup failure"); log("disposed"); },
			hasQueuedMessages() { return queued; },
		};
	});
	log("host-terminal");
} catch (error) {
	log({ error: error.message });
	process.exitCode = 1;
}
