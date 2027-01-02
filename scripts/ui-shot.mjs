#!/usr/bin/env node
/**
 * 全 UI 可视化验证：真浏览器打开隔离宿主，覆盖本插件注册的全部 UI 槽位：
 *   1) settings.models.footer — 设置页「压缩策略」卡片（默认态 / 复杂回退链与脏状态 / 供应商覆盖与报错态）
 *   2) conversation.session.header.utilities — 会话头部策略徽标 + 点击展开的详情弹层 (.ccbPanel)
 *
 * 截图 + 量盒模型 + 校验溢出 & 全部 --dsw-* token + 捕获 console 错误。
 *
 * 用法：
 *   npm run test:ui                                       # 四组：zh/en × 浅色/深色
 *   npm run test:ui -- --cells=zh-CN:dark                 # 只跑某几组
 *   node scripts/ui-shot.mjs <url-with-token> [outDir] [--cells=...] [--width=1440]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(
	process.argv
		.slice(2)
		.filter((a) => a.startsWith('--'))
		.map((a) => {
			const [k, v] = a.replace(/^--/, '').split('=');
			return [k, v ?? true];
		}),
);
const positional = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const url = positional[0];
if (!url) {
	console.error('用法: node scripts/ui-shot.mjs <url-with-token> [outDir] [--cells=...] [--width=1440]');
	process.exit(2);
}
const outDir = resolve(positional[1] ?? join(ROOT, 'ui-shots'));
const cells = String(args.cells ?? 'zh-CN:dark,zh-CN:light,en-US:dark,en-US:light').split(',');
const width = Number(args.width ?? 1440);
mkdirSync(outDir, { recursive: true });

async function loadPlaywright() {
	const candidates = [
		process.env.PLAYWRIGHT_MODULE,
		resolve(ROOT, '../dsh-web-ui/node_modules/playwright'),
	].filter(Boolean);
	for (const dir of candidates) {
		const entry = join(resolve(dir), 'index.mjs');
		if (existsSync(entry)) return import(pathToFileURL(entry).href);
	}
	try {
		return await import('playwright');
	} catch {
		console.error(
			'找不到 playwright。二选一：\n' +
				'  1) PLAYWRIGHT_MODULE=/path/to/node_modules/playwright npm run test:ui\n' +
				'  2) npm install playwright && npx playwright install chromium\n',
		);
		process.exit(2);
	}
}

function findFallbackChromium() {
	const cacheDirs = [
		process.env.PLAYWRIGHT_BROWSERS_PATH,
		join(homedir(), 'Library/Caches/ms-playwright'),
		join(homedir(), '.cache/ms-playwright'),
	].filter((d) => d && existsSync(d));
	for (const dir of cacheDirs) {
		const entries = readdirSync(dir)
			.filter((name) => name.startsWith('chromium_headless_shell-') || name.startsWith('chromium-'))
			.sort()
			.reverse();
		for (const name of entries) {
			for (const rel of [
				'chrome-headless-shell-mac-arm64/chrome-headless-shell',
				'chrome-headless-shell-mac-x64/chrome-headless-shell',
				'chrome-headless-shell-linux/chrome-headless-shell',
				'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
				'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
				'chrome-linux/chrome',
			]) {
				const bin = join(dir, name, rel);
				if (existsSync(bin)) return bin;
			}
		}
	}
	return undefined;
}

const usedTokens = [
	...new Set(
		[...readFileSync(join(ROOT, 'lib/client.js'), 'utf8').matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]),
	),
].sort();

const { chromium } = await loadPlaywright();
let browser;
try {
	browser = await chromium.launch();
} catch (err) {
	const fallback = findFallbackChromium();
	if (!fallback) throw err;
	browser = await chromium.launch({ executablePath: fallback });
}

const problems = [];
const report = { url: url.replace(/token=.*/, 'token=…'), width, cells: [], problems };

const t = {
	'zh-CN': {
		settings: /^设置/,
		models: /^压缩策略$/,
		account: /账号菜单/,
		light: /^浅色$/,
		dark: /^深色$/,
		close: /^关闭$/,
		newSession: /新会话/,
		modelAria: '摘要模型',
		fallbackAddAria: '添加',
		fallbackUpAria: '上移',
		thresholdAria: '触发阈值',
		retainAria: '保留最近',
		quoteRatioAria: '引用比例',
		quoteTokensAria: '引用上限（token）',
		maxTokensAria: '摘要长度上限',
		headroomAria: '安全余量（token）',
		layerAddAria: '按供应商新增覆盖',
		discardBtn: '放弃更改',
		saveBtn: '保存',
	},
	'en-US': {
		settings: /^Settings/,
		models: /^Compaction policy$/,
		account: /account/i,
		light: /^Light$/,
		dark: /^Dark$/,
		close: /^Close$/,
		newSession: /New session/i,
		modelAria: 'Summary model',
		fallbackAddAria: 'Add',
		fallbackUpAria: 'Move up',
		thresholdAria: 'Threshold',
		retainAria: 'Retain recent',
		quoteRatioAria: 'Quote ratio',
		quoteTokensAria: 'Quote cap (tokens)',
		maxTokensAria: 'Summary cap',
		headroomAria: 'Reserve (tokens)',
		layerAddAria: 'Add a per-provider override',
		discardBtn: 'Discard',
		saveBtn: 'Save',
	},
};

async function dismissNotice(page) {
	const cont = page.getByRole('button', { name: /^(Continue|继续)$/ });
	if (await cont.count()) {
		await cont.first().click();
		await page.waitForTimeout(400);
	}
}

async function openSettings(page, strings) {
	await page.getByRole('button', { name: strings.account }).first().click();
	await page.waitForTimeout(300);
	await page.getByText(strings.settings).first().click();
	await page.waitForTimeout(600);
}

async function setThemeAndOpenModels(page, theme, strings) {
	await openSettings(page, strings);
	await page.getByRole('button', { name: theme === 'dark' ? strings.dark : strings.light }).first().click();
	await page.waitForTimeout(400);
	const source = await page.evaluate(() => document.documentElement.getAttribute('data-ds-theme-source'));
	if (source !== theme) throw new Error(`外观切到 ${theme} 后 data-ds-theme-source=${source}`);
	await page.getByRole('button', { name: strings.models }).first().click();
	const card = page.locator('.cccCard').first();
	await card.waitFor({ timeout: 20000 });
	await page.waitForTimeout(1500);
	await card.evaluate((el) => el.scrollIntoView({ block: 'start' }));
	await page.waitForTimeout(300);
	return card;
}

async function measure(card) {
	return card.evaluate((el) => {
		const r = el.getBoundingClientRect();
		const overflow = [...el.querySelectorAll('*')]
			.filter((c) => c.scrollWidth > c.clientWidth + 1)
			.map((c) => `${c.tagName.toLowerCase()}.${String(c.className).split(' ').join('.')} sw=${c.scrollWidth} cw=${c.clientWidth}`);
		const controls = [...el.querySelectorAll('input:not([type=checkbox]), select')].map((c) => {
			const b = c.getBoundingClientRect();
			return {
				label: c.getAttribute('aria-label') || c.placeholder || c.tagName,
				left: Math.round(b.left - r.left),
				right: Math.round(b.right - r.left),
				width: Math.round(b.width),
				height: Math.round(b.height),
			};
		});
		const chainRows = [...el.querySelectorAll('.ccChainRow')].map((row) => {
			const b = row.getBoundingClientRect();
			return {
				text: row.textContent?.replace(/\s+/g, ' ').trim() ?? '',
				left: Math.round(b.left - r.left),
				right: Math.round(b.right - r.left),
				w: Math.round(b.width),
				h: Math.round(b.height),
			};
		});
		return {
			card: { w: Math.round(r.width), h: Math.round(r.height), scrollW: el.scrollWidth, clientW: el.clientWidth },
			overflow,
			controls,
			chainRows,
			lang: document.documentElement.lang,
			theme: document.documentElement.getAttribute('data-ds-theme-source'),
		};
	});
}

function collectMetricProblems(prefix, metrics) {
	const out = [];
	if (metrics.card.scrollW > metrics.card.clientW) {
		out.push(`${prefix}卡片横向溢出 scrollW=${metrics.card.scrollW} > clientW=${metrics.card.clientW}`);
	}
	for (const o of metrics.overflow) out.push(`${prefix}溢出元素: ${o}`);
	return out;
}

async function driveComplexAndErrorStates(page, card, strings, tag) {
	const extraProblems = [];

	// 1. 复杂配置态：主摘要模型 + 3 条回退链 + 上移重排 + 多项预算编辑（触发底部保存/放弃栏）
	const modelSel = card.locator(`select[aria-label="${strings.modelAria}"]`);
	const modelValues = await modelSel.locator('option:not([disabled])').evaluateAll((opts) =>
		opts.map((o) => o.value).filter((v) => v && v !== 'auto'),
	);
	if (modelValues.length > 0) {
		await modelSel.selectOption(modelValues[0]);
	}

	const fbSelect = card.locator(`select[aria-label="${strings.fallbackAddAria}"]`);
	const fbAddBtn = card.locator('.cccChainBox .cccInlineControl button.cccBtn');
	for (let i = 0; i < 3; i += 1) {
		const nextValues = await fbSelect.locator('option:not([disabled])').evaluateAll((opts) =>
			opts.map((o) => o.value).filter(Boolean),
		);
		if (nextValues.length === 0) break;
		await fbSelect.selectOption(nextValues[0]);
		await fbAddBtn.click();
	}

	const upButtons = card.locator(`button[aria-label="${strings.fallbackUpAria}"]`);
	if ((await upButtons.count()) >= 2) {
		await upButtons.nth(1).click();
	}

	await card.locator(`input[aria-label="${strings.thresholdAria}"]`).fill('0.65');
	const quoteRatioInput = card.locator(`input[aria-label="${strings.quoteRatioAria}"]`);
	if ((await quoteRatioInput.count()) > 0) {
		await quoteRatioInput.fill('0.12');
		await card.locator(`input[aria-label="${strings.quoteTokensAria}"]`).fill('16384');
	} else {
		await card.locator(`input[aria-label="${strings.retainAria}"]`).fill('0.12');
	}
	await card.locator(`input[aria-label="${strings.maxTokensAria}"]`).fill('4096');
	await card.locator(`input[aria-label="${strings.headroomAria}"]`).fill('32000');
	await page.waitForTimeout(250);
	await card.evaluate((el) => el.scrollIntoView({ block: 'end' }));
	await page.waitForTimeout(200);

	const complexMetrics = await measure(card);
	await card.screenshot({ path: join(outDir, `${tag}-complex-card.png`) });
	extraProblems.push(...collectMetricProblems('[complex] ', complexMetrics));
	if (complexMetrics.chainRows.length < 2) {
		extraProblems.push(`[complex] 预期至少 2 条回退链，实际 ${complexMetrics.chainRows.length}`);
	}

	// 2. 放弃更改 → 切到按供应商覆盖层 → 填非法阈值触发校验报错态
	await card.getByRole('button', { name: strings.discardBtn }).click();
	await page.waitForTimeout(200);

	const layerAddSel = card.locator(`select[aria-label="${strings.layerAddAria}"]`);
	if ((await layerAddSel.count()) > 0) {
		const provValues = await layerAddSel.locator('option').evaluateAll((opts) =>
			opts.map((o) => o.value).filter(Boolean),
		);
		if (provValues.length > 0) {
			await layerAddSel.selectOption(provValues[0]);
			await page.waitForTimeout(200);
		}
	}
	await card.locator(`input[aria-label="${strings.thresholdAria}"]`).fill('1.5');
	await page.waitForTimeout(250);

	const errorMetrics = await measure(card);
	await card.screenshot({ path: join(outDir, `${tag}-override-error-card.png`) });
	extraProblems.push(...collectMetricProblems('[override-error] ', errorMetrics));
	const saveDisabled = await card.getByRole('button', { name: strings.saveBtn }).isDisabled();
	if (!saveDisabled) extraProblems.push('[override-error] 非法输入时保存按钮未禁用');

	return { complexMetrics, errorMetrics, extraProblems };
}

async function captureSessionBadge(page, strings, tag) {
	const badgeProblems = [];
	// 关闭设置弹窗，回到会话页
	await page.keyboard.press('Escape');
	await page.waitForTimeout(400);
	if ((await page.locator('.cccCard').count()) > 0) {
		const closeBtn = page.getByRole('button', { name: strings.close }).first();
		if (await closeBtn.count()) {
			await closeBtn.click();
			await page.waitForTimeout(400);
		}
	}

	let badge = page.locator('.ccbBadge').first();
	if ((await badge.count()) === 0) {
		// 空白「新会话」在首条消息发出前还没有 sessionId，头部 utilities 槽位不会挂载。
		// 在隔离宿主里发一条轻量消息即可创建会话并触发 .ccbBadge 渲染（假 provider 的连接拒绝不影响会话挂载）。
		const composer = page.locator('textarea, [contenteditable="true"]').first();
		if (await composer.count()) {
			await composer.click();
			await composer.fill('ping');
			await page.keyboard.press('Enter');
			try {
				await badge.waitFor({ state: 'visible', timeout: 8000 });
			} catch {
				// 兜底：若 Enter 未发送，尝试点击发送按钮
				const sendBtn = page.locator('button[type="submit"], button[aria-label*="发送"], button[aria-label*="Send"]').first();
				if (await sendBtn.count()) {
					await sendBtn.click();
					await badge.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
				}
			}
		}
	}

	if ((await badge.count()) === 0) {
		await page.screenshot({ path: join(outDir, `${tag}-badge-missing.png`) });
		badgeProblems.push('[badge] 会话头部未渲染 .ccbBadge（已保存 badge-missing 诊断图）');
		return { badgeMetrics: null, badgeProblems };
	}

	await badge.waitFor({ state: 'visible', timeout: 10000 });
	await page.waitForTimeout(300);
	await badge.click();
	const panel = page.locator('.ccbPanel').first();
	await panel.waitFor({ state: 'visible', timeout: 5000 });
	await page.waitForTimeout(300);

	const badgeMetrics = await panel.evaluate((el) => {
		const r = el.getBoundingClientRect();
		const badgeEl = document.querySelector('.ccbBadge');
		const br = badgeEl?.getBoundingClientRect();
		const overflow = [...el.querySelectorAll('*')]
			.filter((c) => c.scrollWidth > c.clientWidth + 1)
			.map((c) => `${c.tagName.toLowerCase()}.${String(c.className).split(' ').join('.')} sw=${c.scrollWidth} cw=${c.clientWidth}`);
		const bg = getComputedStyle(el).backgroundColor;
		return {
			badge: br ? { w: Math.round(br.width), h: Math.round(br.height), text: badgeEl.textContent?.trim() ?? '' } : null,
			panel: {
				w: Math.round(r.width),
				h: Math.round(r.height),
				left: Math.round(r.left),
				right: Math.round(r.right),
				top: Math.round(r.top),
				bottom: Math.round(r.bottom),
				viewportW: window.innerWidth,
				viewportH: window.innerHeight,
				scrollW: el.scrollWidth,
				clientW: el.clientWidth,
				bg,
			},
			overflow,
		};
	});

	await panel.screenshot({ path: join(outDir, `${tag}-badge-popover.png`) });
	await page.screenshot({ path: join(outDir, `${tag}-badge-viewport.png`) });

	if (badgeMetrics.panel.scrollW > badgeMetrics.panel.clientW) {
		badgeProblems.push(`[badge] 弹层横向溢出 scrollW=${badgeMetrics.panel.scrollW} > clientW=${badgeMetrics.panel.clientW}`);
	}
	if (badgeMetrics.panel.left < 0 || badgeMetrics.panel.right > badgeMetrics.panel.viewportW) {
		badgeProblems.push(`[badge] 弹层超出视口左右边界 left=${badgeMetrics.panel.left} right=${badgeMetrics.panel.right}`);
	}
	for (const o of badgeMetrics.overflow) badgeProblems.push(`[badge] 溢出元素: ${o}`);

	return { badgeMetrics, badgeProblems };
}

for (const cell of cells) {
	const [locale, theme] = cell.split(':');
	const strings = t[locale] ?? t['en-US'];
	const tag = `${locale}-${theme}`;
	const ctx = await browser.newContext({
		viewport: { width, height: 1350 },
		deviceScaleFactor: 2,
		locale,
	});
	const page = await ctx.newPage();
	const console_ = [];
	page.on('console', (m) => {
		if (m.type() === 'error' || m.type() === 'warning') console_.push(`[${m.type()}] ${m.text().slice(0, 300)}`);
	});
	page.on('pageerror', (e) => console_.push(`[pageerror] ${e.message.slice(0, 300)}`));

	await page.goto(url, { waitUntil: 'networkidle' });
	await dismissNotice(page);
	const card = await setThemeAndOpenModels(page, theme, strings);
	const metrics = await measure(card);
	const missing = await card.evaluate(
		(el, tokens) => {
			const cs = getComputedStyle(el);
			return tokens.filter((name) => cs.getPropertyValue(name).trim() === '');
		},
		usedTokens,
	);
	await card.screenshot({ path: join(outDir, `${tag}-card.png`) });
	await page.screenshot({ path: join(outDir, `${tag}-viewport.png`) });

	const { complexMetrics, errorMetrics, extraProblems } = await driveComplexAndErrorStates(page, card, strings, tag);
	const { badgeMetrics, badgeProblems } = await captureSessionBadge(page, strings, tag);

	const cellProblems = [];
	if (console_.length) cellProblems.push(...console_.map((e) => `console: ${e}`));
	cellProblems.push(...collectMetricProblems('[default] ', metrics));
	cellProblems.push(...extraProblems);
	cellProblems.push(...badgeProblems);
	if (missing.length) cellProblems.push(`不存在的主题 token: ${missing.join(', ')}`);

	console.log(
		`${cellProblems.length ? '✗' : '✓'} ${tag}  default=${metrics.card.w}x${metrics.card.h} complex=${complexMetrics.card.w}x${complexMetrics.card.h} chain=${complexMetrics.chainRows.length} badge=${badgeMetrics?.panel ? `${badgeMetrics.panel.w}x${badgeMetrics.panel.h}` : 'missing'}`,
	);
	for (const p of cellProblems) console.log(`    ${p}`);
	report.cells.push({
		tag,
		metrics,
		complexMetrics,
		errorMetrics,
		badgeMetrics,
		missingTokens: missing,
		console: console_,
		problems: cellProblems,
	});
	problems.push(...cellProblems.map((p) => `${tag}: ${p}`));
	await ctx.close();
}

await browser.close();
writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2));
console.log(`\n截图与 report.json 在 ${outDir}`);
if (problems.length) {
	console.error(`\n${problems.length} 个问题`);
	process.exit(1);
}
console.log(`✓ ${cells.length} 组（语言 × 主题）全部通过`);
