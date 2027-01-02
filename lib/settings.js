/**
 * Settings wiring for dsh-compaction-policy-engine.
 *
 * @module dsh-compaction-policy-engine/settings
 */

import z from '@deepseek-ai/schemastery';
import { isVolatile } from '@deepseek-ai/cosmokit';

/** The settings namespace this plugin owns. Must be lowercase-hyphenated. */
export const SETTINGS_NS = 'compaction-control';

/**
 * The cordis service through which the companion row hands its live document to
 * every engine that can see it (the host plane and each preset realm).
 */
export const POLICY_SERVICE = 'compactionControlPolicy';
/** Host service the preset-takeover row publishes its outcome under. */
export const PRESETS_SERVICE = 'compactionControlPresets';

const summaryToolResultLimitsSchema = z.object({
	thresholdChars: z.number().step(1).min(0).description('prune tool results longer than this many characters inside summary input'),
	headChars: z.number().step(1).min(0).description('leading characters kept when pruning a tool result'),
	tailChars: z.number().step(1).min(0).description('trailing characters kept when pruning a tool result'),
});

/**
 * Fields shared by the global default and every override layer.
 */
const layerFields = {
	threshold: z.number().description('compact at this fraction of the context window'),
	thresholdTokens: z
		.number()
		.step(1)
		.min(1)
		.description('compact at this many tokens of context; needs a route that declares a window'),
	retainTail: z.boolean().description('false for DSH 0.4.0 <recent-messages> quote mode, true for classic verbatim tail retention'),
	retain: z.number().description('verbatim tail to keep when retainTail is true, as a fraction of the context window'),
	retainTokens: z.number().step(1).min(1).description('verbatim tail to keep when retainTail is true, in tokens; must be below the threshold'),
	quoteRatio: z.number().description('fraction of context window quoted into <recent-messages> when retainTail is false'),
	quoteTokens: z.number().step(1).min(0).description('maximum tokens quoted into <recent-messages> when retainTail is false (0 disables quoting)'),
	quoteBeforeSummary: z.boolean().description('place <recent-messages> quote block before the summary instead of after'),
	includeFailedToolCalls: z.boolean().description('include failed tool calls inside <recent-messages> quotes'),
	summarizationModel: z.string().description('"auto", "auxiliary", or an explicit "provider/model"'),
	summarizationFallback: z
		.array(z.string())
		.description('ordered "provider/model" routes tried when the primary summarization route fails; strongest free first, paid last'),
	headroomTokens: z.number().step(1).min(0).description('tokens kept free below the threshold for the summary to be smaller than what it replaces'),
	maxTokens: z.number().step(1).min(1).description('cap on the generated summary length'),
	minSummaryTokens: z.number().step(1).min(1).description('minimum output token budget reserved for summarization'),
	maxSummaryOmissions: z.number().step(1).min(0).description('maximum consecutive summary omissions allowed'),
	maxPressureFailures: z.number().step(1).min(1).description('maximum consecutive pressure compaction failures before pausing'),
	summaryToolResultLimits: summaryToolResultLimitsSchema.description('character limits for pruning long tool results in summarization input'),
	compactionRetries: z.number().step(1).min(0).description('legacy alias for maxPressureFailures'),
	maxOverflowRetries: z.number().step(1).min(0).description('retries after a context overflow'),
};

/** One exact-target override: the shared fields plus the route it applies to. */
const modelLayer = z.object({
	provider: z.string().required(),
	model: z.string().required(),
	...layerFields,
});

/**
 * What the engine reports back: the policy it actually applies, written into a
 * volatile `runtime` cell the settings plane reads.
 */
export const runtimeSchema = z.object({
	threshold: z.number().description('the ratio the gate applies'),
	thresholdTokens: z.number().step(1).min(1).description('the absolute budget the gate applies'),
	retain: z.number().description('the tail ratio a compaction keeps'),
	retainTokens: z.number().step(1).min(1).description('the absolute tail a compaction keeps'),
	retainTail: z.boolean().description('whether classic verbatim tail retention (true) or 0.4.0 quote mode (false) is active'),
	auto: z.boolean().description('whether the pressure gate is armed'),
	source: z.string().description('which layer the engine resolved last'),
	fiber: z.string().description('the mount that reported'),
	preset: z.string().description('the agent preset whose realm the reporting engine serves'),
	presets: z.array(z.string()).description('agent presets whose compaction group now runs this engine'),
	updatedAt: z.number().description('Unix milliseconds of the report'),
});

/**
 * Unwrap the live cells a `.volatile()` field resolves to.
 */
export function plainConfig(value) {
	if (isVolatile(value)) return plainConfig(value.get());
	if (Array.isArray(value)) return value.map(plainConfig);
	if (value !== null && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, plainConfig(child)]));
	}
	return value;
}

/**
 * The policy document inside a companion config, with the engine's `runtime`
 * report left out.
 */
export function policyDocumentOf(config) {
	const plain = plainConfig(config ?? {});
	if (plain === null || typeof plain !== 'object' || Array.isArray(plain)) return plain;
	const { runtime, ...document } = plain;
	return document;
}
