import assert from "node:assert/strict";
import { test } from "node:test";
import { setInput, surge } from "./surge-global.mjs";
import { KEEP_CHATS, clearChats, describeChats, readChats, recordChat } from "../src/chats.mjs";
import { featureArgs, fillPlaceholders, resolveConfig } from "../src/config.mjs";
import { ENTRY_PATH, OAUTH_HOST } from "../src/constants.mjs";
import { run } from "../src/main.mjs";
import { RATE_URL, extractUsage, formatMoney, imageUsageFromBody, modelCandidates, priceOf, pricingStale, recordUsage, refreshPricing, usageFromBody, usageSummary } from "../src/usage.mjs";
import { route } from "../src/web.mjs";
import { argString, composeBody, joinDeltas, parseFrames, reply, siriBody, startUpstream } from "./helpers.mjs";
import { openPanel } from "./panel-harness.mjs";

const openaiReply = (content, usage) => ({ choices: [{ message: { role: "assistant", content } }], ...(usage && { usage }) });
const relayArgs = (up, extra = {}) => ({ Provider: "relay", RelayURL: `${up.url}/v1`, RelayModel: "m-1", RelayKey: "k-123", ...extra });

async function trigger({ args, body = siriBody([{ type: "text", text: "嘿Siri你好" }]) }) {
	surge.done.length = 0;
	setInput({ body, argument: argString(args) });
	await run();
	assert.equal(surge.done.length, 1);
	assert.deepEqual(surge.blocked, [], "测试不能访问外网");
	const frames = parseFrames(surge.done[0].response.body);
	const added = frames.find(frame => JSON.stringify(frame.data).includes("continue_url"));
	return { frames, ...joinDeltas(frames), continueUrl: /"continue_url":"([^"]+)"/.exec(JSON.stringify(added.data))?.[1] };
}

// ---------- 用量 ----------

test("extractUsage：认得 OpenAI Chat、Responses / Claude、Gemini 原生（思考和图片 token 都算进输出）", () => {
	assert.deepEqual(extractUsage({ usage: { prompt_tokens: 10, completion_tokens: 20 } }), { input: 10, output: 20, imageTokens: 0 });
	assert.deepEqual(extractUsage({ usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 5 } }), { input: 12, output: 3, imageTokens: 0 });
	assert.deepEqual(extractUsage({ usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 60 } }), { input: 100, output: 100, imageTokens: 0 });
	const image = extractUsage({ usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1300, candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1290 }, { modality: "TEXT", tokenCount: 10 }] } });
	assert.equal(image.imageTokens, 1290);
	assert.equal(extractUsage({ choices: [] }), null);
	assert.equal(extractUsage(null), null);
});

test("usageFromBody：普通 JSON 和流式（SSE，取最后一个带用量的事件）都行；图片返回只找最后那段用量，不解析整个大响应", () => {
	assert.deepEqual(usageFromBody(JSON.stringify(openaiReply("hi", { prompt_tokens: 3, completion_tokens: 4 }))), { input: 3, output: 4, imageTokens: 0 });
	const sse = ['data: {"choices":[{"delta":{"content":"a"}}]}', 'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":6}}', "data: [DONE]"].join("\n\n");
	assert.deepEqual(usageFromBody(sse), { input: 5, output: 6, imageTokens: 0 });
	assert.equal(usageFromBody("不是 JSON"), null);
	const big = `{"candidates":[{"content":{"parts":[{"inlineData":{"data":"${"A".repeat(5000)}"}}]}}],"usageMetadata":{"promptTokenCount":9,"candidatesTokenCount":1290,"candidatesTokensDetails":[{"modality":"IMAGE","tokenCount":1290}]}}`;
	assert.deepEqual(imageUsageFromBody(big), { input: 9, output: 1290, imageTokens: 1290 });
});

test("价格：模型名去掉前缀、日期和版本号再查；Gemini 先查 Google 的价格；画图模型用内置价格；查不到返回 null", () => {
	assert.ok(modelCandidates("models/gemini-4-helium").includes("gemini-helium"));
	assert.ok(modelCandidates("deepseek/deepseek-flash-20261001").includes("deepseek-flash"));
	const table = { google: { "gemini-helium": [1.5, 7.5] }, other: { "gemini-helium": [9, 9], "m-1": [1, 2] } };
	assert.deepEqual(priceOf("gemini", "gemini-4-helium", table), { input: 1.5, output: 7.5 });
	assert.deepEqual(priceOf("relay", "m-1", table), { input: 1, output: 2 }, "中转：哪家收录了就用哪家的");
	assert.equal(priceOf("gemini", "gemini-nano-banana-3", {}).image, 30);
	assert.equal(priceOf("grok", "grok-imagine-image-2.0", {}).perImage, 0.04);
	assert.equal(priceOf("relay", "没有这个模型", table), null);
	assert.equal(formatMoney(1.234, "GBP"), "£1.23");
	assert.match(formatMoney(1234.5, "JPY"), /1235$/, "日元不要小数");
});

test("本月花费：按 token 数和价格算成美元，再按汇率换成选的货币；跨月自动清零；没用过时是 0、不用联网", () => {
	surge.reset();
	const now = new Date(2026, 11, 19);
	assert.equal(usageSummary("GBP", now).text, "£0.00");
	assert.equal(pricingStale("GBP", now), false, "本月没用过，不必下载价格");
	surge.store.set("SiriLLMRates", JSON.stringify({ t: Date.now(), rates: { GBP: 0.8, CNY: 7 } }));
	recordUsage({ provider: "gemini", model: "gemini-4-helium", usage: { input: 1_000_000, output: 200_000, imageTokens: 0 } }, now);
	recordUsage({ provider: "gemini", model: "gemini-nano-banana-3", usage: { input: 0, output: 100_000, imageTokens: 100_000 } }, now);
	recordUsage({ provider: "relay", model: "神秘模型", usage: { input: 10, output: 10, imageTokens: 0 } }, now);
	const gbp = usageSummary("GBP", now);
	// 1.5 + 0.2×7.5 = 3 美元；画图 0.1×30 = 3 美元；合计 6 美元 × 0.8
	assert.equal(gbp.usd, 6);
	assert.equal(gbp.text, "£4.80");
	assert.equal(gbp.calls, 3);
	assert.deepEqual(gbp.missing, ["神秘模型"]);
	assert.equal(usageSummary("CNY", now).text, "¥42.00");
	assert.equal(pricingStale("GBP", now), false, "价格和汇率都是新的");
	assert.equal(usageSummary("EUR", now).text, "", "没有这种货币的汇率，就先不显示");
	assert.equal(pricingStale("EUR", now), true);
	assert.equal(usageSummary("GBP", new Date(2027, 0, 2)).calls, 0, "新的一个月从 0 开始");
	assert.ok(!JSON.stringify(gbp).match(/token/i), "给前端的结果里不提 token");
});

test("价格是内置的，不再下载 models.dev；只更新汇率，返回太大就不解析；旧版本的价格缓存会被删掉", async t => {
	assert.deepEqual(priceOf("gemini", "gemini-4-helium"), { input: 1.5, output: 7.5 }, "内置价格表里有 Gemini");
	assert.deepEqual(priceOf("claude", "claude-haiku-5-5"), { input: 0.1, output: 0.5 });
	assert.equal(priceOf("gemini", "gemini-nano-banana-3").image, 30);
	let body = JSON.stringify({ rates: { GBP: 0.79, CNY: 7.1, USD: 1 } });
	const up = await startUpstream((req, res) => reply(res, body));
	t.after(() => {
		surge.route = url => url;
		return up.close();
	});
	surge.reset();
	const origin = new URL(RATE_URL).origin;
	surge.route = url => url.replace(origin, up.url);
	surge.store.set("SiriLLMPrices", JSON.stringify({ t: 1, prices: { big: {} } }));
	await refreshPricing({ currency: "GBP" });
	assert.equal(up.requests.length, 1, "只请求了汇率");
	assert.equal(JSON.parse(surge.store.get("SiriLLMRates")).rates.GBP, 0.79);
	assert.ok(!surge.store.get("SiriLLMPrices"), "旧的价格缓存删掉了");
	body = JSON.stringify({ rates: { GBP: 0.8 }, junk: "x".repeat(300_000) });
	await refreshPricing({ currency: "GBP", force: true });
	assert.equal(JSON.parse(surge.store.get("SiriLLMRates")).rates.GBP, 0.79, "太大的返回不解析，沿用旧汇率");
});

// ---------- 对话记录 ----------

test("对话记录：最新的在前，只留最近 50 条，过长的截断；清空后没有了", () => {
	surge.reset();
	for (let i = 0; i < KEEP_CHATS + 5; i++) recordChat({ feature: "chat", label: "Gemini", model: "gemini-4-helium", question: `问题 ${i}`, answer: `回答 ${i}` }, 1_000_000 + i);
	const items = describeChats();
	assert.equal(items.length, KEEP_CHATS);
	assert.equal(items[0].question, `问题 ${KEEP_CHATS + 4}`);
	assert.deepEqual(Object.keys(items[0]).sort(), ["answer", "feature", "id", "kind", "label", "model", "photo", "question", "site", "t"]);
	const id = recordChat({ feature: "compose", question: "长".repeat(10_000), answer: "答".repeat(50_000) });
	assert.match(id, /^[0-9a-z]{6,24}$/);
	const long = describeChats()[0];
	assert.ok(long.question.length < 4100 && long.answer.length < 16100 && long.answer.endsWith("后面省略了）"));
	clearChats();
	assert.deepEqual(readChats(), []);
});

test("路由：反馈与申诉带 go=chats&c=编号 进来，跳到面板的记录页；乱填的编号不带过去", () => {
	const base = `https://${OAUTH_HOST}${ENTRY_PATH}`;
	assert.deepEqual(route(base), { kind: "entry" });
	assert.deepEqual(route(`${base}?go=chats&c=abc123`), { kind: "entry", page: "chats", chat: "abc123" });
	assert.deepEqual(route(`${base}?go=chats&c=<script>`), { kind: "entry", page: "chats" });
	assert.deepEqual(route(`${base}?go=evil`), { kind: "entry" });
});

test("Siri 回答成功后记一条记录，「继续对话」打开的是这一条记录；用量也记下来", async t => {
	const up = await startUpstream((_, res) => reply(res, openaiReply("你好，世界！", { prompt_tokens: 12, completion_tokens: 8 })));
	t.after(() => up.close());
	surge.reset();
	const { json, continueUrl } = await trigger({ args: relayArgs(up) });
	assert.equal(json.content, "你好，世界！");
	const [chat] = describeChats();
	assert.deepEqual([chat.feature, chat.question, chat.answer, chat.model], ["chat", "你好", "你好，世界！", "m-1"]);
	assert.equal(continueUrl, `https://${OAUTH_HOST}${ENTRY_PATH}?go=chats&c=${chat.id}`);
	const usage = JSON.parse(surge.store.get("SiriLLMUsage"));
	assert.deepEqual([usage.items["relay|m-1"].i, usage.items["relay|m-1"].o, usage.items["relay|m-1"].c], [12, 8, 1]);
});

// ---------- 按功能选模型、提示词占位符 ----------

test("featureArgs：写作工具、视觉智能可以换成另一家服务商和模型；没设置时就是对话的参数", () => {
	const args = { Provider: "deepseek", DeepSeekKey: "sk-1", GeminiKey: "g-1", ThinkingLevel: "high" };
	assert.equal(featureArgs(args, "compose"), args);
	assert.equal(featureArgs({ ...args, ComposeProvider: "gemini" }, "chat").Provider, "deepseek", "对话不受影响");
	const compose = resolveConfig(featureArgs({ ...args, ComposeProvider: "gemini", ComposeModel: "gemini-3.5-flash-lite" }, "compose"));
	assert.deepEqual([compose.ok, compose.provider, compose.model], [true, "gemini", "gemini-3.5-flash-lite"]);
	const vision = featureArgs({ ...args, VisionModel: "deepseek-pro" }, "vision");
	assert.deepEqual([vision.Provider, vision.DeepSeekModel, vision.ThinkingLevel], ["deepseek", "deepseek-pro", ""], "同一家换模型，思考强度改回自动");
	assert.equal(featureArgs({ ...args, ComposeModel: "deepseek-pro", ComposeThinkingLevel: "medium" }, "compose").ThinkingLevel, "medium", "单独选了思考强度就用它");
	const sameModel = featureArgs({ ...args, VisionThinkingLevel: "low" }, "vision");
	assert.deepEqual([sameModel.Provider, sameModel.DeepSeekModel, sameModel.ThinkingLevel], ["deepseek", undefined, "low"], "只改思考强度：同一家、同一个模型");
	assert.equal(featureArgs({ ...args, ComposeThinkingLevel: "medium" }, "chat").ThinkingLevel, "high", "对话不受影响");
	const bad = resolveConfig(featureArgs({ ...args, VisionProvider: "nope" }, "vision"));
	assert.equal(bad.ok, false);
});

test("写作工具用单独选的服务商：请求发到那一家，对话那一家收不到", async t => {
	const chatUp = await startUpstream((_, res) => reply(res, openaiReply("对话")));
	const composeUp = await startUpstream((_, res) => reply(res, openaiReply("撰写结果")));
	t.after(() => Promise.all([chatUp.close(), composeUp.close()]));
	surge.reset();
	const args = { ...relayArgs(chatUp), CustomIds: "ab12cd", Custom_ab12cd_Name: "另一家", Custom_ab12cd_URL: composeUp.url, Custom_ab12cd_Model: "w-1", Custom_ab12cd_Key: "k-2", ComposeProvider: "custom:ab12cd" };
	await trigger({ args, body: composeBody([{ type: "text", text: "写个请假条" }]) });
	assert.equal(chatUp.requests.length, 0);
	assert.equal(composeUp.requests[0].body.model, "w-1");
	assert.equal(describeChats()[0].feature, "compose");
});

test("提示词占位符：{provider}、{model}、{image_model} 换成实际的值", async t => {
	assert.equal(fillPlaceholders({ provider: "Gemini", model: "g-1" })("我是 {provider} 的 {model}，画图用 {image_model}"), "我是 Gemini 的 g-1，画图用 未启用");
	const up = await startUpstream((_, res) => reply(res, openaiReply("好")));
	t.after(() => up.close());
	surge.reset();
	await trigger({ args: relayArgs(up, { SystemPrompt: "你是 {provider} 的 {model}。" }) });
	assert.ok(up.requests[0].body.messages[0].content.startsWith("你是 中转 的 m-1。"));
});

// ---------- 面板 ----------

test("面板「记录」页：列出记录，点开看完整问答，可以复制；清空要确认", async () => {
	const panel = await openPanel({
		args: { Provider: "grok", GrokKey: "xai-1234567890" },
		seed: () => {
			recordChat({ feature: "compose", label: "Grok", model: "grok-4.7", question: "写个请假条\n明天", answer: "老板：我想请假。", site: "https://grok.com" }, Date.now() - 1000);
			recordChat({ feature: "chat", label: "Grok", model: "grok-4.7", question: "你好", answer: "你好呀" });
		},
	});
	panel.go("记录");
	await panel.settle();
	assert.equal(panel.calls.at(-1).action, "chats");
	const rows = panel.app.findAll(element => element.tagName === "BUTTON" && element.hasClass("log"));
	assert.equal(rows.length, 2);
	assert.equal(rows[0].querySelector(".l1").textContent, "你好", "新的在前");
	assert.equal(rows[1].querySelector(".l1").textContent, "写个请假条", "只显示第一行");
	rows[1].click();
	const replies = panel.app.findAll(element => element.hasClass("reply")).map(element => element.textContent);
	assert.deepEqual(replies, ["写个请假条\n明天", "老板：我想请假。"]);
	assert.equal(panel.hasButton("复制回答"), true);

	// 面板开着的时候又用了一次写作工具：换页回来、或点「刷新」都能看到
	recordChat({ feature: "compose", label: "Grok", model: "grok-4.7", question: "再写一封", answer: "好的稿子" });
	panel.go("概览");
	panel.go("记录");
	await panel.settle();
	const fresh = () => panel.app.findAll(element => element.tagName === "BUTTON" && element.hasClass("log")).map(row => row.querySelector(".l1").textContent);
	assert.deepEqual(fresh(), ["再写一封", "你好", "写个请假条"]);
	recordChat({ feature: "vision", label: "Grok", model: "grok-4.7", question: "", answer: "一只猫", photo: true });
	panel.app.findAll(element => element.tagName === "BUTTON" && element.textContent === "刷新")[0].click();
	await panel.settle();
	assert.equal(fresh()[0], "（照片）");
	assert.ok(panel.app.findAll(element => element.tagName === "A" && element.getAttribute("href") === "https://grok.com").length, "有服务商网页的链接");
});

test("面板「按功能选模型」：写作工具换成另一家，那一家没密钥就在这里填；测试按钮只测这个功能", async () => {
	const panel = await openPanel({ args: { Provider: "deepseek", DeepSeekKey: "sk-ds-1234567890" } });
	panel.go("模型");
	const CARD = "按功能选模型";
	assert.deepEqual(panel.select(CARD, "服务商").children.map(option => option.textContent)[0], "跟 Siri 对话同一家");
	assert.equal(panel.hasRow(CARD, "Gemini 的密钥"), false);
	panel.choose(panel.select(CARD, "服务商"), "gemini");
	assert.equal(panel.hasRow(CARD, "Gemini 的密钥"), true, "Gemini 还没有密钥");
	assert.equal(panel.barCount(), "1 项未保存");
	assert.ok(panel.labels(CARD).filter(text => text === "思考强度").length >= 2, "每个功能都有自己的思考强度");
	panel.button("测试写作工具的模型").click();
	await panel.settle();
	const call = panel.calls.at(-1);
	assert.deepEqual([call.action, call.body.target, call.body.values.ComposeProvider], ["test", "compose", "gemini"]);
});

test("同一个 Gemini 模型，写作工具单独用 medium、对话用 low：各自发出对应的思考强度", async t => {
	const geminiReply = { candidates: [{ content: { parts: [{ text: "好" }] } }] };
	const up = await startUpstream((_, res) => reply(res, geminiReply));
	t.after(() => {
		surge.route = url => url;
		return up.close();
	});
	surge.reset();
	surge.route = url => url.replace("https://generativelanguage.googleapis.com", up.url);
	const args = { Provider: "gemini", GeminiKey: "g-1", GeminiModel: "gemini-4-neon", ThinkingLevel: "low", ComposeThinkingLevel: "medium" };
	await trigger({ args });
	await trigger({ args, body: composeBody([{ type: "text", text: "写个请假条" }]) });
	const levels = up.requests.map(request => JSON.stringify(request.body.generationConfig?.thinkingConfig ?? {}));
	assert.match(levels[0], /low/i);
	assert.match(levels[1], /medium/i);
	assert.ok(up.requests.every(request => request.url.includes("gemini-4-neon")));
});
