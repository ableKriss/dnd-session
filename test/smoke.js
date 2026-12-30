/* Smoke-тест: поднимает сервер на тестовом порту и проверяет
   синхронизацию, права, дайсы, пересчёт бросков, бюджет, квесты,
   лог событий, заметки, удаление игроков и сохранение сессии. */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { io } = require('socket.io-client');
const MapGen = require('../public/mapgen.js');

const PORT = 3100;
const SAVE = path.join(__dirname, '..', 'data', 'test-session.json');
const AUTH = path.join(__dirname, '..', 'data', 'test-accounts.json');
const HOST_CONFIG = path.join(__dirname, '..', 'data', 'test-host-account.json');
const A_AUTH = { login: 'host', password: 'host-password' };
const B_AUTH = { login: 'player', password: 'player-password' };

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

function startServer() {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, PORT: String(PORT), SAVE_FILE: SAVE, AUTH_FILE: AUTH, HOST_CONFIG_FILE: HOST_CONFIG, DATABASE_URL: '', SECRET_ROLL_CHANCE: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => {
      if (d.toString().includes('запущен')) resolve(proc);
    });
    proc.stderr.on('data', (d) => process.stderr.write(d));
    proc.on('exit', (code) => reject(new Error('Сервер завершился с кодом ' + code)));
    setTimeout(() => reject(new Error('Таймаут запуска сервера')), 5000);
  });
}

function applyDiceUpdate(socket, entry) {
  if (!socket.latest || !entry) return;
  const log = socket.latest.diceLog || (socket.latest.diceLog = []);
  const index = log.findIndex((e) => String(e && e.id) === String(entry.id));
  if (index === -1) {
    log.push(entry);
    if (log.length > 200) socket.latest.diceLog = log.slice(-200);
  } else {
    log[index] = entry;
  }
  const player = socket.latest.players[entry.playerId];
  if (player) player.lastRoll = entry;
}

function applyTrayUpdate(socket, playerId, tray) {
  if (!socket.latest || !Array.isArray(tray)) return;
  const player = socket.latest.players[playerId];
  if (player) player.tray = tray.slice();
}

function connectClient() {
  return new Promise((resolve, reject) => {
    // reconnection:false, чтобы отключение по удалению было детерминированным
    const socket = io(`http://localhost:${PORT}`, { reconnection: false, auth: { diceEvents: true } });
    socket.latest = null;
    socket.on('state', (s) => { socket.latest = s; });
    socket.on('state:full', (s) => { socket.latest = s; });
    socket.on('dice:updated', (payload) => applyDiceUpdate(socket, payload && payload.entry));
    socket.on('dice:updated:full', (payload) => applyDiceUpdate(socket, payload && payload.entry));
    socket.on('tray:updated', (payload) => applyTrayUpdate(socket, payload && payload.playerId, payload && payload.tray));
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}

function emit(socket, event, data) {
  return new Promise((resolve) => socket.emit(event, data, resolve)).then((res) => {
    if (res && res.state) socket.latest = res.state;
    return res;
  });
}

async function waitState(socket, pred, timeout = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (socket.latest && pred(socket.latest)) return socket.latest;
    await wait(50);
  }
  throw new Error('Таймаут ожидания состояния');
}

(async () => {
  for (const file of [SAVE, AUTH, HOST_CONFIG]) {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
  let server = await startServer();

  // A присоединяется первым → становится хостом и ДМ
  const A = await connectClient();
  const joinA = await emit(A, 'auth:register', { playerId: 'A', ...A_AUTH, name: 'Хозяин', characterName: 'ДМ' });
  assert(joinA.ok && joinA.state.hostId === 'A' && joinA.state.dmId === 'A', 'A — хост и ДМ');
  assert(Array.isArray(joinA.state.budget), 'в состоянии есть общий бюджет');
  console.log('✓ A стал хостом и ДМ');

  // B присоединяется
  const B = await connectClient();
  const joinB = await emit(B, 'auth:register', { playerId: 'B', ...B_AUTH, name: 'Игрок', characterName: 'Воин' });
  assert(joinB.ok, 'B присоединился');
  assert(joinB.state.players.B.stats.strength && joinB.state.players.B.customStats, 'у новичка есть стандартные статы');
  assert(joinB.state.players.B.level === 1, 'у новичка уровень 1');
  assert(joinA.state.hostAccountId && joinA.state.players.A.accountId === joinA.state.hostAccountId, 'хост привязан к аккаунту');
  const authFileRaw = fs.readFileSync(AUTH, 'utf8');
  assert(!authFileRaw.includes(A_AUTH.password) && !authFileRaw.includes(B_AUTH.password), 'пароли не хранятся в открытом виде');
  assert(JSON.parse(fs.readFileSync(HOST_CONFIG, 'utf8')).hostLogin === A_AUTH.login, 'хост-логин сохранён в конфиге');

  const authProbe = await connectClient();
  const unauthorized = await emit(authProbe, 'tray:update', { dice: ['d20'] });
  assert(!unauthorized.ok, 'неавторизованные действия запрещены');
  const oldJoin = await emit(authProbe, 'player:join', { playerId: 'X', name: 'Хакер' });
  assert(!oldJoin.ok, 'старый открытый вход запрещён');
  const duplicate = await emit(authProbe, 'auth:register', { ...B_AUTH, name: 'Дубль' });
  assert(!duplicate.ok, 'дuplicate login запрещён');
  const wrongPassword = await emit(authProbe, 'auth:login', { login: B_AUTH.login, password: 'wrong-password' });
  assert(!wrongPassword.ok, 'неверный пароль отклонён');
  authProbe.disconnect();
  console.log('✓ Аккаунты: регистрация, пароли, хост и отклонение старого входа');

  // Стрим карты: только ДМ начинает, зритель получает signaling
  const noStream = await emit(B, 'stream:start', {});
  assert(!noStream.ok, 'не-DM не может начать стрим');
  const activeStateB = new Promise((resolve) => B.once('stream:state', resolve));
  const streamStarted = await emit(A, 'stream:start', {});
  assert(streamStarted.ok, 'ДМ начал стрим');
  const activeState = await activeStateB;
  assert(activeState.active === true && activeState.broadcasterId === 'A', 'зритель получил активный стрим');
  const viewerEvent = new Promise((resolve) => A.once('stream:viewer', resolve));
  await emit(B, 'stream:watch', {});
  const viewer = await viewerEvent;
  assert(viewer.viewerId === B.id, 'ДМ получил зрителя');
  const inactiveStateB = new Promise((resolve) => B.once('stream:state', resolve));
  await emit(A, 'stream:stop', {});
  const inactiveState = await inactiveStateB;
  assert(inactiveState.active === false, 'зритель получил остановку стрима');
  console.log('✓ Стрим карты: ДМ начинает, зритель получает signaling');

  // Лоток кубиков: по умолчанию d20, выбор сохраняется за игроком и фильтруется
  assert(JSON.stringify(joinB.state.players.B.tray) === JSON.stringify(['d20']), 'по умолчанию выбран d20');
  const trayRes = await emit(B, 'tray:update', { dice: ['d20', 'd100', '2d6+3'] });
  assert(trayRes.ok && trayRes.tray.length === 3, 'лоток сохраняется на сервере');
  await waitState(A, (s) => s.players.B.tray.length === 3 && s.players.B.tray[1] === 'd100');
  await emit(B, 'tray:update', { dice: ['abc', 'd20'] });
  await waitState(A, (s) => s.players.B.tray.length === 1 && s.players.B.tray[0] === 'd20');
  await emit(B, 'tray:update', { dice: ['d100', 'd20'] });
  await waitState(A, (s) => s.players.B.tray.length === 2);
  console.log('✓ Лоток кубиков: стандарт d20, выбор сохраняется и фильтруется');

  // Аватары: GIF и изображения принимаются, опасные и слишком большие — нет
  const gif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  await emit(B, 'profile:update', { name: 'Игрок', characterName: 'Воин', avatar: gif });
  await waitState(A, (s) => s.players.B.avatar === gif);
  await emit(B, 'profile:update', { name: 'Игрок', characterName: 'Воин', avatar: 'javascript:alert(1)' });
  await wait(200);
  assert(A.latest.players.B.avatar === gif, 'опасный аватар отклонён');
  await emit(B, 'profile:update', { name: 'Игрок', characterName: 'Воин', avatar: 'data:image/gif;base64,' + 'A'.repeat(2100000) });
  await wait(200);
  assert(A.latest.players.B.avatar === gif, 'слишком большой аватар отклонён');
  await emit(B, 'profile:update', { name: 'Игрок', characterName: 'Воин', avatar: png });
  await waitState(A, (s) => s.players.B.avatar === png);
  console.log('✓ GIF и изображения принимаются, небезопасные и слишком большие аватары отклоняются');

  // Дайсы: несколько независимых групп, каждая со своим результатом (без суммирования)
  const rollSeenByA = waitState(A, (s) => s.diceLog.length === 1);
  const rollRes = await emit(B, 'dice:roll', { dice: ['d20', 'd100'] });
  assert(rollRes.ok && rollRes.entry.groups.length === 2, 'два отдельных кубика в одном броске');
  assert(!('total' in rollRes.entry), 'результаты групп не суммируются');
  const [g20, g100] = rollRes.entry.groups;
  assert(g20.sides === 20 && g20.total >= 1 && g20.total <= 20, 'd20 в диапазоне 1..20');
  assert(g100.sides === 100 && g100.total >= 1 && g100.total <= 100, 'd100 в диапазоне 1..100');
  await rollSeenByA;
  console.log('✓ d20 и d100 брошены отдельно, каждый со своим результатом');

  const badRoll = await emit(B, 'dice:roll', { dice: ['abc'] });
  assert(!badRoll.ok, 'некорректный кубик отклонён');
  const emptyRoll = await emit(B, 'dice:roll', { dice: [] });
  assert(!emptyRoll.ok, 'пустой набор кубиков отклонён');
  const modRoll = await emit(B, 'dice:roll', { dice: ['2d6+3'] });
  assert(modRoll.ok && modRoll.entry.groups[0].rolls.length === 2 && modRoll.entry.groups[0].total >= 5 && modRoll.entry.groups[0].total <= 15, '2d6+3 посчитан верно');
  console.log('✓ Проверки ввода и модификаторы работают');

  // Статы может менять только ДМ: B не может менять даже свои
  const noStats = await emit(B, 'character:update', { playerId: 'B', standardStats: { strength: { value: '18', mod: '4' } } });
  assert(!noStats.ok, 'игрок не может менять стандартные статы');
  const noCustom = await emit(B, 'character:update', { playerId: 'B', customStats: { HP: '1' } });
  assert(!noCustom.ok, 'игрок не может менять дополнительные статы');
  const noLevel = await emit(B, 'character:update', { playerId: 'B', level: 9 });
  assert(!noLevel.ok, 'игрок не может менять уровень');
  const dmLevel = await emit(A, 'character:update', { playerId: 'B', level: 5 });
  assert(dmLevel.ok, 'ДМ может менять уровень');
  await waitState(B, (s) => s.players.B.level === 5);

  // Лор может редактировать владелец
  const ownLore = await emit(B, 'character:update', { playerId: 'B', lore: 'Легенда' });
  assert(ownLore.ok, 'владелец может менять свой лор');
  await waitState(A, (s) => s.players.B.lore === 'Легенда');

  // Чужой лор редактировать нельзя
  const badLore = await emit(B, 'character:update', { playerId: 'A', lore: 'хак' });
  assert(!badLore.ok, 'чужой лор редактировать нельзя');

  // ДМ заполняет стандартные статы (X и Y) и дополнительные статы игрока
  const dmStats = await emit(A, 'character:update', {
    playerId: 'B',
    standardStats: {
      strength: { value: '16', mod: '3' },
      dexterity: { value: '12', mod: '1' },
      constitution: { value: '14', mod: '2' },
      intelligence: { value: '10', mod: '0' },
      wisdom: { value: '13', mod: '1' },
      charisma: { value: '8', mod: '-1' },
    },
    customStats: { Класс: 'Воин', Уровень: '5' },
  });
  assert(dmStats.ok, 'ДМ заполняет статы игрока');
  await waitState(A, (s) => s.players.B.stats.strength.value === '16' && s.players.B.customStats.Класс === 'Воин');
  console.log('✓ Статы доступны только ДМ, лор — владельцу и ДМ');

  // ДМ также меняет лор
  const dmLore = await emit(A, 'character:update', { playerId: 'B', lore: 'Обновлено ДМ' });
  assert(dmLore.ok, 'ДМ редактирует лор игрока');

  // Пересчёт броска: B применяет свой последний бросок одного кубика к силе (+3)
  let singleRoll, base;
  do {
    singleRoll = await emit(B, 'dice:roll', { dice: ['d20'] });
    base = singleRoll.entry.groups[0].total;
  } while (base > 17); // чтобы base+3 гарантированно влезало в диапазон 1..20

  const badStat = await emit(B, 'roll:apply', { statKey: 'luck' });
  assert(!badStat.ok, 'неизвестный стат отклонён');

  const applyRes = await emit(B, 'roll:apply', { statKey: 'strength' });
  assert(applyRes.ok && applyRes.applied.total === base + 3, 'бросок + модификатор силы применены');
  await waitState(A, (s) => s.players.B.lastRoll.applied && s.players.B.lastRoll.applied.total === base + 3);

  const againRes = await emit(B, 'roll:apply', { statKey: 'strength' });
  assert(!againRes.ok, 'за один бросок пересчитать можно только один раз');
  console.log('✓ Пересчёт броска с модификатором работает, повторная защита включена');

  // Защита от выхода за границы куба: итог > граней и итог < 1
  await emit(A, 'character:update', { playerId: 'B', standardStats: { strength: { value: '16', mod: '100' } } });
  await emit(B, 'dice:roll', { dice: ['d20'] });
  const bigApply = await emit(B, 'roll:apply', { statKey: 'strength' });
  assert(!bigApply.ok, 'итог больше граней куба отклонён');

  await emit(A, 'character:update', { playerId: 'B', standardStats: { strength: { value: '16', mod: '-100' } } });
  await emit(B, 'dice:roll', { dice: ['d20'] });
  const lowApply = await emit(B, 'roll:apply', { statKey: 'strength' });
  assert(!lowApply.ok, 'итог меньше 1 отклонён');

  // Множественные кубики в броске не применяются
  await emit(A, 'character:update', { playerId: 'B', standardStats: { strength: { value: '16', mod: '3' } } });
  await emit(B, 'dice:roll', { dice: ['d20', 'd100'] });
  const multiApply = await emit(B, 'roll:apply', { statKey: 'strength' });
  assert(!multiApply.ok, 'бросок из нескольких кубиков не применяется');
  console.log('✓ Итог вне диапазона 1..граней куба и составные броски отклоняются');

  // Знак шаблона стата учитывается при пересчёте: «−» статы вычитают Y
  await emit(A, 'character:update', { playerId: 'B', standardStats: { dexterity: { value: '12', mod: '2' } } });
  let dexRoll, dexBase;
  do {
    dexRoll = await emit(B, 'dice:roll', { dice: ['d20'] });
    dexBase = dexRoll.entry.groups[0].total;
  } while (dexBase < 3);
  const dexApply = await emit(B, 'roll:apply', { statKey: 'dexterity' });
  assert(dexApply.ok && dexApply.applied.total === dexBase - 2, 'шаблонный минус вычитает Y');

  // Явно отрицательный модификатор тоже вычитает
  await emit(A, 'character:update', { playerId: 'B', standardStats: { strength: { value: '16', mod: '-2' } } });
  let negRoll, negBase;
  do {
    negRoll = await emit(B, 'dice:roll', { dice: ['d20'] });
    negBase = negRoll.entry.groups[0].total;
  } while (negBase < 3);
  const negApply = await emit(B, 'roll:apply', { statKey: 'strength' });
  assert(negApply.ok && negApply.applied.total === negBase - 2, 'отрицательный модификатор вычитается');
  await emit(A, 'character:update', { playerId: 'B', standardStats: { strength: { value: '16', mod: '3' } } });
  console.log('✓ Знаки модификаторов считаются корректно (минусовые статы и отрицательные Y)');

  // Общий бюджет: менять может только ДМ, видят все
  const noBudget = await emit(B, 'budget:update', { budget: [{ name: 'Медяк', amount: 5 }] });
  assert(!noBudget.ok, 'игрок не может менять общий бюджет');

  const dmBudget = await emit(A, 'budget:update', { budget: [{ name: 'Медяк', amount: 12 }, { name: 'Золотая', amount: 3 }] });
  assert(dmBudget.ok, 'ДМ меняет общий бюджет');
  await waitState(B, (s) => s.budget.length === 2 && s.budget[0].amount === 12);
  await waitState(A, (s) => s.budget.length === 2);
  console.log('✓ Бюджет общий: оба клиента видят одинаковый список');

  // Некорректные записи очищаются (пустое название — пропуск, нечисловое количество — 0)
  await emit(A, 'budget:update', { budget: [{ name: '', amount: 5 }, { name: 'Серебро', amount: 'abc' }] });
  await waitState(A, (s) => s.budget.length === 1 && s.budget[0].name === 'Серебро' && s.budget[0].amount === 0);

  // Финальный набор для проверки восстановления после перезапуска
  await emit(A, 'budget:update', { budget: [{ name: 'Медяк', amount: 12 }, { name: 'Серебро', amount: 7 }, { name: 'Золотая', amount: 3 }] });
  console.log('✓ Общий бюджет очищается от мусорных записей');

  // Лог событий: редактирует только хост, видят все
  const noLog = await emit(B, 'eventlog:update', { text: 'хак' });
  assert(!noLog.ok, 'не-хост не может редактировать лог событий');
  await emit(A, 'eventlog:update', { text: 'Сессия 1: нашли пещеру' });
  await waitState(B, (s) => s.eventLog === 'Сессия 1: нашли пещеру');
  console.log('✓ Лог событий доступен всем, редактирует только хост');

  // Личные заметки: каждый редактирует только свои
  await emit(B, 'notes:update', { notes: 'Мои заметки' });
  await waitState(A, (s) => s.players.B.notes === 'Мои заметки');
  await emit(A, 'notes:update', { notes: 'Заметки хоста' });
  await waitState(B, (s) => s.players.A.notes === 'Заметки хоста');
  assert(A.latest.players.B.notes === 'Мои заметки', 'заметки не смешиваются');
  console.log('✓ Личные заметки редактируются только владельцем');

  // Инвентарь: редактирует только ДМ, пустые записи отфильтрованы
  const ownInv = await emit(B, 'inventory:update', { playerId: 'B', items: ['Зелье ×2', 'Кинжал'] });
  assert(!ownInv.ok, 'владелец не может редактировать инвентарь');
  const badInv = await emit(B, 'inventory:update', { playerId: 'A', items: ['хак'] });
  assert(!badInv.ok, 'игрок не может менять инвентарь');
  const dmInv = await emit(A, 'inventory:update', { playerId: 'B', items: ['Зелье ×2', 'Кинжал', 'Карта', ''] });
  assert(dmInv.ok, 'ДМ может менять инвентарь игрока');
  await waitState(B, (s) => s.players.B.inventory.length === 3 && s.players.B.inventory[2] === 'Карта');
  console.log('✓ Инвентарь: редактирует только ДМ, пустые записи отфильтрованы');

  // Квесты: меняет только ДМ — общие для команды и личные для игрока
  const noQuests = await emit(B, 'quests:update', { common: ['хак'] });
  assert(!noQuests.ok, 'не-ДМ не может менять квесты');
  await emit(A, 'quests:update', { common: ['Найти артефакт', ''], personalPlayerId: 'B', personal: ['Собрать команду'] });
  await waitState(B, (s) => s.quests.common.length === 1 && s.quests.common[0] === 'Найти артефакт');
  await waitState(A, (s) => s.quests.personal.B && s.quests.personal.B[0].text === 'Собрать команду');
  const questDescription = 'Найти союзников перед походом';
  await emit(A, 'quests:update', {
    personalPlayerId: 'B',
    personal: [{ text: 'Собрать команду', description: questDescription }],
  });
  await waitState(B, (s) => s.quests.personal.B[0].description === questDescription);
  console.log('✓ Квесты: общие и личные видны всем, описания личных квестов сохраняются');

  // Магазин: товары с описанием и ценой; управляет хост/ДМ, игрок — нет
  const noShop = await emit(B, 'shop:update', { items: [{ name: 'хак', price: 1 }] });
  assert(!noShop.ok, 'игрок не может управлять магазином');
  await emit(A, 'shop:update', { items: [
    { id: 'p1', name: 'Зелье лечения', desc: 'Восстанавливает 2d4+2', price: 25 },
    { id: 'p2', name: '', desc: 'мусор', price: 5 },
    { id: 'p3', name: 'Кинжал', desc: 'Обычный кинжал', price: 'abc' },
  ], open: true });
  await waitState(B, (s) => s.shop && s.shop.open === true && s.shop.items.length === 2);
  assert(B.latest.shop.items[0].name === 'Зелье лечения' && B.latest.shop.items[0].desc === 'Восстанавливает 2d4+2' && B.latest.shop.items[0].price === 25, 'товар с описанием и ценой сохранён');
  assert(B.latest.shop.items[1].price === 0, 'нечисловая цена приводится к 0');
  await emit(A, 'shop:update', { open: false });
  await waitState(B, (s) => s.shop.open === false);
  console.log('✓ Магазин: товары с описанием и ценой, управляет только ДМ');

  // Карта мира: генерация по seed, редактирование локаций и вид — только ДМ
  const noMapGen = await emit(B, 'map:generate', { seed: 1 });
  assert(!noMapGen.ok, 'игрок не может генерировать карту');
  const noMapUpd = await emit(B, 'map:update', { view: { x: 1, y: 1, zoom: 3 } });
  assert(!noMapUpd.ok, 'игрок не может менять карту');
  const genMap = await emit(A, 'map:generate', { seed: 42 });
  assert(genMap.ok, 'ДМ сгенерировал карту');
  await waitState(B, (s) => s.map && s.map.seed === 42 && s.map.locations.length > 0);
  const mapSnapshot = JSON.stringify(B.latest.map.locations);
  assert(B.latest.map.locations.every((l) => l.name && ['region', 'city', 'village'].includes(l.type) && l.open === true), 'локации сгенерированы открытыми по умолчанию');
  const terrain42 = MapGen.createTerrain(42);
  assert(B.latest.map.locations.filter((l) => l.type !== 'region').every((l) => MapGen.isLand(terrain42, l.x, l.y)), 'поселения не в воде');
  assert(B.latest.map.locations.filter((l) => l.type === 'region').length >= 3, 'регионы сгенерированы');
  await emit(A, 'map:generate', { seed: 42 });
  await wait(200);
  assert(JSON.stringify(B.latest.map.locations) === mapSnapshot, 'генерация по seed детерминирована');
  // Отдаление дальше размера карты запрещено: зум clamp'ится до 1
  await emit(A, 'map:update', { view: { x: 50, y: 50, zoom: 0.3 } });
  await waitState(B, (s) => s.map.view.zoom === 1);
  // Переименование и открытие локации + синхронизация вида
  const cityIndex = B.latest.map.locations.findIndex((l) => l.type === 'city');
  assert(cityIndex >= 0, 'есть город для редактирования');
  const updLocations = B.latest.map.locations.map((l, i) => (i === cityIndex ? { ...l, name: 'Тестоград', open: true } : l));
  await emit(A, 'map:update', { view: { x: 30, y: 40, zoom: 2 }, locations: updLocations });
  await waitState(B, (s) => s.map.view.zoom === 2 && s.map.locations.some((l) => l.name === 'Тестоград' && l.open === true));
  assert(B.latest.map.view.x === 30 && B.latest.map.view.y === 40, 'вид карты синхронизирован');
  // Когда ДМ открывает карту, она открывается у всех
  await emit(A, 'map:update', { open: true });
  await waitState(B, (s) => s.map.open === true);
  await emit(A, 'map:update', { open: false });
  await waitState(B, (s) => s.map.open === false);
  // Открытое ДМ поселение показывается у всех
  const visitId = B.latest.map.locations.find((l) => l.type === 'city').id;
  await emit(A, 'map:update', { visited: visitId });
  await waitState(B, (s) => s.map.visited === visitId);
  await emit(A, 'map:update', { visited: null });
  await waitState(B, (s) => s.map.visited === null);
  // Маркеры на карте: ставить и удалять может только ДМ, все видят
  const noMarkers = await emit(B, 'map:update', { markers: [{ id: 'm-x', x: 1, y: 1, color: '#e53935', label: 'X' }] });
  assert(!noMarkers.ok, 'игрок не может ставить маркеры');
  const markUpd = await emit(A, 'map:update', { markers: [
    { id: 'm1', x: 10, y: 20, color: '#1e88e5', label: 'Пещера' },
    { id: 'm2', x: 500, y: -5, color: 'red', label: 'Здесь' },
  ] });
  assert(markUpd.ok, 'ДМ ставит маркеры');
  await waitState(B, (s) => s.map.markers && s.map.markers.length === 2);
  assert(B.latest.map.markers[0].label === 'Пещера' && B.latest.map.markers[0].color === '#1e88e5', 'маркеры синхронизированы со всеми');
  assert(B.latest.map.markers[1].x === 100 && B.latest.map.markers[1].y === 0 && B.latest.map.markers[1].color === '#e53935', 'маркеры санитизируются');
  await emit(A, 'map:update', { markers: [] });
  await waitState(B, (s) => s.map.markers.length === 0);
  // Поселение в воде отклоняется сервером
  let waterPoint = null;
  for (let y = 5; y <= 95 && !waterPoint; y += 5) {
    for (let x = 5; x <= 95; x += 5) {
      if (!MapGen.isLand(terrain42, x, y)) { waterPoint = { x, y }; break; }
    }
  }
  if (waterPoint) {
    const withWater = B.latest.map.locations.concat([{ id: 'water-test', type: 'village', name: 'Водяное', x: waterPoint.x, y: waterPoint.y, open: false }]);
    await emit(A, 'map:update', { locations: withWater });
    await wait(200);
    assert(!B.latest.map.locations.some((l) => l.id === 'water-test'), 'поселение в воде отклонено');
  }
  // Дороги между ближайшими поселениями строятся по рельефу
  const settlements42 = B.latest.map.locations.filter((l) => l.type !== 'region');
  const roads42 = MapGen.generateRoads(42, settlements42);
  assert(roads42.length > 0, 'дороги между ближайшими поселениями построены');
  const settleKeys = new Set(settlements42.map((s) => `${s.x},${s.y}`));
  assert(roads42.every((r) => settleKeys.has(`${r[0].x},${r[0].y}`) && settleKeys.has(`${r[r.length - 1].x},${r[r.length - 1].y}`)), 'дороги соединяют поселения');
  console.log('✓ Карта: генерация по seed, суша, зум-ограничение, открытие у всех, дороги (только ДМ управляет)');

  // Поселения: города со стенами и дорогами и больше зданий, здания разных размеров
  const cityLayout = MapGen.generateSettlementLayout(7, 'city');
  const villageLayout = MapGen.generateSettlementLayout(7, 'village');
  assert(cityLayout.buildings.length > villageLayout.buildings.length, 'в городе зданий больше, чем в деревне');
  assert(cityLayout.roads.length > 0 && villageLayout.roads.length === 0, 'дорожные пути есть только в городе');
  assert(cityLayout.walls && !villageLayout.walls, 'город окружён стенами, деревня — нет');
  const sizeSet = new Set(cityLayout.buildings.map((b) => `${Math.round(b.w * 100)}x${Math.round(b.h * 100)}`));
  assert(sizeSet.size > 1, 'здания разных размеров');
  let buildingsOverlap = false;
  for (let i = 0; i < cityLayout.buildings.length; i++) {
    for (let j = i + 1; j < cityLayout.buildings.length; j++) {
      const a = cityLayout.buildings[i];
      const b = cityLayout.buildings[j];
      const ra = Math.max(a.w, a.h) * 0.6;
      const rb = Math.max(b.w, b.h) * 0.6;
      if (Math.hypot(a.x - b.x, a.y - b.y) < (ra + rb) * 0.8) buildingsOverlap = true;
    }
  }
  assert(!buildingsOverlap, 'здания не наслаиваются друг на друга');
  assert(cityLayout.buildings.every((b) => cityLayout.roads.every((road) => MapGen.distToPolyline(road, b) >= 0.018)), 'здания не наезжают на дороги');
  let roadsOverlapFound = false;
  for (let i = 0; i < cityLayout.roads.length; i++) {
    for (let j = i + 1; j < cityLayout.roads.length; j++) {
      if (MapGen.roadsOverlap(cityLayout.roads[i], cityLayout.roads[j])) roadsOverlapFound = true;
    }
  }
  assert(!roadsOverlapFound, 'дороги не наслаиваются друг на друга');
  assert(cityLayout.buildings.every((b) => b.x - b.r >= cityLayout.walls.x && b.x + b.r <= cityLayout.walls.x + cityLayout.walls.w && b.y - b.r >= cityLayout.walls.y && b.y + b.r <= cityLayout.walls.y + cityLayout.walls.h), 'здания внутри стен');
  assert(cityLayout.buildings.every((b) => MapGen.distToPolyline(cityLayout.river, b) >= b.r), 'здания не на реке');
  assert(villageLayout.trees.every((t) => villageLayout.buildings.every((b) => Math.hypot(t.x - b.x, t.y - b.y) >= b.r + t.r)), 'деревья не внутри зданий');
  const crossings = MapGen.polylineIntersections([{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }], [{ x: 0.5, y: 0 }, { x: 0.5, y: 1 }]);
  assert(crossings.length === 1 && Math.abs(crossings[0].x - 0.5) < 1e-6 && Math.abs(crossings[0].y - 0.5) < 1e-6, 'мост на пересечении дороги и реки');
  assert(cityLayout.river && !villageLayout.river, 'река есть у городов');
  console.log('✓ Поселения: стены, дороги, река и районы у городов, здания разных размеров');

  // Дебаффы: ДМ (A) добавляет B
  await emit(A, 'debuff:add', { playerId: 'B', debuff: 'Отравлен' });
  await waitState(B, (s) => s.players.B.debuffs.includes('Отравлен'));
  console.log('✓ ДМ добавил дебафф, он разошёлся по всем клиентам');

  // B не ДМ → не может добавлять дебаффы
  const noDebuff = await emit(B, 'debuff:add', { playerId: 'A', debuff: 'x' });
  assert(!noDebuff.ok, 'не-ДМ не может добавлять дебаффы');

  // B не хост → не может назначать ДМ
  const noAssign = await emit(B, 'dm:assign', { playerId: 'B' });
  assert(!noAssign.ok, 'не-хост не назначает ДМ');

  // A (хост) передаёт ДМ B
  await emit(A, 'dm:assign', { playerId: 'B' });
  await waitState(A, (s) => s.dmId === 'B');
  console.log('✓ Хост назначил ДМ');

  // Если ДМ не назначен, входящий аккаунт не должен сам получить эту роль.
  await emit(A, 'dm:assign', { playerId: null });
  const noDmSocket = await connectClient();
  const noDmLogin = await emit(noDmSocket, 'auth:login', B_AUTH);
  assert(noDmLogin.ok && noDmLogin.state.dmId === null, 'вход не назначает ДМ автоматически');
  noDmSocket.disconnect();
  await emit(A, 'dm:assign', { playerId: 'B' });
  await waitState(A, (s) => s.dmId === 'B');
  console.log('✓ Вход без назначенного ДМ не выдаёт права ДМ');

  // Хост без статуса ДМ не управляет магазином, а новый ДМ — может
  const hostNoShop = await emit(A, 'shop:update', { open: true });
  assert(!hostNoShop.ok, 'хост без ДМ не может управлять магазином');
  const hostNoInv = await emit(A, 'inventory:update', { playerId: 'A', items: ['хак'] });
  assert(!hostNoInv.ok, 'хост без ДМ не может редактировать инвентарь');
  const dmShop = await emit(B, 'shop:update', { open: true });
  assert(dmShop.ok, 'ДМ может открыть магазин');
  await waitState(A, (s) => s.shop.open === true);
  await emit(B, 'shop:update', { open: false });
  await waitState(A, (s) => s.shop.open === false);
  console.log('✓ Магазином управляет только ДМ, хост без ДМ — как обычный игрок');

  // Удаление игрока хостом: данные персонажа сохраняются
  const noRemove = await emit(B, 'player:remove', { playerId: 'A' });
  assert(!noRemove.ok, 'не-хост не может удалять игроков');
  const selfRemove = await emit(A, 'player:remove', { playerId: 'A' });
  assert(!selfRemove.ok, 'хост не может удалить себя');

  await emit(A, 'player:remove', { playerId: 'B' });
  await waitState(A, (s) => s.players.B.removed === true);
  assert(A.latest.dmId === 'A', 'при удалении ДМ полномочия возвращаются хосту');
  assert(A.latest.players.B.stats.strength.value === '16' && A.latest.players.B.lore === 'Обновлено ДМ', 'данные персонажа сохранились');
  assert(A.latest.players.B.avatar === png, 'аватар сохранился');

  // При перезаходе игрок сам автоматически восстанавливается со всеми данными
  const B2 = await connectClient();
  const rejoin = await emit(B2, 'auth:login', B_AUTH);
  assert(rejoin.ok, 'после перезахода вход разрешён');
  assert(rejoin.state.players.B.removed === false, 'игрок автоматически восстановлен');
  assert(rejoin.state.players.B.online === true, 'игрок снова онлайн');
  assert(rejoin.state.players.B.stats.strength.value === '16' && rejoin.state.players.B.lore === 'Обновлено ДМ', 'данные персонажа на месте');
  const resumeProbe = await connectClient();
  const resumed = await emit(resumeProbe, 'auth:resume', { token: rejoin.token });
  assert(resumed.ok && resumed.playerId === 'B', 'токен восстанавливает того же персонажа');
  resumeProbe.disconnect();

  const logoutA = await connectClient();
  const logoutLogin = await emit(logoutA, 'auth:login', B_AUTH);
  assert(logoutLogin.ok, 'первая сессия для logout-теста создана');
  const logoutB = await connectClient();
  const logoutResume = await emit(logoutB, 'auth:resume', { token: logoutLogin.token });
  assert(logoutResume.ok, 'второй сокет использует тот же токен');
  const logoutCaller = await connectClient();
  const revoked = await emit(logoutCaller, 'auth:logout', { token: logoutLogin.token });
  assert(revoked.ok, 'валидный токен можно отозвать');
  await wait(100);
  assert(logoutA.disconnected && logoutB.disconnected, 'logout отключил все сокеты с этим токеном');
  const oldResume = await connectClient();
  const oldResumeResult = await emit(oldResume, 'auth:resume', { token: logoutLogin.token });
  assert(!oldResumeResult.ok, 'отозванный токен больше не восстанавливается');
  oldResume.disconnect();
  logoutCaller.disconnect();

  // Если сокет и клиент отправили разные токены, отзываются оба.
  const mismatchA = await connectClient();
  const mismatchLoginA = await emit(mismatchA, 'auth:login', B_AUTH);
  const mismatchB = await connectClient();
  const mismatchLoginB = await emit(mismatchB, 'auth:login', B_AUTH);
  assert(mismatchLoginA.token !== mismatchLoginB.token, 'созданы две разные сессии');
  const mismatchRevoked = await emit(mismatchA, 'auth:logout', { token: mismatchLoginB.token });
  assert(mismatchRevoked.ok, 'logout с отправленным токеном выполняется');
  await wait(100);
  assert(mismatchB.disconnected, 'logout отключает сокет с отправленным токеном');
  const mismatchResumeA = await emit(mismatchA, 'auth:resume', { token: mismatchLoginA.token });
  const mismatchResumeB = await emit(mismatchA, 'auth:resume', { token: mismatchLoginB.token });
  assert(!mismatchResumeA.ok && !mismatchResumeB.ok, 'оба токена отозваны');
  mismatchA.disconnect();
  console.log('✓ Logout отзывает все сокеты с одним токеном и оба отправленных токена');
  console.log('✓ Хост удаляет игрока, а при перезаходе он автоматически восстанавливается');

  await waitState(A, (s) => s.players.B.removed === false);

  // Отключение → offline
  B2.disconnect();
  B.disconnect();
  await waitState(A, (s) => s.players.B.online === false);
  console.log('✓ Отключение игрока отображается как offline');

  // Сохранение: ждём debounce-запись, перезапускаем сервер
  await wait(700);
  server.kill();
  await wait(500);
  assert(fs.existsSync(SAVE), 'файл сессии создан');

  server = await startServer();
  const hostProbe = await connectClient();
  const hostRejoin = await emit(hostProbe, 'auth:login', A_AUTH);
  assert(hostRejoin.ok && hostRejoin.state.hostId === 'A' && hostRejoin.state.hostAccountId === joinA.state.hostAccountId, 'хост-аккаунт восстановлен после перезапуска');
  hostProbe.disconnect();
  const C = await connectClient();
  const joinC = await emit(C, 'auth:login', B_AUTH);
  assert(joinC.ok, 'B переподключился после перезапуска');
  assert(joinC.state.dmId === 'B' || joinC.state.dmId === 'A', 'ДМ восстановлен после перезапуска');
  assert(joinC.state.players.B.lore === 'Обновлено ДМ', 'лор восстановлен');
  assert(joinC.state.players.B.stats.strength.value === '16', 'стандартные статы восстановлены');
  assert(joinC.state.players.B.customStats.Класс === 'Воин', 'доп. статы восстановлены');
  assert(joinC.state.players.B.level === 5, 'уровень восстановлен');
  assert(joinC.state.players.B.avatar === png, 'аватар восстановлен');
  assert(joinC.state.players.B.notes === 'Мои заметки', 'заметки восстановлены');
  assert(joinC.state.players.B.inventory.includes('Карта'), 'инвентарь восстановлен');
  assert(joinC.state.map && joinC.state.map.seed === 42, 'seed карты восстановлен');
  assert(joinC.state.map.locations.some((l) => l.name === 'Тестоград' && l.open === true), 'локации карты восстановлены');
  assert(joinC.state.map.view.zoom === 2 && joinC.state.map.view.x === 30, 'вид карты восстановлен');
  assert(joinC.state.map.open === false, 'состояние открытия карты восстановлено');
  assert(joinC.state.map.visited === null, 'открытое поселение восстановлено (закрыто)');
  assert(joinC.state.players.B.debuffs.includes('Отравлен'), 'дебаффы восстановлены');
  assert(joinC.state.budget.length === 3 && joinC.state.budget[0].name === 'Медяк', 'общий бюджет восстановлен');
  assert(JSON.stringify(joinC.state.players.B.tray) === JSON.stringify(['d100', 'd20']), 'лоток кубиков восстановлен');
  assert(joinC.state.eventLog === 'Сессия 1: нашли пещеру', 'лог событий восстановлен');
  assert(joinC.state.quests.common[0] === 'Найти артефакт', 'общие квесты восстановлены');
  assert(joinC.state.quests.personal.B[0].text === 'Собрать команду', 'личные квесты восстановлены');
  assert(joinC.state.quests.personal.B[0].description === questDescription, 'описание личного квеста восстановлено');
  assert(joinC.state.shop && joinC.state.shop.items.length === 2 && joinC.state.shop.items[0].name === 'Зелье лечения', 'товары магазина восстановлены');
  assert(joinC.state.shop.open === false, 'состояние магазина (закрыт) восстановлено');
  assert(joinC.state.diceLog.length >= 2, 'история бросков восстановлена');
  assert(joinC.state.diceLog.some((e) => e.applied && e.applied.statKey === 'strength'), 'применённый бросок восстановлен');
  console.log('✓ Сессия полностью восстановлена из файла после перезапуска сервера');

  await wait(700);
  server.kill();
  await wait(500);
  const damagedSave = JSON.parse(fs.readFileSync(SAVE, 'utf8'));
  delete damagedSave.players.A;
  damagedSave.hostId = null;
  damagedSave.players.B.online = true;
  fs.writeFileSync(SAVE, JSON.stringify(damagedSave, null, 2));
  server = await startServer();
  const recoverySocket = await connectClient();
  const recoveredHost = await emit(recoverySocket, 'auth:login', A_AUTH);
  assert(recoveredHost.ok && recoveredHost.playerId && recoveredHost.state.hostId === recoveredHost.playerId, 'hostId пересчитывается после создания хост-персонажа');
  assert(recoveredHost.state.players[recoveredHost.playerId].accountId === recoveredHost.state.hostAccountId, 'новый хост-персонаж привязан к аккаунту');
  assert(recoveredHost.state.players.B.online === false, 'сохранённые online-флаги сбрасываются при перезапуске');
  assert((await emit(recoverySocket, 'player:remove', { playerId: 'B' })).ok, 'восстановленный хост сохраняет права');
  recoverySocket.disconnect();
  console.log('✓ Хост-аккаунт восстанавливает отсутствующего персонажа');

  await wait(400);
  server.kill();
  for (const file of [SAVE, AUTH, HOST_CONFIG]) {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
  console.log('\n✅ Все тесты пройдены');
  process.exit(0);
})().catch((e) => {
  console.error('❌ Тест упал:', e.message);
  process.exit(1);
});
