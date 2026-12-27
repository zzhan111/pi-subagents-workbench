import assert from 'node:assert/strict';
import { peerPaths } from '../native-host/peer-paths.mjs';

process.env.JITI_ALIAS = JSON.stringify(peerPaths);
await import('../runner-peer-preload.mjs');

const { createPaneTranscript } = await import('../native-host/pane-transcript.ts');

function plainStdout(options = {}) {
	const saved = {
		isTTY: Object.getOwnPropertyDescriptor(process.stdout, 'isTTY'),
		columns: Object.getOwnPropertyDescriptor(process.stdout, 'columns'),
		noColor: process.env.NO_COLOR, term: process.env.TERM,
	};
	Object.defineProperty(process.stdout, 'isTTY', { value: options.tty === true, configurable: true });
	Object.defineProperty(process.stdout, 'columns', { value: options.columns ?? 100, configurable: true });
	if (options.noColor) process.env.NO_COLOR = '1'; else delete process.env.NO_COLOR;
	process.env.TERM = options.term ?? 'xterm-256color';
	return () => {
		if (saved.isTTY) Object.defineProperty(process.stdout, 'isTTY', saved.isTTY); else delete process.stdout.isTTY;
		if (saved.columns) Object.defineProperty(process.stdout, 'columns', saved.columns); else delete process.stdout.columns;
		if (saved.noColor === undefined) delete process.env.NO_COLOR; else process.env.NO_COLOR = saved.noColor;
		if (saved.term === undefined) delete process.env.TERM; else process.env.TERM = saved.term;
	};
}

function captureBoth(family, steps, options) {
	const restore = plainStdout(options);
	const lines = [];
	const original = process.stdout.write.bind(process.stdout);
	process.stdout.write = (chunk, encoding, callback) => {
		lines.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
		if (typeof encoding === 'function') encoding();
		else if (typeof callback === 'function') callback();
		return true;
	};
	try {
		const transcript = createPaneTranscript(family);
		for (const [stream, chunk] of steps) {
			if (stream === 'err') transcript.pushStderr(chunk);
			else transcript.push(chunk);
		}
		transcript.flush();
	} finally {
		process.stdout.write = original;
		restore();
	}
	return lines.join('').split('\n').filter((line, index, all) => line.length > 0 || index < all.length - 1);
}

function capture(family, chunks, options) {
	const restore = plainStdout(options);
	const lines = [];
	const original = process.stdout.write.bind(process.stdout);
	process.stdout.write = (chunk, encoding, callback) => {
		lines.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
		if (typeof encoding === 'function') encoding();
		else if (typeof callback === 'function') callback();
		return true;
	};
	try {
		const transcript = createPaneTranscript(family);
		for (const chunk of chunks) transcript.push(chunk);
		transcript.flush();
	} finally {
		process.stdout.write = original;
		restore();
	}
	return lines.join('').split('\n').filter((line, index, all) => line.length > 0 || index < all.length - 1);
}

{
	const lines = capture('deepseek', [
		'{"type":"session","sessionId":"session-1"}\n{"type":"status","phase":"turn_start","turn":1}\n',
		'{"type":"thinking","text":"planning the probe"}\n{"type":"te',
		'xt","text":"DSH_JSON_PROBE_OK"}\n{"type":"status","phase":"step_end","turn":1,"step":1,"usage":{"totalTokens":6404}}\n',
		'{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"completed"}}\n{"type":"final","text":"DSH_JSON_PROBE_OK"}\n',
	]);
	assert.deepEqual(lines.filter(Boolean), [
		'▸ deepseek',
		'  · planning the probe',
		'DSH_JSON_PROBE_OK',
		'✓ done · 6404 tokens',
	]);
	assert.equal(lines.filter(line => line === 'DSH_JSON_PROBE_OK').length, 1, 'final must not duplicate text');
}

{
	const lines = capture('cursor', [
		'{"type":"system","subtype":"init","session_id":"s1"}\n',
		'{"type":"thinking","subtype":"delta","text":"consider tools"}\n',
		'{"type":"tool_call","subtype":"started","tool_call":{"shellToolCall":{"args":{"command":"ls -la /tmp"}}}}\n',
		'{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"CURSOR_OK"}]}}\n',
		'{"type":"result","subtype":"success","is_error":false,"result":"CURSOR_OK"}\n',
	]);
	assert.deepEqual(lines.filter(Boolean), [
		'▸ cursor',
		'  · consider tools',
		'  → shell  ls -la /tmp',
		'CURSOR_OK',
		'✓ done',
	]);
	assert.equal(lines.filter(line => line === 'CURSOR_OK').length, 1, 'result must not duplicate assistant');
}

{
	const lines = capture('claude', [
		'{"type":"system","subtype":"init","model":"claude-opus-5-5"}\n',
		'{"type":"system","subtype":"thinking_tokens","estimated_tokens":50}\n',
		'{"type":"assistant","message":{"role":"assistant","content":[{"type":"thinking","thinking":"scan native host"},{"type":"tool_use","name":"Glob","input":{"pattern":"*.ts","path":"/tmp"}}]}}\n',
		'{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":[{"type":"text","text":"first.ts"},{"type":"text","text":"second.ts"}]}]}}\n',
		'{"type":"rate_limit_event","rate_limit_info":{"status":"allowed"}}\n',
		'{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"CLAUDE_OK"}]}}\n',
		'{"type":"result","subtype":"success","is_error":false,"result":"CLAUDE_OK","usage":{"input_tokens":2,"output_tokens":3}}\n',
	]);
	assert.deepEqual(lines.filter(Boolean), [
		'▸ claude · claude-opus-5-5',
		'  · scan native host',
		'  → Glob   *.ts',
		'  ← first.ts',
		'CLAUDE_OK',
		'✓ done · 5 tokens',
	]);
	assert.equal(lines.filter(line => line === 'CLAUDE_OK').length, 1, 'Claude result must not duplicate assistant');
	assert.equal(lines.some(line => line.includes('rate_limit_event')), false, 'Rate-limit noise stays out of the pane');
	const toolError = capture('claude', [
		'{"type":"user","message":{"role":"user","content":[{"type":"tool_result","is_error":true,"content":[{"type":"text","text":"permission denied"}]}]}}\n',
	]);
	assert.deepEqual(toolError.filter(Boolean), ['✖ permission denied']);
	const failed = capture('claude', [
		'{"type":"result","subtype":"error","is_error":true,"error":"boom"}\n',
	]);
	assert.deepEqual(failed.filter(Boolean), ['✖ boom']);

	const cached = capture('claude', [
		'{"type":"result","subtype":"success","is_error":false,"result":"ok","usage":{"input_tokens":4,"output_tokens":467,"cache_read_input_tokens":10244,"cache_creation_input_tokens":8553}}\n',
	]);
	assert.deepEqual(cached.filter(Boolean), ['✓ done · 19268 tokens'], 'cached context counts as processed tokens');

	const serverTool = capture('claude', [
		'{"type":"assistant","message":{"role":"assistant","content":[{"type":"server_tool_use","name":"web_search","input":{"query":"pi workbench"}}]}}\n',
	]);
	assert.deepEqual(serverTool.filter(Boolean), ['  → web_search pi workbench'], 'server-side tools render like local ones');

	const longPath = `/home/user/pi-native-workbench/native-host/${'nested/'.repeat(10)}pane-transcript.ts`;
	const narrow = capture('claude', [
		`{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"${longPath}"}]}}\n`,
	], { columns: 40 });
	assert.equal(narrow.filter(Boolean).length, 1);
	assert.ok(narrow[0].includes('…'), 'narrow result previews are elided');
	assert.ok(narrow[0].trimEnd().endsWith('transcript.ts'), 'the tail of a result path survives elision');
}

{
	const lines = capture('codex', [
		'{"type":"thread.started","thread_id":"t1"}\n',
		'{"type":"item.completed","item":{"type":"agent_message","text":"CODEX_OK"}}\n',
		'{"type":"item.completed","item":{"type":"reasoning","text":"consider next step"}}\n',
		'{"type":"item.completed","item":{"type":"command_execution","command":"ls -la /tmp"}}\n',
		'{"type":"turn.failed","error":{"message":"boom"}}\n',
	]);
	assert.deepEqual(lines.filter(Boolean), [
		'▸ codex',
		'CODEX_OK',
		'  · consider next step',
		'  → ls -la /tmp',
		'✖ boom',
	]);
}

{
	const lines = capture('cursor', ['{"type":"mystery"}\n']);
	assert.deepEqual(lines.filter(Boolean), ['  · mystery']);
}

// Real Cursor streams emit one thinking line per delta and repeat the same tool on start and completion.
{
	const lines = capture('cursor', [
		'{"type":"system","subtype":"init","session_id":"s1","model":"Auto"}\n{"type":"user","session_id":"s1"}\n',
		'{"type":"thinking","subtype":"delta","text":"Reading"}\n{"type":"thinking","subtype":"delta","text":" the handoff file"}\n{"type":"thinking","subtype":"delta","text":" first."}\n{"type":"thinking","subtype":"completed"}\n',
		'{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"CURSOR_PROBE"}]}}\n',
		'{"type":"tool_call","subtype":"started","tool_call":{"readToolCall":{"args":{"path":"/tmp/demo/file.txt"}}}}\n',
		'{"type":"tool_call","subtype":"completed","tool_call":{"readToolCall":{"args":{"path":"/tmp/demo/file.txt"}}}}\n',
		'{"type":"thinking","subtype":"delta","text":"Done."}\n{"type":"result","subtype":"success","is_error":false,"usage":{"inputTokens":14711,"outputTokens":204}}\n',
	]);
	assert.deepEqual(lines.filter(Boolean), [
		'▸ cursor · Auto',
		'  · Reading the handoff file first.',
		'CURSOR_PROBE',
		'  → read   /tmp/demo/file.txt',
		'  · Done.',
		'✓ done · 14915 tokens',
	]);
	assert.equal(lines.filter(line => line.trim().startsWith('→ read')).length, 1, 'one line per tool, not per start/completion pair');
}

// A stream that ends mid-thinking must still surface the buffered reasoning.
{
	const lines = capture('cursor', ['{"type":"thinking","subtype":"delta","text":"still thinking"}']);
	assert.deepEqual(lines.filter(Boolean), ['  · still thinking']);
}

{
	const lines = capture('cursor', ['not json at all\n', 'still plain\n']);
	assert.deepEqual(lines.filter(Boolean), ['not json at all', 'still plain']);
}

{
	const lines = capture('codex', ['partial-without-newline']);
	assert.deepEqual(lines, ['partial-without-newline']);
}

// Oversized lines drop bytes past the cap, preserve order, and never emit split UTF-8.
{
	const { MAX_PARSER_LINE_BYTES } = await import('../src/runs/shared/external-cli-runner.ts');
	const { truncateUtf8ToBytes } = await import('../native-host/pane-transcript.ts');
	const overflowMarker = 'OVERFLOW_SHOULD_DROP';
	const nextEvent = '{"type":"item.completed","item":{"type":"agent_message","text":"NEXT"}}\n';
	const oversized = `${'x'.repeat(MAX_PARSER_LINE_BYTES)}${overflowMarker}\n${nextEvent}`;
	const lines = capture('codex', [oversized]);
	const joined = lines.join('');
	assert.ok(!joined.includes(overflowMarker), 'bytes past the line cap must be dropped');
	assert.ok(joined.includes('NEXT'), 'the following line must still render');
	assert.ok(joined.indexOf('x') < joined.indexOf('NEXT'), 'order must be preserved: capped prefix before NEXT');
	assert.equal(lines.filter(Boolean).at(-1), 'NEXT');

	const prefix = 'x'.repeat(MAX_PARSER_LINE_BYTES - 1);
	const multibyte = '€'; // 3-byte UTF-8; would split across the cap
	assert.equal(Buffer.byteLength(prefix + multibyte, 'utf8'), MAX_PARSER_LINE_BYTES + 2);
	assert.equal(truncateUtf8ToBytes(prefix + multibyte, MAX_PARSER_LINE_BYTES), prefix, 'truncate must exclude a multi-byte char that crosses the cap');
	const splitLines = capture('codex', [`${prefix}${multibyte}${overflowMarker}\n${nextEvent}`]);
	const splitJoined = splitLines.join('');
	assert.ok(!splitJoined.includes(overflowMarker), 'overflow after a split multi-byte char must still drop');
	assert.ok(!splitJoined.includes('€') && !splitJoined.includes('\ufffd'), 'broken multi-byte sequences must not be emitted');
	assert.equal(splitLines.filter(Boolean).at(-1), 'NEXT');

	const pending = 'x'.repeat(MAX_PARSER_LINE_BYTES + 64);
	const flushed = capture('codex', [pending]);
	assert.equal(Buffer.byteLength(flushed.join(''), 'utf8'), MAX_PARSER_LINE_BYTES, 'flush emits only the capped prefix; no remainder buffer');
}

// dsh reports tools as separate call and result events; the pane must name them, not echo the type.
{
	const lines = capture('deepseek', [
		'{"type":"session","sessionId":"s1"}\n',
		'{"type":"tool_call","callId":"c1","tool":"bash","input":{"description":"List","command":"ls -la /tmp"}}\n',
		'{"type":"tool_result","callId":"c1","status":"completed","result":"a.txt\\nb.txt"}\n',
		'{"type":"tool_call","callId":"c2","tool":"read","input":{"file_path":"/tmp/demo/a.txt"}}\n',
		'{"type":"tool_result","callId":"c2","status":"completed","result":"<path>/tmp/demo/a.txt</path>\\n<type>file</type>\\n<content>\\n1: file body\\n</content>"}\n',
		'{"type":"tool_call","callId":"c3","tool":"bash","input":{"command":"sleep 40"}}\n',
		'{"type":"tool_result","callId":"c3","status":"error","result":"Error: tool call timed out after 30000ms"}\n',
	]);
	assert.deepEqual(lines.filter(Boolean), [
		'▸ deepseek',
		'  → bash   ls -la /tmp',
		'  ← a.txt',
		'  → read   /tmp/demo/a.txt',
		'  ← 1: file body',
		'  → bash   sleep 40',
		'✖ Error: tool call timed out after 30000ms',
	]);
	assert.ok(!lines.some(line => line.trim() === '· tool_call' || line.trim() === '· tool_result'), 'tool events never fall back to a bare type');

	const wrapperOnly = capture('deepseek', ['{"type":"tool_result","callId":"c9","status":"completed","result":"<path>/tmp/a.txt</path>"}\n']);
	assert.deepEqual(wrapperOnly.filter(Boolean), [], 'a path-only result adds no duplicate line');
}

// L2: timestamped log noise collapses, and codex item lifecycle does not double-print.
{
	const lines = captureBoth('codex', [
		['err', '2026-10-23T14:16:02.326799Z ERROR manager: refresh failed\n'],
		['err', '2026-10-23T14:16:09.014579Z ERROR manager: refresh failed\n'],
		['out', '{"type":"item.started","item":{"type":"command_execution","command":"ls"}}\n'],
		['out', '{"type":"item.completed","item":{"type":"command_execution","command":"ls","aggregated_output":"a.txt"}}\n'],
	]);
	assert.deepEqual(lines.filter(Boolean), [
		'! ERROR manager: refresh failed (x2)',
		'  → ls',
		'  ← a.txt',
	], 'timestamps are dropped, repeats collapse, and item.started stays silent');
}

// L2: harness failures must never read as success, and adjacent-only tool dedupe keeps real repeats.
{
	const lines = capture('codex', ['{"type":"error","message":"stream exploded"}\n']);
	assert.deepEqual(lines.filter(Boolean), ['✖ stream exploded'], 'codex error events reach the pane');
}

{
	const lines = capture('deepseek', ['{"type":"status","phase":"turn_end","reason":{"kind":"cancelled"}}\n'], );
	assert.deepEqual(lines.filter(Boolean), ['✖ turn cancelled'], 'a cancelled turn is not reported as done');
}

{
	const lines = capture('deepseek', ['{"type":"status","phase":"turn_end","reason":{"kind":"completed"},"usage":{"totalTokens":10}}\n']);
	assert.deepEqual(lines.filter(Boolean), ['✓ done · 10 tokens'], 'a completed turn still reports done');
}

{
	const tool = '{"type":"tool_call","subtype":"started","tool_call":{"readToolCall":{"args":{"path":"/tmp/a.txt"}}}}\n';
	const text = '{"type":"assistant","message":{"content":[{"type":"text","text":"again"}]}}\n';
	const lines = capture('cursor', [tool, tool, text, tool]);
	assert.deepEqual(lines.filter(Boolean), [
		'  → read   /tmp/a.txt',
		'again',
		'  → read   /tmp/a.txt',
	], 'identical adjacent tool events collapse, a repeat after other output does not');
}

{
	const preview = 'x'.repeat(400);
	const lines = capture('cursor', [`{"type":"tool_call","subtype":"completed","tool_call":{"readToolCall":{"args":{"path":"/tmp/a.txt"},"result":{"success":{"content":"${preview}"}}}}}\n`]);
	assert.equal(lines.filter(Boolean).length, 1);
	assert.ok(lines[0].length <= 160 + '  ← '.length, 'preview length stays bounded');
}

{
	const answer = 'y'.repeat(300);
	const lines = capture('cursor', [`{"type":"assistant","message":{"content":[{"type":"text","text":"${answer}"}]}}\n`]);
	assert.equal(lines[0], answer, 'answer text is never width-truncated');
}

// L2: the pane says something while the harness is still starting.
{
	const lines = captureBoth('cursor', []);
	const restoreTerminal = plainStdout();
	const transcript = createPaneTranscript('cursor');
	const original = process.stdout.write.bind(process.stdout);
	const seen = [];
	process.stdout.write = (chunk, encoding, callback) => {
		seen.push(String(chunk));
		if (typeof encoding === 'function') encoding();
		else if (typeof callback === 'function') callback();
		return true;
	};
	try {
		transcript.begin('waiting for cursor agent; first output can take 30s');
		transcript.begin('second call must be ignored');
		transcript.push('{"type":"system","subtype":"init","model":"Auto"}\n');
		transcript.flush();
	} finally { process.stdout.write = original; restoreTerminal(); }
	assert.deepEqual(seen.join('').split('\n').filter(Boolean), [
		'  waiting for cursor agent; first output can take 30s',
		'▸ cursor · Auto',
	], 'one start notice, then the real header');
	assert.deepEqual(lines.filter(Boolean), [], 'an empty stream renders nothing on its own');
}

// L2: a tool reports its first result line, and stderr joins the same stream.
{
	const lines = capture('cursor', [
		'{"type":"tool_call","subtype":"started","tool_call":{"readToolCall":{"args":{"path":"/tmp/demo/a.txt"}}}}\n',
		'{"type":"tool_call","subtype":"completed","tool_call":{"readToolCall":{"args":{"path":"/tmp/demo/a.txt"},"result":{"success":{"content":"first line\\nsecond line"}}}}}\n',
	]);
	assert.deepEqual(lines.filter(Boolean), [
		'  → read   /tmp/demo/a.txt',
		'  ← first line',
	]);
}

{
	const lines = capture('codex', [
		'{"type":"item.completed","item":{"type":"command_execution","command":"ls /tmp","aggregated_output":"a.txt\\nb.txt"}}\n',
	]);
	assert.deepEqual(lines.filter(Boolean), [
		'  → ls /tmp',
		'  ← a.txt',
	]);
}

{
	const lines = captureBoth('cursor', [
		['out', '{"type":"thinking","subtype":"delta","text":"planning"}\n'],
		['err', 'warn: retry'],
		['err', 'ing now\n'],
		['out', '{"type":"assistant","message":{"content":[{"type":"text","text":"DONE"}]}}\n'],
	]);
	assert.deepEqual(lines.filter(Boolean), [
		'  · planning',
		'! warn: retrying now',
		'DONE',
	]);
}

{
	const stripAnsi = value => value.replace(/\u001b\[[0-9;]*m/gu, '');
	const message = 'external harness exited with status 1 after writing a partial transcript';
	const lines = capture('codex', [JSON.stringify({ type: 'turn.failed', error: { message } }) + '\n'], { columns: 40 });
	assert.ok(lines.length >= 2, 'long failures wrap instead of being cut');
	assert.ok(lines.every(line => stripAnsi(line).length <= 40), 'failure lines fit the pane');
	assert.ok(lines[0].startsWith('✖ '));
	assert.ok(lines.slice(1).every(line => line.startsWith('  ')), 'failure continuations align');
	assert.equal(lines.map(line => stripAnsi(line).replace(/^✖\s+/u, '').replace(/^\s+/u, '')).join(' ').replace(/\s+/gu, ' '), message, 'no failure text is lost');
}

// L1: lines fit the terminal width, and color is opt-in per TTY.
{
	const stripAnsi = value => value.replace(/\u001b\[[0-9;]*m/gu, '');
	const tool = '{"type":"tool_call","subtype":"started","tool_call":{"shellToolCall":{"args":{"command":"find /very/long/path -name thing"}}}}\n';
	const plain = capture('cursor', [tool], { columns: 40 });
	assert.equal(plain.filter(Boolean).length, 1);
	assert.ok(plain[0].replace(/\n$/u, '').length <= 40, `line must fit 40 columns, got ${plain[0].length}`);
	assert.ok(plain[0].endsWith('…'), 'truncation must be visible');
	assert.ok(!plain[0].includes('\u001b['), 'a pipe gets no escape codes');

	const colored = capture('cursor', [tool], { columns: 40, tty: true });
	assert.ok(colored[0].includes('\u001b['), 'a TTY gets styling');
	assert.equal(stripAnsi(colored[0]), plain[0], 'styling must not change visible text');

	const dumb = capture('cursor', [tool], { columns: 40, tty: true, term: 'dumb' });
	assert.ok(!dumb[0].includes('\u001b['), 'TERM=dumb stays plain');

	const noColor = capture('cursor', [tool], { columns: 40, tty: true, noColor: true });
	assert.ok(!noColor[0].includes('\u001b['), 'NO_COLOR stays plain');

	const longThink = 'Reading the handoff file to follow its instructions and return only the final answer.';
	const wrapped = capture('cursor', [JSON.stringify({ type: 'thinking', subtype: 'delta', text: longThink })], { columns: 40 });
	assert.ok(wrapped.length >= 2, 'narrow panes wrap reasoning instead of dropping it');
	assert.ok(wrapped.every(line => stripAnsi(line).length <= 40), 'every wrapped line fits');
	assert.ok(stripAnsi(wrapped[0]).startsWith('  · '), 'first line keeps the marker');
	assert.ok(wrapped.slice(1).every(line => stripAnsi(line).startsWith('    ')), 'continuations line up under the text');
	assert.equal(
		wrapped.map(line => stripAnsi(line).replace(/^\s+(·\s+)?/u, '').trim()).join(' ').replace(/\s+/gu, ' '),
		longThink,
		'wrapping must not lose reasoning text',
	);

	const capped = capture('cursor', [JSON.stringify({ type: 'thinking', subtype: 'delta', text: 'z'.repeat(900) })], { columns: 200 });
	const cappedText = capped.map(line => line.replace(/\n$/u, '').replace(/^\s+(·\s+)?/u, '')).join('');
	assert.ok(cappedText.endsWith('…'), 'reasoning past its cap is marked, not silently dropped');
	assert.ok(cappedText.length <= 601, `reasoning cap stays bounded, got ${cappedText.length}`);
}

console.log('PASS: pane-transcript line buffering, per-family rendering, unknown fallback, non-JSON passthrough, no final duplicate, overflow drop/order/utf8, width fit, TTY-only styling, tool result previews, merged stderr, wrapped failures, one start notice, error markers, adjacent-only dedupe, dsh tools, collapsed log noise.');
