#!/usr/bin/env node
// 通用 LLM 调用 helper：stdin JSON → stdout JSON。
// 供记忆整理 / 心情判定 / 表达学习等脚本复用。
//
// 用法：
//   echo '{"system":"...","prompt":"...","jsonMode":true}' | node memory/llm.mjs
//
// 输入 JSON 字段（均可选）：
//   system     系统提示
//   prompt     用户提示（与 messages 二选一）
//   messages   [{role,content},...] 完整消息列表
//   model      默认取环境变量 WHALE_LLM_MODEL
//   maxTokens  默认 4000
//   temperature 默认 0.1
//   jsonMode    true 时强制 JSON 输出并解析为 .json
//   timeout    秒，默认 120
//   retry      额外重试次数，默认 0
//
// 输出 JSON（stdout）：
//   成功 { ok:true, content, json?, usage }
//   失败 { ok:false, error }
// exit code：0 成功，1 失败，2 输入非法，3 无 key，4 无提示词。
//
// 环境变量：
//   WHALE_LLM_API   完整 chat/completions 地址
//   WHALE_LLM_MODEL 默认模型
//   WHALE_LLM_KEY   优先使用的 key；否则依次取 DEEPSEEK_API_KEY / A6API_KEY
//   DSH_HOME        用于定位 dsh.env（默认 ~/.dsh）

import fs from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function account(payload) {
  if (!process.env.WHALE_BUDGET_DB) return '';
  const script = fileURLToPath(new URL('./tools/model_budget.py',import.meta.url));
  const result = spawnSync(process.env.WHALE_PYTHON || 'python3',['-B',script],{
    input:JSON.stringify(payload),encoding:'utf8',timeout:6000,windowsHide:true
  });
  if (result.status!==0) throw new Error('budget unavailable or exceeded');
  return result.stdout.trim();
}

const API = process.env.WHALE_LLM_API || 'https://api.deepseek.com/chat/completions';
const MODEL = process.env.WHALE_LLM_MODEL || 'deepseek-flash';
const DSH_HOME = process.env.DSH_HOME || path.join(process.env.HOME || process.env.USERPROFILE || homedir(), '.dsh');
const ENV_PATH = path.join(DSH_HOME, 'dsh.env');
const KEY_NAMES = ['WHALE_LLM_KEY', ...(new URL(API).hostname==='api.deepseek.com'?['DEEPSEEK_API_KEY']:['A6API_KEY'])];

function readKey() {
  for (const name of KEY_NAMES) {
    if (process.env[name]) return process.env[name];
  }
  try {
    const txt = fs.readFileSync(ENV_PATH, 'utf8');
    for (const line of txt.split('\n')) {
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      if (!KEY_NAMES.includes(line.slice(0, eq).trim())) continue;
      return line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    }
  } catch { /* ignore */ }
  return '';
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

function fail(code, error) {
  console.log(JSON.stringify({ ok: false, error }));
  process.exit(code);
}

async function main() {
  let req;
  try {
    const raw = (await readStdin()).trim();
    req = JSON.parse(raw || '{}');
  } catch (e) {
    fail(2, 'bad input json: ' + e.message);
  }

  const key = readKey();
  if (!key) fail(3, 'no llm key (WHALE_LLM_KEY / DEEPSEEK_API_KEY / A6API_KEY)');

  const messages = [];
  if (req.system) messages.push({ role: 'system', content: req.system });
  if (Array.isArray(req.messages)) messages.push(...req.messages);
  else if (req.prompt) messages.push({ role: 'user', content: req.prompt });
  if (!messages.length) fail(4, 'no prompt/messages');

  const body = {
    model: req.model || MODEL,
    messages,
    max_tokens: req.maxTokens ?? 4000,
    temperature: req.temperature ?? 0.1,
  };
  if (body.model==='deepseek-flash') body.thinking={type:'disabled'};
  if (req.jsonMode) body.response_format = { type: 'json_object' };

  const timeoutMs = (req.timeout ?? 120) * 1000;
  const maxRetry = Number(req.retry ?? 0);
  let lastErr = '';

  for (let attempt = 0; attempt <= maxRetry; attempt++) {
    let ticket;
    try {
      ticket=account({action:'reserve',model:body.model,turn:process.env.WHALE_TURN_ID,
        size:Buffer.byteLength(JSON.stringify(body))+96,maximum:body.max_tokens});
    } catch (e) { return fail(1,e.message); }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const res = await fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: controller.signal,
      });
      clearTimeout(timer);

      const text = await res.text();
      if (!res.ok) {
        lastErr = `http ${res.status}: ${text.slice(0, 300)}`;
        if (attempt < maxRetry) { await new Promise((r) => setTimeout(r, 800 * (attempt + 1))); continue; }
        break;
      }

      const data = JSON.parse(text);
      if (ticket) {
        try { account({action:'settle',ticket,usage:data.usage ?? null}); }
        catch (e) { return fail(1,e.message); }
      }
      const msg = data.choices?.[0]?.message ?? {};
      let content = (msg.content ?? '').trim();
      if (!content) return fail(1,'empty response');

      const out = { ok: true, content, usage: data.usage ?? null };
      if (req.jsonMode && content) {
        try { out.json = JSON.parse(content); }
        catch { out.json = null; out.parseError = 'json parse failed'; }
      }
      console.log(JSON.stringify(out));
      process.exit(0);
    } catch (e) {
      const cause = e.cause?.code || e.cause?.message || '';
      lastErr = e.name === 'AbortError'
        ? `timeout ${req.timeout ?? 120}s`
        : `${e.message || String(e)}${cause ? ` (${cause})` : ''}`;
      if (attempt < maxRetry) { await new Promise((r) => setTimeout(r, 500 * (attempt + 1))); continue; }
      break;
    }
  }
  fail(1, lastErr);
}

main();
