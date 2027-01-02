/**
 * Client-safe policy view for `dsh-compaction-policy-engine`.
 *
 * The session-header indicator answers "which policy is this conversation under,
 * and where will it fire?" from data the browser genuinely has: the resolved
 * settings document and the session's `contextPressure`/`modelSelection`
 * projections. That is a *view*, not the host's resolver — and `client.js` is
 * served verbatim and cannot import, so this module is inlined there (see the
 * drift test in `test/client-policy.test.js`).
 *
 * @module dsh-compaction-policy-engine/client-policy
 */

/** The only keys a policy layer may carry, in the order the panel lists them. */
export const LAYER_FIELDS = [
	'threshold',
	'thresholdTokens',
	'retainTail',
	'retain',
	'retainTokens',
	'quoteRatio',
	'quoteTokens',
	'quoteBeforeSummary',
	'includeFailedToolCalls',
	'headroomTokens',
	'maxTokens',
	'minSummaryTokens',
	'maxSummaryOmissions',
	'maxPressureFailures',
	'summaryToolResultLimits',
	'summarizationModel',
	'summarizationFallback',
];

/** The literal `auto` sentinel, meaning "inherit the conversation's own model". */
export const AUTO = 'auto';

/** The literal `auxiliary` sentinel, meaning "use DSH 0.4.0's auxiliaryModel service". */
export const AUXILIARY = 'auxiliary';

/** `compaction-basic`'s own default trigger ratio (DSH 0.4.0), shown when no layer states one. */
export const ENGINE_DEFAULT_THRESHOLD = 0.9;

/** `compaction-basic`'s own default verbatim tail retention ratio. */
export const ENGINE_DEFAULT_RETAIN = 0.16;

/** `compaction-basic`'s own default quote ratio (DSH 0.4.0). */
export const ENGINE_DEFAULT_QUOTE_RATIO = 0.16;

/** `compaction-basic`'s own default quote token cap (DSH 0.4.0). */
export const ENGINE_DEFAULT_QUOTE_TOKENS = 32768;

/**
 * Minimum room a compaction must free, mirrored from the host's `policy.js`.
 */
export const MIN_COMPACT_GAP_TOKENS = 8192;

/** True for a plain object (not null, not an array). */
function isPlainObject(value) {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The routed target a conversation is using, from its projection: the latest
 * durable request wins, falling back to the session's selected model.
 */
export function routeOf(modelSelection) {
	const candidate = modelSelection?.lastUsed ?? modelSelection?.next;
	if (!isPlainObject(candidate)) return undefined;
	const { provider, model } = candidate;
	if (typeof provider !== 'string' || provider.length === 0) return undefined;
	if (typeof model !== 'string' || model.length === 0) return undefined;
	return { provider, model };
}

/**
 * Split one resolved settings document into the override layers, most specific
 * first (`models[]` → `providers{}` → `default`), keeping only layers that
 * actually state a field.
 */
export function layersOf(value, user, target) {
	const override = Array.isArray(value?.models)
		? value.models.find((entry) => entry?.provider === target?.provider && entry?.model === target?.model)
		: undefined;
	const userOverride = Array.isArray(user?.models)
		? user.models.find((entry) => entry?.provider === target?.provider && entry?.model === target?.model)
		: undefined;
	const routeName = target?.provider;
	const route = routeName === undefined ? undefined : value?.providers?.[routeName];
	const userRoute = routeName === undefined ? undefined : user?.providers?.[routeName];
	return {
		routeName,
		layers: [
			{ kind: 'model', layer: override, user: userOverride !== undefined },
			{ kind: 'provider', layer: route, user: userRoute !== undefined },
			{ kind: 'default', layer: value?.default, user: user?.default !== undefined },
		],
	};
}

/**
 * Resolve the effective policy for one target out of a resolved settings
 * document, field by field (`models[]` → `providers{}` → `default`).
 */
export function resolveView(value, user, target) {
	const { routeName, layers } = layersOf(value, user, target);
	const pick = (field) => {
		for (const candidate of layers) {
			const declared = candidate.layer?.[field];
			if (declared !== undefined) {
				return { value: declared, source: candidate.kind, overridden: candidate.user };
			}
		}
		return { value: undefined, source: 'engine', overridden: false };
	};
	const pickForm = (ratioKey, tokensKey) => {
		for (const candidate of layers) {
			const layer = candidate.layer;
			if (layer === undefined) continue;
			if (layer[tokensKey] !== undefined) {
				return { value: layer[tokensKey], unit: 'tokens', source: candidate.kind, overridden: candidate.user };
			}
			if (layer[ratioKey] !== undefined) {
				return { value: layer[ratioKey], unit: 'ratio', source: candidate.kind, overridden: candidate.user };
			}
		}
		return { value: undefined, unit: 'ratio', source: 'engine', overridden: false };
	};
	const pickRetainTail = () => {
		for (const candidate of layers) {
			const layer = candidate.layer;
			if (layer === undefined) continue;
			if (layer.retainTail !== undefined) {
				return { value: layer.retainTail, source: candidate.kind, overridden: candidate.user };
			}
			if (
				layer.quoteRatio !== undefined ||
				layer.quoteTokens !== undefined ||
				layer.quoteBeforeSummary !== undefined ||
				layer.includeFailedToolCalls !== undefined
			) {
				return { value: false, source: candidate.kind, overridden: candidate.user };
			}
			if (layer.retain !== undefined || layer.retainTokens !== undefined) {
				return { value: true, source: candidate.kind, overridden: candidate.user };
			}
		}
		return { value: false, source: 'engine', overridden: false };
	};

	const threshold = pickForm('threshold', 'thresholdTokens');
	const retain = pickForm('retain', 'retainTokens');
	const retainTail = pickRetainTail();
	const quoteRatio = pick('quoteRatio');
	const quoteTokens = pick('quoteTokens');
	const quoteBeforeSummary = pick('quoteBeforeSummary');
	const includeFailedToolCalls = pick('includeFailedToolCalls');
	const maxTokens = pick('maxTokens');
	const minSummaryTokens = pick('minSummaryTokens');
	const maxSummaryOmissions = pick('maxSummaryOmissions');
	const maxPressureFailures = pick('maxPressureFailures');
	const summaryToolResultLimits = pick('summaryToolResultLimits');
	const summarization = pick('summarizationModel');
	const fallback = pick('summarizationFallback');
	const headroom = pick('headroomTokens');

	return {
		target,
		routeName,
		auto: value?.auto !== false,
		thresholdRatio: threshold.unit === 'ratio' ? threshold.value : undefined,
		retainRatio: retain.unit === 'ratio' ? retain.value : undefined,
		thresholdTokens: threshold.unit === 'tokens' ? threshold.value : undefined,
		retainTokens: retain.unit === 'tokens' ? retain.value : undefined,
		retainTail: retainTail.value,
		quoteRatio: quoteRatio.value,
		quoteTokens: quoteTokens.value,
		quoteBeforeSummary: quoteBeforeSummary.value,
		includeFailedToolCalls: includeFailedToolCalls.value,
		/** The winning declarations themselves, units included. */
		declared: { threshold, retain },
		maxTokens: maxTokens.value,
		minSummaryTokens: minSummaryTokens.value,
		maxSummaryOmissions: maxSummaryOmissions.value,
		maxPressureFailures: maxPressureFailures.value,
		summaryToolResultLimits: summaryToolResultLimits.value,
		summarizationModel: summarization.value ?? AUTO,
		/** The winning layer's ordered chain, or empty when no layer states one. */
		summarizationFallback: fallback.value ?? [],
		headroomTokens: headroom.value,
		source: {
			threshold: threshold.source,
			retain: retain.source,
			retainTail: retainTail.source,
			quoteRatio: quoteRatio.source,
			quoteTokens: quoteTokens.source,
			maxTokens: maxTokens.source,
			minSummaryTokens: minSummaryTokens.source,
			maxSummaryOmissions: maxSummaryOmissions.source,
			maxPressureFailures: maxPressureFailures.source,
			summarizationModel: summarization.source,
			summarizationFallback: fallback.source,
			headroomTokens: headroom.source,
		},
		/** Per-field provenance, including whether the user layer stated it. */
		fields: {
			threshold,
			retain,
			retainTail,
			quoteRatio,
			quoteTokens,
			maxTokens,
			minSummaryTokens,
			maxSummaryOmissions,
			maxPressureFailures,
			summarizationModel: summarization,
			summarizationFallback: fallback,
			headroomTokens: headroom,
		},
		/** Whether any layer for this target came from the user document. */
		overridden: layers.some((candidate) => candidate.user),
	};
}

/**
 * Token budgets implied by a view plus a context window, or null when either is
 * unknown: a ratio is a fraction of the adapter-declared window, not of the
 * conversation.
 */
export function budgetsOf(view, contextWindow) {
	const window = typeof contextWindow === 'number' && Number.isFinite(contextWindow) ? contextWindow : undefined;
	const tokensOf = (absolute, ratio, fallbackRatio) => {
		if (typeof absolute === 'number') return absolute;
		if (window === undefined) return null;
		const effective = typeof ratio === 'number' ? ratio : fallbackRatio;
		return Math.floor(window * effective);
	};
	const thresholdTokens = tokensOf(view.thresholdTokens, view.thresholdRatio, ENGINE_DEFAULT_THRESHOLD);
	const retainTokens = tokensOf(view.retainTokens, view.retainRatio, ENGINE_DEFAULT_RETAIN);
	const effectiveQuoteCap = typeof view.quoteTokens === 'number' ? view.quoteTokens : ENGINE_DEFAULT_QUOTE_TOKENS;
	const effectiveQuoteRatio = typeof view.quoteRatio === 'number' ? view.quoteRatio : ENGINE_DEFAULT_QUOTE_RATIO;
	const quoteTokens =
		window === undefined ? effectiveQuoteCap : Math.min(effectiveQuoteCap, Math.floor(window * effectiveQuoteRatio));
	return {
		thresholdTokens,
		retainTokens,
		quoteTokens,
		gapTokens: thresholdTokens === null || retainTokens === null ? null : thresholdTokens - retainTokens,
	};
}
