import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeHerdrPiFrame, HerdrPiFrameDecoder, HERDR_PI_MAX_FRAME_BYTES, type HerdrPiFrame } from "./herdr-pi-protocol.ts";
import { projectChildSessionEventForJson, type ChildSession, type ChildSessionEvent } from "./child-session.ts";
import type { LocalChildInvocation } from "./local-child-backend.ts";

const operations = ["prompt", "steer", "followUp", "abort", "dispose", "settle"] as const;
const MAX_LOGICAL_BYTES = 16 * 1024 * 1024;
const MAX_BACKLOG_BYTES = 32 * 1024 * 1024;
export interface LocalChildHostContext {
	data: unknown;
	capture(record: unknown): void;
	flushCaptures(): Promise<void>;
	requestShutdown(): Promise<void>;
}
const transport = "delta-fragments-v1";
type Operation = typeof operations[number];
type Snapshot = Pick<ChildSession, "messages" | "sessionId" | "sessionFile" | "modelId"> & { queued: boolean };
interface Descriptor { version: 1; socketPath: string; token: string; invocation: LocalChildInvocation }
interface Pending { resolve(value: HerdrPiFrame): void; reject(error: Error): void }

function errorOf(error: unknown): Error { return error instanceof Error ? error : new Error(String(error)); }
type WireSnapshot = Omit<Snapshot, "messages"> & { transcript: { start: number; messages: Snapshot["messages"]; length: number } };

function transcriptSnapshots() {
	let sent: string[] = [];
	return (session: ChildSession): WireSnapshot => {
		// ponytail: serialize history to detect in-place edits; use SDK transcript revisions if this becomes costly.
		const current = session.messages.map((message) => JSON.stringify(message));
		let start = 0;
		while (start < current.length && current[start] === sent[start]) start++;
		const messages = current.slice(start).map((message) => JSON.parse(message));
		sent = current;
		return { transcript: { start, messages, length: current.length }, sessionId: session.sessionId, sessionFile: session.sessionFile, modelId: session.modelId, queued: session.hasQueuedMessages?.() === true };
	};
}
function parseSnapshot(value: unknown, previous: readonly unknown[] = []): Snapshot {
	const state = value as WireSnapshot | undefined;
	const delta = state?.transcript;
	if (!state || !delta || !Number.isSafeInteger(delta.start) || delta.start < 0 || delta.start > previous.length ||
		!Array.isArray(delta.messages) || !Number.isSafeInteger(delta.length) || delta.length !== delta.start + delta.messages.length ||
		typeof state.sessionId !== "string" || !state.sessionId ||
		(state.sessionFile !== undefined && typeof state.sessionFile !== "string") ||
		(state.modelId !== undefined && typeof state.modelId !== "string") || typeof state.queued !== "boolean") throw new Error("Invalid local child snapshot.");
	return { messages: [...previous.slice(0, delta.start), ...delta.messages] as Snapshot["messages"], sessionId: state.sessionId, sessionFile: state.sessionFile, modelId: state.modelId, queued: state.queued };
}

/** One private connection per instance. This transports sessions, never launch closures. */
class Channel {
	readonly pending = new Map<string, Pending>();
	readonly closed: Promise<void>;
	private sequence = 0;
	private failure?: Error;
	private writes: Promise<void> = Promise.resolve();
	private queuedBytes = 0;
	readonly socket: Socket;
	readonly instanceId: string;
	constructor(socket: Socket, instanceId: string, receive: (frame: HerdrPiFrame) => void, lost: (error: Error) => void) {
		this.socket = socket;
		this.instanceId = instanceId;
		const decoder = new HerdrPiFrameDecoder();
		let fragments: string[] = [];
		let fragmentOffset = 0;
		let fragmentBytes = 0;
		this.closed = new Promise((resolve) => socket.once("close", () => resolve()));
		const fail = (error: unknown) => {
			if (this.failure) return;
			this.failure = errorOf(error);
			for (const request of this.pending.values()) request.reject(this.failure);
			this.pending.clear();
			lost(this.failure);
			socket.destroy();
		};
		socket.on("error", fail);
		socket.on("close", () => fail(new Error("Local child transport closed.")));
		socket.on("end", () => { try { decoder.end(); } catch (error) { fail(error); } });
		socket.on("data", (chunk: Buffer) => {
			try {
				for (let frame of decoder.push(chunk)) {
					if (frame.runId !== instanceId) throw new Error("Local child instance identity changed.");
					if (frame.type === "fragment") {
						if (frame.offset !== fragmentOffset || typeof frame.data !== "string" || !frame.data.length || typeof frame.final !== "boolean") throw new Error("Invalid local child fragment.");
						fragments.push(frame.data);
						fragmentOffset += frame.data.length;
						fragmentBytes += Buffer.byteLength(frame.data, "utf8");
						if (fragmentBytes > MAX_LOGICAL_BYTES) throw new Error("Local child logical message exceeds limit.");
						if (!frame.final) continue;
						const complete = JSON.parse(fragments.join("")) as HerdrPiFrame;
						if (!complete || complete.protocol !== 1 || complete.runId !== instanceId || typeof complete.type !== "string" || complete.type === "fragment") throw new Error("Invalid fragmented local child frame.");
						fragments = [];
						fragmentOffset = 0;
						fragmentBytes = 0;
						frame = complete;
					} else if (fragmentOffset) throw new Error("Interrupted local child fragment.");
					if (frame.type === "reply") {
						const request = frame.requestId ? this.pending.get(frame.requestId) : undefined;
						if (!request) throw new Error("Uncorrelated local child response.");
						receive(frame);
						this.pending.delete(frame.requestId!);
						request.resolve(frame);
					} else receive(frame);
				}
			} catch (error) { fail(error); }
		});
	}
	send(type: string, fields: Record<string, unknown> = {}): void {
		if (this.failure || this.socket.destroyed) throw this.failure ?? new Error("Local child transport is closed.");
		const frame = { ...fields, protocol: 1, runId: this.instanceId, type };
		const data = JSON.stringify(frame);
		const bytes = Buffer.byteLength(data, "utf8");
		if (bytes > MAX_LOGICAL_BYTES) throw new Error("Local child logical message exceeds limit.");
		const buffers: Buffer[] = [];
		if (bytes + 1 <= HERDR_PI_MAX_FRAME_BYTES) buffers.push(encodeHerdrPiFrame(frame));
		else {
			const chunkSize = 64 * 1024;
			for (let offset = 0; offset < data.length; offset += chunkSize) buffers.push(encodeHerdrPiFrame({ protocol: 1, runId: this.instanceId, type: "fragment", offset, data: data.slice(offset, offset + chunkSize), final: offset + chunkSize >= data.length }));
		}
		const size = buffers.reduce((sum, buffer) => sum + buffer.length, 0);
		if (this.queuedBytes + size > MAX_BACKLOG_BYTES) throw new Error("Local child socket backlog exceeds limit.");
		this.queuedBytes += size;
		this.writes = this.writes.then(async () => {
			for (const buffer of buffers) {
				if (this.socket.destroyed) throw new Error("Local child socket closed while sending.");
				if (this.socket.write(buffer)) continue;
				await new Promise<void>((resolve, reject) => {
					const clean = () => { this.socket.off("drain", drained); this.socket.off("close", closed); };
					const drained = () => { clean(); resolve(); };
					const closed = () => { clean(); reject(new Error("Local child socket closed under backpressure.")); };
					this.socket.once("drain", drained);
					this.socket.once("close", closed);
				});
			}
		}).catch((error) => { this.socket.destroy(errorOf(error)); }).finally(() => { this.queuedBytes -= size; });
	}
	async flushWrites(): Promise<void> {
		await this.writes;
		if (this.failure) throw this.failure;
	}
	request(operation: Operation, text?: string): Promise<HerdrPiFrame> {
		const requestId = String(++this.sequence);
		return new Promise((resolve, reject) => {
			this.pending.set(requestId, { resolve, reject });
			try { this.send("request", { requestId, operation, ...(text !== undefined ? { text } : {}) }); }
			catch (error) { this.pending.delete(requestId); reject(errorOf(error)); }
		});
	}
}

export interface LocalChildBridgeOwner {
	readonly descriptorPath: string;
	readonly session: Promise<ChildSession>;
	/** Cancel admission or abandon transport. This does not prove host/pane cleanup. */
	close(): Promise<void>;
}

type Admission =
	| { state: "pending"; deadline: number }
	| { state: "ready" }
	| { state: "ended"; error: Error };
type LaunchableOwner = LocalChildBridgeOwner & { assertCanLaunch(): void };

export class LocalChildOwnerUnavailableError extends Error {}
export class LocalChildDescriptorUnavailableError extends LocalChildOwnerUnavailableError {
	constructor(cause: unknown) {
		super("Local child owner descriptor unavailable.", { cause });
		this.name = "LocalChildDescriptorUnavailableError";
	}
}
function descriptorFailure(error: unknown): never {
	if ((error as NodeJS.ErrnoException)?.code === "ENOENT") throw new LocalChildDescriptorUnavailableError(error);
	throw error;
}

/** The launcher must prove the exact acknowledged host has exited before disposal succeeds. */
export async function createLocalChildBridgeOwner(invocation: LocalChildInvocation, options: {
	modelId: string;
	proveHostExit(pid: number): Promise<void>;
	admissionTimeoutMs?: number;
	data?: unknown;
	receiveCapture?(record: unknown): void;
	onShutdownRequested?(): void;
	onReady?(identity: { pid: number; sessionId: string }): void;
}): Promise<LaunchableOwner> {
	if (!/^[A-Za-z0-9_-]{8,96}$/u.test(invocation.instanceId)) throw new Error("Invalid local child instance ID.");
	if (!options.modelId || typeof options.proveHostExit !== "function") throw new Error("Local child bridge requires an exact model and process-exit proof.");
	const directory = await mkdtemp(join(tmpdir(), "pi-local-child-"));
	await chmod(directory, 0o700);
	const descriptor: Descriptor = { version: 1, socketPath: join(directory, "host.sock"), token: randomBytes(32).toString("hex"), invocation };
	const descriptorPath = join(directory, "owner.json");
	let accepted: Channel | undefined;
	let admission: Admission = { state: "pending", deadline: Infinity };
	let resolveSession!: (session: ChildSession) => void;
	let rejectSession!: (error: Error) => void;
	const session = new Promise<ChildSession>((resolve, reject) => { resolveSession = resolve; rejectSession = reject; });
	// Admission can time out before the launcher starts awaiting it.
	void session.catch(() => {});
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
		if (accepted) { socket.destroy(); return; }
		let authenticated = false;
		let state: Snapshot | undefined;
		let hostPid: number | undefined;
		let disposal: Promise<void> | undefined;
		let captureSequence = 0;
		const listeners = new Set<(event: ChildSessionEvent) => void>();
		const update = (value: unknown) => {
			const next = parseSnapshot(value, state?.messages);
			if (next.modelId !== options.modelId || state && next.sessionId !== state.sessionId) throw new Error("Local child model or session identity changed.");
			state = next;
		};
		const channel = new Channel(socket, invocation.instanceId, (frame) => {
			if (!authenticated) {
				const supplied = typeof frame.token === "string" ? Buffer.from(frame.token) : Buffer.alloc(0);
				const expected = Buffer.from(descriptor.token);
				if (frame.type !== "hello" || supplied.length !== expected.length || !timingSafeEqual(supplied, expected) ||
					JSON.stringify(frame.invocation) !== JSON.stringify(invocation) || !Number.isSafeInteger(frame.pid) || (frame.pid as number) <= 0 ||
					JSON.stringify(frame.operations) !== JSON.stringify(operations) || frame.transport !== transport || accepted) throw new Error("Local child capability acknowledgement rejected.");
				authenticated = true;
				hostPid = frame.pid as number;
				accepted = channel;
				channel.send("admitted", { transport, data: options.data });
				return;
			}
			if (frame.type === "shutdown-request") {
				if (!options.onShutdownRequested) throw new Error("No owner shutdown handler.");
				options.onShutdownRequested();
				return;
			}
			if (frame.type === "capture") {
				if (frame.sequence !== captureSequence + 1 || !options.receiveCapture) throw new Error("Invalid local child capture.");
				options.receiveCapture(frame.record);
				captureSequence++;
				channel.send("capture-ack", { sequence: captureSequence });
				return;
			}
			if (frame.type === "startup-error") throw new Error(String(frame.error));
			if (frame.type === "ready" && admission.state === "pending") {
				assertCanLaunch();
				update(frame.snapshot);
				options.onReady?.({ pid: hostPid!, sessionId: state!.sessionId });
				assertCanLaunch();
				admission = { state: "ready" };
				clearTimeout(timer);
				const request = async (operation: Operation, text?: string) => {
					if (disposal && operation !== "dispose") throw new Error("Local child is shutting down.");
					const response = await channel.request(operation, text);
					if (typeof response.error === "string") throw new Error(response.error);
				};
				resolveSession({
					subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
					prompt: (text) => request("prompt", text),
					steer: (text) => request("steer", text),
					followUp: (text) => request("followUp", text),
					abort: () => request("abort"),
					settle: () => request("settle"),
					dispose() {
						disposal ??= (async () => {
							await request("dispose");
							await channel.closed;
							await options.proveHostExit(hostPid!);
							await close();
						})();
						return disposal;
					},
					hasQueuedMessages: () => state!.queued,
					get messages() { return state!.messages; },
					get sessionFile() { return state!.sessionFile; },
					get sessionId() { return state!.sessionId; },
					get modelId() { return state!.modelId; },
				});
			} else if (frame.type === "reply" && admission.state === "ready") {
				update(frame.snapshot);
			} else if (frame.type === "event" && admission.state === "ready" && frame.event && typeof frame.event === "object") {
				update(frame.snapshot);
				for (const listener of listeners) listener(frame.event as ChildSessionEvent);
			} else throw new Error("Unexpected local child host frame.");
		}, (error) => {
			if (admission.state === "pending" && accepted === channel) endAdmission(error);
		});
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	let closing: Promise<void> | undefined;
	const endAdmission = (error: Error) => {
		if (admission.state !== "pending") return;
		admission = { state: "ended", error };
		clearTimeout(timer);
		rejectSession(error);
	};
	const close = () => closing ??= (async () => {
		clearTimeout(timer);
		endAdmission(new Error("Local child admission cancelled."));
		for (const socket of sockets) socket.destroy();
		if (server.listening) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
		await rm(directory, { recursive: true, force: true });
	})();
	const expireAdmission = () => {
		if (admission.state !== "pending") return;
		endAdmission(new Error("Local child host admission timed out."));
		void close().catch(() => {});
	};
	const assertCanLaunch = () => {
		if (admission.state === "pending" && performance.now() >= admission.deadline) expireAdmission();
		if (admission.state === "ended") throw admission.error;
		if (admission.state === "ready") throw new Error("Local child host is already admitted.");
	};
	try {
		await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(descriptor.socketPath, resolve); });
		await chmod(descriptor.socketPath, 0o600);
		await writeFile(descriptorPath, JSON.stringify(descriptor), { mode: 0o600, flag: "wx" });
		const timeout = options.admissionTimeoutMs ?? 30_000;
		admission = { state: "pending", deadline: performance.now() + timeout };
		timer = setTimeout(expireAdmission, timeout);
	} catch (error) { await close(); throw error; }
	return { descriptorPath, session, close, assertCanLaunch };
}

/** Called inside the authoritative host. createSession retains local callbacks and providers. */
export async function serveLocalChildSession(descriptorPath: string, createSession: (invocation: LocalChildInvocation, context: LocalChildHostContext) => Promise<ChildSession>): Promise<void> {
	const stat = await lstat(descriptorPath).catch(descriptorFailure);
	if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600 || typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error("Unsafe local child descriptor.");
	const descriptor = JSON.parse(await readFile(descriptorPath, "utf8").catch(descriptorFailure)) as Descriptor;
	if (descriptor.version !== 1 || !descriptor.invocation || typeof descriptor.socketPath !== "string" || !/^[a-f0-9]{64}$/u.test(descriptor.token)) throw new Error("Invalid local child descriptor.");
	let child: ChildSession | undefined;
	const snapshot = transcriptSnapshots();
	let creating: Promise<ChildSession> | undefined;
	let shutdown: Promise<void> | undefined;
	let unsubscribe = () => {};
	let admitted = false;
	let stopping = false;
	let lastRequestId = 0;
	let admissionClosed = false;
	let captureSequence = 0;
	let captureAcknowledged = 0;
	const captureWaiters = new Set<() => void>();
	const flushCaptures = async () => {
		const target = captureSequence;
		if (captureAcknowledged >= target) return;
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => { captureWaiters.delete(check); reject(new Error("Owner capture acknowledgement timed out.")); }, 10000);
			const check = () => { if (captureAcknowledged >= target) { clearTimeout(timer); captureWaiters.delete(check); resolve(); } };
			captureWaiters.add(check);
		});
	};
	const inFlight = new Set<Promise<void>>();
	const closeSession = () => shutdown ??= (async () => {
		if (creating) { try { child = await creating; } catch { return; } }
		if (!child) return;
		const errors: Error[] = [];
		try { await child.abort(); } catch (error) { errors.push(errorOf(error)); }
		if (errors.length === 0) await Promise.allSettled([...inFlight]);
		try { await child.dispose(); await flushCaptures(); } catch (error) { errors.push(errorOf(error)); }
		if (errors.length) throw new AggregateError(errors, errors.map((error) => error.message).join("; "));
	})();
	const socket = createConnection(descriptor.socketPath);
	let failure: Error | undefined;
	const channel = new Channel(socket, descriptor.invocation.instanceId, (frame) => {
		if (frame.type === "admitted" && !admitted) {
			if (frame.transport !== transport) throw new Error("Local child transport format was not acknowledged.");
			admitted = true;
			const opening = Promise.resolve().then(() => createSession(descriptor.invocation, {
				data: frame.data,
				capture(record) { channel.send("capture", { sequence: ++captureSequence, record }); },
				flushCaptures,
				async requestShutdown() { channel.send("shutdown-request"); },
			}));
			creating = opening;
			void (async () => {
				child = await opening;
				if (socket.destroyed) return;
				channel.send("ready", { snapshot: snapshot(child) });
				unsubscribe = child.subscribe((event) => {
					try {
						channel.send("event", { event: projectChildSessionEventForJson(event), snapshot: snapshot(child!) });
					} catch (error) { failure = errorOf(error); socket.destroy(); }
				});
			})().catch((error) => {
				failure = errorOf(error);
				try { if (!socket.destroyed) channel.send("startup-error", { error: failure.message }); }
				catch { socket.destroy(); }
				finally { void channel.flushWrites().catch(() => {}).finally(() => socket.end()); }
			});
			return;
		}
		if (frame.type === "capture-ack") {
			if (!Number.isSafeInteger(frame.sequence) || (frame.sequence as number) !== captureAcknowledged + 1 || (frame.sequence as number) > captureSequence) throw new Error("Invalid capture acknowledgement.");
			captureAcknowledged = frame.sequence as number;
			for (const check of captureWaiters) check();
			return;
		}
		if (frame.type !== "request" || !child || typeof frame.requestId !== "string" || !Number.isSafeInteger(Number(frame.requestId)) ||
			String(Number(frame.requestId)) !== frame.requestId || Number(frame.requestId) <= lastRequestId || stopping ||
			!operations.includes(frame.operation as Operation) || (["prompt", "steer", "followUp"].includes(String(frame.operation)) && typeof frame.text !== "string")) throw new Error("Invalid local child operation.");
		lastRequestId = Number(frame.requestId);
		const requestId = frame.requestId;
		const operation = frame.operation as Operation;
		if (admissionClosed && ["prompt", "steer", "followUp"].includes(operation)) {
			channel.send("reply", { requestId, error: "Local child input admission is closed.", snapshot: snapshot(child!) });
			return;
		}
		if (operation === "settle" || operation === "dispose") admissionClosed = true;
		if (operation === "dispose") stopping = true;
		const running = (async () => {
			try {
				if (operation === "dispose") await closeSession();
				else if (operation === "abort") await child!.abort();
				else if (operation === "settle") {
					await child!.settle?.();
					await Promise.all([...inFlight]);
					await flushCaptures();
				} else await child![operation](frame.text as string);
				await flushCaptures();
				channel.send("reply", { requestId, snapshot: snapshot(child!) });
				if (operation === "dispose") { await channel.flushWrites(); socket.end(); }
			} catch (error) {
				try { channel.send("reply", { requestId, error: errorOf(error).message, snapshot: snapshot(child!) }); }
				catch (sendError) { failure = errorOf(sendError); socket.destroy(); }
			}
		})();
		if (operation !== "dispose" && operation !== "settle") {
			inFlight.add(running);
			void running.finally(() => inFlight.delete(running));
		}
	}, (error) => { if (!stopping) failure ??= error; });
	socket.once("connect", () => channel.send("hello", { token: descriptor.token, invocation: descriptor.invocation, pid: process.pid, operations, transport }));
	try { await channel.closed; }
	finally { unsubscribe(); await closeSession(); }
	if (failure) {
		const socketError = failure as NodeJS.ErrnoException;
		if (!admitted && socketError.code === "ENOENT" && socketError.syscall === "connect") throw new LocalChildOwnerUnavailableError("Local child owner connection unavailable.", { cause: failure });
		throw failure;
	}
}
