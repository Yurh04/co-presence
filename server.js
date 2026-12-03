'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 18000);
const HOST = '0.0.0.0';
const MEMBER_TTL = 25 * 1000;
const POKE_TTL = 20 * 1000;
const MAX_MEMBERS = 16;

const HTML = fs.readFileSync(path.join(__dirname, 'index.html'));

/** code -> { members: Map<id, member>, focusEnd: number, focusTotal: number, focusBy: string } */
const rooms = new Map();

const MODE_LABEL = { focus: '专注中', meeting: '开会中', break: '摸鱼中', away: '离开' };
const MODE_RANK = { active: 0, busy: 1, online: 2, idle: 3, focus: 3, break: 4, meeting: 4, away: 5 };
const VALID_PETS = new Set(['mochi', 'shiba', 'ghost']);

function getRoom(code) {
  let room = rooms.get(code);
  if (!room) {
    room = { members: new Map(), prefs: new Map(), focusEnd: 0, focusTotal: 0, focusBy: '' };
    rooms.set(code, room);
  }
  return room;
}

function prune(room) {
  const now = Date.now();
  for (const [id, m] of room.members) {
    if (now - m.lastSeen > MEMBER_TTL) room.members.delete(id);
  }
}

function deriveStatus(member) {
  const s = member.signals || {};
  const keys = Number(s.keys) || Number(s.typing) || 0;
  const moves = Number(s.moves) || 0;
  if (member.mode && member.mode !== 'auto' && MODE_LABEL[member.mode]) {
    return { key: member.mode, label: MODE_LABEL[member.mode] };
  }
  if (!s.visible) return { key: 'away', label: '离开' };
  // 活动信号优先于迟滞状态：恢复输入要立即显示 busy/active，不等 4s 恢复去抖
  if (keys >= 15) return { key: 'busy', label: '疯狂输出' };
  if (keys >= 4) return { key: 'active', label: '正在输入' };
  if (moves >= 20) return { key: 'active', label: '正在操作' };
  const presence = member.presence || {};
  if (presence.state === 'away') return { key: 'away', label: '离开' };
  if (presence.state === 'idle') return { key: 'idle', label: '挂着' };
  return { key: 'online', label: '在线' };
}

function snapshot(room, selfId) {
  const now = Date.now();
  const list = [];
  for (const m of room.members.values()) {
    const status = deriveStatus(m);
    const pokes = (m.pokes || []).filter((p) => now - p.at < POKE_TTL);
    m.pokes = [];
    list.push({
      id: m.id,
      name: m.name,
      pet: m.pet || 'mochi',
      note: m.note || '',
      status,
      mode: m.mode || 'auto',
      idle: Math.max(0, Math.round(Number(m.signals.idleSeconds) || 0)),
      activity: Math.min(1, (Number(m.signals.keys) || Number(m.signals.typing) || 0) / 15 + (Number(m.signals.moves) || 0) / 600),
      via: m.via || (m.signals.source === 'desktop' ? 'desktop' : 'web'),
      daily: m.daily || null,
      onlineSeconds: Math.round((now - m.joinedAt) / 1000),
      pokes: m.id === selfId ? pokes : undefined,
    });
  }
  list.sort((a, b) => {
    const r = (MODE_RANK[a.status.key] ?? 9) - (MODE_RANK[b.status.key] ?? 9);
    return r !== 0 ? r : b.activity - a.activity;
  });
  return list;
}

function hashId(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return 'u' + h.toString(36);
}

/** 同一房间里同名的人视为同一个成员，网页和桌宠共用一个身份 */
function canonicalId(code, name) {
  return hashId(code + '|' + name.trim().toLowerCase());
}

/** 合并网页端与桌面端上报的信号，两端同时在线时只保留一张卡片 */
function mergeSignals(prev, incoming, source, now, mode, modeAt) {
  const sources = prev && prev.sources ? Object.assign({}, prev.sources) : {};
  sources[source] = { signals: incoming || {}, at: now };
  for (const key of Object.keys(sources)) {
    if (now - sources[key].at > MEMBER_TTL) delete sources[key];
  }
  let idle = Infinity;
  let keys = 0;
  let moves = 0;
  let visible = false;
  for (const item of Object.values(sources)) {
    const s = item.signals || {};
    idle = Math.min(idle, Number(s.idleSeconds) || 0);
    keys = Math.max(keys, Number(s.keys) || Number(s.typing) || 0);
    moves = Math.max(moves, Number(s.moves) || 0);
    if (s.visible !== false) visible = true;
  }
  // 手动状态挂在这个人身上，只认「最后一次显式修改」的时间戳。
  // 心跳重复上报不会刷新时间戳，所以另一端的心跳不会把新状态盖掉；
  // 同一个人开多个标签页时也是后改的胜出。
  let mergedMode = (prev && prev.mode) || 'auto';
  let mergedModeAt = (prev && prev.modeAt) || 0;
  const incomingModeAt = Math.max(0, Math.round(Number(modeAt) || 0));
  if (incomingModeAt > mergedModeAt) {
    mergedMode = mode || 'auto';
    mergedModeAt = incomingModeAt;
  }
  if (!Number.isFinite(idle)) idle = 0;
  return {
    signals: { idleSeconds: idle, keys, moves, visible, source },
    sources,
    mode: mergedMode,
    modeAt: mergedModeAt,
    via: sources.desktop ? 'desktop' : 'web'
  };
}

/**
 * 在线/空闲迟滞状态机（服务端统一判定，端侧只上报原始信号）。
 * 之前的闪烁根因：单阈值 idle>=60 无迟滞，多端心跳相位不同导致临界点样本来回抖动。
 */
const PRESENCE = {
  idleEnterSec: 60,      // 连续无活动满 60s 才允许进入空闲
  idleExitSec: 30,       // 迟滞带：空闲时长低于 30s（或有输入）才算「有活动」
  awayEnterSec: 180,
  awayExitSec: 150,
  idleDebounceMs: 5000,  // 进入空闲需连续保持无活动
  activeDebounceMs: 4000 // 恢复在线需连续有活动
};

function updatePresence(prev, signals, now) {
  const idle = Number(signals.idleSeconds) || 0;
  const keys = Number(signals.keys) || Number(signals.typing) || 0;
  const moves = Number(signals.moves) || 0;
  const hasActivity = keys > 0 || moves > 0 || idle < PRESENCE.idleExitSec;

  let state = prev && prev.state
    ? prev.state
    : idle >= PRESENCE.awayEnterSec ? 'away' : idle >= PRESENCE.idleEnterSec ? 'idle' : 'online';
  let quietSince = (prev && prev.quietSince) || 0;
  let activeSince = (prev && prev.activeSince) || 0;

  if (idle >= PRESENCE.idleEnterSec) {
    if (!quietSince) quietSince = now;
    if (state === 'online' && now - quietSince >= PRESENCE.idleDebounceMs) state = 'idle';
  } else {
    quietSince = 0;
  }

  if (idle >= PRESENCE.awayEnterSec) {
    state = 'away';
    activeSince = 0;
  } else if (hasActivity && (state !== 'away' || idle < PRESENCE.awayExitSec)) {
    if (!activeSince) activeSince = now;
    if (state !== 'online' && now - activeSince >= PRESENCE.activeDebounceMs) {
      state = 'online';
      activeSince = 0;
      quietSince = 0;
    }
  } else {
    activeSince = 0;
  }

  return { state, quietSince, activeSince };
}

function sanitizeDaily(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    keys: Math.max(0, Math.round(Number(raw.keys) || 0)),
    moves: Math.max(0, Math.round(Number(raw.moves) || 0)),
    focusMinutes: Math.max(0, Math.round(Number(raw.focusMinutes) || 0)),
  };
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

function sendJSON(res, code, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': body.length,
    ...CORS,
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 32 * 1024) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }

  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': HTML.length,
    });
    return res.end(HTML);
  }

  if (pathname === '/favicon.ico') {
    res.writeHead(204);
    return res.end();
  }

  if (pathname === '/api/health') return sendJSON(res, 200, { ok: true });

  if (pathname.startsWith('/api/') && req.method === 'POST') {
    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return sendJSON(res, 400, { error: err.message });
    }

    const code = String(body.room || '').toUpperCase();
    if (!/^[A-Z0-9]{4,8}$/.test(code)) return sendJSON(res, 400, { error: 'bad room code' });
    const room = getRoom(code);
    prune(room);
    const now = Date.now();
    if (room.focusEnd && room.focusEnd <= now) {
      room.focusEnd = 0;
      room.focusTotal = 0;
      room.focusBy = '';
    }

    if (pathname === '/api/heartbeat') {
      const name = String(body.name || '').trim().slice(0, 16) || '匿名';
      const id = canonicalId(code, name);
      if (!room.members.has(id) && room.members.size >= MAX_MEMBERS) {
        return sendJSON(res, 429, { error: 'room full' });
      }
      const prev = room.members.get(id);
      const source = body.signals && body.signals.source === 'desktop' ? 'desktop' : 'web';
      const mode = typeof body.mode === 'string' ? body.mode : 'auto';
      const modeAt = body.modeAt;
      const merged = mergeSignals(prev, body.signals, source, now, mode, modeAt);
      const presence = updatePresence(prev && prev.presence, merged.signals, now);
      const daily = sanitizeDaily(body.daily);

      // Pet 合并：以最近一次「显式更换」为准（petChangedAt 为客户端本地更换皮肤的时间戳，
      // 未主动换过皮肤的端恒为 0，如桌宠的默认 mochi）。这样默认值不会覆盖另一端的选择，
      // 而显式换回 mochi（星露团子）也会因时间戳更新而生效。
      const incomingPet = VALID_PETS.has(body.pet) ? body.pet : null;
      const prevPet = prev && prev.pet;
      const prevChangedAt = (prev && prev.petChangedAt) || 0;
      const incomingChangedAt = Math.max(0, Math.round(Number(body.petChangedAt) || 0));
      let pet = prevPet || incomingPet || 'mochi';
      let petChangedAt = prevChangedAt;
      if (incomingPet && (!prevPet || incomingChangedAt > prevChangedAt)) {
        pet = incomingPet;
        petChangedAt = incomingChangedAt;
      } else if (incomingPet && incomingChangedAt > 0 && incomingChangedAt === prevChangedAt && incomingPet !== prevPet) {
        // 显式更换且时间戳相同（时钟巧合）时后来者生效
        pet = incomingPet;
      }

      // 状态签名同样按「最后一次显式修改」合并，避免另一端心跳把新签名冲掉
      const incomingNote = typeof body.note === 'string' ? body.note.trim().slice(0, 24) : null;
      const incomingNoteAt = Math.max(0, Math.round(Number(body.noteAt) || 0));
      let note = (prev && prev.note) || '';
      let noteAt = (prev && prev.noteAt) || 0;
      if (incomingNote !== null && (!prev || incomingNoteAt > noteAt || (incomingNoteAt === noteAt && !note && incomingNote))) {
        note = incomingNote;
        noteAt = incomingNoteAt || noteAt;
      }

      room.members.set(id, {
        id,
        name,
        pet,
        petChangedAt,
        note,
        noteAt,
        mode: merged.mode,
        modeAt: merged.modeAt,
        signals: merged.signals,
        sources: merged.sources,
        presence,
        daily: daily || (prev && prev.daily) || null,
        via: merged.via,
        lastSeen: now,
        joinedAt: prev ? prev.joinedAt : now,
        pokes: prev ? prev.pokes : [],
      });
      return sendJSON(res, 200, {
        now,
        selfId: id,
        focusEnd: room.focusEnd,
        focusTotal: room.focusTotal,
        focusBy: room.focusBy,
        members: snapshot(room, id),
      });
    }

    if (pathname === '/api/poke') {
      const from = room.members.get(String(body.from || ''));
      const target = room.members.get(String(body.to || ''));
      if (!from || !target) return sendJSON(res, 404, { error: 'member not found' });
      target.pokes = target.pokes || [];
      target.pokes.push({ from: from.name, fromId: from.id, at: now });
      return sendJSON(res, 200, { ok: true });
    }

    if (pathname === '/api/focus') {
      const member = room.members.get(String(body.from || ''));
      const minutes = Math.max(0, Math.min(120, Math.round(Number(body.minutes) || 0)));
      if (!member) return sendJSON(res, 404, { error: 'member not found' });
      room.focusTotal = minutes ? minutes * 60 * 1000 : 0;
      room.focusEnd = minutes ? now + room.focusTotal : 0;
      room.focusBy = minutes ? member.name : '';
      return sendJSON(res, 200, { focusEnd: room.focusEnd, focusTotal: room.focusTotal, focusBy: room.focusBy });
    }

    return sendJSON(res, 404, { error: 'not found' });
  }

  return sendJSON(res, 404, { error: 'not found' });
});

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    prune(room);
    if (room.focusEnd && room.focusEnd <= now) {
      room.focusEnd = 0;
      room.focusTotal = 0;
      room.focusBy = '';
    }
    if (room.members.size === 0 && !room.focusEnd) rooms.delete(code);
  }
}, 60 * 1000).unref();

server.listen(PORT, HOST, () => {
  console.log(`co-presence listening on ${HOST}:${PORT}`);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
