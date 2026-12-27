import { MAX_PARSER_LINE_BYTES } from "../src/runs/shared/external-cli-runner.ts";

type Family = "codex" | "cursor" | "deepseek" | "claude";
type LineKind = "start" | "thinking" | "text" | "tool" | "detail" | "note" | "stderr" | "error" | "done";
type Line = { kind: LineKind; text: string };

type Render = (event: Record<string, unknown>, lastUsage?: unknown) => Line | Line[] | undefined;

const PREFIX: Record<LineKind, string> = { start: "▸ ", thinking: "  · ", text: "", tool: "  → ", detail: "  ← ", note: "  ", stderr: "! ", error: "✖ ", done: "✓ " };
const STYLE: Record<LineKind, string> = { start: "\u001b[1;34m", thinking: "\u001b[2m", text: "\u001b[1m", tool: "\u001b[36m", detail: "\u001b[2m", note: "\u001b[2;36m", stderr: "\u001b[2;31m", error: "\u001b[31m", done: "\u001b[32m" };
const RESET = "\u001b[0m";

function truncate(text: string, max: number): string {
	return text.length <= max ? text : text.slice(0, max);
}

/** Keep both ends; a path or command is named by its head and its tail, not its middle. */
function elide(text: string, max: number): string {
	if (text.length <= max) return text;
	const head = Math.ceil((max - 1) / 2);
	return `${text.slice(0, head)}…${text.slice(text.length - Math.floor((max - 1) / 2))}`;
}

function wrap(text: string, max: number): string[] {
	const lines: string[] = [];
	let rest = text;
	while (rest.length > max) {
		const cut = rest.lastIndexOf(" ", max);
		const end = cut > 0 ? cut : max;
		lines.push(rest.slice(0, end));
		rest = rest.slice(end).trimStart();
	}
	lines.push(rest);
	return lines;
}

function startLine(family: Family, model?: unknown): Line {
	return { kind: "start", text: typeof model === "string" && model.trim() ? `${family} · ${model.trim()}` : family };
}

function tokensOf(usage: unknown): number | undefined {
	if (!usage || typeof usage !== "object" || Array.isArray(usage)) return undefined;
	const record = usage as Record<string, unknown>;
	const total = record.totalTokens ?? record.total_tokens;
	if (typeof total === "number") return total;
	const input = record.inputTokens ?? record.input_tokens;
	const output = record.outputTokens ?? record.output_tokens;
	const cacheRead = record.cacheReadInputTokens ?? record.cache_read_input_tokens;
	const cacheCreate = record.cacheCreationInputTokens ?? record.cache_creation_input_tokens;
	if (typeof input !== "number" && typeof output !== "number" && typeof cacheRead !== "number" && typeof cacheCreate !== "number") return undefined;
	const sum = (value: unknown) => (typeof value === "number" ? value : 0);
	return sum(input) + sum(output) + sum(cacheRead) + sum(cacheCreate);
}

function doneLine(usage: unknown): Line {
	const tokens = tokensOf(usage);
	return { kind: "done", text: tokens === undefined ? "done" : `done · ${tokens} tokens` };
}

function errorMessage(event: Record<string, unknown>): string {
	for (const value of [event.error, event.message, event.result]) {
		if (typeof value === "string" && value.trim()) return value.trim();
		if (value && typeof value === "object" && !Array.isArray(value)) {
			const message = (value as Record<string, unknown>).message;
			if (typeof message === "string" && message.trim()) return message.trim();
		}
	}
	const subtype = typeof event.subtype === "string" && event.subtype ? event.subtype : "error";
	return subtype;
}

function assistantText(event: Record<string, unknown>): string | undefined {
	const message = event.message;
	if (message && typeof message === "object" && !Array.isArray(message)) {
		const content = (message as Record<string, unknown>).content;
		if (Array.isArray(content)) {
			const parts = content
				.filter((entry): entry is { text: string } => !!entry && typeof entry === "object" && typeof (entry as { text?: unknown }).text === "string")
				.map(entry => entry.text);
			const text = parts.join("");
			return text || undefined;
		}
		if (typeof (message as Record<string, unknown>).text === "string") {
			const text = (message as Record<string, unknown>).text as string;
			return text || undefined;
		}
	}
	if (typeof event.text === "string") return event.text || undefined;
	return undefined;
}

function contentBlocks(event: Record<string, unknown>): Record<string, unknown>[] | undefined {
	const message = event.message;
	if (!message || typeof message !== "object" || Array.isArray(message)) return undefined;
	const content = (message as Record<string, unknown>).content;
	if (!Array.isArray(content)) return undefined;
	return content.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object" && !Array.isArray(entry));
}

/** Claude packs text, thinking and tool_use blocks into one assistant event. */
function claudeAssistant(event: Record<string, unknown>): Line[] | undefined {
	const blocks = contentBlocks(event);
	if (!blocks) return undefined;
	const lines: Line[] = [];
	for (const block of blocks) {
		if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
			lines.push({ kind: "text", text: block.text });
		} else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
			lines.push({ kind: "thinking", text: truncate(block.thinking.trim(), 160) });
		} else if (block.type === "tool_use" || block.type === "server_tool_use") {
			const name = typeof block.name === "string" && block.name.trim() ? block.name.trim() : "tool";
			const summary = cheapArgsSummary(block.input);
			lines.push({ kind: "tool", text: summary ? `${name.padEnd(6)} ${summary}` : name });
		}
	}
	return lines.length ? lines : undefined;
}

function claudeToolResultText(block: Record<string, unknown>): string | undefined {
	const content = block.content;
	if (typeof content === "string") return previewLine(content);
	if (!Array.isArray(content)) return undefined;
	const text = content
		.filter((part): part is { text: string } => !!part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string")
		.map(part => part.text)
		.join("\n");
	return previewLine(text);
}

/** Claude delivers tool results back as `user` events carrying tool_result blocks. */
function claudeToolResults(event: Record<string, unknown>): Line[] | undefined {
	const blocks = contentBlocks(event);
	if (!blocks) return undefined;
	const lines: Line[] = [];
	for (const block of blocks) {
		if (block.type !== "tool_result") continue;
		const preview = claudeToolResultText(block);
		if (block.is_error === true) {
			lines.push({ kind: "error", text: elide(preview ?? "tool failed", 160) });
		} else if (preview) {
			lines.push({ kind: "detail", text: elide(preview, 160) });
		}
	}
	return lines.length ? lines : undefined;
}

function cheapArgsSummary(args: unknown): string | undefined {
	if (args == null) return undefined;
	if (typeof args === "string") return truncate(args, 160);
	if (typeof args !== "object") return truncate(String(args), 160);
	const record = args as Record<string, unknown>;
	for (const key of ["command", "query", "pattern", "path", "file_path", "filePath", "name", "message", "reason", "description"]) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) return truncate(value.trim(), 160);
	}
	try {
		return truncate(JSON.stringify(args), 160);
	} catch {
		return undefined;
	}
}

function firstLine(text: string): string | undefined {
	return text.split("\n").map(line => line.trim()).find(Boolean);
}

/** Skip a result line that is only `<tag>...</tag>`, which duplicates the tool call's own argument. */
/** Cursor and Codex log lines start with an ISO timestamp that consumes the visible width. */
function stderrText(line: string): string {
	return line.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+/u, "");
}

function previewLine(text: string): string | undefined {
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		if (/^<([a-z][\w-]*)>[^<]*<\/\1>$/iu.test(line)) continue;
		if (/^<\/?[a-z][\w-]*>$/iu.test(line)) continue;
		return line;
	}
	return undefined;
}

function toolCallLine(event: Record<string, unknown>): Line | undefined {
	if (event.subtype === "completed") {
		const preview = toolResultPreview(event);
		return preview ? { kind: "detail", text: elide(preview, 160) } : undefined;
	}
	const toolCall = event.tool_call;
	if (!toolCall || typeof toolCall !== "object" || Array.isArray(toolCall)) {
		const name = typeof event.name === "string" ? event.name : "tool";
		return { kind: "tool", text: name };
	}
	const keys = Object.keys(toolCall as Record<string, unknown>);
	const key = keys[0];
	if (!key) return { kind: "tool", text: "tool" };
	const name = key.replace(/ToolCall$/, "");
	const body = (toolCall as Record<string, unknown>)[key];
	let summary: string | undefined;
	if (body && typeof body === "object" && !Array.isArray(body)) {
		summary = cheapArgsSummary((body as Record<string, unknown>).args ?? (body as Record<string, unknown>).arguments);
	}
	return { kind: "tool", text: summary ? `${name.padEnd(6)} ${summary}` : name };
}

function toolResultPreview(event: Record<string, unknown>): string | undefined {
	const toolCall = event.tool_call;
	if (!toolCall || typeof toolCall !== "object" || Array.isArray(toolCall)) return undefined;
	const entries = Object.values(toolCall as Record<string, unknown>);
	const body = entries[0];
	if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
	const result = (body as Record<string, unknown>).result;
	if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
	const payload = (result as Record<string, unknown>).success ?? result;
	const text = typeof payload === "string" ? payload : (payload as Record<string, unknown>).content;
	return typeof text === "string" ? previewLine(text) : undefined;
}

function deepseekToolCall(event: Record<string, unknown>): Line {
	const name = typeof event.tool === "string" && event.tool.trim() ? event.tool.trim() : "tool";
	const summary = cheapArgsSummary(event.input);
	return { kind: "tool", text: summary ? `${name.padEnd(6)} ${summary}` : name };
}

function deepseekToolResult(event: Record<string, unknown>): Line | undefined {
	const failed = typeof event.status === "string" && event.status !== "completed";
	const output = typeof event.result === "string" ? previewLine(event.result) : undefined;
	if (failed) return { kind: "error", text: output ?? String(event.status) };
	return output ? { kind: "detail", text: elide(output, 160) } : undefined;
}

function codexItemText(item: Record<string, unknown>): string | undefined {
	if (typeof item.text === "string" && item.text) return item.text;
	const content = item.content;
	if (Array.isArray(content)) {
		const parts = content
			.filter((entry): entry is { text: string } => !!entry && typeof entry === "object" && typeof (entry as { text?: unknown }).text === "string")
			.map(entry => entry.text);
		const text = parts.join("");
		return text || undefined;
	}
	return undefined;
}

function codexItemCompleted(event: Record<string, unknown>): Line | Line[] | undefined {
	const item = event.item;
	const unknown: Line = { kind: "thinking", text: "item.completed" };
	if (!item || typeof item !== "object" || Array.isArray(item)) return unknown;
	const record = item as Record<string, unknown>;
	const itemType = typeof record.type === "string" ? record.type : "";
	if (itemType === "agent_message") {
		const text = codexItemText(record);
		return text ? { kind: "text", text } : undefined;
	}
	if (itemType === "reasoning") {
		const text = codexItemText(record);
		return text ? { kind: "thinking", text: truncate(text, 160) } : undefined;
	}
	if (itemType === "command_execution" || itemType === "command") {
		const command = typeof record.command === "string" && record.command.trim()
			? truncate(record.command.trim(), 160)
			: typeof record.aggregated_output === "string" && record.aggregated_output.trim()
				? truncate(record.aggregated_output.trim(), 160)
				: undefined;
		const output = typeof record.aggregated_output === "string" ? previewLine(record.aggregated_output) : undefined;
		const line: Line = { kind: "tool", text: command ?? "command" };
		return output ? [line, { kind: "detail", text: elide(output, 160) }] : line;
	}
	if (itemType === "mcp_tool_call" || itemType === "tool_call" || itemType === "function_call") {
		const name = typeof record.name === "string" && record.name.trim()
			? record.name.trim()
			: typeof record.tool === "string" && record.tool.trim()
				? record.tool.trim()
				: "tool";
		const summary = cheapArgsSummary(record.arguments ?? record.args ?? record.input);
		return { kind: "tool", text: summary ? `${name.padEnd(6)} ${summary}` : name };
	}
	return itemType ? { kind: "thinking", text: itemType } : unknown;
}

/** Successful final/result events repeat the streamed answer and must not be echoed again. */
const FAMILY_RENDERS: Record<Family, Record<string, Render>> = {
	deepseek: {
		session: () => startLine("deepseek"),
		text: event => (typeof event.text === "string" && event.text ? { kind: "text", text: event.text } : undefined),
		tool_call: deepseekToolCall,
		tool_result: deepseekToolResult,
		status: (event, lastUsage) => {
			if (event.phase !== "turn_end") return undefined;
			const reason = event.reason;
			const kind = reason && typeof reason === "object" && !Array.isArray(reason) ? (reason as Record<string, unknown>).kind : undefined;
			return typeof kind === "string" && kind && kind !== "completed" ? { kind: "error", text: `turn ${kind}` } : doneLine(event.usage ?? lastUsage);
		},
		error: event => ({ kind: "error", text: errorMessage(event) }),
		final: () => undefined,
	},
	cursor: {
		system: event => (event.subtype === "init" ? startLine("cursor", event.model) : undefined),
		user: () => undefined,
		assistant: event => { const text = assistantText(event); return text ? { kind: "text", text } : undefined; },
		tool_call: toolCallLine,
		error: event => ({ kind: "error", text: errorMessage(event) }),
		result: (event, lastUsage) => (event.subtype === "success" && event.is_error === false ? doneLine(event.usage ?? lastUsage) : { kind: "error", text: errorMessage(event) }),
	},
	// Claude stream-json mirrors the Cursor envelope, but one assistant event carries
	// text, thinking and tool_use blocks, and tool results return as user events.
	claude: {
		system: event => (event.subtype === "init" ? startLine("claude", event.model) : undefined),
		assistant: claudeAssistant,
		user: claudeToolResults,
		error: event => ({ kind: "error", text: errorMessage(event) }),
		result: (event, lastUsage) => (event.subtype === "success" && event.is_error === false ? doneLine(event.usage ?? lastUsage) : { kind: "error", text: errorMessage(event) }),
		rate_limit_event: () => undefined,
	},
	codex: {
		"thread.started": () => startLine("codex"),
		"turn.started": () => undefined,
		"item.started": () => undefined,
		"turn.completed": (event, lastUsage) => doneLine(event.usage ?? lastUsage),
		"item.completed": codexItemCompleted,
		error: event => ({ kind: "error", text: errorMessage(event) }),
		"turn.failed": event => ({ kind: "error", text: errorMessage(event) }),
	},
};

function renderEvent(family: Family, event: Record<string, unknown>, lastUsage?: unknown): Line | Line[] | undefined {
	const type = typeof event.type === "string" ? event.type : "";
	if (!type) return undefined;
	const render = FAMILY_RENDERS[family][type];
	if (render) return render(event, lastUsage);
	return { kind: "thinking", text: type };
}

/** Keep at most maxBytes of complete UTF-8 characters; never emit a split multi-byte sequence. */
export function truncateUtf8ToBytes(text: string, maxBytes: number): string {
	const raw = Buffer.from(text, "utf8");
	if (raw.length <= maxBytes) return text;
	let end = maxBytes;
	while (end > 0 && (raw[end]! & 0xc0) === 0x80) end--;
	return raw.subarray(0, end).toString("utf8");
}

export function createPaneTranscript(family: Family): { begin(message: string): void; note(message: string): void; push(chunk: string): void; pushStderr(chunk: string): void; flush(): void } {
	let buffer = "";
	let stderrBuffer = "";
	let skippingToNewline = false;
	let thinking = "";
	let lastTool = "";
	let lastUsage: unknown;
	let announced = false;
	let lastStderr = "";
	let lastStderrCount = 0;
	const columns = process.stdout.columns ?? 0;
	const width = columns > 20 ? columns : 100;
	const paint = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && process.env.TERM !== "dumb";
	const writeLine = (line: string) => {
		process.stdout.write(line.endsWith("\n") ? line : `${line}\n`);
	};
	const emit = (line: Line) => {
		const prefix = PREFIX[line.kind];
		const paintLine = (text: string) => writeLine(paint ? `${STYLE[line.kind]}${text}${RESET}` : text);
		if (line.kind === "text") {
			paintLine(line.text);
			return;
		}
		const available = Math.max(16, width - prefix.length);
		if (line.kind === "thinking" || line.kind === "error") {
			const parts = wrap(line.text, available);
			parts.forEach((part, index) => paintLine(`${index === 0 ? prefix : " ".repeat(prefix.length)}${part}`));
			return;
		}
		// A tool result keeps its tail: the last path segment or error code is the part that names it.
		const body = line.text.length > available
			? line.kind === "detail"
				? `${line.text.slice(0, Math.ceil((available - 1) / 2))}…${line.text.slice(-Math.floor((available - 1) / 2))}`
				: `${line.text.slice(0, available - 1)}…`
			: line.text;
		paintLine(`${prefix}${body}`);
	};
	const flushStderr = () => {
		if (!lastStderr) return;
		const text = lastStderrCount > 1 ? `${lastStderr} (x${lastStderrCount})` : lastStderr;
		lastStderr = "";
		lastStderrCount = 0;
		emit({ kind: "stderr", text });
	};
	const flushThinking = () => {
		const text = thinking.replace(/\s+/gu, " ").trim();
		thinking = "";
		if (text) emit({ kind: "thinking", text: text.length > 600 ? `${text.slice(0, 600)}…` : text });
	};
	const handleEvent = (event: Record<string, unknown>) => {
		const type = typeof event.type === "string" ? event.type : "";
		if (!type) return;
		if (type === "thinking") {
			if (typeof event.text === "string") thinking += event.text;
			return;
		}
		flushStderr();
		flushThinking();
		const rendered = renderEvent(family, event, lastUsage);
		if (tokensOf(event.usage) !== undefined) lastUsage = event.usage;
		const lines = rendered === undefined ? [] : Array.isArray(rendered) ? rendered : [rendered];
		for (const line of lines) {
			if (!line.text) continue;
			if (type === "tool_call") {
				if (line.text === lastTool) continue;
				lastTool = line.text;
			} else lastTool = "";
			emit(line);
		}
	};
	const handleLine = (line: string) => {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
			flushStderr();
			flushThinking();
			writeLine(line);
			return;
		}
		let event: unknown;
		try {
			event = JSON.parse(line);
		} catch {
			flushStderr();
			flushThinking();
			writeLine(line);
			return;
		}
		if (!event || typeof event !== "object" || Array.isArray(event)) {
			flushStderr();
			flushThinking();
			writeLine(line);
			return;
		}
		handleEvent(event as Record<string, unknown>);
	};
	const emitCappedLine = () => {
		if (buffer) handleLine(buffer);
		buffer = "";
	};
	return {
		begin(message: string) {
			if (announced) return;
			announced = true;
			emit({ kind: "note", text: message });
		},
		note(message: string) {
			emit({ kind: "note", text: message });
		},
		pushStderr(chunk: string) {
			stderrBuffer += chunk;
			for (let index = stderrBuffer.indexOf("\n"); index >= 0; index = stderrBuffer.indexOf("\n")) {
				const line = stderrText(stderrBuffer.slice(0, index).trim());
				stderrBuffer = stderrBuffer.slice(index + 1);
				flushThinking();
				if (!line) continue;
				if (line === lastStderr) { lastStderrCount += 1; continue; }
				flushStderr();
				lastStderr = line;
				lastStderrCount = 1;
			}
			if (Buffer.byteLength(stderrBuffer, "utf8") > MAX_PARSER_LINE_BYTES) stderrBuffer = truncateUtf8ToBytes(stderrBuffer, MAX_PARSER_LINE_BYTES);
		},
		push(chunk: string) {
			let offset = 0;
			while (offset < chunk.length) {
				if (skippingToNewline) {
					const index = chunk.indexOf("\n", offset);
					if (index < 0) return;
					emitCappedLine();
					skippingToNewline = false;
					offset = index + 1;
					continue;
				}
				const index = chunk.indexOf("\n", offset);
				if (index < 0) {
					buffer += chunk.slice(offset);
					if (Buffer.byteLength(buffer, "utf8") > MAX_PARSER_LINE_BYTES) {
						buffer = truncateUtf8ToBytes(buffer, MAX_PARSER_LINE_BYTES);
						skippingToNewline = true;
					}
					return;
				}
				buffer += chunk.slice(offset, index);
				if (Buffer.byteLength(buffer, "utf8") > MAX_PARSER_LINE_BYTES) {
					buffer = truncateUtf8ToBytes(buffer, MAX_PARSER_LINE_BYTES);
					emitCappedLine();
				} else {
					handleLine(buffer);
					buffer = "";
				}
				offset = index + 1;
			}
		},
		flush() {
			if (stderrBuffer.trim()) {
				const line = stderrText(stderrBuffer.trim());
				if (line === lastStderr) lastStderrCount += 1;
				else { flushStderr(); lastStderr = line; lastStderrCount = 1; }
			}
			stderrBuffer = "";
			flushStderr();
			if (skippingToNewline) {
				emitCappedLine();
				skippingToNewline = false;
				flushThinking();
				return;
			}
			const pending = buffer;
			buffer = "";
			if (pending) {
				const trimmed = pending.trim();
				if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
					handleLine(trimmed);
					flushThinking();
					return;
				}
				flushThinking();
				process.stdout.write(pending);
				return;
			}
			flushThinking();
		},
	};
}
