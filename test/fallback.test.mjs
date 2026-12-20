import assert from "node:assert/strict";
import { test } from "node:test";
import { setInput, surge } from "./surge-global.mjs";
import { describeChats } from "../src/chats.mjs";
import { fallbackArgs, resolveConfig } from "../src/config.mjs";
import { run } from "../src/main.mjs";
import { argString, joinDeltas, parseFrames, reply, siriBody, startUpstream } from "./helpers.mjs";
import { openPanel } from "./panel-harness.mjs";

const openaiReply = content => ({ choices: [{ message: { role: "assistant", content } }] });
const ID = "ab12cd";
/** 主模型：中转；备用：自定义服务商（两家不同的服务商） */
const argsFor = (mainUrl, backupUrl, extra = {}) => ({
	Provider: "relay",
	RelayURL: `${mainUrl}/v1`,
	RelayModel: "main-1",
	RelayKey: "k-main",
	CustomIds: ID,
	[`Custom_${ID}_Name`]: "备用家",
	[`Custom_${ID}_URL`]: backupUrl,
	[`Custom_${ID}_Model`]: "backup-1",
	[`Custom_${ID}_Key`]: "k-backup",
	FallbackProvider: `custom:${ID}`,
	...extra,
});

async function ask(args, text = "嘿Siri你好") {
	surge.done.length = 0;
	setInput({ body: siriBody([{ type: "text", text }]), argument: argString(args) });
	await run();
	assert.equal(surge.done.length, 1);
	assert.deepEqual(surge.blocked, [], "测试不能访问外网");
	return joinDeltas(parseFrames(surge.done[0].response.body)).json;
}

/** 一个连不上的地址：先占一个端口再关掉 */
async function deadUrl() {
	const server = await startUpstream((_, res) => reply(res, {}));
	const { url } = server;
	await server.close();
	return url;
}

const posts = up => up.requests.filter(request => request.method === "POST");

test("fallbackArgs：没设置时为 null；设置了就换成那一家，思考强度用自动，按功能单独选的都不用；画图和主模型同一家时一起停用", () => {
	assert.equal(fallbackArgs({ Provider: "gemini" }), null);
	const args = { Provider: "gemini", GeminiKey: "g", DeepSeekKey: "d", ThinkingLevel: "low", ImageProvider: "gemini", ComposeThinkingLevel: "medium", FallbackProvider: "deepseek", FallbackModel: "deepseek-flash" };
	const out = fallbackArgs(args);
	assert.deepEqual([out.Provider, out.DeepSeekModel, out.ThinkingLevel, out.ImageProvider, out.ComposeThinkingLevel], ["deepseek", "deepseek-flash", "", "", ""]);
	const cfg = resolveConfig(out);
	assert.deepEqual([cfg.ok, cfg.provider, cfg.model, cfg.image ?? null], [true, "deepseek", "deepseek-flash", null]);
	assert.equal(fallbackArgs({ ...args, ImageProvider: "grok" }).ImageProvider, "grok", "画图是另一家就保留");
});

test("主模型的地址连不上：探一下就直接用备用模型回答；接下来不再探、直接用备用", async t => {
	const backup = await startUpstream((_, res) => reply(res, openaiReply("备用的回答")));
	t.after(() => backup.close());
	surge.reset();
	const args = argsFor(await deadUrl(), backup.url);
	assert.equal((await ask(args)).content, "备用的回答");
	assert.equal(posts(backup)[0].body.model, "backup-1");
	assert.deepEqual([describeChats()[0].label, describeChats()[0].model], ["备用家", "backup-1"], "记录里写的是实际回答的模型");
	assert.ok(JSON.parse(surge.store.get("SiriLLMReach")), "记下了连不上");
	assert.equal((await ask(args, "再问一句")).content, "备用的回答");
	assert.equal(posts(backup).length, 2);
});

test("主模型连得上但说所在地区不支持：这次改用备用，接下来 10 分钟直接用备用", async t => {
	const main = await startUpstream((req, res) => reply(res, { error: { message: "User location is not supported for the API use.", code: 400 } }, req.method === "POST" ? 400 : 404));
	const backup = await startUpstream((_, res) => reply(res, openaiReply("备用的回答")));
	t.after(() => Promise.all([main.close(), backup.close()]));
	surge.reset();
	const args = argsFor(main.url, backup.url);
	assert.equal((await ask(args)).content, "备用的回答");
	assert.equal(posts(main).length, 1);
	await ask(args, "再问一句");
	assert.equal(posts(main).length, 1, "第二次没再去问主模型");
	assert.equal(posts(backup).length, 2);
});

test("主模型正常：照常用主模型，备用一次都不问；别的错误（比如密钥不对）也不换备用", async t => {
	let status = 200;
	const main = await startUpstream((req, res) => (req.method === "POST" ? reply(res, status === 200 ? openaiReply("主模型的回答") : { error: { message: "Invalid API key" } }, status) : reply(res, {}, 404)));
	const backup = await startUpstream((_, res) => reply(res, openaiReply("备用的回答")));
	t.after(() => Promise.all([main.close(), backup.close()]));
	surge.reset();
	const args = argsFor(main.url, backup.url);
	assert.equal((await ask(args)).content, "主模型的回答");
	status = 401;
	const failed = await ask(args, "再问一句");
	assert.match(failed.content, /请求失败/);
	assert.equal(posts(backup).length, 0);
	assert.equal(main.requests.filter(request => request.method === "GET").length, 1, "探测只做了一次（30 分钟内不再探）");
});

test("面板「备用模型」：选了另一家才出现模型和测试；那一家没密钥就在这里填；测试只测备用", async () => {
	const panel = await openPanel({ args: { Provider: "gemini", GeminiKey: "g-1234567890" } });
	panel.go("模型");
	const CARD = "备用模型";
	assert.equal(panel.hasRow(CARD, "模型"), false);
	panel.choose(panel.select(CARD, "服务商"), "deepseek");
	assert.equal(panel.hasRow(CARD, "模型"), true);
	assert.equal(panel.hasRow(CARD, "DeepSeek 的密钥"), true);
	panel.button("测试备用模型").click();
	await panel.settle();
	const call = panel.calls.at(-1);
	assert.deepEqual([call.action, call.body.target, call.body.values.FallbackProvider], ["test", "fallback", "deepseek"]);
});
