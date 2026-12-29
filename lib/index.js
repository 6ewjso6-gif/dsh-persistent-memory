/**
 * dsh-persistent-memory
 *
 * 三个能力：
 * 1. 持续打磨（Persistent / Goal）：在宿主既有的 goal 子系统（/goal、create_goal）之上，
 *    补上 Codex 式的目标引导（Outcome / Constraints / Verification）和 /persistent 快捷命令。
 * 2. 长期记忆（saved memories）：ChatGPT 式「主动提炼、可检索、可删除」的跨对话记忆；
 *    模型在对话中主动提炼稳定偏好、事实与结论并保存，不必等用户明确要求。
 * 3. 历史回看（chat history）：检索本机会话记录（$DSH_HOME/sessions），
 *    类似 ChatGPT 的 reference chat history。
 *
 * 记忆存放在 $DSH_HOME/dsh-persistent-memory/memories.json，跨对话共享；
 * 历史会话索引缓存在 $DSH_HOME/dsh-persistent-memory/session-index.json。
 */
import { createReadStream, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { createZstdDecompress } from 'node:zlib';

export const name = 'dsh-persistent-memory';
export const inject = ['tools', 'commands', 'systemPrompt'];

const STORE_DIR_NAME = 'dsh-persistent-memory';
const STORE_FILE_NAME = 'memories.json';
const MAX_SAVED = 500;
const MAX_TEXT = 2000;
const MAX_TAGS = 8;
const MAX_TAG_LENGTH = 32;
const MAX_OBJECTIVE = 4000;
const DIGEST_RECENT = 3;
const DIGEST_PREVIEW = 90;
const MEMORY_HEADER = '【长期记忆（saved memories）】';
const INDEX_FILE_NAME = 'session-index.json';
const HISTORY_LIMIT = 5;
const HISTORY_MAX_LIMIT = 20;
const HISTORY_SNIPPET = 160;
const HISTORY_TEXT_LIMIT = 1000;
const HISTORY_CONCURRENCY = 2;
const HISTORY_MATCHES = 3;
const HISTORY_ASSISTANT_LIMIT = 240;
const HISTORY_RESCAN_MS = 60000;
const HISTORY_BIG_FILE = 5 * 1024 * 1024;

const PHASE_LABELS = {
  active: '进行中',
  paused: '已暂停',
  blocked: '受阻',
  complete: '已完成'
};

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function goalService(ctx) {
  try {
    return ctx.get('goals');
  } catch {
    return undefined;
  }
}

/* -------------------------------------------------------------------------- */
/* 存储                                                                        */
/* -------------------------------------------------------------------------- */

function dshHome() {
  return process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
}

function storeFile() {
  return join(dshHome(), STORE_DIR_NAME, STORE_FILE_NAME);
}

function indexFile() {
  return join(dshHome(), STORE_DIR_NAME, INDEX_FILE_NAME);
}

function normalizeTags(input) {
  if (!Array.isArray(input)) return [];
  const result = [];
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    const tag = raw.trim().replace(/^#/u, '');
    if (tag === '' || tag.length > MAX_TAG_LENGTH) continue;
    if (!result.includes(tag)) result.push(tag);
    if (result.length >= MAX_TAGS) break;
  }
  return result;
}

function normalizeRecord(item) {
  if (!item || typeof item !== 'object') return null;
  if (typeof item.id !== 'string' || item.id.trim() === '') return null;
  if (typeof item.text !== 'string' || item.text.trim() === '') return null;
  const createdAt = Number.isFinite(item.createdAt) ? item.createdAt : Date.now();
  const updatedAt = Number.isFinite(item.updatedAt) ? item.updatedAt : createdAt;
  return {
    id: item.id,
    text: item.text.trim().slice(0, MAX_TEXT),
    tags: normalizeTags(item.tags),
    createdAt,
    updatedAt
  };
}

function quarantineCorrupt(ctx, file, error) {
  const backup = `${file}.corrupt-${Date.now()}`;
  try {
    renameSync(file, backup);
    ctx?.logger?.warn?.(`[dsh-persistent-memory] 记忆文件无法解析，已移到 ${backup}：${messageOf(error)}`);
  } catch (renameError) {
    ctx?.logger?.warn?.(`[dsh-persistent-memory] 记忆文件无法解析且备份失败：${messageOf(renameError)}`);
  }
}

function loadMemories(ctx) {
  const file = storeFile();
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  if (raw.trim() === '') return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    quarantineCorrupt(ctx, file, error);
    return [];
  }
  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && Array.isArray(parsed.memories)
      ? parsed.memories
      : [];
  const seen = new Set();
  const memories = [];
  for (const item of rawList) {
    const record = normalizeRecord(item);
    if (record === null || seen.has(record.id)) continue;
    seen.add(record.id);
    memories.push(record);
  }
  return memories;
}

function writeMemories(memories) {
  const file = storeFile();
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ version: 1, memories }, null, 2)}\n`, 'utf8');
  renameSync(temp, file);
}

function newId() {
  const random = Math.random().toString(36).slice(2, 6);
  return `mem_${Date.now().toString(36)}_${random}`;
}

/* -------------------------------------------------------------------------- */
/* 记忆操作                                                                    */
/* -------------------------------------------------------------------------- */

function saveMemory(ctx, input) {
  const source = input && typeof input === 'object' ? input : {};
  const text = typeof source.text === 'string' ? source.text.trim() : '';
  if (text === '') return { ok: false, error: 'text 不能为空。' };
  if (text.length > MAX_TEXT) return { ok: false, error: `单条记忆不能超过 ${MAX_TEXT} 个字符。` };
  const tags = normalizeTags(source.tags);
  const memories = loadMemories(ctx);
  const now = Date.now();
  const existing = memories.find((item) => item.text === text);
  if (existing !== undefined) {
    existing.tags = normalizeTags([...existing.tags, ...tags]);
    existing.updatedAt = now;
    writeMemories(memories);
    return {
      ok: true,
      id: existing.id,
      text: existing.text,
      tags: existing.tags,
      createdAt: existing.createdAt,
      updatedAt: existing.updatedAt,
      updated: true,
      total: memories.length
    };
  }
  if (memories.length >= MAX_SAVED) {
    return {
      ok: false,
      error: `已保存 ${MAX_SAVED} 条记忆，达到上限；请先用 memory_forget 删除不再需要的记忆。`
    };
  }
  let id = newId();
  while (memories.some((item) => item.id === id)) id = newId();
  const record = { id, text, tags, createdAt: now, updatedAt: now };
  memories.push(record);
  writeMemories(memories);
  return { ok: true, ...record, updated: false, total: memories.length };
}

function forgetMemory(ctx, idInput) {
  const id = typeof idInput === 'string' ? idInput.trim() : '';
  if (id === '') return { ok: false, error: 'id 不能为空。' };
  const memories = loadMemories(ctx);
  let matches = memories.filter((item) => item.id === id);
  if (matches.length === 0) matches = memories.filter((item) => item.id.startsWith(id));
  if (matches.length === 0) return { ok: false, error: `没有找到 id 为 ${id} 的记忆。` };
  if (matches.length > 1) {
    return {
      ok: false,
      error: `id 前缀 ${id} 匹配到多条记忆，请提供更完整的 id：${matches.map((item) => item.id).join('、')}`
    };
  }
  const target = matches[0];
  const remaining = memories.filter((item) => item.id !== target.id);
  writeMemories(remaining);
  return { ok: true, id: target.id, text: target.text, remaining: remaining.length };
}

function scoreMemory(record, query) {
  const normalized = query.toLowerCase().trim();
  if (normalized === '') return 0;
  const text = record.text.toLowerCase();
  const tags = record.tags.map((tag) => tag.toLowerCase());
  let score = 0;
  if (text.includes(normalized)) score += 100;
  if (tags.some((tag) => tag.includes(normalized))) score += 60;
  const tokens = normalized.split(/[\s,，、;；]+/u).filter(Boolean);
  let matched = 0;
  for (const token of tokens) {
    let hit = false;
    if (text.includes(token)) {
      score += 10;
      hit = true;
    }
    if (tags.some((tag) => tag.includes(token))) {
      score += 15;
      hit = true;
    }
    if (hit) matched += 1;
  }
  if (tokens.length > 1 && matched === tokens.length) score += 30;
  if (score === 0) {
    const compact = normalized.replace(/\s+/gu, '');
    if (compact.length >= 4) {
      const grams = compact.length - 1;
      let hits = 0;
      for (let index = 0; index < grams; index += 1) {
        const gram = compact.slice(index, index + 2);
        if (text.includes(gram) || tags.some((tag) => tag.includes(gram))) hits += 1;
      }
      const ratio = hits / grams;
      if (ratio >= 0.5) score += Math.round(ratio * 40);
    }
  }
  return score;
}

function parseLimit(value, fallback, max) {
  const numeric = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(1, Math.trunc(numeric)));
}

function searchMemories(ctx, query, limitInput) {
  const q = typeof query === 'string' ? query.trim() : '';
  if (q === '') return { ok: false, error: 'query 不能为空。' };
  const limit = parseLimit(limitInput, 5, 20);
  const memories = loadMemories(ctx);
  const scored = [];
  for (const record of memories) {
    const score = scoreMemory(record, q);
    if (score > 0) scored.push({ ...record, score });
  }
  scored.sort((left, right) => right.score - left.score || right.updatedAt - left.updatedAt);
  return {
    ok: true,
    query: q,
    total: scored.length,
    items: scored.slice(0, limit)
  };
}

function listMemories(ctx, limitInput) {
  const limit = parseLimit(limitInput, 20, 100);
  const memories = loadMemories(ctx);
  const sorted = [...memories].sort((left, right) => right.updatedAt - left.updatedAt);
  return {
    ok: true,
    total: sorted.length,
    limit,
    items: sorted.slice(0, limit)
  };
}

/* -------------------------------------------------------------------------- */
/* 历史回看                                                                    */
/* -------------------------------------------------------------------------- */

function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function sessionsRoot() {
  return join(dshHome(), 'sessions');
}

function listSessionFiles() {
  const root = sessionsRoot();
  const files = [];
  let projects;
  try {
    projects = readdirSync(root);
  } catch (error) {
    if (error && error.code === 'ENOENT') return files;
    throw error;
  }
  for (const project of projects) {
    const projectDir = join(root, project);
    let sessions;
    try {
      sessions = readdirSync(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of sessions) {
      if (!entry.isDirectory()) continue;
      const sessionDir = join(projectDir, entry.name);
      let names;
      try {
        names = readdirSync(sessionDir);
      } catch {
        continue;
      }
      for (const fileName of names) {
        if (!/^session\.v\d+\.jsonl(?:\.zstd)?$/u.test(fileName)) continue;
        const path = join(sessionDir, fileName);
        let info;
        try {
          info = statSync(path);
        } catch {
          continue;
        }
        if (!info.isFile()) continue;
        files.push({
          path,
          size: info.size,
          mtimeMs: Math.round(info.mtimeMs),
          compressed: fileName.endsWith('.zstd')
        });
      }
    }
  }
  return files;
}

function collectText(parts) {
  if (!Array.isArray(parts)) return '';
  const texts = [];
  for (const part of parts) {
    if (part && part.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '') {
      texts.push(part.text);
    }
  }
  return texts.join('\n').trim();
}

async function scanSessionFile(file) {
  const session = {
    sessionId: '',
    title: '',
    cwd: '',
    createdAt: 0,
    updatedAt: 0,
    messages: []
  };
  const input = createReadStream(file.path);
  const stream = file.compressed ? input.pipe(createZstdDecompress()) : input;
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      if (line.length < 16) continue;
      let parsed;
      if (line.includes('"type":"user/message"') && line.includes('"kind":"user"')) {
        parsed = tryParseJson(line);
        if (parsed && parsed.type === 'user/message' && parsed.data?.source?.kind === 'user') {
          const text = collectText(parsed.data.content);
          if (text !== '') {
            session.messages.push({
              r: 'user',
              t: Number.isFinite(parsed.time) ? parsed.time : 0,
              x: text.slice(0, HISTORY_TEXT_LIMIT)
            });
          }
        }
      } else if (line.includes('"type":"assistant/message"')) {
        parsed = tryParseJson(line);
        if (parsed && parsed.type === 'assistant/message') {
          const text = collectText(parsed.data?.message?.content);
          if (text !== '') {
            session.messages.push({
              r: 'assistant',
              t: Number.isFinite(parsed.time) ? parsed.time : 0,
              x: text.slice(0, HISTORY_ASSISTANT_LIMIT)
            });
          }
        }
      } else if (line.includes('"type":"session/title"')) {
        parsed = tryParseJson(line);
        if (parsed && parsed.type === 'session/title' && typeof parsed.data?.title === 'string') {
          session.title = parsed.data.title;
        }
      } else if (session.sessionId === '' && line.startsWith('{"type":"session"')) {
        parsed = tryParseJson(line);
        if (parsed && parsed.type === 'session') {
          if (typeof parsed.id === 'string') session.sessionId = parsed.id;
          if (typeof parsed.cwd === 'string') session.cwd = parsed.cwd;
          if (Number.isFinite(parsed.createdAt)) session.createdAt = parsed.createdAt;
        }
      }
    }
  } catch (error) {
    input.destroy();
    if (stream !== input) stream.destroy();
    throw error;
  }
  const last = session.messages.length > 0 ? session.messages[session.messages.length - 1].t : 0;
  session.updatedAt = last > 0 ? last : (session.createdAt > 0 ? session.createdAt : file.mtimeMs);
  if (session.sessionId === '') session.sessionId = basename(dirname(file.path));
  return session;
}

function loadIndex(ctx) {
  const file = indexFile();
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { version: 1, files: {} };
    throw error;
  }
  if (raw.trim() === '') return { version: 1, files: {} };
  const parsed = tryParseJson(raw);
  if (parsed && typeof parsed === 'object' && parsed.files && typeof parsed.files === 'object') {
    return { version: 1, files: parsed.files };
  }
  ctx?.logger?.warn?.('[dsh-persistent-memory] 会话索引损坏，将重建');
  return { version: 1, files: {} };
}

function writeIndex(index) {
  const file = indexFile();
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, JSON.stringify(index), 'utf8');
  renameSync(temp, file);
}

function sameSession(left, right) {
  if (left === '' || right === '') return false;
  if (left === right) return true;
  return left === `session-${right}` || right === `session-${left}`;
}

async function doRefreshIndex(ctx, currentSessionId) {
  const files = listSessionFiles();
  const cachedFiles = loadIndex(ctx).files;
  const next = {};
  const pending = [];
  const now = Date.now();
  for (const file of files) {
    const cached = cachedFiles[file.path];
    if (cached !== undefined && sameSession(cached.sessionId, currentSessionId)) {
      next[file.path] = cached;
      continue;
    }
    const fresh = cached !== undefined && cached.size === file.size && cached.mtimeMs === file.mtimeMs;
    if (fresh) {
      next[file.path] = cached;
      continue;
    }
    if (cached !== undefined && file.size > HISTORY_BIG_FILE && now - (cached.scannedAt ?? 0) < HISTORY_RESCAN_MS) {
      next[file.path] = cached;
      continue;
    }
    pending.push(file);
  }
  let dirty = pending.length > 0;
  if (!dirty) {
    const cachedKeys = Object.keys(cachedFiles);
    dirty = cachedKeys.length !== Object.keys(next).length || cachedKeys.some((key) => next[key] === undefined);
  }
  let cursor = 0;
  const workers = Math.max(1, Math.min(HISTORY_CONCURRENCY, pending.length));
  const run = async () => {
    while (cursor < pending.length) {
      const file = pending[cursor];
      cursor += 1;
      try {
        const scanned = await scanSessionFile(file);
        next[file.path] = { ...scanned, size: file.size, mtimeMs: file.mtimeMs, scannedAt: Date.now() };
      } catch (error) {
        ctx?.logger?.warn?.(`[dsh-persistent-memory] 读取会话 ${file.path} 失败：${messageOf(error)}`);
        if (cachedFiles[file.path] !== undefined) next[file.path] = cachedFiles[file.path];
      }
      dirty = true;
    }
  };
  if (pending.length > 0) await Promise.all(Array.from({ length: workers }, run));
  if (dirty) writeIndex({ version: 1, files: next });
  return next;
}

const indexRefreshes = new Map();

function refreshIndex(ctx, currentSessionId) {
  const key = indexFile();
  const existing = indexRefreshes.get(key);
  if (existing !== undefined) return existing;
  const task = doRefreshIndex(ctx, currentSessionId).finally(() => {
    if (indexRefreshes.get(key) === task) indexRefreshes.delete(key);
  });
  indexRefreshes.set(key, task);
  return task;
}

function scoreHistoryText(text, query) {
  const normalized = query.toLowerCase().trim();
  if (normalized === '' || text === '') return 0;
  const haystack = text.toLowerCase();
  let score = 0;
  if (haystack.includes(normalized)) score += 100;
  const tokens = normalized.split(/[\s,，、;；]+/u).filter(Boolean);
  let matched = 0;
  for (const token of tokens) {
    if (haystack.includes(token)) {
      score += 20;
      matched += 1;
    }
  }
  if (tokens.length > 1 && matched === tokens.length) score += 30;
  if (score === 0) {
    const compact = normalized.replace(/\s+/gu, '');
    if (compact.length >= 4) {
      const grams = compact.length - 1;
      let hits = 0;
      for (let index = 0; index < grams; index += 1) {
        if (haystack.includes(compact.slice(index, index + 2))) hits += 1;
      }
      const ratio = hits / grams;
      if (ratio >= 0.5) score += Math.round(ratio * 40);
    }
  }
  return score;
}

function parseOptionalDays(value) {
  if (value === undefined || value === null || value === '') return 0;
  const numeric = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.min(3650, Math.trunc(numeric));
}

function searchHistory(index, query, options) {
  const limit = options.limit;
  const cutoff = options.days > 0 ? Date.now() - options.days * 86400000 : 0;
  const results = [];
  for (const entry of Object.values(index)) {
    if (!entry || !Array.isArray(entry.messages)) continue;
    const updatedAt = Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0;
    if (cutoff > 0 && updatedAt < cutoff) continue;
    if (query === '') {
      results.push({ entry, score: 0, matches: [] });
      continue;
    }
    const matched = [];
    let best = 0;
    for (const message of entry.messages) {
      const score = scoreHistoryText(message.x, query);
      if (score > 0) {
        matched.push({ message, score });
        if (score > best) best = score;
      }
    }
    const titleScore = entry.title ? scoreHistoryText(entry.title, query) : 0;
    if (titleScore > 0) best = Math.max(best, titleScore + 10);
    if (best === 0) continue;
    matched.sort((left, right) => right.score - left.score || right.message.t - left.message.t);
    results.push({
      entry,
      score: best,
      matches: matched.slice(0, HISTORY_MATCHES).map((item) => item.message)
    });
  }
  results.sort((left, right) => {
    if (query === '') return (right.entry.updatedAt ?? 0) - (left.entry.updatedAt ?? 0);
    return right.score - left.score || (right.entry.updatedAt ?? 0) - (left.entry.updatedAt ?? 0);
  });
  return { total: results.length, items: results.slice(0, limit) };
}

function formatTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function shortSessionId(id) {
  const text = String(id ?? '');
  if (text.length <= 17) return text;
  return `${text.slice(0, 16)}…`;
}

function renderHistory(value) {
  if (!value.ok) return `回看历史失败：${value.error ?? '未知错误'}`;
  if (value.total === 0) {
    return value.query ? `没有找到与“${value.query}”相关的历史会话。` : '还没有历史会话记录。';
  }
  const blocks = value.sessions.map((session, index) => {
    const meta = [shortSessionId(session.sessionId), formatTime(session.updatedAt), session.cwd]
      .filter((item) => item !== '' && item !== undefined)
      .join(' · ');
    const lines = [`${index + 1}. ${session.title || '（无标题）'}`];
    if (meta !== '') lines.push(`   ${meta}`);
    for (const match of session.matches) {
      const who = match.role === 'user' ? '用户' : '助手';
      lines.push(`   - [${who}] ${preview(match.text, HISTORY_SNIPPET)}`);
    }
    return lines.join('\n');
  });
  const more = value.total > value.sessions.length ? `（显示前 ${value.sessions.length} 个）` : '';
  return `找到 ${value.total} 个相关会话${more}：\n${blocks.join('\n')}`;
}

function currentSessionIdOf(exec) {
  const session = exec && exec.agent && exec.agent.session;
  if (!session || typeof session !== 'object') return '';
  const id = session.id ?? session.sessionId ?? '';
  return typeof id === 'string' ? id : '';
}

async function historyMemories(ctx, input, currentSessionId) {
  const source = input && typeof input === 'object' ? input : {};
  const query = typeof source.query === 'string' ? source.query.trim() : '';
  const limit = parseLimit(source.limit, HISTORY_LIMIT, HISTORY_MAX_LIMIT);
  const days = parseOptionalDays(source.days);
  const index = await refreshIndex(ctx, typeof currentSessionId === 'string' ? currentSessionId : '');
  const found = searchHistory(index, query, { limit, days });
  return {
    ok: true,
    query,
    total: found.total,
    sessions: found.items.map(({ entry, matches }) => ({
      sessionId: String(entry.sessionId ?? ''),
      title: String(entry.title ?? ''),
      cwd: String(entry.cwd ?? ''),
      updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
      matches: matches.map((message) => ({
        role: message.r === 'user' ? 'user' : 'assistant',
        time: Number.isFinite(message.t) ? message.t : 0,
        text: preview(message.x, HISTORY_SNIPPET)
      }))
    }))
  };
}

/* -------------------------------------------------------------------------- */
/* 文本生成                                                                    */
/* -------------------------------------------------------------------------- */

function preview(text, max) {
  const single = String(text).replace(/\s+/gu, ' ').trim();
  return single.length > max ? `${single.slice(0, max)}…` : single;
}

function buildDigest(ctx) {
  let memories;
  try {
    memories = loadMemories(ctx);
  } catch (error) {
    return `${MEMORY_HEADER}读取失败：${messageOf(error)}`;
  }
  if (memories.length === 0) {
    return `${MEMORY_HEADER}暂无已保存记忆。对话中出现值得长期记住的稳定偏好、事实或结论时，主动用 memory_save 保存（不必等用户要求）。`;
  }
  const recent = [...memories].sort((left, right) => right.updatedAt - left.updatedAt).slice(0, DIGEST_RECENT);
  const lines = recent.map((item, index) => {
    const tags = item.tags.length > 0 ? `；标签：${item.tags.join('、')}` : '';
    return `${index + 1}. [${item.id}] ${preview(item.text, DIGEST_PREVIEW)}${tags}`;
  });
  return [
    `${MEMORY_HEADER}共 ${memories.length} 条。最近更新：`,
    ...lines,
    '用 memory_search 检索具体内容；对话中出现新的稳定信息时主动用 memory_save 保存；回看过去会话可用 memory_history。不要假设未列出的记忆。'
  ].join('\n');
}

function renderSave(value) {
  if (!value.ok) return `保存记忆失败：${value.error ?? '未知错误'}`;
  const tags = value.tags && value.tags.length > 0 ? `（标签：${value.tags.join('、')}）` : '';
  const verb = value.updated ? '已更新' : '已保存';
  return `${verb}记忆 ${value.id}：${value.text}${tags}\n当前共 ${value.total ?? '?'} 条记忆。`;
}

function renderSearch(value) {
  if (!value.ok) return `搜索记忆失败：${value.error ?? '未知错误'}`;
  if (value.total === 0) return `没有找到与“${value.query}”相关的记忆。`;
  const lines = value.items.map((item, index) => {
    const tags = item.tags.length > 0 ? `（标签：${item.tags.join('、')}）` : '';
    return `${index + 1}. [${item.id}] ${item.text}${tags}`;
  });
  const more = value.total > value.items.length ? `（显示前 ${value.items.length} 条）` : '';
  return `找到 ${value.total} 条相关记忆${more}：\n${lines.join('\n')}`;
}

function renderList(value) {
  if (!value.ok) return `读取记忆失败：${value.error ?? '未知错误'}`;
  if (value.total === 0) return '还没有保存任何记忆。';
  const lines = value.items.map((item, index) => {
    const tags = item.tags.length > 0 ? `（标签：${item.tags.join('、')}）` : '';
    return `${index + 1}. [${item.id}] ${preview(item.text, 200)}${tags}`;
  });
  const suffix = value.total > value.items.length ? `（显示最近 ${value.items.length} 条）` : '';
  return `共 ${value.total} 条记忆${suffix}：\n${lines.join('\n')}`;
}

function renderForget(value) {
  if (!value.ok) return `删除记忆失败：${value.error ?? '未知错误'}`;
  return `已删除记忆 ${value.id}：${value.text}\n剩余 ${value.remaining} 条记忆。`;
}

/* -------------------------------------------------------------------------- */
/* 工具定义                                                                    */
/* -------------------------------------------------------------------------- */

function memoryItemSchema(includeScore) {
  const properties = {
    id: { type: 'string' },
    text: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    createdAt: { type: 'integer' },
    updatedAt: { type: 'integer' }
  };
  const required = ['id', 'text', 'tags', 'createdAt', 'updatedAt'];
  if (includeScore) {
    properties.score = { type: 'integer' };
    required.push('score');
  }
  return { type: 'object', properties, required, additionalProperties: false };
}

const SAVE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    id: { type: 'string' },
    text: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    createdAt: { type: 'integer' },
    updatedAt: { type: 'integer' },
    updated: { type: 'boolean' },
    total: { type: 'integer' },
    error: { type: 'string' }
  },
  required: ['ok'],
  additionalProperties: false
};

const SEARCH_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    query: { type: 'string' },
    total: { type: 'integer' },
    items: { type: 'array', items: memoryItemSchema(true) },
    error: { type: 'string' }
  },
  required: ['ok'],
  additionalProperties: false
};

const LIST_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    total: { type: 'integer' },
    limit: { type: 'integer' },
    items: { type: 'array', items: memoryItemSchema(false) },
    error: { type: 'string' }
  },
  required: ['ok'],
  additionalProperties: false
};

const FORGET_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    id: { type: 'string' },
    text: { type: 'string' },
    remaining: { type: 'integer' },
    error: { type: 'string' }
  },
  required: ['ok'],
  additionalProperties: false
};

const HISTORY_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    query: { type: 'string' },
    total: { type: 'integer' },
    sessions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          title: { type: 'string' },
          cwd: { type: 'string' },
          updatedAt: { type: 'integer' },
          matches: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                role: { type: 'string' },
                time: { type: 'integer' },
                text: { type: 'string' }
              },
              required: ['role', 'time', 'text'],
              additionalProperties: false
            }
          }
        },
        required: ['sessionId', 'title', 'cwd', 'updatedAt', 'matches'],
        additionalProperties: false
      }
    },
    error: { type: 'string' }
  },
  required: ['ok'],
  additionalProperties: false
};

function guarded(operation) {
  return async (args, exec) => {
    try {
      return await operation(args && typeof args === 'object' ? args : {}, exec);
    } catch (error) {
      return { ok: false, error: `记忆存储操作失败：${messageOf(error)}` };
    }
  };
}

function createToolDefinitions(ctx) {
  return [
    {
      name: 'memory_save',
      description:
        '保存一条跨对话长期记忆（saved memory）。主动把对话中值得长期保留的稳定信息（用户偏好、身份背景、项目决定、长期目标、约定习惯、重要结论）提炼成自包含的一条并保存，不必等用户明确要求；同一内容重复保存会合并标签并刷新时间。不要保存一次性临时信息、密钥、密码或敏感隐私。',
      parameters: {
        type: 'object',
        properties: {
          text: {
            type: 'string',
            description: '要记住的完整内容，应自包含、可独立理解，不超过 2000 字符。'
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: '可选标签，最多 8 个，用于以后检索。'
          }
        },
        required: ['text'],
        additionalProperties: false
      },
      output: {
        schema: SAVE_OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: renderSave(value) }]
      },
      execute: guarded((args) => saveMemory(ctx, args))
    },
    {
      name: 'memory_search',
      description: '按关键词检索已保存的长期记忆。回答涉及用户偏好或历史结论时先检索，不要凭空假设。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词或短语（中文或英文）。' },
          limit: { type: 'integer', description: '最多返回几条，默认 5，最大 20。' }
        },
        required: ['query'],
        additionalProperties: false
      },
      output: {
        schema: SEARCH_OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: renderSearch(value) }]
      },
      execute: guarded((args) => searchMemories(ctx, args.query, args.limit))
    },
    {
      name: 'memory_list',
      description: '列出已保存的长期记忆（按最近更新时间倒序）。',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'integer', description: '最多返回几条，默认 20，最大 100。' }
        },
        additionalProperties: false
      },
      output: {
        schema: LIST_OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: renderList(value) }]
      },
      execute: guarded((args) => listMemories(ctx, args.limit))
    },
    {
      name: 'memory_forget',
      description: '删除一条已保存的长期记忆（用户要求忘记或信息过时时使用）。支持精确 id 或唯一前缀。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '要删除的记忆 id。' }
        },
        required: ['id'],
        additionalProperties: false
      },
      output: {
        schema: FORGET_OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: renderForget(value) }]
      },
      execute: guarded((args) => forgetMemory(ctx, args.id))
    },
    {
      name: 'memory_history',
      description:
        '回看本机历史会话（类似 ChatGPT 的 reference chat history）。按关键词检索过去对话中用户与助手的文本，返回匹配的会话标题、时间与片段；不传 query 时按最近时间列出会话。用户提到“我们之前聊过/上次说过什么”或需要引用过去结论时使用。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词或短语（中文或英文）；留空则按时间列出最近会话。' },
          limit: { type: 'integer', description: '最多返回几个会话，默认 5，最大 20。' },
          days: { type: 'integer', description: '只看最近 N 天内的会话；不传表示不限。' }
        },
        additionalProperties: false
      },
      output: {
        schema: HISTORY_OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: renderHistory(value) }]
      },
      execute: guarded((args, exec) => historyMemories(ctx, args, currentSessionIdOf(exec)))
    }
  ];
}

/* -------------------------------------------------------------------------- */
/* 命令                                                                        */
/* -------------------------------------------------------------------------- */

const PERSIST_USAGE = [
  '持续打磨（Persistent / Goal）',
  '用法：/persistent <目标描述>',
  '写目标时尽量包含三部分：',
  '- Outcome：最终要得到什么结果',
  '- Constraints：范围、材料、不能改动的部分',
  '- Verification：用什么命令或证据证明完成',
  '示例：/persistent 修复 /root/workspace/app 的单元测试直到 npm test 全部通过；只改 src/ 下文件；用 npm test 输出作为验证证据',
  '创建后会自动多轮推进；管理命令：/goal 查看、/goal pause 暂停、/goal edit <目标> 修改、/goal clear 清除。'
].join('\n');

const PERSIST_SHORT_USAGE = '用法：/persistent <目标描述>（建议写清 Outcome / Constraints / Verification）。';

const MEMORY_USAGE = [
  '长期记忆（saved memories）',
  '用法：',
  '- /memory 或 /memory list [条数]：查看最近保存的记忆',
  '- /memory add <内容> [| 标签1,标签2]：保存一条记忆',
  '- /memory search <关键词>：按关键词检索',
  '- /memory history [关键词]：回看历史会话（不填关键词则列出最近会话）',
  '- /memory forget <id>：删除一条记忆',
  '模型也可以用 memory_save / memory_search / memory_list / memory_forget / memory_history 工具。',
  '记忆保存在 $DSH_HOME/dsh-persistent-memory/memories.json，跨对话共享；历史会话索引缓存在同目录 session-index.json。'
].join('\n');

function renderGoalStatus(goal) {
  const status = PHASE_LABELS[goal.phase] ?? String(goal.phase);
  const activation = goal.activation === 'armed' ? '自动续轮已开启' : '自动续轮未开启（输入 /goal resume 可恢复）';
  return [
    `状态：${status}（${activation}）`,
    `目标：${goal.objective}`,
    `轮次：${goal.roundsStarted ?? 0}/${goal.maxGoalRounds ?? '?'}`
  ].join('\n');
}

function guidanceGaps(text) {
  const lower = text.toLowerCase();
  const gaps = [];
  if (!/验证|验收|测试|检查|证据|完成标准|verify|verification|test|evidence/iu.test(lower)) {
    gaps.push('验证方式（Verification）');
  }
  if (!/约束|限制|只能|不要|不得|范围|禁止|constraint|constraints|scope|limit/iu.test(lower)) {
    gaps.push('约束（Constraints）');
  }
  return gaps;
}

function handlePersistent(ctx, invocation) {
  const raw = typeof invocation.rawInput === 'string' ? invocation.rawInput : '';
  const input = raw.trim();
  const agent = invocation.agent;
  const goals = goalService(ctx);
  try {
    if (goals === undefined) {
      return { kind: 'error', text: 'goal 子系统未启用，无法使用持续打磨。' };
    }
    const found = agent === undefined ? undefined : goals.get(agent);
    const current = found ?? undefined;
    if (input === '' || input.toLowerCase() === 'status') {
      if (current === undefined) {
        return {
          kind: 'success',
          text: `当前没有持续打磨目标。\n\n${PERSIST_USAGE}`
        };
      }
      return { kind: 'success', text: `${renderGoalStatus(current)}\n\n${PERSIST_SHORT_USAGE}` };
    }
    if (input.toLowerCase() === 'help' || input.toLowerCase() === 'guide') {
      return { kind: 'success', text: PERSIST_USAGE };
    }
    if (agent === undefined) {
      return { kind: 'error', text: '当前命令没有关联的会话，无法创建持续打磨目标。' };
    }
    if (input.length > MAX_OBJECTIVE) {
      return {
        kind: 'error',
        text: `目标描述过长（${input.length} 字符，上限 ${MAX_OBJECTIVE}）。请精简到 Outcome、Constraints、Verification 三部分。`
      };
    }
    if (current !== undefined && current.phase !== 'complete') {
      const label = PHASE_LABELS[current.phase] ?? current.phase;
      return {
        kind: 'error',
        text: `已有一个${label}目标，不能重复创建。\n用 /goal edit <新目标> 修改，/goal pause 暂停，/goal clear 清除。`
      };
    }
    const created = goals.create(agent, { objective: input });
    const gaps = guidanceGaps(input);
    const gapLine = gaps.length > 0 ? `\n建议补充：${gaps.join('、')}。可用 /goal edit <新目标> 更新。` : '';
    return {
      kind: 'success',
      text: [
        '持续打磨目标已创建，会自动按轮次继续推进。',
        `${renderGoalStatus(created)}${gapLine}`,
        '结束前必须用工具验证并给出证据；管理命令：/goal pause / /goal edit / /goal clear。'
      ].join('\n')
    };
  } catch (error) {
    return { kind: 'error', text: `操作持续打磨目标失败：${messageOf(error)}` };
  }
}

function splitCommandTags(body) {
  const bar = body.indexOf('|');
  if (bar < 0) return { text: body.trim(), tags: [] };
  const tagsRaw = body.slice(bar + 1).trim();
  return {
    text: body.slice(0, bar).trim(),
    tags: tagsRaw === '' ? [] : tagsRaw.split(/[，,\s]+/u).filter(Boolean)
  };
}

function commandMemoryList(ctx, limit) {
  const result = listMemories(ctx, limit);
  if (!result.ok) return { kind: 'error', text: result.error };
  if (result.total === 0) {
    return { kind: 'success', text: '还没有保存任何记忆。用 /memory add <内容> 保存，或用 memory_save 工具。' };
  }
  return { kind: 'success', text: `${renderList(result)}\n\n用 /memory search <关键词> 搜索；/memory forget <id> 删除。` };
}

function commandMemorySave(ctx, rest) {
  if (rest === '') {
    return { kind: 'error', text: '用法：/memory add <内容> [| 标签1,标签2]' };
  }
  const { text, tags } = splitCommandTags(rest);
  const result = saveMemory(ctx, { text, tags });
  if (!result.ok) return { kind: 'error', text: result.error };
  const tagText = result.tags.length > 0 ? `（标签：${result.tags.join('、')}）` : '';
  const verb = result.updated ? '已更新记忆' : '已保存记忆';
  return {
    kind: 'success',
    text: `${verb} ${result.id}：${result.text}${tagText}\n当前共 ${result.total} 条记忆。`
  };
}

function commandMemorySearch(ctx, rest) {
  if (rest === '') return { kind: 'error', text: '用法：/memory search <关键词>' };
  const result = searchMemories(ctx, rest, 10);
  if (!result.ok) return { kind: 'error', text: result.error };
  return { kind: 'success', text: renderSearch(result) };
}

function commandMemoryForget(ctx, rest) {
  if (rest === '') return { kind: 'error', text: '用法：/memory forget <记忆 id>' };
  const result = forgetMemory(ctx, rest);
  if (!result.ok) return { kind: 'error', text: result.error };
  return { kind: 'success', text: renderForget(result) };
}

async function commandMemoryHistory(ctx, rest, currentSessionId) {
  const result = await historyMemories(ctx, { query: rest.trim(), limit: 8 }, currentSessionId);
  if (!result.ok) return { kind: 'error', text: `回看历史失败：${result.error ?? '未知错误'}` };
  return { kind: 'success', text: renderHistory(result) };
}

async function handleMemory(ctx, invocation) {
  const raw = typeof invocation.rawInput === 'string' ? invocation.rawInput : '';
  const trimmed = raw.trim();
  const currentSessionId = currentSessionIdOf(invocation);
  try {
    if (trimmed === '') return commandMemoryList(ctx, 20);
    const match = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(trimmed);
    const action = match[1].toLowerCase();
    const rest = (match[2] ?? '').trim();
    switch (action) {
      case 'help':
        return { kind: 'success', text: MEMORY_USAGE };
      case 'list':
        return commandMemoryList(ctx, parseLimit(rest, 20, 100));
      case 'add':
      case 'save':
        return commandMemorySave(ctx, rest);
      case 'search':
      case 'find':
        return commandMemorySearch(ctx, rest);
      case 'history':
      case 'hist':
      case 'recall':
      case '回顾':
        return await commandMemoryHistory(ctx, rest, currentSessionId);
      case 'forget':
      case 'delete':
      case 'remove':
        return commandMemoryForget(ctx, rest);
      default:
        return { kind: 'error', text: `未知子命令：${action}\n\n${MEMORY_USAGE}` };
    }
  } catch (error) {
    return { kind: 'error', text: `操作记忆失败：${messageOf(error)}` };
  }
}

function isDuplicateCommandError(error, commandName) {
  return String(error?.message ?? error).startsWith(`command "${commandName}" is already registered`);
}

function registerCommandSafe(ctx, primary, fallback, createDefinition) {
  try {
    return ctx.commands.register(createDefinition(primary));
  } catch (error) {
    if (!isDuplicateCommandError(error, primary)) throw error;
    if (fallback) {
      try {
        ctx?.logger?.warn?.(`[dsh-persistent-memory] /${primary} 已被占用，改用 /${fallback}`);
        return ctx.commands.register(createDefinition(fallback));
      } catch (fallbackError) {
        if (!isDuplicateCommandError(fallbackError, fallback)) throw fallbackError;
      }
    }
    ctx?.logger?.warn?.(`[dsh-persistent-memory] /${primary} 已被占用，跳过该命令注册`);
    return undefined;
  }
}

function registerTool(ctx, tool) {
  try {
    return ctx.tools.register(tool);
  } catch (error) {
    ctx?.logger?.warn?.(`[dsh-persistent-memory] 注册工具 ${tool.name} 失败：${messageOf(error)}`);
    return undefined;
  }
}

/* -------------------------------------------------------------------------- */
/* 系统提示                                                                    */
/* -------------------------------------------------------------------------- */

const GUIDE_SECTION = [
  '【持续打磨与长期记忆】',
  '1. 持续打磨：当任务需要多轮自主推进（用户说“继续打磨”“直到通过”“一直做到完成”等）时，用 /persistent <目标>（用户命令）或 create_goal（工具）创建持久目标。目标描述写清 Outcome（最终产出）、Constraints（约束范围）、Verification（如何验证完成）。目标进行中不要每轮停下来询问是否继续，应持续迭代；声称完成前必须用工具验证并给出证据，再更新目标状态。确实卡住且连续多轮无进展时才报告 blocked 并说明具体原因。',
  '2. 长期记忆：主动从对话中提炼并保存值得长期保留的稳定信息（用户偏好、身份背景、项目决定、长期目标、约定习惯、重要事实或结论），直接调用 memory_save，不必等用户明确要求；每条应自包含、可独立理解。回答涉及用户偏好或历史结论时先用 memory_search 检索，不要凭空假设；要回顾过去聊过的内容时用 memory_history（或 /memory history）检索本机历史会话。用户要求忘记或信息过时时用 memory_forget 删除。不要保存一次性临时信息、密钥、密码或隐私敏感内容。记忆摘要见运行时上下文。'
].join('\n');

/* -------------------------------------------------------------------------- */
/* 插件入口                                                                    */
/* -------------------------------------------------------------------------- */

export function apply(ctx) {
  for (const tool of createToolDefinitions(ctx)) {
    ctx.effect(() => registerTool(ctx, tool), `dsh-persistent-memory.tool.${tool.name}()`);
  }

  ctx.effect(
    () =>
      registerCommandSafe(ctx, 'persistent', 'persist', (commandName) => ({
        name: commandName,
        description: '创建持续打磨目标（Persistent / Goal），支持多轮自主推进',
        input: { hint: '[<目标描述>|help|status]' },
        handler: (invocation) => handlePersistent(ctx, invocation)
      })),
    'dsh-persistent-memory.command.persistent()'
  );

  ctx.effect(
    () =>
      registerCommandSafe(ctx, 'memory', 'memo', (commandName) => ({
        name: commandName,
        description: '管理跨对话长期记忆（saved memories）与历史会话回看',
        input: { hint: '[list|add <内容>|search <关键词>|history [关键词]|forget <id>|help]' },
        handler: (invocation) => handleMemory(ctx, invocation)
      })),
    'dsh-persistent-memory.command.memory()'
  );

  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: 'persistent-memory:guide',
        order: 2450,
        interpolate: false,
        text: GUIDE_SECTION
      }),
    'dsh-persistent-memory.section()'
  );

  ctx.effect(
    () =>
      ctx.systemPrompt.context({
        name: 'persistent-memory:digest',
        order: 230,
        interpolate: false,
        text: () => buildDigest(ctx)
      }),
    'dsh-persistent-memory.context()'
  );
}
