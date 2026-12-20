import { USER_AGENT } from "./constants.mjs";
import { Storage, fetch } from "./deps.mjs";
import { UpstreamError } from "./llm.mjs";
import { log } from "./log.mjs";

/**
 * 主模型连不连得上（给「备用模型」用）。
 *
 * 在中国大陆，Gemini、ChatGPT、Claude、Grok 这些官方接口常常连不上：要么连接被重置，要么一直等到超时。
 * 设置了备用模型时，先花最多 3 秒探一下主模型的地址（任何 HTTP 回应都算连得上），连不上就直接用备用模型，
 * 省得每次都干等到超时。探测结果记在本地：连得上的 30 分钟内不再探，连不上的 10 分钟内直接用备用。
 */

const KEY = "SiriLLMReach";
const UP_MS = 30 * 60 * 1000;
const DOWN_MS = 10 * 60 * 1000;
const PROBE_SECONDS = 3;

const hostOf = url => /^https?:\/\/([^/?#]+)/i.exec(String(url ?? ""))?.[1]?.toLowerCase() ?? "";

const readAll = () => {
	const value = Storage.getItem(KEY, {});
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
};

const save = (host, entry) => {
	const all = readAll();
	all[host] = entry;
	Storage.setItem(KEY, all);
};

/**
 * 记下主模型连不上（请求失败之后调用），接下来 10 分钟直接用备用模型。
 * @param {{baseURL?:string}} cfg 主模型的配置
 * @param {number} [now] 现在的时间（毫秒）
 */
export function markDown(cfg, now = Date.now()) {
	const host = hostOf(cfg.baseURL);
	if (host) save(host, { down: now });
}

/**
 * 主模型的地址连不连得上：先看本地记录，过期了再探一次。
 * @param {{baseURL?:string,policy?:string}} cfg 主模型的配置
 * @param {number} [now] 现在的时间（毫秒）
 * @returns {Promise<boolean>} 连得上为 true
 */
export async function reachable(cfg, now = Date.now()) {
	const host = hostOf(cfg.baseURL);
	if (!host) return true;
	const entry = readAll()[host] ?? {};
	if (entry.down && now - entry.down < DOWN_MS) return false;
	if (entry.up && now - entry.up < UP_MS) return true;
	try {
		await fetch({ url: cfg.baseURL, method: "GET", headers: { "User-Agent": USER_AGENT }, timeout: PROBE_SECONDS, ...(cfg.policy && { policy: cfg.policy }) });
		save(host, { up: now });
		return true;
	} catch (error) {
		log.warn(`${host} 连不上（${error?.message ?? error}），这次用备用模型`);
		save(host, { down: now });
		return false;
	}
}

/** 服务商说「你所在的地区不能用」（Gemini 的 User location is not supported、OpenAI 的 unsupported_country_region_territory 等） */
const LOCATION = /location|region|country|territory|\u5730\u533a|\u56fd\u5bb6/i;
/** 超时：可能只是这次回答太慢，不算连不上（探测会处理一直连不上的情况） */
const TIMEOUT = /timed? ?out|timeout|\u8d85\u65f6/i;

/**
 * 这个错误是不是「主模型连不上」，该换备用模型。
 * @param {unknown} error 请求模型时捕获到的错误
 * @returns {"down"|"slow"|""} down：连不上或地区不支持（记下来，接下来直接用备用）；slow：超时（这次用备用，不记）；空串：别的错误（不换）
 */
export function unreachable(error) {
	if (!(error instanceof UpstreamError)) return "";
	if (error.status === undefined) return TIMEOUT.test(error.message) ? "slow" : "down";
	if (error.status === 451 || ([400, 403].includes(error.status) && LOCATION.test(error.message))) return "down";
	return "";
}
