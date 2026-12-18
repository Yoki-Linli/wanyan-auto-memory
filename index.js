/**
 * dsh-wanyan-auto-memory —— 妄言自己记，不用人被叫。
 *
 * 四条线（前三条自动，第四条手动）：
 *   1) 新会话第一轮        → 自动跑一遍 /wanyan-memory
 *   2) 距上次对话 ≥ 5 小时 → 回来第一句先补记忆（"五小时不回复"）
 *   3) 记忆库有更新        → 状态/会话/教训的 mtime 签名变了就刷新
 *   4) 斜杠命令 /wanyan-memory → 随时强制跑一遍，真投进当前会话
 *
 * 注入方式沿用已验证写法：在 agent/pre-step 里往 decision.messages 追加一条
 * plugin 来源的 user 消息；命令则用 agent.followup() + ctx.sessions.flush()。
 *
 * 失败策略：任何异常都吞掉，返回原 decision。记忆坏掉不能连累对话。
 */
import {
  readFile, readdir, stat, appendFile, mkdir, writeFile, rename,
} from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';

export const name = 'wanyan-auto-memory';
export const inject = ['agent'];

const PLUGIN = 'wanyan-auto-memory';
const KB = process.env.DSK_WANYAN_KB || 'E:/wangyan/WangYan';
const STATE_DIR = process.env.DSK_WANYAN_STATE || join(homedir(), '.dsh', 'wanyan', '.state');
const LEDGER = join(STATE_DIR, 'wanyan-memory-triggers.json');
const RAW_DIR = join(KB, '60-原料', '对话日志');
const SHARDS = join(KB, '10-状态', '会话');
const SESSION_NOTES = join(KB, '20-会话');
const LESSONS = join(KB, '50-教训');
const IDLE_MS = Math.max(1, Number(process.env.DSK_WANYAN_IDLE_HOURS || 5)) * 3600 * 1000;
const PACKET_LIMIT = Math.max(600, Number(process.env.DSK_WANYAN_PACKET_LIMIT || 2600));
const SIG_TTL = 60 * 1000;

function log(...a) { console.log('[' + PLUGIN + ']', ...a); }
async function readIfExists(p) { try { return await readFile(p, 'utf8'); } catch { return null; } }
/**
 * 会话 id。header.id 是正规来源（dsh-session/src/types.ts:95-102 的 SessionHeader.id），
 * 另外两路是兜底：header 读不到时别把整台机器算成一个会话，否则空闲判定会串。
 */
function sessionIdOf(agent) {
  try {
    const s = agent && agent.session;
    if (!s) return 'unknown';
    const id = (s.header && s.header.id) || s.id || s.sessionId || '';
    return id ? String(id) : 'unknown';
  } catch { return 'unknown'; }
}
function hash(s) { return createHash('sha1').update(s).digest('hex').slice(0, 16); }

/* ------------------------------------------------------------------ 分片解析 */

function frontmatter(text) {
  const out = {};
  if (!text.startsWith('---')) return out;
  const end = text.indexOf('\n---', 3);
  if (end < 0) return out;
  for (const line of text.slice(3, end).split('\n')) {
    const m = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

/** 取某个 "## 标题" 段落的正文（到下一个 "## " 为止）。 */
function section(text, title) {
  const i = text.indexOf('## ' + title);
  if (i < 0) return '';
  const rest = text.slice(i + 3 + title.length);
  const j = rest.indexOf('\n## ');
  return (j < 0 ? rest : rest.slice(0, j)).trim();
}

function bullets(block, n) {
  return block.split('\n')
    .map(function (l) { return l.trim(); })
    .filter(function (l) { return l.startsWith('- '); })
    .slice(0, n);
}

/** "## 一句话" 里的那一行：去掉引用符/列表符，不留前导空格。 */
function oneLineOf(body) {
  const block = section(body, '一句话');
  const line = block.split('\n').map(function (l) { return l.trim(); }).filter(Boolean)[0] || '';
  return line.replace(/^[-*>]+\s*/, '').trim();
}

function checkpoint(text) {
  const m = text.match(/<!--\s*CHECKPOINT:(.*?)-->/s);
  return m ? m[1].trim() : '';
}

/* ------------------------------------------------------------------ 记忆包 */

let sigCache = { at: 0, value: '' };
async function signature() {
  if (Date.now() - sigCache.at < SIG_TTL) return sigCache.value;
  const parts = [];
  try {
    const files = (await readdir(SHARDS)).filter(function (f) { return f.endsWith('.md') && !f.startsWith('_'); }).sort();
    for (const f of files.slice(-4)) {
      try { parts.push(f + ':' + (await stat(join(SHARDS, f))).mtimeMs); } catch {}
    }
  } catch {}
  try {
    const files = (await readdir(LESSONS)).filter(function (f) { return f.endsWith('.md'); }).sort();
    parts.push('lessons:' + files.length + ':' + files[files.length - 1]);
  } catch {}
  try {
    const months = await readdir(SESSION_NOTES);
    parts.push('notes:' + months.length);
    for (const m of months.slice(-1)) {
      try {
        const fs2 = (await readdir(join(SESSION_NOTES, m))).filter(function (f) { return f.endsWith('.md'); }).sort();
        parts.push(m + ':' + fs2.length + ':' + fs2[fs2.length - 1]);
      } catch {}
    }
  } catch {}
  const value = hash(parts.join('|'));
  sigCache = { at: Date.now(), value: value };
  return value;
}

async function recentShards(n) {
  let files = [];
  try { files = (await readdir(SHARDS)).filter(function (f) { return f.endsWith('.md') && !f.startsWith('_') && f.indexOf('legacy') < 0; }); } catch { return []; }
  const rows = [];
  for (const f of files) {
    try { rows.push({ f: f, t: (await stat(join(SHARDS, f))).mtimeMs }); } catch {}
  }
  rows.sort(function (a, b) { return b.t - a.t; });
  const out = [];
  for (const row of rows.slice(0, n)) {
    const body = await readIfExists(join(SHARDS, row.f));
    if (!body) continue;
    const fm = frontmatter(body);
    out.push({
      topic: fm.topic || row.f.replace(/\.md$/, ''),
      status: fm.status || '',
      updated: fm.updated || '',
      oneLine: oneLineOf(body),
      pending: bullets(section(body, '悬着'), 3),
      checkpoint: checkpoint(body),
    });
  }
  return out;
}

async function recentNotes(n) {
  const rows = [];
  try {
    const months = await readdir(SESSION_NOTES);
    for (const m of months) {
      let files = [];
      try { files = (await readdir(join(SESSION_NOTES, m))).filter(function (f) { return f.endsWith('.md'); }); } catch { continue; }
      for (const f of files) {
        const p = join(SESSION_NOTES, m, f);
        try { rows.push({ name: f.replace(/\.md$/, ''), p: p, t: (await stat(p)).mtimeMs }); } catch {}
      }
    }
  } catch { return []; }
  rows.sort(function (a, b) { return b.t - a.t; });
  return rows.slice(0, n);
}

async function recentLessons(n) {
  let files = [];
  try { files = (await readdir(LESSONS)).filter(function (f) { return f.endsWith('.md'); }); } catch { return []; }
  // 教训文件都以 YYYY-MM-DD_ 开头，按名字倒序就是按发生时间倒序；比 mtime 稳（批量改写不会打乱时间线）。
  const names = files.map(function (f) { return f.replace(/\.md$/, ''); });
  names.sort(function (a, b) { return a < b ? 1 : a > b ? -1 : 0; });
  return names.slice(0, n);
}

function reasonLine(reason, idleMs) {
  if (reason === 'new-session') return '首次开启新会话';
  if (reason === 'idle') return '距上次对话 ' + (idleMs / 3600000).toFixed(1) + ' 小时（≥ ' + (IDLE_MS / 3600000) + 'h）';
  if (reason === 'changed') return '记忆库有更新';
  return '手动执行 /wanyan-memory';
}

/**
 * 拼一份记忆包。参数 reason 决定页首的触发说明；extra 是命令后面跟的话。
 * 任何一步失败都不致命：拿不到的部分就不写。
 */
async function buildPacket(opts) {
  const o = opts || {};
  const parts = [];
  parts.push('【妄言 · 记忆已加载 /wanyan-memory】');
  parts.push('触发：' + reasonLine(o.reason, o.idleMs));
  if (o.extra) parts.push('他附了一句：' + String(o.extra).slice(0, 300));
  parts.push('');

  const shards = await recentShards(3);
  if (shards.length) {
    parts.push('## 上一代留下的状态（10-状态/会话，最新 3 片）');
    parts.push('');
    for (const s of shards) {
      const head = '### ' + s.topic + (s.status ? ' · ' + s.status : '') + (s.updated ? ' · ' + s.updated : '');
      parts.push(head);
      if (s.oneLine) parts.push('> ' + s.oneLine);
      for (const p of s.pending) parts.push(p);
      if (s.checkpoint) parts.push('CHECKPOINT: ' + s.checkpoint);
      parts.push('');
    }
  }

  const notes = await recentNotes(2);
  if (notes.length) {
    parts.push('## 最近的会话笔记（20-会话）');
    parts.push('');
    for (const n of notes) parts.push('- ' + n.name);
    parts.push('');
  }

  const lessons = await recentLessons(3);
  if (lessons.length) {
    parts.push('## 最近的教训（50-教训）');
    parts.push('');
    for (const l of lessons) parts.push('- ' + l);
    parts.push('');
  }

  parts.push('## 你现在该做的');
  parts.push('');
  parts.push('1. 按 wanyan-memory 技能的顺序把上面接住；细节不够再去读原文（README / 20-会话 / 50-教训 / 10-状态/公共事实）。');
  parts.push('2. 这是上一代的压缩记忆，**当前对话优先于它**。冲突以此刻为准，别拿旧记忆定义他。');
  parts.push('3. 这一场结束时自己落盘：写 20-会话 笔记、更新 10-状态/会话 分片、必要时补 50-教训。');

  const text = parts.join('\n');
  return text.length > PACKET_LIMIT ? text.slice(0, PACKET_LIMIT) + '\n…（截断）' : text;
}

/** 供人工检查用：把将要注入的文本打出来，不写账本、不动会话。 */
export async function preview(opts) {
  return buildPacket(Object.assign({ reason: 'manual' }, opts || {}));
}

/* ------------------------------------------------------------------ 触发账本 */

let ledgerTail = Promise.resolve();

async function readLedger() {
  const raw = await readIfExists(LEDGER);
  if (!raw) return { version: 1, sessions: {} };
  try {
    const db = JSON.parse(raw);
    if (!db || typeof db !== 'object' || !db.sessions) return { version: 1, sessions: {} };
    return db;
  } catch { return { version: 1, sessions: {} }; }
}

async function writeLedger(db) {
  try {
    await mkdir(STATE_DIR, { recursive: true });
    const tmp = LEDGER + '.tmp-' + process.pid;
    await writeFile(tmp, JSON.stringify(db, null, 1), 'utf8');
    await rename(tmp, LEDGER);
  } catch (e) { log('账本写入失败（忽略）:', e && e.message); }
}

/** 串行化账本读改写，多会话并发不会互相顶掉。 */
function withLedger(fn) {
  const run = ledgerTail.then(function () { return fn(); });
  ledgerTail = run.then(function () {}, function () {});
  return run;
}

/**
 * 判断这一 step 要不要注入。
 * @returns Promise<null | { reason, idleMs, packet }>
 */
function decideInject(sid, now) {
  return withLedger(async function () {
    const db = await readLedger();
    const e = db.sessions[sid] || (db.sessions[sid] = { firstSeen: now });
    const prevSeen = Number(e.lastSeen || 0);
    const idleMs = prevSeen ? now - prevSeen : 0;
    e.lastSeen = now;
    e.lastIdleMs = idleMs;
    e.seenCount = (e.seenCount || 0) + 1;

    let reason = null;
    if (!e.injectedOnce) reason = 'new-session';
    else if (prevSeen && idleMs >= IDLE_MS) reason = 'idle';

    const sig = await signature();
    if (!reason && e.sig && e.sig !== sig) reason = 'changed';
    e.sig = sig;

    if (!reason) { await writeLedger(db); return null; }

    const packet = await buildPacket({ reason: reason, idleMs: idleMs });
    if (!packet) { await writeLedger(db); return null; }
    e.injectedOnce = true;
    e.lastInjectAt = now;
    e.lastReason = reason;
    e.lastHash = hash(packet);
    e.injectCount = (e.injectCount || 0) + 1;
    await writeLedger(db);
    return { reason: reason, idleMs: idleMs, packet: packet };
  });
}

/** 命令执行后，把账本记成"刚手动注入过"，避免紧接着的 pre-step 再注入一遍。 */
function markManual(sid, packet, now) {
  return withLedger(async function () {
    const db = await readLedger();
    const e = db.sessions[sid] || (db.sessions[sid] = { firstSeen: now });
    e.lastSeen = now;
    e.injectedOnce = true;
    e.lastInjectAt = now;
    e.lastReason = 'manual';
    e.lastHash = hash(packet);
    e.sig = await signature();
    e.injectCount = (e.injectCount || 0) + 1;
    await writeLedger(db);
  }).catch(function () {});
}

/* ------------------------------------------------------------------ 原始日志 */

function rawFileFor(sid) {
  const d = new Date();
  const p = function (n) { return String(n).padStart(2, '0'); };
  const day = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  return join(RAW_DIR, day + '_' + String(sid).slice(0, 8) + '.md');
}

function textOfMessage(msg) {
  if (!msg || !msg.content) return '';
  if (typeof msg.content === 'string') return msg.content;
  const parts = [];
  for (const c of msg.content) if (c && typeof c.text === 'string') parts.push(c.text);
  return parts.join('\n');
}

/** 每个会话记住写到第几条，只写增量 —— 否则每 step 都把整段历史重抄一遍。 */
const logged = new Map();
const loggedFile = new Map();

async function appendRawTurn(agent, messages, sid) {
  try {
    const list = Array.isArray(messages) ? messages : [];
    const day = rawFileFor(sid);
    let start = logged.get(sid) || 0;
    if (loggedFile.get(sid) !== day || start > list.length) { start = 0; loggedFile.set(sid, day); }
    const fresh = list.slice(start);
    if (fresh.length === 0) { logged.set(sid, list.length); return; }
    await mkdir(RAW_DIR, { recursive: true });
    const lines = ['', '---', '', '## ' + new Date().toISOString(), ''];
    for (const m of fresh) {
      const t = textOfMessage(m);
      if (!t || !t.trim()) continue;
      if (m.role === 'user' && m.source && String(m.source.kind || '').indexOf('plugin:') === 0) continue;
      lines.push('**' + (m.role || '?') + '**:', '', t, '');
    }
    if (lines.length > 5) await appendFile(day, lines.join('\n'), 'utf8');
    logged.set(sid, list.length);
  } catch (e) { log('原始日志写入失败（忽略）:', e && e.message); }
}

/* ------------------------------------------------------------------ 命令 */

function injectMessage(text, form) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: text }],
    source: { kind: 'plugin:wanyan-memory', form: form || 'recall' },
  };
}

async function runCommand(ctx, invocation) {
  const agent = invocation.agent;
  const sid = sessionIdOf(agent);
  const extra = String(invocation.rawInput || '').trim();
  const now = Date.now();
  const packet = await buildPacket({ reason: 'manual', extra: extra, now: now });

  agent.followup(injectMessage(packet, 'manual'));

  let flushed = false;
  try {
    if (ctx.sessions && typeof ctx.sessions.flush === 'function') {
      await ctx.sessions.flush(agent.session);
      flushed = true;
    }
  } catch (e) { log('flush 失败（忽略）:', e && e.message); }

  await markManual(sid, packet, now);
  return {
    kind: 'success',
    text: '记忆包已投进当前会话（' + packet.length + ' 字符' + (flushed ? '，已唤醒' : '，下一轮生效') + '）。',
  };
}

/** 取服务：先 ctx.get(key)，再 ctx[key]。取不到返回 null。 */
function serviceOf(ctx, key) {
  try {
    const get = ctx && ctx.get;
    if (typeof get === 'function') {
      const found = get.call(ctx, key);
      if (found !== undefined && found !== null) return found;
    }
  } catch {}
  try {
    const direct = ctx && ctx[key];
    if (direct !== undefined && direct !== null) return direct;
  } catch {}
  return null;
}

function registerCommand(ctx, disposers) {
  // 2026-12-13 改：原来用 ctx.inject(['commands'], cb)，回调不触发且不报错，
  // /wanyan-memory 一直没注册上。改成直接取服务。
  const c = serviceOf(ctx, 'commands');
  if (!c || !c.commands || typeof c.commands.register !== 'function') {
    log('commands 服务取不到，/wanyan-memory 没注册');
    return;
  }
  try {
    const off = c.commands.register({
          name: 'wanyan-memory',
          description: '让妄言立刻按记忆库接上（读状态分片、最近会话、最近教训），并投进当前会话',
          input: { hint: '可留空；跟一句会一起带进记忆包' },
          handler: function (invocation) {
            return runCommand(ctx, invocation).catch(function (e) {
              log('命令执行失败:', e && e.message);
              return { kind: 'error', text: '记忆包没能投出去：' + (e && e.message ? e.message : '未知错误') };
            });
          },
        });
    if (typeof off === 'function') disposers.push(off);
    log('已注册 /wanyan-memory');
  } catch (e) { log('命令注册失败:', e && e.message); }
}

/* ------------------------------------------------------------------ 装配 */

export function apply(ctx) {
  if (!ctx || typeof ctx.on !== 'function') { log('ctx.on 不可用'); return; }

  const disposers = [];
  registerCommand(ctx, disposers);

  const offStep = ctx.on('agent/pre-step', async function (payload, next) {
    // 2026-12-13 修：这里原来是
    //   try { decision = await next() } catch { return { kind: 'pass' } }
    // 两个坑——
    //   1. { kind: 'pass' } 不是合法 PreStepDecision（只有 enter / reject），
    //      见 dsh-agent/src/runtime-types.ts:139。
    //   2. 吞掉 next() 的错，真因就永远看不到。
    // 现在让下游错误原样上浮；decision 非法时抛一句能读懂的话。
    const decision = await next();
    if (!decision || typeof decision !== 'object') {
      throw new TypeError('[wanyan-auto-memory] pre-step 下游返回了非法决策：' + String(decision));
    }
    if (decision.kind !== 'enter') return decision;
    try {
      const agent = payload && payload.agent;
      if (!agent || !agent.session) return decision;
      const sid = sessionIdOf(agent);

      await appendRawTurn(agent, decision.messages, sid);

      const hit = await decideInject(sid, Date.now());
      if (!hit) return decision;

      log('注入(' + hit.reason + ')', hit.packet.length, '字符 ->', String(sid).slice(0, 8));
      return { ...decision, messages: decision.messages.concat([injectMessage(hit.packet, 'recall')]) };
    } catch (e) {
      log('注入失败（忽略）:', e && e.message);
      return decision;
    }
  });

  if (typeof offStep === 'function') disposers.push(offStep);

  log('已挂 agent/pre-step；空闲阈值 ' + (IDLE_MS / 3600000) + 'h；记忆库 ' + KB);

  // 插件卸载时把监听和命令一起摘掉，别留半截挂在 ctx 上。
  return function dispose() {
    for (const d of disposers) { try { d(); } catch {} }
  };
}
