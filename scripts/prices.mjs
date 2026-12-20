import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 从 models.dev 仓库（https://github.com/sst/models.dev）生成内置价格表 src/prices.json。
 * 手机上不再下载 models.dev 的完整数据（好几 MB，代理工具的网络扩展会因为内存超限被系统关掉），
 * 价格随模块更新，更新模块时重新生成一次即可。
 *
 * 用法：node scripts/prices.mjs <models.dev 仓库目录>
 *   只需要 providers/ 下这几家：PROVIDERS 列表。可以用 git sparse-checkout 只取这些目录。
 *
 * 输出：{ 服务商: { 模型名: [输入, 输出] 或 [输入, 输出, 图片输出] } }，美元 / 每百万 token。
 */
const PROVIDERS = ["google", "anthropic", "openai", "xai", "deepseek", "alibaba", "moonshotai", "zhipuai", "mistral", "minimax"];

/** 取某一节（如 [cost.text.input]）里第一个 price = 数字 */
const priceIn = (text, section) => {
	const start = text.indexOf(`\n[${section}]\n`);
	if (start < 0) return undefined;
	const body = text.slice(start + section.length + 3).split(/\n\[/)[0];
	const match = /^price\s*=\s*([\d.]+)\s*$/m.exec(body);
	return match ? Number(match[1]) : undefined;
};

const root = process.argv[2];
if (!root) {
	console.error("用法：node scripts/prices.mjs <models.dev 仓库目录>");
	process.exit(1);
}
const table = {};
let count = 0;
for (const provider of PROVIDERS) {
	const dir = join(root, "providers", provider, "models");
	let files;
	try {
		files = readdirSync(dir).filter(name => name.endsWith(".toml"));
	} catch {
		console.warn(`跳过 ${provider}：没有 ${dir}`);
		continue;
	}
	for (const file of files.sort()) {
		const text = `\n${readFileSync(join(dir, file), "utf8")}`;
		const input = priceIn(text, "cost.text.input");
		const output = priceIn(text, "cost.text.output");
		if (input === undefined || output === undefined) continue;
		const image = priceIn(text, "cost.image.output");
		(table[provider] ??= {})[file.slice(0, -5).toLowerCase()] = image === undefined ? [input, output] : [input, output, image];
		count++;
	}
}
writeFileSync(new URL("../src/prices.json", import.meta.url), `${JSON.stringify(table)}\n`);
console.log(`已生成 src/prices.json：${Object.keys(table).length} 家、${count} 个模型`);
