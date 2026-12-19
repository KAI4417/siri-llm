import { Storage } from "./deps.mjs";
import { log } from "./log.mjs";

/**
 * 本机的对话记录：Siri 对话、写作工具、视觉智能每次成功的问答，存在代理工具本地（SiriLLMChats），
 * 设置面板的「记录」页可以看、可以复制。不发给任何外部服务。
 */

const KEY = "SiriLLMChats";
/** 最多留几条、每条的问题和回答最多几个字、全部加起来最多几个字（存储是整块读写，不能让它一直长） */
export const KEEP_CHATS = 50;
const MAX_QUESTION = 4000;
const MAX_ANSWER = 16000;
const MAX_TOTAL = 400_000;

/** 读出全部记录（新的在前）；没有或坏了都当作空 */
export function readChats() {
	const saved = Storage.getItem(KEY, []);
	return Array.isArray(saved) ? saved.filter(item => item && typeof item === "object" && typeof item.id === "string") : [];
}

const cut = (text, max) => (text.length > max ? `${text.slice(0, max)}……（太长，后面省略了）` : text);

/**
 * 记下一次问答。尽力而为：存不下也不影响回答。
 * @param {{feature:string,kind?:string,label?:string,model?:string,question:string,answer:string,site?:string,photo?:boolean}} entry 功能、回答类型（文字或图片）、服务商、模型、问题、回答、服务商网页、问题里有没有照片
 * @param {number} [now] 现在的时间（毫秒），供测试注入
 * @returns {string} 这条记录的编号（存不下时也返回，只是面板里找不到）
 */
export function recordChat({ feature, kind = "text", label = "", model = "", question, answer, site = "", photo = false }, now = Date.now()) {
	const id = `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	try {
		const item = { id, t: now, f: feature, k: kind, l: label, m: model, q: cut(String(question ?? ""), MAX_QUESTION), a: cut(String(answer ?? ""), MAX_ANSWER), ...(site && { s: site }), ...(photo && { p: 1 }) };
		let list = [item, ...readChats()].slice(0, KEEP_CHATS);
		let total = 0;
		list = list.filter(entry => (total += entry.q.length + entry.a.length) <= MAX_TOTAL || entry === item);
		if (Storage.setItem(KEY, list) === false) throw new Error("写入本地存储失败");
	} catch (error) {
		log.warn(`保存对话记录失败：${error?.message ?? error}`);
	}
	return id;
}

/** 清空全部记录 */
export function clearChats() {
	Storage.setItem(KEY, []);
}

/**
 * 给面板用的记录。
 * @returns {{id:string,feature:string,kind:string,label:string,model:string,question:string,answer:string,site:string,photo:boolean,t:number}[]} 记录
 */
export function describeChats() {
	return readChats().map(item => ({ id: item.id, t: item.t, feature: item.f, kind: item.k, label: item.l, model: item.m, question: item.q, answer: item.a, site: item.s ?? "", photo: item.p === 1 }));
}
