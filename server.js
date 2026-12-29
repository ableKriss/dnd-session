const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { Server } = require('socket.io');
const MapGen = require('./public/mapgen.js');

const PORT = process.env.PORT || 3000;
const SAVE_FILE = process.env.SAVE_FILE || path.join(__dirname, 'data', 'session.json');

// Стандартные статы по шаблону заказчика: значение X и модификатор Y к броскам
const STANDARD_STATS = ['strength', 'dexterity', 'constitution', 'intelligence', 'wisdom', 'charisma'];
// Знак модификатора из шаблона: «+» статы прибавляют Y, «−» статы вычитают Y
const STAT_SIGNS = { strength: 1, dexterity: -1, constitution: 1, intelligence: -1, wisdom: -1, charisma: 1 };

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e7 });

app.use(express.static(path.join(__dirname, 'public'), {
  // Не кэшировать статику: клиенты всегда получают актуальные версии скриптов
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
}));

function defaultState() {
  return {
    hostId: null,
    dmId: null,
    players: {},
    diceLog: [],
    budget: [],
    eventLog: '',
    quests: { common: [], personal: {} },
    shop: { open: false, items: [] },
    map: { seed: null, open: false, visited: null, view: { x: 50, y: 50, zoom: 1 }, locations: [], markers: [] },
  };
}

function emptyStandardStats() {
  const stats = {};
  for (const key of STANDARD_STATS) stats[key] = { value: '', mod: '' };
  return stats;
}

// Приводит сохранённого игрока к актуальной структуре (в т.ч. миграция старых статов)
function normalizePlayer(p) {
  const oldStats = p.stats && typeof p.stats === 'object' ? p.stats : {};
  const hadCustom = p.customStats && typeof p.customStats === 'object' ? p.customStats : null;
  p.stats = emptyStandardStats();
  for (const key of STANDARD_STATS) {
    const s = oldStats[key];
    if (s && typeof s === 'object') {
      p.stats[key] = { value: trim(String(s.value ?? ''), 10), mod: trim(String(s.mod ?? ''), 10) };
    }
  }
  p.customStats = hadCustom || {};
  p.level = sanitizeLevel(p.level);
  if (!hadCustom) {
    // Старые произвольные статы переезжают в дополнительные
    for (const [k, v] of Object.entries(oldStats)) {
      if (!STANDARD_STATS.includes(k)) p.customStats[k] = trim(String(v), 200);
    }
  }
  if (!Array.isArray(p.debuffs)) p.debuffs = [];
  if (typeof p.notes !== 'string') p.notes = '';
  p.tray = sanitizeTray(p.tray);
  p.inventory = sanitizeInventory(p.inventory);
  p.removed = Boolean(p.removed);
  return p;
}

function trim(str, max) {
  return typeof str === 'string' ? str.slice(0, max) : '';
}

// Уровень персонажа — положительное целое число, без модификатора броска
function sanitizeLevel(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.trunc(n) : 1;
}

// Общий бюджет группы: название валюты + количество единиц, макс. 20 записей
function sanitizeBudget(list) {
  return (Array.isArray(list) ? list : [])
    .slice(0, 20)
    .map((s) => {
      const n = Number(s && s.amount);
      return {
        name: trim(String((s && s.name) ?? ''), 40),
        amount: Number.isFinite(n) ? Math.trunc(n) : 0,
      };
    })
    .filter((s) => s.name !== '');
}

// Общие квесты — список текстовых записей
function sanitizeQuests(list) {
  return (Array.isArray(list) ? list : [])
    .slice(0, 50)
    .map((q) => trim(String(q ?? ''), 200))
    .filter((t) => t !== '');
}

// Личные квесты: название и описание. Старые сохранения со строками поддерживаются.
function sanitizePersonalQuests(list) {
  return (Array.isArray(list) ? list : [])
    .slice(0, 50)
    .map((q) => {
      const objectQuest = q && typeof q === 'object';
      const text = objectQuest ? (q.text ?? q.title ?? '') : q;
      const description = objectQuest ? (q.description ?? q.desc ?? '') : '';
      return {
        text: trim(String(text ?? ''), 200),
        description: trim(String(description ?? ''), 1000),
      };
    })
    .filter((q) => q.text !== '');
}

// Товары магазина: название, описание и стоимость (число), макс. 50 позиций
function sanitizeShopItems(list) {
  return (Array.isArray(list) ? list : [])
    .slice(0, 50)
    .map((it, i) => {
      const n = Number(it && it.price);
      return {
        id: trim(String((it && it.id) ?? ''), 100) || `item-${i}`,
        name: trim(String((it && it.name) ?? ''), 60),
        desc: trim(String((it && it.desc) ?? ''), 500),
        price: Number.isFinite(n) ? n : 0,
      };
    })
    .filter((it) => it.name !== '');
}

// Выбранные кубики игрока: по умолчанию d20, сохраняются между сессиями
function sanitizeTray(list) {
  if (!Array.isArray(list)) return ['d20'];
  return list.slice(0, 10)
    .map((n) => trim(String(n ?? ''), 30))
    .filter((n) => parseDice(n) !== null);
}

// Инвентарь игрока — список текстовых предметов, макс. 50
function sanitizeInventory(list) {
  return (Array.isArray(list) ? list : [])
    .slice(0, 50)
    .map((t) => trim(String(t ?? ''), 200))
    .filter((t) => t !== '');
}

// --- Карта мира ---
function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sanitizeMapView(v) {
  const o = v && typeof v === 'object' ? v : {};
  return {
    x: clampNum(o.x, 0, 100, 50),
    y: clampNum(o.y, 0, 100, 50),
    zoom: clampNum(o.zoom, 1, 4, 1),
  };
}

function sanitizeMapLocations(list) {
  const types = ['region', 'city', 'village'];
  return (Array.isArray(list) ? list : [])
    .slice(0, 100)
    .map((l, i) => ({
      id: trim(String((l && l.id) ?? ''), 100) || `loc-${i}`,
      type: l && types.includes(l.type) ? l.type : 'city',
      name: trim(String((l && l.name) ?? ''), 60),
      x: clampNum(l && l.x, 0, 100, 50),
      y: clampNum(l && l.y, 0, 100, 50),
      open: Boolean(l && l.open),
    }))
    .filter((l) => l.name !== '');
}


function sanitizeMapMarkers(list) {
  return (Array.isArray(list) ? list : [])
    .slice(0, 100)
    .map((m, i) => ({
      id: trim(String((m && m.id) ?? ''), 100) || `marker-${i}`,
      x: clampNum(m && m.x, 0, 100, 50),
      y: clampNum(m && m.y, 0, 100, 50),
      color: m && /^#[0-9a-f]{6}$/i.test(String(m.color)) ? String(m.color) : '#e53935',
      label: trim(String((m && m.label) ?? ''), 60),
    }));
}

function sanitizeState(loaded) {
  loaded = Object.assign(defaultState(), loaded);
  for (const p of Object.values(loaded.players)) normalizePlayer(p);
  loaded.budget = sanitizeBudget(loaded.budget);
  loaded.eventLog = typeof loaded.eventLog === 'string' ? loaded.eventLog : '';
  const rawQuests = loaded.quests && typeof loaded.quests === 'object' ? loaded.quests : {};
  const personal = {};
  if (rawQuests.personal && typeof rawQuests.personal === 'object') {
    for (const [pid, list] of Object.entries(rawQuests.personal)) {
      if (loaded.players[pid]) personal[pid] = sanitizePersonalQuests(list);
    }
  }
  loaded.quests = { common: sanitizeQuests(rawQuests.common), personal };
  const rawShop = loaded.shop && typeof loaded.shop === 'object' ? loaded.shop : {};
  loaded.shop = { open: Boolean(rawShop.open), items: sanitizeShopItems(rawShop.items) };
  const rawMap = loaded.map && typeof loaded.map === 'object' ? loaded.map : {};
  loaded.map = {
    seed: Number.isFinite(Number(rawMap.seed)) && rawMap.seed !== null ? Number(rawMap.seed) : null,
    open: Boolean(rawMap.open),
    visited: typeof rawMap.visited === 'string' ? rawMap.visited : null,
    view: sanitizeMapView(rawMap.view),
    locations: sanitizeMapLocations(rawMap.locations),
    markers: sanitizeMapMarkers(rawMap.markers),
  };
  // Миграция: раньше локации по умолчанию были закрыты — открываем их,
  // чтобы игроки видели обозначения (ДМ может скрыть нужные вручную)
  if (loaded.map.seed && loaded.map.locations.length && loaded.map.locations.every((l) => !l.open)) {
    loaded.map.locations.forEach((l) => { l.open = true; });
  }
  if (loaded.map.visited && !loaded.map.locations.some((l) => l.id === loaded.map.visited)) loaded.map.visited = null;
  return loaded;
}

function loadState() {
  try {
    return sanitizeState(JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8')));
  } catch {
    return defaultState();
  }
}

let state = loadState();

// Сохранение сессии в файл с задержкой (debounce), чтобы не дергать диск на каждое событие
let saveTimer = null;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(path.dirname(SAVE_FILE), { recursive: true });
      fs.writeFileSync(SAVE_FILE, JSON.stringify(state, null, 2));
    } catch (e) {
      console.error('Не удалось сохранить сессию:', e.message);
    }
  }, 300);
}

// playerId -> Set<socket.id> (один игрок может быть открыт в нескольких вкладках)
const socketsByPlayer = new Map();

// Состояние стрима карты существует только в памяти и не сохраняется в сессию
let streamNextId = 1;
let streamState = { active: false, broadcasterId: null, broadcasterSocketId: null, id: null };
function streamStatePayload() {
  return { active: streamState.active, broadcasterId: streamState.broadcasterId, id: streamState.id };
}
function stopStream() {
  streamState = { active: false, broadcasterId: null, broadcasterSocketId: null, id: null };
  io.emit('stream:state', streamStatePayload());
}

// Очень маленький шанс, что результат броска скрывается от игроков («не скажу»).
// Реальное значение видит только ДМ.
// Шанс, что результат броска скрывается от игроков («не скажу»). Реальное значение видит только ДМ.
const SECRET_ROLL_CHANCE = 0.03;

// Маскировка скрытого броска для игроков: реальные значения не покидают сервер
function maskHiddenEntry(e) {
  if (!e || !e.hidden) return e;
  return {
    ...e,
    groups: (e.groups || []).map((g) => ({ ...g, rolls: [], total: null })),
    applied: null,
  };
}

// Персонализированное состояние: ДМ видит всё, игроки — с маскированными скрытыми бросками
function stateFor(playerId) {
  const hasHidden = state.diceLog.some((e) => e.hidden) ||
    Object.values(state.players).some((p) => p.lastRoll && p.lastRoll.hidden);
  if (playerId === state.dmId || !hasHidden) return state;
  const players = {};
  for (const [pid, p] of Object.entries(state.players)) {
    players[pid] = p.lastRoll && p.lastRoll.hidden ? { ...p, lastRoll: maskHiddenEntry(p.lastRoll) } : p;
  }
  return { ...state, players, diceLog: state.diceLog.map(maskHiddenEntry) };
}

function broadcast() {
  // Игроки получают маскированное состояние одним пакетом (как раньше),
  // ДМ получает полное состояние отдельным событием в свою комнату
  io.emit('state', stateFor(null));
  const ids = [];
  for (const socket of io.sockets.sockets.values()) {
    ids.push(socket.data.playerId || 'noname');
    if (socket.data.playerId === state.dmId) socket.join('dm');
    else socket.leave('dm');
  }
  io.to('dm').emit('state:full', state);
  console.log(`[broadcast] sockets: ${ids.join(', ')}`); // ВРЕМЕННАЯ ДИАГНОСТИКА
  saveState();
}

// Аватар — dataURL изображения (PNG/JPEG/WebP/GIF).
// Возвращает null для недопустимого значения — в этом случае старый аватар сохраняется.
function sanitizeAvatar(avatar) {
  if (typeof avatar !== 'string') return null;
  if (avatar === '') return '';
  if (!/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(avatar)) return null;
  if (avatar.length > 2000000) return null;
  return avatar;
}

function parseDice(expression) {
  const m = /^\s*(\d{1,2})?\s*d\s*(\d{1,4})\s*(?:([+-])\s*(\d{1,4}))?\s*$/i.exec(expression || '');
  if (!m) return null;
  const count = m[1] ? parseInt(m[1], 10) : 1;
  const sides = parseInt(m[2], 10);
  if (count < 1 || count > 20 || sides < 2 || sides > 1000) return null;
  const mod = m[4] ? parseInt(m[4], 10) * (m[3] === '-' ? -1 : 1) : 0;
  if (Math.abs(mod) > 100) return null;
  return { count, sides, mod };
}

// Бросок одной группы кубиков. Результат группы НЕ суммируется с другими группами.
function rollGroup(notation) {
  const parsed = parseDice(notation);
  if (!parsed) return null;
  const rolls = Array.from({ length: parsed.count }, () => 1 + Math.floor(Math.random() * parsed.sides));
  const sum = rolls.reduce((a, b) => a + b, 0);
  return { expression: notation, count: parsed.count, sides: parsed.sides, mod: parsed.mod, rolls, total: sum + parsed.mod };
}

io.on('connection', (socket) => {
  console.log(`[sock] connect ${socket.id} ${new Date().toISOString()}`); // ВРЕМЕННАЯ ДИАГНОСТИКА
  socket.emit('stream:state', streamStatePayload());
  socket.on('stream:start', (data, cb) => {
    if (socket.data.playerId !== state.dmId) {
      return cb && cb({ ok: false, error: 'Только ДМ может начать стрим' });
    }
    if (streamState.active) return cb && cb({ ok: false, error: 'Стрим уже активен' });
    streamState = { active: true, broadcasterId: socket.data.playerId, broadcasterSocketId: socket.id, id: streamNextId++ };
    io.emit('stream:state', streamStatePayload());
    cb && cb({ ok: true });
  });
  socket.on('stream:stop', (data, cb) => {
    if (socket.id !== streamState.broadcasterSocketId) {
      return cb && cb({ ok: false, error: 'Только ведущий может остановить стрим' });
    }
    stopStream();
    cb && cb({ ok: true });
  });
  socket.on('stream:watch', (data, cb) => {
    if (!streamState.active || socket.id === streamState.broadcasterSocketId) {
      return cb && cb({ ok: false, error: 'Стрим недоступен' });
    }
    io.to(streamState.broadcasterSocketId).emit('stream:viewer', { viewerId: socket.id });
    cb && cb({ ok: true });
  });
  socket.on('stream:unwatch', () => {
    if (streamState.active && streamState.broadcasterSocketId) {
      io.to(streamState.broadcasterSocketId).emit('stream:viewer-left', { viewerId: socket.id });
    }
  });
  socket.on('stream:offer', (data) => {
    if (socket.id !== streamState.broadcasterSocketId || !data || !data.to) return;
    io.to(data.to).emit('stream:offer', { from: socket.id, offer: data.offer });
  });
  socket.on('stream:answer', (data) => {
    if (!streamState.active || socket.id === streamState.broadcasterSocketId || !data || !data.to) return;
    io.to(data.to).emit('stream:answer', { from: socket.id, answer: data.answer });
  });
  socket.on('stream:ice', (data) => {
    if (!data || !data.to || !data.candidate) return;
    io.to(data.to).emit('stream:ice', { from: socket.id, candidate: data.candidate });
  });
  socket.on('player:join', (data, cb) => {
    const playerId = trim(data && data.playerId, 100);
    if (!playerId) return cb && cb({ ok: false, error: 'Нет id игрока' });

    let player = state.players[playerId];
    if (!player) {
      player = state.players[playerId] = {
        id: playerId,
        name: 'Игрок',
        characterName: '',
        avatar: '',
        stats: emptyStandardStats(),
        customStats: {},
        lore: '',
        notes: '',
        debuffs: [],
        tray: ['d20'],
        inventory: [],
        level: 1,
        removed: false,
        online: false,
        joinedAt: Date.now(),
        lastRoll: null,
      };
    }
    // Игрок сам перезашёл — автоматически восстанавливаем его с сохранёнными данными
    player.removed = false;
    player.name = trim(data.name, 40) || player.name;
    player.characterName = trim(data.characterName, 40);
    const newAvatar = sanitizeAvatar(data.avatar);
    if (newAvatar !== null) player.avatar = newAvatar;

    player.level = sanitizeLevel(player.level);
    // Первый подключившийся становится хостом и ДМ по умолчанию
    if (!state.hostId) state.hostId = playerId;
    if (!state.dmId) state.dmId = playerId;

    if (!socketsByPlayer.has(playerId)) socketsByPlayer.set(playerId, new Set());
    socketsByPlayer.get(playerId).add(socket.id);
    player.online = true;
    socket.data.playerId = playerId;
    console.log(`[sock] join ${playerId} ${new Date().toISOString()}`); // ВРЕМЕННАЯ ДИАГНОСТИКА

    cb && cb({ ok: true, playerId, state });
    broadcast();
  });

  socket.on('profile:update', (data, cb) => {
    const player = state.players[socket.data.playerId];
    if (!player) return cb && cb({ ok: false, error: 'Вы не подключены' });
    player.name = trim(data.name, 40) || player.name;
    player.characterName = trim(data.characterName, 40);
    const newAvatar = sanitizeAvatar(data.avatar);
    if (newAvatar !== null) player.avatar = newAvatar;
    broadcast();
    cb && cb({ ok: true });
  });

  // Личные заметки: каждый редактирует ТОЛЬКО свои
  socket.on('notes:update', (data, cb) => {
    const player = state.players[socket.data.playerId];
    if (!player) return cb && cb({ ok: false, error: 'Вы не подключены' });
    player.notes = trim(String((data && data.notes) ?? ''), 20000);
    broadcast();
    cb && cb({ ok: true });
  });

  // Лог событий сессии: редактирует ТОЛЬКО хост, видят все
  socket.on('eventlog:update', (data, cb) => {
    if (socket.data.playerId !== state.hostId) {
      return cb && cb({ ok: false, error: 'Только хост может редактировать лог событий' });
    }
    state.eventLog = trim(String((data && data.text) ?? ''), 100000);
    broadcast();
    cb && cb({ ok: true });
  });

  socket.on('character:update', (data, cb) => {
    const player = state.players[data && data.playerId];
    if (!player) return cb && cb({ ok: false, error: 'Нет такого игрока' });
    const isSelf = socket.data.playerId === player.id;
    const isDm = socket.data.playerId === state.dmId;

    // Уровень — отдельная характеристика без модификатора, меняет только ДМ
    if (data.level !== undefined) {
      if (!isDm) return cb && cb({ ok: false, error: 'Только ДМ может менять уровень' });
      player.level = sanitizeLevel(data.level);
    }

    // Статы (стандартные и дополнительные) может менять ТОЛЬКО ДМ
    if (data.standardStats !== undefined || data.customStats !== undefined) {
      if (!isDm) return cb && cb({ ok: false, error: 'Только ДМ может менять статы' });
      if (data.standardStats && typeof data.standardStats === 'object') {
        for (const key of STANDARD_STATS) {
          const s = data.standardStats[key];
          if (!s || typeof s !== 'object') continue;
          player.stats[key] = { value: trim(String(s.value ?? ''), 10), mod: trim(String(s.mod ?? ''), 10) };
        }
      }
      if (data.customStats && typeof data.customStats === 'object') {
        const custom = {};
        for (const [k, v] of Object.entries(data.customStats).slice(0, 50)) {
          const key = trim(k, 40);
          if (key) custom[key] = trim(String(v), 200);
        }
        player.customStats = custom;
      }
    }

    // Лор может менять владелец персонажа или ДМ
    if (data.lore !== undefined) {
      if (!isSelf && !isDm) return cb && cb({ ok: false, error: 'Нет прав на изменение лора' });
      player.lore = trim(data.lore, 10000);
    }

    broadcast();
    cb && cb({ ok: true });
  });

  // Общий бюджет группы может менять ТОЛЬКО ДМ, видят все участники
  socket.on('budget:update', (data, cb) => {
    if (socket.data.playerId !== state.dmId) {
      return cb && cb({ ok: false, error: 'Только ДМ может менять общий бюджет' });
    }
    state.budget = sanitizeBudget(data && data.budget);
    broadcast();
    cb && cb({ ok: true });
  });

  // Квесты меняет ТОЛЬКО ДМ: общие для всей команды и личные для каждого игрока
  socket.on('quests:update', (data, cb) => {
    if (socket.data.playerId !== state.dmId) {
      return cb && cb({ ok: false, error: 'Только ДМ может менять квесты' });
    }
    if (data.common !== undefined) state.quests.common = sanitizeQuests(data.common);
    const pid = data.personalPlayerId;
    if (pid && state.players[pid] && Array.isArray(data.personal)) {
      state.quests.personal[pid] = sanitizePersonalQuests(data.personal);
    }
    broadcast();
    cb && cb({ ok: true });
  });

  socket.on('dice:roll', (data, cb) => {
    const player = state.players[socket.data.playerId];
    if (!player) return cb && cb({ ok: false, error: 'Вы не подключены' });
    const notations = data && Array.isArray(data.dice) ? data.dice.slice(0, 10) : [];
    if (!notations.length) return cb && cb({ ok: false, error: 'Добавьте хотя бы один кубик' });

    // Каждая группа кубиков бросается независимо и получает свой отдельный результат
    const groups = [];
    for (const n of notations) {
      const group = rollGroup(trim(String(n), 30));
      if (!group) return cb && cb({ ok: false, error: `Некорректный кубик «${n}». Примеры: d20, 2d6+3` });
      groups.push(group);
    }

    const entry = {
      id: Date.now() + Math.random(),
      playerId: player.id,
      playerName: player.name,
      groups,
      at: Date.now(),
      hidden: Math.random() < SECRET_ROLL_CHANCE,
    };
    state.diceLog.push(entry);
    if (state.diceLog.length > 200) state.diceLog = state.diceLog.slice(-200);
    player.lastRoll = entry;
    broadcast();
    cb && cb({ ok: true, entry: socket.data.playerId === state.dmId ? entry : maskHiddenEntry(entry) });
  });

  // Пересчёт броска: игрок применяет СВОЙ последний бросок к стату со своим модификатором.
  // Защиты: только один кубик, итог в диапазоне 1..граней куба, повторное применение запрещено.
  socket.on('roll:apply', (data, cb) => {
    const player = state.players[socket.data.playerId];
    if (!player) return cb && cb({ ok: false, error: 'Вы не подключены' });
    const entry = player.lastRoll;
    if (!entry) return cb && cb({ ok: false, error: 'Нет броска для применения' });
    if (entry.applied) {
      return cb && cb({ ok: false, error: 'Этот бросок уже применён — за один бросок можно пересчитать только один раз' });
    }
    if (entry.hidden && socket.data.playerId !== state.dmId) {
      return cb && cb({ ok: false, error: 'Скрытый бросок нельзя применить' });
    }

    const groups = entry.groups || [];
    if (groups.length !== 1 || groups[0].count !== 1) {
      return cb && cb({ ok: false, error: 'Применяется только бросок одного кубика' });
    }
    const group = groups[0];

    const statKey = data && data.statKey;
    if (!STANDARD_STATS.includes(statKey)) return cb && cb({ ok: false, error: 'Неизвестный стат' });
    const stat = player.stats[statKey];
    const rawMod = Number(stat.mod);
    if (stat.mod === '' || stat.mod == null || Number.isNaN(rawMod)) {
      return cb && cb({ ok: false, error: 'У этого стата нет модификатора' });
    }
    // Знак из шаблона стата применяется к расчёту: «+» прибавляет Y, «−» вычитает Y
    const mod = STAT_SIGNS[statKey] * rawMod;

    const total = group.total + mod;
    if (total < 1 || total > group.sides) {
      return cb && cb({ ok: false, error: `Итог ${total} вне диапазона 1..${group.sides} (грани куба)` });
    }

    entry.applied = { statKey, base: group.total, mod, total, at: Date.now() };
    broadcast();
    cb && cb({ ok: true, applied: entry.applied });
  });

  // Хост может «удалить» игрока: он исчезает из списка и отключается,
  // но ВСЕ данные персонажа (статы, лор, аватар, дебаффы) сохраняются.
  socket.on('player:remove', (data, cb) => {
    if (socket.data.playerId !== state.hostId) {
      return cb && cb({ ok: false, error: 'Только хост может удалять игроков' });
    }
    const player = state.players[data && data.playerId];
    if (!player) return cb && cb({ ok: false, error: 'Нет такого игрока' });
    if (player.id === state.hostId) return cb && cb({ ok: false, error: 'Нельзя удалить самого хоста' });

    player.removed = true;
    player.online = false;
    // Если удалённый был ДМ — полномочия возвращаются хосту
    if (state.dmId === player.id) state.dmId = state.hostId;
    // Отключаем все сессии удалённого игрока
    const set = socketsByPlayer.get(player.id);
    if (set) {
      for (const sid of set) {
        const s = io.sockets.sockets.get(sid);
        if (s) s.disconnect(true);
      }
    }
    broadcast();
    cb && cb({ ok: true });
  });

  socket.on('dm:assign', (data, cb) => {
    if (socket.data.playerId !== state.hostId) {
      return cb && cb({ ok: false, error: 'Только хост может назначать ДМ' });
    }
    const target = data && data.playerId;
    if (target && !state.players[target]) return cb && cb({ ok: false, error: 'Нет такого игрока' });
    state.dmId = target || null;
    broadcast();
    cb && cb({ ok: true });
  });

  socket.on('debuff:add', (data, cb) => {
    if (socket.data.playerId !== state.dmId) {
      return cb && cb({ ok: false, error: 'Только ДМ может добавлять дебаффы' });
    }
    const player = state.players[data && data.playerId];
    const debuff = trim(data && data.debuff, 50);
    if (!player || !debuff) return cb && cb({ ok: false, error: 'Некорректные данные' });
    if (!player.debuffs.includes(debuff)) player.debuffs.push(debuff);
    broadcast();
    cb && cb({ ok: true });
  });

  socket.on('debuff:remove', (data, cb) => {
    if (socket.data.playerId !== state.dmId) {
      return cb && cb({ ok: false, error: 'Только ДМ может снимать дебаффы' });
    }
    const player = state.players[data && data.playerId];
    if (!player) return cb && cb({ ok: false, error: 'Нет такого игрока' });
    player.debuffs = player.debuffs.filter((d) => d !== data.debuff);
    broadcast();
    cb && cb({ ok: true });
  });

  // Магазин: товары и видимость для игроков управляются только ДМ
  // (хост без статуса ДМ здесь считается обычным игроком)
  socket.on('shop:update', (data, cb) => {
    const pid = socket.data.playerId;
    if (pid !== state.dmId) {
      return cb && cb({ ok: false, error: 'Только ДМ может управлять магазином' });
    }
    if (data && Array.isArray(data.items)) state.shop.items = sanitizeShopItems(data.items);
    if (data && typeof data.open === 'boolean') state.shop.open = data.open;
    broadcast();
    cb && cb({ ok: true });
  });

  // Лоток выбранных кубиков сохраняется за игроком между сессиями
  socket.on('tray:update', (data, cb) => {
    const player = state.players[socket.data.playerId];
    if (!player) return cb && cb({ ok: false, error: 'Вы не подключены' });
    if (data && Array.isArray(data.dice)) player.tray = sanitizeTray(data.dice);
    broadcast();
    cb && cb({ ok: true, tray: player.tray });
  });

  // Инвентарь: редактирует только ДМ (владелец может смотреть только свой)
  socket.on('inventory:update', (data, cb) => {
    const pid = socket.data.playerId;
    const target = data && data.playerId;
    if (pid !== state.dmId) {
      return cb && cb({ ok: false, error: 'Только ДМ может менять инвентарь' });
    }
    const player = state.players[target];
    if (!player) return cb && cb({ ok: false, error: 'Нет такого игрока' });
    if (data && Array.isArray(data.items)) player.inventory = sanitizeInventory(data.items);
    broadcast();
    cb && cb({ ok: true });
  });

  // Карта мира: генерация и редактирование — только ДМ
  socket.on('map:generate', (data, cb) => {
    if (socket.data.playerId !== state.dmId) {
      return cb && cb({ ok: false, error: 'Только ДМ может генерировать карту' });
    }
    const seed = data && Number.isFinite(Number(data.seed))
      ? Number(data.seed)
      : Math.floor(Math.random() * 1e9);
    state.map.seed = seed;
    state.map.locations = MapGen.generateMapLocations(seed);
    state.map.markers = [];
    state.map.visited = null;
    state.map.view = { x: 50, y: 50, zoom: 1 };
    broadcast();
    cb && cb({ ok: true });
  });

  socket.on('map:update', (data, cb) => {
    if (socket.data.playerId !== state.dmId) {
      return cb && cb({ ok: false, error: 'Только ДМ может управлять картой' });
    }
    if (data && typeof data.open === 'boolean') state.map.open = data.open;
    if (data && data.view) state.map.view = sanitizeMapView(data.view);
    if (data && Array.isArray(data.locations)) {
      const cleaned = sanitizeMapLocations(data.locations);
      // Поселения не могут быть в воде — проверяем по рельефу текущей карты
      if (state.map.seed) {
        const terrain = MapGen.createTerrain(state.map.seed);
        state.map.locations = cleaned.filter((l) => l.type === 'region' || MapGen.isLand(terrain, l.x, l.y));
      } else {
        state.map.locations = cleaned;
      }
    }
    if (data && Array.isArray(data.markers)) state.map.markers = sanitizeMapMarkers(data.markers);
    if (data && Object.prototype.hasOwnProperty.call(data, 'visited')) {
      const v = trim(String(data.visited ?? ''), 100);
      state.map.visited = v && state.map.locations.some((l) => l.id === v) ? v : null;
    }
    broadcast();
    cb && cb({ ok: true });
  });

  // Хост может экспортировать полное состояние сессии в JSON-файл
  socket.on('host:exportSave', (data, cb) => {
    if (socket.data.playerId !== state.hostId) {
      return cb && cb({ ok: false, error: 'Только хост может экспортировать сохранение' });
    }
    cb && cb({ ok: true, data: state });
  });

  // Хост может загрузить сохранение сессии из JSON-файла — это заменит текущее состояние
  socket.on('host:importSave', (data, cb) => {
    if (socket.data.playerId !== state.hostId) {
      return cb && cb({ ok: false, error: 'Только хост может загружать сохранение' });
    }
    try {
      const raw = data && data.data;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return cb && cb({ ok: false, error: 'Некорректный файл сохранения' });
      }
      state = sanitizeState(raw);
      saveState();
      broadcast();
      cb && cb({ ok: true });
    } catch {
      cb && cb({ ok: false, error: 'Некорректный файл сохранения' });
    }
  });

  socket.on('disconnect', () => {
    console.log(`[sock] disconnect ${socket.data.playerId || socket.id} ${new Date().toISOString()}`); // ВРЕМЕННАЯ ДИАГНОСТИКА
    if (socket.id === streamState.broadcasterSocketId) {
      stopStream();
    } else if (streamState.active && streamState.broadcasterSocketId) {
      io.to(streamState.broadcasterSocketId).emit('stream:viewer-left', { viewerId: socket.id });
    }
    const playerId = socket.data.playerId;
    if (!playerId) return;
    const set = socketsByPlayer.get(playerId);
    if (!set) return;
    set.delete(socket.id);
    if (set.size === 0) {
      const player = state.players[playerId];
      if (player) {
        player.online = false;
        broadcast();
      }
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`D&D сервер запущен: http://localhost:${PORT}`);
});
