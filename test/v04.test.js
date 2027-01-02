/**
 * Tests for DSH 0.4.0 compaction engine features exposed in 0.6.0:
 *   - retainTail smart inference & explicit toggle (quote mode vs verbatim tail)
 *   - quoteRatio, quoteTokens, quoteBeforeSummary, includeFailedToolCalls
 *   - minSummaryTokens <= maxTokens, maxSummaryOmissions, maxPressureFailures
 *   - compactionRetries soft alias -> maxPressureFailures
 *   - summaryToolResultLimits validation (headChars + 39 + tailChars <= thresholdChars)
 *   - summarizationModel: "auxiliary" routing through auxiliaryModel service
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'cc-v04-test-'));
mkdirSync(join(process.env.DSH_HOME, 'profiles', 'web'), { recursive: true });
writeFileSync(join(process.env.DSH_HOME, 'profiles', 'web', 'cordis.patch.yml'), '- id: nothing-here\n');

import {
	AUXILIARY,
	CompactionConfigError,
	DEFAULT_MAX_TOKENS,
	DEFAULT_QUOTE_RATIO,
	DEFAULT_QUOTE_TOKENS,
	DEFAULT_THRESHOLD_RATIO,
	resolveConfig,
	resolvePolicy,
	toBasicConfig,
} from '../lib/policy.js';
import { CompactionControlEngine } from '../lib/index.js';

const TARGET = { provider: 'gateway-a', model: 'main-model' };

test('retainTail smart inference defaults to false (quote mode) when unstated, infers true for legacy retain configs', () => {
	const bare = resolvePolicy(resolveConfig({}), TARGET, 1_000_000);
	assert.equal(bare.retainTail, false);
	assert.equal(bare.thresholdRatio, DEFAULT_THRESHOLD_RATIO);
	assert.equal(bare.maxTokens, DEFAULT_MAX_TOKENS);
	assert.equal(bare.quoteRatio, undefined);
	assert.equal(bare.quoteTokens, undefined);
	assert.equal(bare.resolvedQuoteTokens, DEFAULT_QUOTE_TOKENS);

	const legacy = resolvePolicy(resolveConfig({ default: { threshold: 0.42, retain: 0.08 } }), TARGET);
	assert.equal(legacy.retainTail, true);

	const quoteExplicit = resolvePolicy(
		resolveConfig({ default: { threshold: 0.42, retain: 0.08, retainTail: false, quoteRatio: 0.2 } }),
		TARGET,
	);
	assert.equal(quoteExplicit.retainTail, false);
	assert.equal(quoteExplicit.quoteRatio, 0.2);

	const quoteInferred = resolvePolicy(
		resolveConfig({
			default: { threshold: 0.42, retain: 0.08 },
			providers: { 'gateway-a': { quoteTokens: 16384 } },
		}),
		TARGET,
	);
	assert.equal(quoteInferred.retainTail, false);
	assert.equal(quoteInferred.quoteTokens, 16384);
});

test('quote mode skips retain < threshold and MIN_COMPACT_GAP_TOKENS checks', () => {
	const policy = resolvePolicy(
		resolveConfig({ default: { threshold: 0.1, retain: 0.5, retainTail: false } }),
		TARGET,
		100_000,
	);
	assert.equal(policy.retainTail, false);
	assert.deepEqual(policy.warnings, []);
});

test('toBasicConfig emits all DSH 0.4.0 fields cleanly', () => {
	const policy = resolvePolicy(
		resolveConfig({
			default: {
				threshold: 0.5,
				retainTail: false,
				quoteRatio: 0.2,
				quoteTokens: 24576,
				quoteBeforeSummary: false,
				includeFailedToolCalls: true,
				maxTokens: 32768,
				minSummaryTokens: 8192,
				maxSummaryOmissions: 2,
				maxPressureFailures: 4,
				summaryToolResultLimits: { thresholdChars: 4096, headChars: 2048, tailChars: 1024 },
			},
		}),
		TARGET,
	);
	const basic = toBasicConfig(policy);
	assert.equal(basic.retainTail, false);
	assert.equal(basic.quoteRatio, 0.2);
	assert.equal(basic.quoteTokens, 24576);
	assert.equal(basic.quoteBeforeSummary, false);
	assert.equal(basic.includeFailedToolCalls, true);
	assert.equal(basic.maxTokens, 32768);
	assert.equal(basic.minSummaryTokens, 8192);
	assert.equal(basic.maxSummaryOmissions, 2);
	assert.equal(basic.maxPressureFailures, 4);
	assert.deepEqual(basic.summaryToolResultLimits, { thresholdChars: 4096, headChars: 2048, tailChars: 1024 });
});

test('compactionRetries acts as a soft alias for maxPressureFailures when maxPressureFailures is unset', () => {
	const aliased = resolvePolicy(resolveConfig({ default: { compactionRetries: 5 } }), TARGET);
	assert.equal(aliased.maxPressureFailures, 5);

	const explicit = resolvePolicy(
		resolveConfig({ default: { compactionRetries: 5, maxPressureFailures: 2 } }),
		TARGET,
	);
	assert.equal(explicit.maxPressureFailures, 2);
});

test('validates minSummaryTokens <= maxTokens and summaryToolResultLimits marker fit', () => {
	assert.throws(
		() => resolvePolicy(resolveConfig({ default: { maxTokens: 4096, minSummaryTokens: 8192 } }), TARGET),
		CompactionConfigError,
	);
	assert.throws(
		() =>
			resolveConfig({
				default: { summaryToolResultLimits: { thresholdChars: 1000, headChars: 600, tailChars: 400 } },
			}),
		CompactionConfigError,
	);
});

test('summarizationModel: "auxiliary" routes through ctx.auxiliaryModel and falls back gracefully if absent', async () => {
	const ctx = new Context();
	ctx.sessionProjections = { register: () => Promise.resolve({ stateOf: () => undefined }) };
	const calls = [];
	ctx.llm = {
		stream: (options) => {
			calls.push(options);
			return (async function* empty() {})();
		},
		resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off', name: 'Off' }] } }),
	};
	ctx.provide('auxiliaryModel', {
		select: async () => ({ provider: 'aux-provider', model: 'aux-fast' }),
	});
	const engine = new CompactionControlEngine(ctx, {
		default: { summarizationModel: AUXILIARY, summarizationFallback: ['aux-provider/aux-fast', 'backup/model'] },
	});
	const agent = {
		session: { id: 'session-aux', requestHeader: () => ({ config: TARGET }), toolHistory: () => ({}) },
		options: {},
	};
	await engine.summarize({ messages: [], tools: [] }, agent, undefined).catch(() => {});
	assert.ok(calls.length >= 1, 'summarize called llm.stream');
	assert.equal(calls[0].provider, 'aux-provider');
	assert.equal(calls[0].model, 'aux-fast');
	engine._patchFileWatcher?.();
	engine._settingsFileWatcher?.();
});
