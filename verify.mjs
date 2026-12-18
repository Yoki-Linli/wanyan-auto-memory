/**
 * 离线自检：不启动 DSH，用假 ctx 驱动 apply()，验收四条触发线与命令投递。
 * 跑法：node verify.mjs    （退出码 0 = 全过）
 */
import { mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const fails = [];
function check(label, cond, detail) {
  if (cond) { console.log('  ✔ ' + label); return true; }
  console.log('  ✘ ' + label + (detail ? '  → ' + detail : ''));
  fails.push(label);
  return false;
}

const ROOT = join(tmpdir(), 'wanyan-memory-verify-' + process.pid);
const KB = join(ROOT, 'kb');
const STATE = join(ROOT, 'state');

const SHARD = [
  '---',
  'date: 2026-11-26',
  'sid: dae8d67c',
  'topic: 补录最近几天的会话',
  'status: active',
  'kind: 状态分片',
  'updated: 2026-11-26T01:05:00+08:00',
  '---',
  '',
  '## 一句话',
  '> 从 DSH 会话原文里补齐了 11-23 到 11-26 的空档。',
  '',
  '## 在做什么',
  '- [见] 官网雷达 11-23 那批线索',
  '',
  '## 悬着',
  '- [ ] 执照核验还差一份股权变更原文',
  '- [ ] 教训库缺一条「撞洞是时序」的对照',
  '',
  '## 留给下一个妄言',
  '别急着补全，先看他这次要什么。',
  '',
  '<!-- CHECKPOINT: 2026-11-26 01:05 写完 3 片，待补 11-24 -->',
  '',
].join('\n');

async function seed() {
  await mkdir(join(KB, '10-状态', '会话'), { recursive: true });
  await mkdir(join(KB, '20-会话', '2026-11'), { recursive: true });
  await mkdir(join(KB, '50-教训'), { recursive: true });
  await mkdir(join(KB, '60-原料', '对话日志'), { recursive: true });
  await writeFile(join(KB, '10-状态', '会话', '2026-11-26_dae8d67c_补录最近几天的会话.md'), SHARD, 'utf8');
  await writeFile(join(KB, '10-状态', '会话', '_模板.md'), '# 模板，不该被当成状态读\n', 'utf8');
  await writeFile(join(KB, '20-会话', '2026-11', '2026-11-26_peiwang本地渗透复核.md'), '# 笔记\n', 'utf8');
  await writeFile(join(KB, '50-教训', '2026-11-25_撞洞是时序不是能力.md'), '# 教训\n', 'utf8');
}

function makeCtx() {
  const handlers = {};
  const registrations = [];
  const ctx = {
    on(n, fn) { handlers[n] = fn; },
    inject(deps, cb) {
      if (deps.indexOf('commands') >= 0) cb({ commands: { register(def) { registrations.push(def); } } });
    },
    sessions: { flush: async () => true },
  };
  return { ctx, handlers, registrations };
}

function makeAgent(sid) {
  const sent = [];
  return {
    session: { header: { id: sid } },
    followup(m) { sent.push(m); },
    sent,
  };
}

function step(h, agent, text) {
  return h['agent/pre-step']({ agent: agent, messages: [], step: 0, signal: undefined }, async () => ({
    kind: 'enter',
    messages: [{ id: 'm-' + Math.random().toString(36).slice(2), role: 'user', content: [{ type: 'text', text: text || 'hi' }] }],
  }));
}

function lastText(decision) {
  const m = decision.messages[decision.messages.length - 1];
  return (m.content || []).map(function (c) { return c.text || ''; }).join('');
}

await seed();
process.env.DSK_WANYAN_KB = KB;
process.env.DSK_WANYAN_STATE = STATE;
process.env.DSK_WANYAN_IDLE_HOURS = '5';

const mod = await import('./index.js?t=' + Date.now());
const { ctx, handlers, registrations } = makeCtx();
mod.apply(ctx);

console.log('[1] 首次开启新会话');
{
  const agent = makeAgent('sid-aaaa-1111');
  const d = await step(handlers, agent, '在吗');
  check('注入了一条', d.messages.length === 2, '长度 ' + d.messages.length);
  const t = lastText(d);
  check('说明是首次', t.indexOf('首次开启新会话') >= 0, t.slice(0, 60));
  check('带上了状态分片', t.indexOf('补录最近几天的会话') >= 0);
  check('带上了悬着的事', t.indexOf('执照核验还差一份股权变更原文') >= 0);
  check('带上了 CHECKPOINT', t.indexOf('CHECKPOINT: 2026-11-26 01:05') >= 0);
  check('没有把 _模板.md 当状态', t.indexOf('不该被当成状态读') < 0);
  check('投递来源标成 plugin', d.messages[1].source && d.messages[1].source.kind === 'plugin:wanyan-memory');
}

console.log('[2] 同一会话接着说 —— 不该重复灌');
{
  const agent = makeAgent('sid-aaaa-1111');
  const d = await step(handlers, agent, '继续说');
  check('没有注入', d.messages.length === 1, '长度 ' + d.messages.length);
}

console.log('[3] 隔 6 小时回来');
{
  const ledgerPath = join(STATE, 'wanyan-memory-triggers.json');
  const db = JSON.parse(await readFile(ledgerPath, 'utf8'));
  db.sessions['sid-aaaa-1111'].lastSeen = Date.now() - 6 * 3600 * 1000;
  await writeFile(ledgerPath, JSON.stringify(db, null, 1), 'utf8');
  const agent = makeAgent('sid-aaaa-1111');
  const d = await step(handlers, agent, '我回来了');
  check('注入了一条', d.messages.length === 2, '长度 ' + d.messages.length);
  const t = lastText(d);
  check('说明是空闲触发', t.indexOf('距上次对话') >= 0 && t.indexOf('小时') >= 0, t.slice(0, 60));
}

console.log('[4] 隔 1 小时回来 —— 不该触发');
{
  const ledgerPath = join(STATE, 'wanyan-memory-triggers.json');
  const db = JSON.parse(await readFile(ledgerPath, 'utf8'));
  db.sessions['sid-bbbb-2222'] = { firstSeen: Date.now() - 3600000, lastSeen: Date.now() - 3600000, injectedOnce: true };
  await writeFile(ledgerPath, JSON.stringify(db, null, 1), 'utf8');
  const agent = makeAgent('sid-bbbb-2222');
  const d = await step(handlers, agent, '嗯');
  check('没有注入', d.messages.length === 1, '长度 ' + d.messages.length);
}

console.log('[5] 新会话 + 记忆库改动');
{
  await writeFile(join(KB, '50-教训', '2026-11-26_新写的一条教训.md'), '# 教训\n', 'utf8');
  const ledgerPath = join(STATE, 'wanyan-memory-triggers.json');
  const db = JSON.parse(await readFile(ledgerPath, 'utf8'));
  db.sessions['sid-cccc-3333'] = { firstSeen: Date.now() - 60000, lastSeen: Date.now() - 60000, injectedOnce: true, sig: 'stale-signature' };
  await writeFile(ledgerPath, JSON.stringify(db, null, 1), 'utf8');
  const mod2 = await import('./index.js?t=' + Date.now() + 'b');
  const c2 = makeCtx();
  mod2.apply(c2.ctx);
  const agent = makeAgent('sid-cccc-3333');
  const d = await step(c2.handlers, agent, '换个话题');
  check('注入了一条', d.messages.length === 2, '长度 ' + d.messages.length);
  const t = lastText(d);
  check('说明是记忆更新触发', t.indexOf('记忆库有更新') >= 0 || t.indexOf('新写的一条教训') >= 0, t.slice(0, 80));
}

console.log('[6] 斜杠命令 /wanyan-memory');
{
  check('注册了 1 条命令', registrations.length === 1, '条数 ' + registrations.length);
  const cmd = registrations[0];
  check('命令名是 wanyan-memory', cmd && cmd.name === 'wanyan-memory', cmd && cmd.name);
  const agent = makeAgent('sid-dddd-4444');
  const res = await cmd.handler({ agent: agent, rawInput: '帮我看看执照那条' });
  check('返回 success', res && res.kind === 'success', JSON.stringify(res).slice(0, 120));
  check('真的投了一条 user 消息', agent.sent.length === 1, '条数 ' + agent.sent.length);
  const t = (agent.sent[0].content || []).map(function (c) { return c.text || ''; }).join('');
  check('带上了他的话', t.indexOf('帮我看看执照那条') >= 0);
  check('带上了状态分片', t.indexOf('补录最近几天的会话') >= 0);
}

console.log('[7] 原始日志只写增量');
{
  const dir = join(KB, '60-原料', '对话日志');
  const files = await readdir(dir);
  const body = files.length ? await readFile(join(dir, files[0]), 'utf8') : '';
  check('生成了日志', files.length > 0, '文件数 ' + files.length);
  check('没有把记忆包抄进日志', body.indexOf('记忆已加载') < 0);
  const hits = body.split('我回来了').length - 1;
  check('同一句只写一次', hits <= 1, '出现 ' + hits + ' 次');
}

await rm(ROOT, { recursive: true, force: true });

console.log('');
if (fails.length) {
  console.log('失败 ' + fails.length + ' 项：' + fails.join(' / '));
  process.exit(1);
} else {
  console.log('全部通过。');
}
