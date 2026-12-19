import { USER_AGENT } from "./constants.mjs";
import { Storage, fetch } from "./deps.mjs";
import { log } from "./log.mjs";

/**
 * 本月用量和花费估算。
 *
 * - 每次调用模型、画图后，把服务商返回的 token 数按「服务商 + 模型」累加到本地（SiriLLMUsage），每月自动从零开始。
 * - 价格取自 models.dev 的公开数据（https://models.dev/api.json，美元 / 每百万 token），一周更新一次；
 *   models.dev 没收录的几个常用模型（主要是画图模型）用下面的内置价格。
 * - 汇率取自 open.er-api.com（以美元为基准），一天更新一次。
 * - 只显示换算后的金额，不显示 token 数。赠金、免费额度、联网搜索按次的费用、缓存折扣和高峰时段加价都不计算，所以只是估算。
 */

/** 可以选的货币 */
export const CURRENCIES = ["CNY", "USD", "GBP", "EUR", "HKD", "TWD", "JPY", "SGD", "AUD", "CAD", "KRW"];
/** 显示用的符号 */
const SYMBOLS = { CNY: "¥", USD: "$", GBP: "£", EUR: "€", HKD: "HK$", TWD: "NT$", JPY: "JP¥", SGD: "S$", AUD: "A$", CAD: "C$", KRW: "₩" };
/** 没有小数的货币 */
const WHOLE = new Set(["JPY", "KRW", "TWD"]);

const USAGE_KEY = "SiriLLMUsage";
const PRICE_KEY = "SiriLLMPrices";
const RATE_KEY = "SiriLLMRates";
export const PRICE_URL = "https://models.dev/api.json";
export const RATE_URL = "https://open.er-api.com/v6/latest/USD";
/** 价格一周更新一次，汇率一天更新一次 */
const PRICE_TTL = 7 * 24 * 3600 * 1000;
const RATE_TTL = 24 * 3600 * 1000;
/** 更新失败后，隔多久才再试（免得每次打开面板都卡在连不上的地址上） */
const RETRY_MS = 3600 * 1000;

/** 内置服务商对应 models.dev 里的服务商编号 */
const MODELS_DEV_ID = { gemini: "google", openai: "openai", claude: "anthropic", grok: "xai", deepseek: "deepseek" };

/**
 * models.dev 的 v1 数据里没有的模型（只在 v2 里收录的画图模型）。美元 / 每百万 token；perImage 是每张图的价格。
 * 数据抄自 models.dev 仓库里各模型的 TOML（2026 年 12 月），来源是各家官方价格页。
 */
const BUILTIN_PRICES = {
	"gemini-nano-banana-3": { input: 1.5, output: 7.5, image: 30 },
	"gemini-nano-banana-2.1": { input: 1.5, output: 7.5, image: 30 },
	"gpt-image-2.6-flare": { input: 5, output: 30, image: 30 },
	"grok-imagine-image-2.0": { input: 0, output: 0, perImage: 0.04 },
};

const monthOf = (now = new Date()) => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
const num = value => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0);

/**
 * 从服务商返回的 JSON 里取出 token 用量。认得 OpenAI Chat、Responses、Claude、Gemini 原生和 OpenAI 画图的写法。
 * @param {object} json 返回的 JSON
 * @returns {{input:number,output:number,imageTokens:number}|null} 输入、输出（含思考）、其中图片输出的 token 数；没有用量信息时为 null
 */
export function extractUsage(json) {
	if (!json || typeof json !== "object") return null;
	const meta = json.usageMetadata;
	if (meta && typeof meta === "object") {
		const details = Array.isArray(meta.candidatesTokensDetails) ? meta.candidatesTokensDetails : [];
		const imageTokens = details.filter(item => /image/i.test(item?.modality ?? "")).reduce((sum, item) => sum + num(item.tokenCount), 0);
		return { input: num(meta.promptTokenCount) + num(meta.toolUsePromptTokenCount), output: num(meta.candidatesTokenCount) + num(meta.thoughtsTokenCount), imageTokens };
	}
	const usage = json.usage;
	if (!usage || typeof usage !== "object") return null;
	// OpenAI 画图：input_tokens / output_tokens，输出全是图片
	const imageOnly = Array.isArray(json.data) && !json.choices && !json.output;
	const input = num(usage.prompt_tokens) || num(usage.input_tokens) + num(usage.cache_creation_input_tokens) + num(usage.cache_read_input_tokens);
	const output = num(usage.completion_tokens) || num(usage.output_tokens);
	if (!input && !output) return null;
	return { input, output, imageTokens: imageOnly ? output : 0 };
}

/**
 * 从响应体文本里取用量：普通 JSON，或流式（SSE）里最后一块带用量的数据。
 * @param {string} body 响应体
 * @returns {{input:number,output:number,imageTokens:number}|null} 用量；取不到时为 null
 */
export function usageFromBody(body) {
	try {
		if (!/^\s*(data|event):/.test(body)) return extractUsage(JSON.parse(body));
		let found = null;
		for (const line of body.split(/\r?\n/)) {
			const data = line.startsWith("data:") ? line.slice(5).trim() : "";
			if (!data || data === "[DONE]") continue;
			const usage = extractUsage(JSON.parse(data)) ?? extractUsage(JSON.parse(data).response);
			if (usage) found = usage;
		}
		return found;
	} catch {
		return null;
	}
}

/**
 * 从画图接口的响应体里取用量。响应体里有整张图的 base64，体积很大，所以不整份解析，只找出用量那一小段。
 * @param {string} body 响应体
 * @returns {{input:number,output:number,imageTokens:number}|null} 用量（输出的 token 都按图片算，Gemini 按返回的明细分）；取不到时为 null
 */
export function imageUsageFromBody(body) {
	for (const [field, wrap] of [
		["usageMetadata", value => ({ usageMetadata: value })],
		["usage", value => ({ usage: value, data: [] })],
	]) {
		const at = body.lastIndexOf(`"${field}"`);
		const start = at < 0 ? -1 : body.indexOf("{", at);
		if (start < 0) continue;
		let depth = 0;
		for (let index = start; index < body.length && index < start + 4000; index++) {
			const char = body[index];
			if (char === "{") depth++;
			else if (char === "}" && --depth === 0) {
				try {
					const usage = extractUsage(wrap(JSON.parse(body.slice(start, index + 1))));
					if (!usage) break;
					// Gemini 没给明细时，输出也按图片算（画图模型的输出几乎全是图片）
					return field === "usageMetadata" && !usage.imageTokens ? { ...usage, imageTokens: usage.output } : usage;
				} catch {
					break;
				}
			}
		}
	}
	return null;
}

/** 读本月的用量；跨月了就把上个月的挪到 prev，本月从零开始 */
function readUsage(now = new Date()) {
	const saved = Storage.getItem(USAGE_KEY, {});
	const usage = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
	const month = monthOf(now);
	if (usage.month === month && usage.items && typeof usage.items === "object") return usage;
	return { month, items: {}, ...(usage.month && usage.items && { prev: { month: usage.month, items: usage.items } }) };
}

/**
 * 记一次调用的用量。尽力而为：写不进存储也不影响回答。
 * @param {{provider?:string,model?:string,usage?:{input:number,output:number,imageTokens?:number}|null,images?:number}} entry 服务商、模型、token 用量；images 是没有 token 信息、按张计费的图片数
 * @param {Date} [now] 现在的时间，供测试注入
 */
export function recordUsage({ provider, model, usage, images = 0 }, now = new Date()) {
	if (!provider || !model || (!usage && !images)) return;
	try {
		const data = readUsage(now);
		const id = `${provider}|${model}`;
		const item = data.items[id] ?? { p: provider, m: model, i: 0, o: 0, g: 0, n: 0, c: 0 };
		item.i += num(usage?.input);
		item.o += num(usage?.output);
		item.g += num(usage?.imageTokens);
		item.n += usage ? 0 : num(images);
		item.c += 1;
		data.items[id] = item;
		Storage.setItem(USAGE_KEY, data);
	} catch (error) {
		log.warn(`记录用量失败：${error?.message ?? error}`);
	}
}

/** 清掉本月的用量（设置面板「清除统计」时一起清） */
export function resetUsage(now = new Date()) {
	Storage.setItem(USAGE_KEY, { month: monthOf(now), items: {} });
}

/**
 * 模型名的几种写法，按顺序去价格表里找：原样；去掉 models/、google/ 这类前缀；去掉日期和 -latest 后缀；
 * Gemini 去掉代号前的版本号（gemini-4-helium → gemini-helium）。
 * @param {string} model 模型名
 * @returns {string[]} 候选名称
 */
export function modelCandidates(model) {
	const base = String(model ?? "")
		.trim()
		.toLowerCase()
		.replace(/^models\//, "");
	const bare = base.replace(/^[a-z0-9-]+\//, "");
	const undated = bare.replace(/-(?:latest|\d{8}|\d{4}-\d{2}-\d{2}|\d{4})$/, "");
	const gemini = undated.replace(/^gemini-\d+(?:\.\d+)?-(?=[a-z])/, "gemini-");
	return [...new Set([base, bare, undated, gemini].filter(Boolean))];
}

/**
 * 把 models.dev 的 api.json 精简成 { 服务商编号: { 模型名: [输入价, 输出价] } }，只留有价格的模型。
 * @param {object} json api.json 的内容
 * @returns {Record<string, Record<string, [number, number]>>} 精简后的价格表
 */
export function compactPrices(json) {
	const out = {};
	for (const [providerId, provider] of Object.entries(json ?? {})) {
		const models = provider?.models;
		if (!models || typeof models !== "object") continue;
		for (const [modelId, model] of Object.entries(models)) {
			const cost = model?.cost;
			if (!cost || typeof cost.input !== "number" || typeof cost.output !== "number") continue;
			(out[providerId] ??= {})[modelId.toLowerCase()] = [cost.input, cost.output];
		}
	}
	return out;
}

/**
 * 查一个模型的价格（美元 / 每百万 token）：先查内置价格，再查 models.dev（先查这家服务商自己的，再查所有服务商）。
 * @param {string} provider 服务商（内置名称或 custom:编号）
 * @param {string} model 模型名
 * @param {Record<string, Record<string, [number, number]>>} [table] 精简后的 models.dev 价格表
 * @returns {{input:number,output:number,image?:number,perImage?:number}|null} 价格；查不到时为 null
 */
export function priceOf(provider, model, table = {}) {
	const names = modelCandidates(model);
	for (const name of names) if (Object.hasOwn(BUILTIN_PRICES, name)) return BUILTIN_PRICES[name];
	const own = table[MODELS_DEV_ID[provider]];
	for (const name of names) if (own?.[name]) return { input: own[name][0], output: own[name][1] };
	// 中转和自定义服务商：先找各家官方，再找其他收录了这个模型的服务商
	const order = [...Object.values(MODELS_DEV_ID), ...Object.keys(table)];
	for (const name of names) for (const id of order) if (table[id]?.[name]) return { input: table[id][name][0], output: table[id][name][1] };
	return null;
}

/**
 * 按货币格式化金额。
 * @param {number} amount 金额
 * @param {string} currency 货币代码
 * @returns {string} 如 ¥3.20
 */
export function formatMoney(amount, currency) {
	const symbol = SYMBOLS[currency] ?? `${currency} `;
	return `${symbol}${amount.toFixed(WHOLE.has(currency) ? 0 : 2)}`;
}

const readCache = key => {
	const value = Storage.getItem(key, {});
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
};

/**
 * 本月花费的估算（只读缓存，不发请求）。
 * @param {string} [currency] 货币代码，默认人民币
 * @param {Date} [now] 现在的时间，供测试注入
 * @returns {{month:string,currency:string,calls:number,usd:number|null,amount:number|null,text:string,missing:string[],priced:boolean}} text 是显示用的金额（还没有汇率时是空串）；missing 是查不到价格的模型
 */
export function usageSummary(currency = "CNY", now = new Date()) {
	const code = CURRENCIES.includes(currency) ? currency : "CNY";
	const usage = readUsage(now);
	const table = readCache(PRICE_KEY).prices ?? {};
	const missing = [];
	let usd = 0;
	let calls = 0;
	for (const item of Object.values(usage.items)) {
		calls += num(item.c);
		const price = priceOf(item.p, item.m, table);
		if (!price) {
			if (num(item.i) + num(item.o) + num(item.n) > 0) missing.push(item.m);
			continue;
		}
		const textOut = Math.max(0, num(item.o) - num(item.g));
		usd += (num(item.i) * price.input + textOut * price.output + num(item.g) * (price.image ?? price.output)) / 1e6 + num(item.n) * (price.perImage ?? 0);
	}
	const rate = code === "USD" ? 1 : num(readCache(RATE_KEY).rates?.[code]);
	// 本月还没用过：0 换成哪种货币都是 0，不用等汇率
	const amount = rate ? usd * rate : usd === 0 && missing.length === 0 ? 0 : null;
	return { month: usage.month, currency: code, calls, usd, amount, text: amount === null ? "" : formatMoney(amount, code), missing: [...new Set(missing)], priced: Boolean(readCache(PRICE_KEY).t) };
}

/**
 * 需要时更新价格表和汇率（各有缓存，过期才请求）。失败只记日志，沿用旧数据。
 * @param {{currency?:string,timeout?:number,policy?:string,force?:boolean}} [options] 货币、请求超时（秒）、策略组、是否忽略缓存
 * @returns {Promise<void>}
 */
/**
 * 价格表、汇率哪个需要更新：过期了、而且最近一小时没失败过。
 * @param {string} currency 货币代码
 * @param {boolean} force 忽略缓存
 * @returns {{prices:boolean,rates:boolean}} 两项各要不要请求
 */
function pricingNeeds(currency, force) {
	const now = Date.now();
	const stale = (cache, ttl) => force || !cache.t || now - cache.t > ttl;
	const recentlyFailed = cache => !force && cache.failed && now - cache.failed < RETRY_MS;
	const prices = readCache(PRICE_KEY);
	const rates = readCache(RATE_KEY);
	return {
		prices: stale(prices, PRICE_TTL) && !recentlyFailed(prices),
		rates: currency !== "USD" && (stale(rates, RATE_TTL) || !rates.rates?.[currency]) && !recentlyFailed(rates),
	};
}

/**
 * 面板要不要去更新价格：本月用过、而且价格表或汇率该更新了。本月没用过就不必联网。
 * @param {string} [currency] 货币代码
 * @param {Date} [now] 当前时间（测试用）
 * @returns {boolean} 要不要更新
 */
export function pricingStale(currency = "CNY", now = new Date()) {
	if (Object.keys(readUsage(now).items).length === 0) return false;
	const needs = pricingNeeds(CURRENCIES.includes(currency) ? currency : "CNY", false);
	return needs.prices || needs.rates;
}

export async function refreshPricing({ currency = "CNY", timeout = 8, policy, force = false } = {}) {
	const now = Date.now();
	const needs = pricingNeeds(currency, force);
	const get = async url => {
		const response = await fetch({ url, method: "GET", headers: { Accept: "application/json", "User-Agent": USER_AGENT }, timeout, ...(policy && { policy }) });
		if (response.status < 200 || response.status >= 300) throw new Error(`HTTP ${response.status}`);
		return JSON.parse(response.body);
	};
	const jobs = [];
	const prices = readCache(PRICE_KEY);
	if (needs.prices) {
		jobs.push(
			get(PRICE_URL).then(
				json => {
					const table = compactPrices(json);
					if (Object.keys(table).length === 0) throw new Error("价格表是空的");
					Storage.setItem(PRICE_KEY, { t: now, prices: table });
				},
				error => {
					log.warn(`更新价格表失败：${error?.message ?? error}`);
					Storage.setItem(PRICE_KEY, { ...prices, failed: now });
				},
			),
		);
	}
	const rates = readCache(RATE_KEY);
	if (needs.rates) {
		jobs.push(
			get(RATE_URL).then(
				json => {
					const picked = Object.fromEntries(CURRENCIES.filter(code => num(json?.rates?.[code])).map(code => [code, Number(json.rates[code])]));
					if (!picked[currency]) throw new Error(`汇率里没有 ${currency}`);
					Storage.setItem(RATE_KEY, { t: now, rates: picked });
				},
				error => {
					log.warn(`更新汇率失败：${error?.message ?? error}`);
					Storage.setItem(RATE_KEY, { ...rates, failed: now });
				},
			),
		);
	}
	await Promise.all(jobs);
}
