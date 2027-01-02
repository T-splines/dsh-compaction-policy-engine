/**
 * Compaction policy resolution for dsh-compaction-policy-engine.
 *
 * Three layers (global default / per-provider / per-model) are merged leaf-wise,
 * then resolved to one policy per routed target. Two units are accepted for the
 * two budget fields: a ratio of the adapter-declared window, or an absolute token
 * count. The token form is resolved through the window at apply time — which is
 * why a route that declares no window cannot honor one, and why that is a loud
 * failure rather than a silent fallback to the engine default.
 *
 * In DSH 0.4.0, `@deepseek-ai/dsh-compaction-basic` introduced `<recent-messages>`
 * quote mode (`retainTail: false`, default) alongside classic verbatim tail
 * retention (`retainTail: true`), plus `minSummaryTokens`, `maxSummaryOmissions`,
 * `maxPressureFailures`, `summaryToolResultLimits`, and `auxiliaryModel` routing.
 *
 * @module dsh-compaction-policy-engine/policy
 */

/** The literal `auto` sentinel, meaning "inherit the conversation's own model". */
export const AUTO = 'auto';

/** The literal `auxiliary` sentinel, meaning "delegate to DSH 0.4.0's auxiliaryModel service". */
export const AUXILIARY = 'auxiliary';

/** Default threshold ratio when a layer states none; matches DSH 0.4.0 compaction-basic. */
export const DEFAULT_THRESHOLD_RATIO = 0.9;

/** Default verbatim tail retention ratio (used when `retainTail: true`); matches compaction-basic. */
export const DEFAULT_RETAIN_RATIO = 0.16;

/** Default recent-messages quote ratio (used when `retainTail: false`); matches DSH 0.4.0. */
export const DEFAULT_QUOTE_RATIO = 0.16;

/** Default recent-messages quote token cap (used when `retainTail: false`); matches DSH 0.4.0. */
export const DEFAULT_QUOTE_TOKENS = 32768;

/** Default provider generation cap for the summarization call; matches DSH 0.4.0. */
export const DEFAULT_MAX_TOKENS = 65536;

/** Default reserve below the threshold; matches DSH 0.4.0. */
export const DEFAULT_HEADROOM_TOKENS = 32768;

/** Default minimum summary token budget; matches DSH 0.4.0. */
export const DEFAULT_MIN_SUMMARY_TOKENS = 16384;

/** Default max consecutive summary omissions before stopping; matches DSH 0.4.0. */
export const DEFAULT_MAX_SUMMARY_OMISSIONS = 3;

/** Default max pressure compaction failures before pausing; matches DSH 0.4.0. */
export const DEFAULT_MAX_PRESSURE_FAILURES = 3;

/** Overhead characters of the upstream tool-result truncation marker. */
export const PRUNE_MARKER_CHARS = 39;

/** Default tool-result pruning limits inside summarization input; matches DSH 0.4.0. */
export const DEFAULT_SUMMARY_TOOL_RESULT_LIMITS = Object.freeze({
	thresholdChars: 2048,
	headChars: 1536,
	tailChars: 448,
});

/**
 * Minimum room a compaction must free, in tokens: below this the summary can end
 * up no smaller than what it replaces (`summary is not smaller than the shadowed
 * content`), so the policy is reported as unworkable instead of tried forever.
 */
export const MIN_COMPACT_GAP_TOKENS = 8192;

/**
 * The sentinel meaning "inherit the reasoning effort of the route's own model",
 * used by the `summarizationModel` field.
 */
export const INHERIT_EFFORT = 'inherit';

/**
 * Summarizing is mechanical compression of text already in context, so the
 * summarization call always runs with thinking off; `pickThinkingOff` resolves
 * that from the route's own declared levels.
 */
export const THINKING_OFF = 'off';

/**
 * Aliases adapters use for the "do not think" level, in match order.
 */
const THINKING_OFF_ALIASES = ['off', 'none', 'disabled', 'no-thinking', 'nothinking'];

/**
 * Pick a route's "do not think" effort from the efforts it declares.
 *
 * @param efforts - `LlmReasoningEffortInfo[]` for the summarization route.
 * @returns the matching effort id, or undefined when the route offers none.
 */
export function pickThinkingOff(efforts) {
	if (!Array.isArray(efforts) || efforts.length === 0) return undefined;
	for (const alias of THINKING_OFF_ALIASES) {
		const match = efforts.find((effort) => effort?.id === alias);
		if (match !== undefined) return match.id;
	}
	return undefined;
}

/**
 * What the summarization call can actually be told about thinking, and what it
 * will therefore do.
 *
 * @param info - what `ctx.llm.resolveModelInfo(provider, model, signal)` resolved to.
 * @returns the resolved effort, whether the route can be told not to think, and
 *   the level ids it declares in order. Never throws.
 */
export function resolveSummarizationEffort(info) {
	if (info === undefined || info === null) {
		return { effort: undefined, control: 'unknown', offered: [] };
	}
	const reasoning = info.reasoning;
	if (reasoning === undefined || reasoning === null || reasoning === false) {
		return { effort: undefined, control: 'no-reasoning', offered: [] };
	}
	const efforts = reasoning.efforts;
	if (!Array.isArray(efforts) || efforts.length === 0) {
		return { effort: undefined, control: 'no-reasoning', offered: [] };
	}
	const offered = efforts.map((effort) => effort?.id).filter((id) => id !== undefined);
	const effort = pickThinkingOff(efforts);
	if (effort === undefined) {
		return { effort: undefined, control: 'no-off-level', offered };
	}
	return { effort, control: 'off', offered };
}

/** The only keys a layer may carry; anything else is a typo, not a silent no-op. */
const LAYER_KEYS = new Set([
	'threshold',
	'thresholdTokens',
	'summarizationModel',
	'summarizationFallback',
	'headroomTokens',
	'retainTail',
	'retain',
	'retainTokens',
	'quoteRatio',
	'quoteTokens',
	'quoteBeforeSummary',
	'includeFailedToolCalls',
	'maxTokens',
	'minSummaryTokens',
	'maxSummaryOmissions',
	'maxPressureFailures',
	'summaryToolResultLimits',
	'compactionRetries',
	'maxOverflowRetries',
	'replayFullConversation',
]);

/** Allowed keys inside `summaryToolResultLimits`. */
const TOOL_RESULT_LIMIT_KEYS = new Set(['thresholdChars', 'headChars', 'tailChars']);

/** The only keys the document root may carry. */
const ROOT_KEYS = new Set(['default', 'providers', 'models', 'auto']);

/** A configuration failure the operator can act on. */
export class CompactionConfigError extends Error {
	/**
	 * @param message - actionable description naming the offending field.
	 */
	constructor(message) {
		super(message);
		this.name = 'CompactionConfigError';
	}
}

/** Assert a value is a plain object (not null, not an array). */
function isPlainObject(value) {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A ratio must be a real number in (0, 1).
 */
function assertRatio(path, value) {
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		throw new CompactionConfigError(`${path} must be a number`);
	}
	if (value <= 0 || value >= 1) {
		const hint =
			value >= 1
				? `; for an absolute token budget use ${path}Tokens: ${value}`
				: '';
		throw new CompactionConfigError(`${path} must be greater than 0 and less than 1${hint}`);
	}
}

/**
 * An absolute budget is a whole number of tokens.
 */
function assertTokenBudget(path, value) {
	if (!Number.isInteger(value) || value < 1) {
		throw new CompactionConfigError(`${path} must be a positive whole number of tokens`);
	}
}

/**
 * Validate one budget field that has two units.
 */
function assertBudgetUnit(path, ratioKey, tokensKey, layer) {
	if (layer[tokensKey] !== undefined) {
		assertTokenBudget(`${path}.${tokensKey}`, layer[tokensKey]);
		return;
	}
	if (layer[ratioKey] !== undefined) assertRatio(`${path}.${ratioKey}`, layer[ratioKey]);
}

/** Assert a positive integer field. */
function assertPositiveInt(path, value) {
	if (!Number.isInteger(value) || value < 1) {
		throw new CompactionConfigError(`${path} must be a positive integer`);
	}
}

/** Assert a non-negative integer field. */
function assertNonNegativeInt(path, value) {
	if (!Number.isInteger(value) || value < 0) {
		throw new CompactionConfigError(`${path} must be a non-negative integer`);
	}
}

/** Assert a boolean field. */
function assertBoolean(path, value) {
	if (typeof value !== 'boolean') {
		throw new CompactionConfigError(`${path} must be a boolean`);
	}
}

/**
 * Validate `summaryToolResultLimits`: `{ thresholdChars, headChars, tailChars }`.
 * Upstream requires `headChars + 39 + tailChars <= thresholdChars`.
 */
function assertSummaryToolResultLimits(path, value) {
	if (!isPlainObject(value)) {
		throw new CompactionConfigError(`${path} must be a mapping with thresholdChars, headChars, and tailChars`);
	}
	for (const key of Object.keys(value)) {
		if (!TOOL_RESULT_LIMIT_KEYS.has(key)) {
			throw new CompactionConfigError(
				`${path}: unknown field "${key}"; known fields are ${[...TOOL_RESULT_LIMIT_KEYS].join(', ')}`,
			);
		}
	}
	const thresholdChars = value.thresholdChars ?? DEFAULT_SUMMARY_TOOL_RESULT_LIMITS.thresholdChars;
	const headChars = value.headChars ?? DEFAULT_SUMMARY_TOOL_RESULT_LIMITS.headChars;
	const tailChars = value.tailChars ?? DEFAULT_SUMMARY_TOOL_RESULT_LIMITS.tailChars;
	assertNonNegativeInt(`${path}.thresholdChars`, thresholdChars);
	assertNonNegativeInt(`${path}.headChars`, headChars);
	assertNonNegativeInt(`${path}.tailChars`, tailChars);
	if (headChars + PRUNE_MARKER_CHARS + tailChars > thresholdChars) {
		throw new CompactionConfigError(
			`${path}: headChars (${headChars}) + ${PRUNE_MARKER_CHARS} + tailChars (${tailChars}) ` +
				`must not exceed thresholdChars (${thresholdChars})`,
		);
	}
}

/**
 * A summarization model is `auto`, `auxiliary`, or an explicit `provider/model`.
 */
function assertModelRef(path, value) {
	if (typeof value !== 'string' || value.length === 0) {
		throw new CompactionConfigError(`${path} must be a non-empty string`);
	}
	if (value === AUTO || value === AUXILIARY) return;
	const slash = value.indexOf('/');
	if (slash <= 0 || slash === value.length - 1) {
		throw new CompactionConfigError(
			`${path} must be "${AUTO}", "${AUXILIARY}", or "provider/model", got "${value}"`,
		);
	}
}

/**
 * A summarization fallback chain is an ordered list of explicit `provider/model` refs.
 */
function assertFallbackChain(path, value) {
	if (!Array.isArray(value)) {
		throw new CompactionConfigError(`${path} must be a list of "provider/model" refs; got ${typeof value}`);
	}
	const seen = new Set();
	for (const [index, entry] of value.entries()) {
		const entryPath = `${path}[${index}]`;
		if (typeof entry !== 'string' || entry.length === 0) {
			throw new CompactionConfigError(`${entryPath} must be a non-empty string`);
		}
		assertModelRef(entryPath, entry);
		if (entry === AUTO || entry === AUXILIARY) {
			throw new CompactionConfigError(
				`${entryPath} is "${entry}"; a fallback must name an explicit "provider/model" — ` +
					`"${entry}" is only valid for the primary summarizationModel field.`,
			);
		}
		if (seen.has(entry)) {
			throw new CompactionConfigError(
				`${entryPath} repeats "${entry}"; a fallback chain is tried in order, so a repeat would ` +
					're-send the whole summary prompt to a route that already failed in this attempt.',
			);
		}
		seen.add(entry);
	}
}

function validateLayer(layer, path) {
	if (!isPlainObject(layer)) throw new CompactionConfigError(`${path} must be a mapping`);
	for (const key of Object.keys(layer)) {
		if (!LAYER_KEYS.has(key)) {
			throw new CompactionConfigError(
				`${path}: unknown field "${key}"; known fields are ${[...LAYER_KEYS].join(', ')}`,
			);
		}
	}
	assertBudgetUnit(path, 'threshold', 'thresholdTokens', layer);
	assertBudgetUnit(path, 'retain', 'retainTokens', layer);
	if (layer.retainTail !== undefined) assertBoolean(`${path}.retainTail`, layer.retainTail);
	if (layer.quoteRatio !== undefined) assertRatio(`${path}.quoteRatio`, layer.quoteRatio);
	if (layer.quoteTokens !== undefined) assertNonNegativeInt(`${path}.quoteTokens`, layer.quoteTokens);
	if (layer.quoteBeforeSummary !== undefined) assertBoolean(`${path}.quoteBeforeSummary`, layer.quoteBeforeSummary);
	if (layer.includeFailedToolCalls !== undefined) assertBoolean(`${path}.includeFailedToolCalls`, layer.includeFailedToolCalls);
	if (layer.maxTokens !== undefined) assertPositiveInt(`${path}.maxTokens`, layer.maxTokens);
	if (layer.minSummaryTokens !== undefined) assertPositiveInt(`${path}.minSummaryTokens`, layer.minSummaryTokens);
	if (layer.maxSummaryOmissions !== undefined) assertNonNegativeInt(`${path}.maxSummaryOmissions`, layer.maxSummaryOmissions);
	if (layer.maxPressureFailures !== undefined) assertPositiveInt(`${path}.maxPressureFailures`, layer.maxPressureFailures);
	if (layer.summaryToolResultLimits !== undefined) {
		assertSummaryToolResultLimits(`${path}.summaryToolResultLimits`, layer.summaryToolResultLimits);
	}
	if (layer.headroomTokens !== undefined) assertNonNegativeInt(`${path}.headroomTokens`, layer.headroomTokens);
	if (layer.compactionRetries !== undefined) assertNonNegativeInt(`${path}.compactionRetries`, layer.compactionRetries);
	if (layer.replayFullConversation !== undefined) assertBoolean(`${path}.replayFullConversation`, layer.replayFullConversation);
	if (layer.maxOverflowRetries !== undefined) assertNonNegativeInt(`${path}.maxOverflowRetries`, layer.maxOverflowRetries);
	if (layer.summarizationModel !== undefined) assertModelRef(`${path}.summarizationModel`, layer.summarizationModel);
	if (layer.summarizationFallback !== undefined) assertFallbackChain(`${path}.summarizationFallback`, layer.summarizationFallback);
}

/**
 * Validate the whole document and freeze it.
 * @param config - untrusted plugin configuration.
 * @returns a detached, deeply frozen config document.
 */
export function resolveConfig(config = {}) {
	if (!isPlainObject(config)) throw new CompactionConfigError('compaction-control config must be a mapping');
	for (const key of Object.keys(config)) {
		if (!ROOT_KEYS.has(key)) {
			throw new CompactionConfigError(
				`unknown top-level field "${key}"; known fields are ${[...ROOT_KEYS].join(', ')}`,
			);
		}
	}
	if (config.auto !== undefined && typeof config.auto !== 'boolean') {
		throw new CompactionConfigError('auto must be a boolean');
	}

	const defaults = config.default ?? {};
	validateLayer(defaults, 'default');

	const providers = config.providers ?? {};
	if (!isPlainObject(providers)) throw new CompactionConfigError('providers must be a mapping of route name to policy');
	for (const [route, layer] of Object.entries(providers)) validateLayer(layer, `providers.${route}`);

	const models = config.models ?? [];
	if (!Array.isArray(models)) throw new CompactionConfigError('models must be a list');
	const seenTargets = new Set();
	models.forEach((entry, index) => {
		const path = `models[${index}]`;
		if (!isPlainObject(entry)) throw new CompactionConfigError(`${path} must be a mapping`);
		if (typeof entry.provider !== 'string' || entry.provider.length === 0) {
			throw new CompactionConfigError(`${path}.provider must be a non-empty string`);
		}
		if (typeof entry.model !== 'string' || entry.model.length === 0) {
			throw new CompactionConfigError(`${path}.model must be a non-empty string`);
		}
		const rest = { ...entry };
		delete rest.provider;
		delete rest.model;
		validateLayer(rest, path);
		const key = `${entry.provider}\u0000${entry.model}`;
		if (seenTargets.has(key)) {
			throw new CompactionConfigError(`${path}: duplicate override for ${entry.provider}/${entry.model}`);
		}
		seenTargets.add(key);
	});

	return deepFreeze({
		auto: config.auto ?? true,
		default: { ...defaults },
		providers: { ...providers },
		models: models.map((entry) => ({ ...entry })),
	});
}

/** Recursively freeze a value so callers cannot mutate resolved policy. */
function deepFreeze(value) {
	if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
	Object.freeze(value);
	for (const key of Object.keys(value)) deepFreeze(value[key]);
	return value;
}

/**
 * Find the layer stack that applies to one routed target, highest precedence first.
 */
function layersFor(config, target) {
	const override = config.models.find(
		(entry) => entry.provider === target.provider && entry.model === target.model,
	);
	return {
		override,
		route: config.providers[target.provider],
		fallback: config.default,
	};
}

/**
 * Resolve the first layer that states a given field.
 */
function pick(layers, key) {
	for (const layer of [layers.override, layers.route, layers.fallback]) {
		const value = layer?.[key];
		if (value !== undefined) return value;
	}
	return undefined;
}

/** The layer names, highest precedence first, for provenance reporting. */
const LAYER_NAMES = [
	['override', 'model'],
	['route', 'provider'],
	['fallback', 'default'],
];

/**
 * Resolve the first layer that states a field in *either* unit, returning both
 * forms so callers can order and report them.
 */
function pickForm(layers, ratioKey, tokensKey) {
	for (const [slot, name] of LAYER_NAMES) {
		const layer = layers[slot];
		if (layer === undefined) continue;
		if (layer[tokensKey] !== undefined) return { value: layer[tokensKey], unit: 'tokens', layer: name };
		if (layer[ratioKey] !== undefined) return { value: layer[ratioKey], unit: 'ratio', layer: name };
	}
	return { value: undefined, unit: 'ratio', layer: 'engine' };
}

/**
 * Resolve whether classic verbatim tail retention (`retainTail: true`) or
 * DSH 0.4.0 `<recent-messages>` quote mode (`retainTail: false`) applies.
 *
 * Precedence:
 *   1. An explicit `retainTail` boolean in the highest layer that sets it.
 *   2. If a layer sets any quote-mode field (`quoteRatio`, `quoteTokens`,
 *      `quoteBeforeSummary`, `includeFailedToolCalls`), infer `false`.
 *   3. If a layer sets `retain` or `retainTokens`, infer `true` so existing
 *      0.5.x configs keep their configured verbatim tail seamlessly.
 *   4. Otherwise `false` (DSH 0.4.0 native `<recent-messages>` quote mode).
 */
function resolveRetainTail(layers) {
	for (const [slot, name] of LAYER_NAMES) {
		const layer = layers[slot];
		if (layer === undefined) continue;
		if (layer.retainTail !== undefined) return { value: layer.retainTail, layer: name, inferred: false };
		if (
			layer.quoteRatio !== undefined ||
			layer.quoteTokens !== undefined ||
			layer.quoteBeforeSummary !== undefined ||
			layer.includeFailedToolCalls !== undefined
		) {
			return { value: false, layer: name, inferred: true };
		}
		if (layer.retain !== undefined || layer.retainTokens !== undefined) {
			return { value: true, layer: name, inferred: true };
		}
	}
	return { value: false, layer: 'engine', inferred: true };
}

/**
 * Report every layer that states one budget field in both units.
 */
function shadowedUnits(layers) {
	const messages = [];
	for (const [slot, name] of LAYER_NAMES) {
		const layer = layers[slot];
		if (layer === undefined) continue;
		for (const [ratioKey, tokensKey] of [
			['threshold', 'thresholdTokens'],
			['retain', 'retainTokens'],
		]) {
			if (layer[ratioKey] === undefined || layer[tokensKey] === undefined) continue;
			messages.push(
				`${name}: ${tokensKey} (${layer[tokensKey]}) wins over ${ratioKey} (${layer[ratioKey]}); ` +
					'the two are the same setting in two units, so remove the one you did not mean',
			);
		}
	}
	return messages;
}

/**
 * Overlay one settings section on the composition document, leaf-wise and
 * per-field: a layer the section does not restate survives the user's first
 * edit instead of being dropped. Arrays replace whole.
 */
export function overlayDocument(base, section) {
	if (section === undefined) return base;
	if (!isPlainObject(base) || !isPlainObject(section)) return section;
	const merged = { ...base };
	for (const [key, value] of Object.entries(section)) {
		merged[key] = key in merged ? overlayDocument(merged[key], value) : value;
	}
	return merged;
}

/**
 * Parse a model reference into an explicit provider/model pair.
 * @param value - `auto`, `auxiliary`, an explicit `provider/model`, or undefined.
 * @returns the explicit pair, or undefined for `auto`/`auxiliary`/absent.
 */
function modelRefToTarget(value) {
	if (value === undefined || value === AUTO || value === AUXILIARY) return undefined;
	const slash = value.indexOf('/');
	return { provider: value.slice(0, slash), model: value.slice(slash + 1) };
}

/**
 * Resolve the effective policy for one routed conversation target: per-model
 * beats per-provider beats global, per field, in either unit.
 */
export function resolvePolicy(config, target, contextWindow) {
	const layers = layersFor(config, target);
	const window = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : undefined;

	const threshold = pickForm(layers, 'threshold', 'thresholdTokens');
	const retain = pickForm(layers, 'retain', 'retainTokens');
	const retainTailInfo = resolveRetainTail(layers);
	const retainTail = retainTailInfo.value;

	const deferred = [];
	const budgetOf = (declaration, defaultRatio, tokensKey, trackDeferred = true) => {
		if (declaration.unit === 'tokens') {
			if (window === undefined) {
				if (trackDeferred) deferred.push(tokensKey);
				return { ratio: defaultRatio, tokens: undefined };
			}
			return { ratio: declaration.value / window, tokens: declaration.value };
		}
		const ratio = declaration.value ?? defaultRatio;
		return { ratio, tokens: window === undefined ? undefined : Math.floor(window * ratio) };
	};

	const thresholdBudget = budgetOf(threshold, DEFAULT_THRESHOLD_RATIO, 'thresholdTokens', true);
	const retainBudget = budgetOf(retain, DEFAULT_RETAIN_RATIO, 'retainTokens', retainTail);

	// Ordering check only applies when verbatim tail retention is active (`retainTail: true`).
	if (retainTail && deferred.length === 0) {
		const describe = (budget) =>
			budget.tokens === undefined ? `${budget.ratio}` : `${budget.tokens} tokens (${budget.ratio})`;
		const inverted =
			window === undefined
				? retainBudget.ratio >= thresholdBudget.ratio
				: retainBudget.tokens >= thresholdBudget.tokens;
		if (inverted) {
			throw new CompactionConfigError(
				`retain (${describe(retainBudget)}) must be less than threshold (${describe(thresholdBudget)}) for ${target.provider}/${target.model}`,
			);
		}
	}

	const maxTokens = pick(layers, 'maxTokens') ?? DEFAULT_MAX_TOKENS;
	const minSummaryTokens = pick(layers, 'minSummaryTokens');
	if (minSummaryTokens !== undefined && minSummaryTokens > maxTokens) {
		throw new CompactionConfigError(
			`minSummaryTokens (${minSummaryTokens}) must not exceed maxTokens (${maxTokens}) for ${target.provider}/${target.model}`,
		);
	}

	const rawToolLimits = pick(layers, 'summaryToolResultLimits');
	const summaryToolResultLimits =
		rawToolLimits === undefined
			? undefined
			: {
					thresholdChars: rawToolLimits.thresholdChars ?? DEFAULT_SUMMARY_TOOL_RESULT_LIMITS.thresholdChars,
					headChars: rawToolLimits.headChars ?? DEFAULT_SUMMARY_TOOL_RESULT_LIMITS.headChars,
					tailChars: rawToolLimits.tailChars ?? DEFAULT_SUMMARY_TOOL_RESULT_LIMITS.tailChars,
				};

	const warnings = [];
	if (retainTail && window !== undefined) {
		const gap = thresholdBudget.tokens - retainBudget.tokens;
		if (gap < MIN_COMPACT_GAP_TOKENS) {
			warnings.push(
				`threshold (${thresholdBudget.tokens}) leaves only ${gap} tokens above retain (${retainBudget.tokens}), ` +
					`below the ${MIN_COMPACT_GAP_TOKENS}-token minimum a summary needs to be smaller than the region it replaces`,
			);
		}
	}
	for (const shadow of shadowedUnits(layers)) warnings.push(shadow);

	const summarizationModel = pick(layers, 'summarizationModel') ?? AUTO;
	const summarizationTarget = modelRefToTarget(summarizationModel);
	let summarizationFallback = (pick(layers, 'summarizationFallback') ?? []).map(modelRefToTarget);
	const primary = summarizationTarget ?? { provider: target.provider, model: target.model };
	if (summarizationModel !== AUXILIARY) {
		summarizationFallback = summarizationFallback.filter((entry, index) => {
			const isPrimary = entry.provider === primary.provider && entry.model === primary.model;
			if (isPrimary) {
				warnings.push(
					`summarizationFallback[${index}] (${entry.provider}/${entry.model}) is the primary summarization route; it was skipped, ` +
						'because retrying the route that just failed re-sends the whole summary prompt for nothing.',
				);
			}
			return !isPrimary;
		});
	}

	const declaredCompactionRetries = pick(layers, 'compactionRetries');
	const declaredMaxPressureFailures = pick(layers, 'maxPressureFailures');
	const maxPressureFailures =
		declaredMaxPressureFailures ??
		(declaredCompactionRetries !== undefined ? Math.max(1, declaredCompactionRetries) : DEFAULT_MAX_PRESSURE_FAILURES);

	const quoteRatio = pick(layers, 'quoteRatio');
	const quoteTokens = pick(layers, 'quoteTokens');
	const effectiveQuoteRatio = quoteRatio ?? DEFAULT_QUOTE_RATIO;
	const effectiveQuoteTokens = quoteTokens ?? DEFAULT_QUOTE_TOKENS;
	const resolvedQuoteBudget =
		window === undefined
			? effectiveQuoteTokens
			: Math.min(effectiveQuoteTokens, Math.floor(window * effectiveQuoteRatio));

	return deepFreeze({
		target: { provider: target.provider, model: target.model },
		window,
		thresholdRatio: thresholdBudget.ratio,
		retainRatio: retainBudget.ratio,
		thresholdTokens: thresholdBudget.tokens,
		retainTokens: retainBudget.tokens,
		retainTail,
		quoteRatio,
		quoteTokens,
		resolvedQuoteTokens: resolvedQuoteBudget,
		quoteBeforeSummary: pick(layers, 'quoteBeforeSummary'),
		includeFailedToolCalls: pick(layers, 'includeFailedToolCalls'),
		/** Which units the winning layers stated, and where they came from. */
		absolute: { threshold: threshold.unit === 'tokens', retain: retain.unit === 'tokens' },
		/** Absolute fields that could not be converted for want of a window. */
		deferred,
		warnings,
		maxTokens,
		minSummaryTokens,
		maxSummaryOmissions: pick(layers, 'maxSummaryOmissions'),
		summaryToolResultLimits,
		/** Left undefined when no layer states one, so the parent's own default stands. */
		headroomTokens: pick(layers, 'headroomTokens'),
		compactionRetries: declaredCompactionRetries ?? 1,
		maxPressureFailures,
		maxOverflowRetries: pick(layers, 'maxOverflowRetries') ?? 1,
		replayFullConversation: pick(layers, 'replayFullConversation') ?? false,
		summarizationTarget,
		summarizationModel,
		/** Ordered fallback routes, already checked against `summarizationTarget`. */
		summarizationFallback,
		source: {
			override: layers.override !== undefined,
			route: layers.route !== undefined,
			fallback: true,
			threshold: { layer: threshold.layer, unit: threshold.unit },
			retain: { layer: retain.layer, unit: retain.unit },
			retainTail: { layer: retainTailInfo.layer, inferred: retainTailInfo.inferred },
		},
	});
}

/**
 * Translate one resolved policy into the flat shape the parent engine consumes,
 * naming only the fields this plugin owns (the caller seeds the rest from the
 * parent's own resolved defaults).
 */
export function toBasicConfig(policy) {
	const config = {
		maxTokens: policy.maxTokens,
		compactionRetries: policy.compactionRetries,
		maxPressureFailures: policy.maxPressureFailures,
		maxOverflowRetries: policy.maxOverflowRetries,
		retainTail: policy.retainTail,
		summarizationProvider: policy.summarizationTarget?.provider ?? '',
		summarizationModel: policy.summarizationTarget?.model ?? '',
	};
	if (policy.headroomTokens !== undefined) config.headroomTokens = policy.headroomTokens;
	if (policy.minSummaryTokens !== undefined) config.minSummaryTokens = policy.minSummaryTokens;
	if (policy.maxSummaryOmissions !== undefined) config.maxSummaryOmissions = policy.maxSummaryOmissions;
	if (policy.summaryToolResultLimits !== undefined) {
		config.summaryToolResultLimits = { ...policy.summaryToolResultLimits };
	}
	if (policy.absolute.threshold && policy.window !== undefined) {
		config.thresholdRatio = (policy.thresholdTokens + 0.5) / policy.window;
	} else {
		config.thresholdRatio = policy.thresholdRatio;
	}
	if (policy.retainTail) {
		if (policy.absolute.retain && policy.retainTokens !== undefined) {
			config.retainTokens = policy.retainTokens;
		} else {
			config.retainRatio = policy.retainRatio;
		}
	} else {
		// In DSH 0.4.0 quote mode (`retainTail: false`), keep `retainRatio` valid for
		// schema satisfaction while forwarding all quote knobs.
		config.retainRatio = policy.retainRatio;
		if (policy.quoteRatio !== undefined) config.quoteRatio = policy.quoteRatio;
		if (policy.quoteTokens !== undefined) config.quoteTokens = policy.quoteTokens;
		if (policy.quoteBeforeSummary !== undefined) config.quoteBeforeSummary = policy.quoteBeforeSummary;
		if (policy.includeFailedToolCalls !== undefined) config.includeFailedToolCalls = policy.includeFailedToolCalls;
	}
	return config;
}
