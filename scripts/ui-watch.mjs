#!/usr/bin/env node
/**
 * 自动监听模式：在终端启动一次后，持续监听前端文件与测试脚本变更，
 * 检测到修改自动触发 `npm run test:ui` 并把状态写入 `ui-shots/.watch-status.json`。
 *
 * 用法：
 *   npm run test:ui:watch -- --cells=zh-CN:dark,zh-CN:light
 *   npm run test:ui:watch -- --no-initial --cells=zh-CN:dark,zh-CN:light
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'ui-shots');
const STATUS_FILE = join(OUT_DIR, '.watch-status.json');
const WATCH_FILES = [
	join(ROOT, 'lib/client.js'),
	join(ROOT, 'scripts/ui-shot.mjs'),
	join(ROOT, 'scripts/ui-test.mjs'),
	join(ROOT, '.ui-trigger'),
];

const rawArgs = process.argv.slice(2);
const noInitial = rawArgs.includes('--no-initial');
const passArgs = rawArgs.filter((a) => a !== '--no-initial');
if (!passArgs.some((a) => a.startsWith('--cells='))) {
	passArgs.push('--cells=zh-CN:dark,zh-CN:light');
}

function fingerprint() {
	return WATCH_FILES.map((file) => {
		if (!existsSync(file)) return `${file}:missing`;
		const st = statSync(file);
		return `${file}:${Math.trunc(st.mtimeMs)}:${st.size}`;
	}).join('|');
}

function writeStatus(payload) {
	mkdirSync(OUT_DIR, { recursive: true });
	writeFileSync(STATUS_FILE, JSON.stringify(payload, null, 2));
}

let running = false;
let rerunQueued = false;
let lastFp = fingerprint();

function runOnce(reason) {
	if (running) {
		rerunQueued = true;
		return;
	}
	running = true;
	rerunQueued = false;
	const startedAt = new Date().toISOString();
	console.log(`\n[ui-watch] ${startedAt} 触发验证 (${reason})...`);
	writeStatus({ state: 'running', reason, startedAt, args: passArgs });

	const child = spawn(process.execPath, [join(ROOT, 'scripts/ui-test.mjs'), ...passArgs], {
		cwd: ROOT,
		stdio: 'inherit',
	});

	child.on('exit', (code) => {
		const finishedAt = new Date().toISOString();
		const exitCode = code ?? 1;
		writeStatus({
			state: exitCode === 0 ? 'done' : 'failed',
			reason,
			startedAt,
			finishedAt,
			exitCode,
			args: passArgs,
		});
		console.log(`[ui-watch] ${finishedAt} 完成 (exit=${exitCode})，继续监听改动...`);
		running = false;
		if (rerunQueued) {
			lastFp = fingerprint();
			runOnce('queued-change');
		}
	});
}

console.log(`[ui-watch] 监听目录: ${ROOT}`);
console.log(`[ui-watch] 参数: ${passArgs.join(' ')}`);
console.log('[ui-watch] 按 Ctrl+C 退出');

if (!noInitial) {
	runOnce('initial');
}

let debounceTimer = null;
setInterval(() => {
	const current = fingerprint();
	if (current === lastFp) return;
	lastFp = current;
	if (debounceTimer) clearTimeout(debounceTimer);
	debounceTimer = setTimeout(() => {
		debounceTimer = null;
		runOnce('file-change');
	}, 600);
}, 1500);
