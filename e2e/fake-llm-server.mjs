#!/usr/bin/env node
/**
 * 一个最小 OpenAI-compatible 假服务器，用来给这条回退链做**端到端**验证。
 *
 * 为什么需要它：单元测试用的是假的 adapter，只能证明「逻辑分支按预期走」；
 * 真实故障（网关把上游故障包成 `400 {"code":"upstream_error"}`、推理模型把
 * 探活预算全花在思考上）是**线上才暴露**的。要在上线前抓住它们，需要一个
 * 行为可控、但不碰真实 provider 的对端。
 *
 * 每个请求按 `SCRIPT` 顺序消费一条动作，用完重复最后一条：
 *
 *   ok            正常流式返回，内容是 `pong-from-<port>-<n>`（端口写进正文，
 *                 这样一眼能看出到底是哪个 target 答的）
 *   ok-slow       同上，但先停 200ms —— 用来测超时与首字节延迟
 *  500           瞬时故障 -> 应重试
 *  400upstream   线上那个 bug：400 但正文是 upstream_error -> 应 fallback
 *  400genuine    真·请求错误 -> 应 fail fast，不换 target
 *  empty         空内容 + finish_reason=length -> 探活无定论
 *  drop          发完 headers 就断流 -> TRANSPORT（内容已交付后失败）
 *
 * 环境变量：
 *   PORT           监听端口（必填）
 *   SCRIPT         逗号分隔的动作序列，默认 `ok`
 *   LOG_REQUESTS=1 把每次请求的形状打到 stdout（含 max_tokens，用来验证探活预算）
 *
 * 单独跑：
 *   SCRIPT=400upstream PORT=8799 node e2e/fake-llm-server.mjs
 */

import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 8799);
const script = (process.env.SCRIPT ?? 'ok').split(',');
const logRequests = process.env.LOG_REQUESTS === '1';
const COMPACT_DELAY_MS = Number(process.env.COMPACT_DELAY_MS ?? 1500);
let served = 0;
let growTurn = 0;

function sse(res, frames) {
	res.writeHead(200, {
		'content-type': 'text/event-stream',
		'cache-control': 'no-cache',
		connection: 'keep-alive',
	});
	for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`);
	res.write('data: [DONE]\n\n');
	res.end();
}

function okFrames(id, text, usage = { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }) {
	const at = Math.floor(Date.now() / 1000);
	const base = { id, object: 'chat.completion.chunk', created: at, model: 'fake-model' };
	return [
		{ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] },
		{ ...base, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
		{
			...base,
			choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
			usage,
		},
	];
}

const server = createServer(async (req, res) => {
	if (!req.url?.includes('/chat/completions')) {
		res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
		return;
	}

	let body = '';
	for await (const chunk of req) body += chunk;

	const action = script[Math.min(served, script.length - 1)];
	served += 1;

	if (logRequests) {
		let parsed = {};
		try {
			parsed = JSON.parse(body);
		} catch {
			/* 记形状用，解析失败不影响行为 */
		}
		const maxTokens = parsed.max_tokens ?? parsed.max_completion_tokens;
		console.log(
			`#${served} action=${action} model=${parsed.model} stream=${parsed.stream}` +
				` max_tokens=${maxTokens} msgs=${(parsed.messages ?? []).length} tools=${(parsed.tools ?? []).length}`,
		);
	}

	switch (action) {
		case 'ok':
			sse(res, okFrames(`cmpl-${served}`, `pong-from-${PORT}-${served}`));
			return;

		case 'ok-long':
			// 长回答：压缩场景要它 —— 摘要必须比被替换的内容短，否则引擎会以
			// 「summary is not smaller than the shadowed content」拒绝（那是正确行为）。
			sse(res, okFrames(`cmpl-${served}`, 'LONG-ANSWER ' + '内容填充。'.repeat(200)));
			return;

		case 'grow': {
			// 隔离演示模式（play.mjs compaction）：
			//   第 1 轮：prompt_tokens=26000（约 51% 触发阈值，展示常态进度水位）
			//   第 2 轮：prompt_tokens=45000（约 86% 触发阈值，进入琥珀临近态）
			//   第 3 轮：prompt_tokens=54000（总计 55.2K > 128K×0.42=53.8K，下一轮触发自动压缩）
			//   注意两点真实宿主约束：
			//     1. 宿主发摘要请求时仍携带 tools（复用 KV 缓存），不能用 tools.length===0 判别，
			//        需按最后一条用户消息含压缩指令或 max_tokens <= 16384 识别。
			//     2. BasicCompactionEngine 用各节点实际估算 token 从尾向前累加至 retainTokens
			//        （128K×0.08≈10.2K）来切分可压缩区间，每轮回复正文需足够长，确保第 3 轮后
			//        有可压缩的早期消息且单次压缩后水位回落到阈值以下。
			let parsed = {};
			try {
				parsed = JSON.parse(body);
			} catch {
				/* ignore */
			}
			const maxTokens = parsed.max_tokens ?? parsed.max_completion_tokens;
			const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
			const lastMsg = msgs[msgs.length - 1];
			const lastText =
				typeof lastMsg?.content === 'string'
					? lastMsg.content
					: Array.isArray(lastMsg?.content)
						? lastMsg.content.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n')
						: '';
			const isSummarization =
				lastText.includes('CONTEXT CHECKPOINT COMPACTION') ||
				lastText.includes('<compacted-summary>') ||
				lastText.includes('compaction engine') ||
				lastText.includes('Condense the conversation ABOVE') ||
				(typeof maxTokens === 'number' && maxTokens > 0 && maxTokens <= 16384);
			if (isSummarization) {
				await new Promise((resolve) => setTimeout(resolve, COMPACT_DELAY_MS));
				growTurn = 0;
				sse(
					res,
					okFrames(`cmpl-${served}`, '已将前序对话压缩为精简摘要，保留近期关键上下文。', {
						prompt_tokens: 14000,
						completion_tokens: 80,
						total_tokens: 14080,
					}),
				);
				return;
			}
			growTurn += 1;
			const promptTokens = growTurn === 1 ? 26000 : growTurn === 2 ? 45000 : 54000;
			const completionTokens = 1200;
			sse(
				res,
				okFrames(
					`cmpl-${served}`,
					`[模拟第 ${growTurn} 轮 · 上下文 ${Math.round((promptTokens + completionTokens) / 1000)}K] ` +
						'这是一段用于演示上下文水位上涨与自动压缩触发的模拟长回复。'.repeat(750),
					{
						prompt_tokens: promptTokens,
						completion_tokens: completionTokens,
						total_tokens: promptTokens + completionTokens,
					},
				),
			);
			return;
		}

		case 'ok-slow':
			setTimeout(() => sse(res, okFrames(`cmpl-${served}`, `pong-from-${PORT}-${served}`)), 200);
			return;

		case '500':
			res
				.writeHead(500, { 'content-type': 'application/json' })
				.end(JSON.stringify({ error: { message: 'fake upstream 500', type: 'server_error' } }));
			return;

		case '400upstream':
			// 线上真实形状：HTTP 400，但正文说是上游故障。pi-ai 看到字面 400 会
			// 归成 INVALID_REQUEST，链若把它当「请求本身有错」就不会换 target。
			res
				.writeHead(400, { 'content-type': 'application/json' })
				.end(
					JSON.stringify({
						message: '[code=upstream_error] The request could not be completed.',
						type: 'upstream_error',
						code: 'upstream_error',
					}),
				);
			return;

		case '400genuine':
			res
				.writeHead(400, { 'content-type': 'application/json' })
				.end(JSON.stringify({ error: { message: 'invalid tool schema: missing type', type: 'invalid_request_error' } }));
			return;

		case 'empty':
			sse(res, [
				{
					id: `cmpl-${served}`,
					object: 'chat.completion.chunk',
					created: Math.floor(Date.now() / 1000),
					model: 'fake-model',
					choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
				},
			]);
			return;

		case 'malformed-tools':
			// 线上实测过的形状：并行工具调用复用同一个 index，两个调用的 arguments
			// 被拼进一个块 -> MALFORMED_RESPONSE。默认重试名单含它时不换 target。
			sse(res, [
				{
					id: `cmpl-${served}`,
					object: 'chat.completion.chunk',
					created: Math.floor(Date.now() / 1000),
					model: 'fake-model',
					choices: [
						{
							index: 0,
							delta: {
								role: 'assistant',
								content: null,
								tool_calls: [
									{ index: 0, id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"file":"a' } },
									{ index: 0, id: 'call_b', type: 'function', function: { name: 'read', arguments: '":{"file":"b"}' } },
								],
							},
							finish_reason: null,
						},
					],
				},
				{
					id: `cmpl-${served}`,
					object: 'chat.completion.chunk',
					created: Math.floor(Date.now() / 1000),
					model: 'fake-model',
					choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
				},
			]);
			return;

		case 'drop-mid-tool':
			// 工具调用吐到一半就断：block-start + 部分 arguments，没有 block-end。
			// 插件把 tool-call 压到 block-end 才交付，所以宿主**不该**看见这个半成品
			// —— 它应该透明地重试/回退。若缓冲坏了，宿主会拿到一个参数非法的调用。
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.write(
				`data: ${JSON.stringify({
					id: `cmpl-${served}`,
					object: 'chat.completion.chunk',
					created: Math.floor(Date.now() / 1000),
					model: 'fake-model',
					choices: [
						{
							index: 0,
							delta: {
								role: 'assistant',
								tool_calls: [
									{ index: 0, id: 'call_x', type: 'function', function: { name: 'read', arguments: '{"file":"HALF' } },
								],
							},
							finish_reason: null,
						},
					],
				})}\n\n`,
			);
			await new Promise((resolve) => setTimeout(resolve, 150));
			res.destroy();
			return;

		case 'drop':
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.write(
				`data: ${JSON.stringify({
					id: `cmpl-${served}`,
					object: 'chat.completion.chunk',
					created: Math.floor(Date.now() / 1000),
					model: 'fake-model',
					choices: [{ index: 0, delta: { role: 'assistant', content: 'PARTIAL-FROM-A' }, finish_reason: null }],
				})}\n\n`,
			);
			// 关键：**不发** `[DONE]`、也不发 `finish_reason`，直接断连接。
			// 这才是线上那种「流到一半上游断了」的形状。若在这里补发 [DONE]，
			// pi-ai 会认为流正常结束 —— 那就变成另一个测试了。
			// 先让这一帧真的出去再断：立刻 destroy 时对端一帧都收不到，
			// 链会走「还没开始就断了」的分支，同样不是要测的东西。
			await new Promise((resolve) => setTimeout(resolve, 150));
			res.destroy();
			return;

		default:
			res.writeHead(500, { 'content-type': 'application/json' }).end('{}');
	}
});

server.listen(PORT, '127.0.0.1', () => {
	console.log(`fake llm ready on http://127.0.0.1:${PORT}  script=${script.join(',')}`);
});
