/* global io */
const $ = (sel) => document.querySelector(sel);

function uid() {
  // randomUUID доступен только в secure context (localhost/https),
  // поэтому при подключении по VPN по http нужен fallback
  if (window.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return 'p-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

// ID персонажа приходит от сервера после входа в аккаунт, а не из localStorage.
let myId = null;

let myProfile = null;
try { myProfile = JSON.parse(localStorage.getItem('dndProfile') || 'null'); } catch { myProfile = null; }

let state = null;
let modalPlayerId = null;
let modalEditing = false;
let budgetEditing = false;
let questsPlayerId = null;
let questsEditing = false;
let eventLogEditing = false;
let notesEditing = false;

// localtunnel не проксирует websocket — для tunnel-адресов используем polling
const socket = io({
  auth: { diceEvents: true },
  ...(location.hostname.endsWith('.loca.lt') ? { transports: ['polling'] } : {}),
});

// Стандартные статы: значение X и модификатор Y к броскам со знаком из шаблона
const STANDARD_STATS = [
  { key: 'strength', name: 'Сила', sign: '+' },
  { key: 'dexterity', name: 'Ловкость', sign: '−' },
  { key: 'constitution', name: 'Телосложение', sign: '+' },
  { key: 'intelligence', name: 'Интеллект', sign: '−' },
  { key: 'wisdom', name: 'Мудрость', sign: '−' },
  { key: 'charisma', name: 'Харизма', sign: '+' },
];

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function me() { return state && state.players[myId]; }
function isDm() { return state && state.dmId === myId; }
function isHost() { return state && state.hostId === myId; }

function avatarHtml(p, big) {
  const cls = big ? 'avatar big' : 'avatar';
  if (p.avatar) return `<div class="${cls}"><img src="${esc(p.avatar)}" alt="" /></div>`;
  const initial = esc((p.name || '?').trim().charAt(0).toUpperCase());
  return `<div class="${cls} initial">${initial}</div>`;
}

function readAvatar(file, cb) {
  const isGif = file.type === 'image/gif' || /\.gif$/i.test(file.name);
  const reader = new FileReader();
  reader.onload = () => {
    if (isGif) {
      // GIF не пропускаем через canvas — иначе анимация потеряется.
      // Ограничиваем размер, чтобы состояние сессии не раздувалось.
      if (file.size > 1024 * 1024) {
        alert('GIF слишком большой (максимум 1 МБ). Выберите файл поменьше.');
        return;
      }
      cb(reader.result);
      return;
    }
    const img = new Image();
    img.onload = () => {
      const size = 128;
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      const min = Math.min(img.width, img.height);
      ctx.drawImage(img, (img.width - min) / 2, (img.height - min) / 2, min, min, 0, 0, size, size);
      cb(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}

/* ---------- Пересчёт броска к стату ---------- */

// Старые записи сессии имели формат { expression, rolls, mod, total } — поддерживаем оба
function entryGroups(e) {
  return e.groups || [{ expression: e.expression, rolls: e.rolls || [], mod: e.mod || 0, total: e.total }];
}

function statModValue(p, key) {
  const st = p.stats && p.stats[key];
  if (!st || st.mod === '' || st.mod == null) return null;
  const n = Number(st.mod);
  return Number.isNaN(n) ? null : n;
}

// Пересчёт доступен только для последнего броска ОДНОГО кубика, ещё не применённого
function canApplyRoll(p) {
  const e = p.lastRoll;
  if (!e || e.applied) return false;
  const groups = entryGroups(e);
  return groups.length === 1 && groups[0].count === 1 && (groups[0].rolls || []).length === 1;
}

// Кнопка пересчёта (только для своего последнего броска) или отметка о применённом результате
function applyControlsHtml(p, s) {
  const applied = p.lastRoll && p.lastRoll.applied && p.lastRoll.applied.statKey === s.key
    ? p.lastRoll.applied
    : null;
  if (applied) return `<span class="applied-ok" title="Бросок применён к этому стату">✓ ${applied.total}</span>`;
  if (p.id !== myId || !canApplyRoll(p) || statModValue(p, s.key) === null) return '';
  return `<button class="apply-btn" data-stat="${s.key}" title="Применить последний бросок + модификатор к ${s.name}">⟳</button>`;
}

function applyRoll(statKey) {
  socket.emit('roll:apply', { statKey }, (res) => {
    if (!res.ok) alert(res.error || 'Не удалось применить бросок');
  });
}

// Эффективный модификатор: знак берётся из шаблона стата («+» прибавляет, «−» вычитает)
function effectiveMod(s, mod) {
  if (mod === '' || mod == null) return null;
  const n = Number(mod);
  if (Number.isNaN(n)) return null;
  return (s.sign === '+' ? 1 : -1) * n;
}

function shortMod(s, mod) {
  const eff = effectiveMod(s, mod);
  if (eff === null) return '';
  return eff < 0 ? `−${Math.abs(eff)}` : `+${eff}`;
}

function statName(key) {
  const s = STANDARD_STATS.find((x) => x.key === key);
  return s ? s.name : key;
}

/* ---------- Рендер ---------- */

let renderFrame = null;
let renderDiceOnly = false;

function scheduleRender(diceOnly = false) {
  if (renderFrame !== null) {
    // Полный рендер имеет приоритет над частичным.
    if (!diceOnly) renderDiceOnly = false;
    return;
  }
  renderDiceOnly = diceOnly;
  renderFrame = requestAnimationFrame(() => {
    const onlyDice = renderDiceOnly;
    renderFrame = null;
    renderDiceOnly = false;
    if (onlyDice) renderDice();
    else render();
  });
}

function refreshOpenProfile() {
  if (!modalPlayerId || modalEditing) return;
  const mp = state.players[modalPlayerId];
  // Удалённого игрока не-хост в модалке не видит
  if (mp && mp.removed && !isHost()) closeModal();
  else openModal(modalPlayerId, true);
}

function renderDice() {
  if (!state) return;
  // Для броска не перерисовываем бюджет, магазин, карту, лоток и остальные панели.
  renderPlayers();
  renderLog();
  checkNewRoll();
  refreshOpenProfile();
}

function render() {
  if (renderFrame !== null) {
    cancelAnimationFrame(renderFrame);
    renderFrame = null;
  }
  renderDiceOnly = false;
  if (!state) return;
  renderMe();
  renderPlayers();
  renderBudget();
  renderQuests();
  renderShop();
  renderTray();
  renderMap();
  renderLog();
  checkNewRoll();
  refreshOpenProfile();
  // Обновляем открытые окна логов/заметок, если пользователь не печатает
  if (!$('#eventLogModal').hidden && !eventLogEditing) $('#eventLogText').value = state.eventLog || '';
  const myPlayer = me();
  if (!$('#notesModal').hidden && !notesEditing && myPlayer) $('#notesText').value = myPlayer.notes || '';
  if (inventoryPlayerId && !$('#inventoryModal').hidden && !inventoryEditing) renderInventory();
}

function renderMe() {
  const p = me();
  $('#meChip').innerHTML = p
    ? `<span>${esc(p.name)}</span>${avatarHtml(p)}`
    : '<span>Нет профиля</span>';
  $('#meChip').onclick = () => p && openModal(myId);
  updateStreamUI();
}

function playerCardHtml(p, dmCard) {
  const badges = [];
  if (p.id === state.dmId) badges.push('<span class="badge dm">👑 ДМ</span>');
  if (p.id === state.hostId) badges.push('<span class="badge host">⭐ Хост</span>');
  if (!p.online) badges.push('<span class="badge off">offline</span>');
  const debuffs = (p.debuffs || []).map((d) => `<span class="debuff">${esc(d)}</span>`).join('');

  // Слева на карточке — стандартные статы игрока
  const statsHtml = STANDARD_STATS.map((s) => {
    const st = (p.stats && p.stats[s.key]) || {};
    const value = st.value !== '' && st.value != null ? esc(st.value) : '—';
    const modShort = shortMod(s, st.mod);
    return `<div class="card-stat">
      <span class="cs-name">${s.name}</span>
      <b class="cs-value">${value}</b>
      ${modShort ? `<i class="cs-mod">${modShort}</i>` : ''}
      ${applyControlsHtml(p, s)}
    </div>`;
  }).join('');

  const applied = p.lastRoll && p.lastRoll.applied;
  const last = p.lastRoll
    ? `<div class="last-roll">🎲 ${p.lastRoll.hidden && !isDm() ? '<b>не скажу</b>' : lastRollText(p.lastRoll)}${applied ? ` <span class="applied-ok">✓ ${esc(statName(applied.statKey))} ${applied.total}</span>` : ''}</div>`
    : '';

  return `
    <div class="card ${p.online ? '' : 'offline'} ${dmCard ? 'card-dm' : ''}" data-id="${esc(p.id)}">
      ${!dmCard && (isDm() || p.id === myId) ? `<button class="inv-btn" data-id="${esc(p.id)}" title="Инвентарь">🎒</button>` : ''}
      ${dmCard ? '' : `<div class="card-stats">${statsHtml}</div>`}
      <div class="card-main">
        ${avatarHtml(p)}
        <div class="pname">${esc(p.name)}${p.characterName ? ` <span class="char">(${esc(p.characterName)})</span>` : ''}</div>
        <div class="badges">${badges.join('')}</div>
        ${debuffs ? `<div class="debuffs">${debuffs}</div>` : ''}
        ${last}
        <div class="card-level" title="Уровень персонажа">Lvl ${esc(p.level ?? 1)}</div>
      </div>
    </div>`;
}

function bindCards(container) {
  container.querySelectorAll('.card').forEach((el) => {
    el.onclick = () => openModal(el.dataset.id);
  });
  container.querySelectorAll('.apply-btn').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      applyRoll(b.dataset.stat);
    };
  });
  container.querySelectorAll('.inv-btn').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      openInventory(b.dataset.id);
    };
  });
}

const knownPlayerIds = new Set();
let playersInitDone = false;
// playerId -> { rollId, totals } для перелистывания цифры последнего броска
const knownRollTotals = new Map();

function renderPlayers() {
  const allPlayers = Object.values(state.players).sort((a, b) => a.joinedAt - b.joinedAt);
  // Удалённые игроки не занимают слоты — они скрыты из списка,
  // а при перезаходе сервер автоматически восстанавливает их
  const active = allPlayers.filter((p) => !p.removed);
  // ДМ показывается отдельной карточкой сверху по центру
  const dmPlayer = state.dmId ? state.players[state.dmId] : null;
  const dm = dmPlayer && !dmPlayer.removed ? dmPlayer : null;
  const players = dm ? active.filter((p) => p.id !== dm.id) : active;

  $('#playersCount').textContent = `(${active.filter((p) => p.online).length} онлайн)`;
  const dmList = dm ? [dm] : [];
  $('#dmSlot').innerHTML = dm ? playerCardHtml(dm, true) : '';
  $('#players').innerHTML = players.map((p) => playerCardHtml(p, false)).join('');
  animatePlayerCards($('#dmSlot'), dmList);
  animatePlayerCards($('#players'), players);
  bindCards($('#dmSlot'));
  bindCards($('#players'));
  playersInitDone = true;
  [...dmList, ...players].forEach((p) => knownPlayerIds.add(p.id));
}

// Плавное появление новых игроков и перелистывание цифры нового броска
function animatePlayerCards(container, list) {
  list.forEach((p, i) => {
    const card = Array.from(container.querySelectorAll('.card')).find((c) => c.dataset.id === p.id);
    if (!card) return;
    if (!playersInitDone || !knownPlayerIds.has(p.id)) {
      card.classList.add('card-enter');
      card.style.animationDelay = `${Math.min(i * 60, 300)}ms`;
    }
    const roll = p.lastRoll;
    const prev = knownRollTotals.get(p.id);
    const nums = Array.from(card.querySelectorAll('.last-roll b'));
    const totals = nums.map((el) => el.textContent);
    if (roll && prev && prev.rollId !== roll.id && nums.length) {
      nums.forEach((el, idx) => {
        const oldTotal = prev.totals[idx] != null ? prev.totals[idx] : totals[idx];
        const newTotal = totals[idx];
        el.classList.add('roll-num', 'anim');
        el.innerHTML = `<span class="rn-old">${esc(String(oldTotal))}</span><span class="rn-new">${esc(String(newTotal))}</span>`;
        setTimeout(() => {
          el.classList.remove('anim', 'roll-num');
          el.textContent = newTotal;
        }, 500);
      });
    }
    if (roll) knownRollTotals.set(p.id, { rollId: roll.id, totals });
  });
}

function lastRollText(entry) {
  return entryGroups(entry).map((g) => `${esc(g.expression)}→<b>${g.total}</b>`).join(', ');
}

function modText(g) {
  return g.mod ? ` ${g.mod > 0 ? '+' : '−'} ${Math.abs(g.mod)}` : '';
}

const knownLogEntryIds = new Set();
let logInitDone = false;

function renderLog() {
  const container = $('#diceLog');
  // FLIP: запоминаем позиции записей до перерисовки,
  // чтобы плавно сдвинуть весь список вниз при новом броске
  const prevTops = new Map();
  container.querySelectorAll('li[data-id]').forEach((li) => prevTops.set(li.dataset.id, li.offsetTop));
  const entries = state.diceLog.slice(-50).reverse();
  container.innerHTML = entries.map((e) => {
    const hiddenFromPlayer = e.hidden && !isDm();
    const groupsHtml = entryGroups(e).map((g) =>
      hiddenFromPlayer
        ? `<span class="log-group">${esc(g.expression)} = <b>не скажу</b></span>`
        : `<span class="log-group">${esc(g.expression)} [${(g.rolls || []).join(', ')}]${modText(g)} = <b>${g.total}</b></span>`
    ).join('');
    const applied = e.applied
      ? ` <span class="applied-ok">✓ ${esc(statName(e.applied.statKey))} ${e.applied.total}</span>`
      : '';
    const secretNote = e.hidden && isDm() ? ' <span class="empty">🤫 скрыто от игроков</span>' : '';
    return `<li data-id="${e.id}"><span class="log-name">${esc(e.playerName)}</span>${groupsHtml}${applied}${secretNote}</li>`;
  }).join('') || '<li class="empty">Пока никто не бросал</li>';
  // Существующие записи плавно сдвигаются на свои новые позиции
  container.querySelectorAll('li[data-id]').forEach((li) => {
    const oldTop = prevTops.get(li.dataset.id);
    if (oldTop == null) return; // новая запись — своя анимация log-enter
    const delta = oldTop - li.offsetTop;
    if (Math.abs(delta) < 1) return;
    li.style.transition = 'none';
    li.style.transform = `translateY(${delta}px)`;
    void li.offsetWidth;
    li.style.transition = 'transform 0.3s ease';
    li.style.transform = 'translateY(0)';
    setTimeout(() => {
      li.style.transition = '';
      li.style.transform = '';
    }, 320);
  });
  // Новые записи истории выезжают сверху вниз
  Array.from(container.querySelectorAll('li[data-id]')).forEach((li) => {
    if (logInitDone && !knownLogEntryIds.has(li.dataset.id)) li.classList.add('log-enter');
  });
  entries.forEach((e) => knownLogEntryIds.add(String(e.id)));
  logInitDone = true;
}

/* ---------- Одноразовое зелёное мигание: новый бросок и применение пересчёта ---------- */
let knownRollId = null;
let rollInitDone = false;
const seenApplied = new Set();

function appliedKey(p) {
  return p.lastRoll && p.lastRoll.applied ? `${p.id}:${p.lastRoll.id}` : null;
}

const SOUND_MAX_DURATION_MS = 5000;
const CRIT_SUCCESS_MAX_DURATION_MS = 10000;
const CRIT_FAIL_SOUNDS = [
  '/sounds/crit-fail.mp3',
  '/sounds/crit-fail-1.mp3',
  '/sounds/crit-fail-2.mp3',
];
const CRIT_SUCCESS_SOUNDS = [
  '/sounds/crit-success-yara.mp3',
  '/sounds/crit-success-matadora.mp3',
  '/sounds/crit-success-tiki.mp3',
  '/sounds/crit-success-1.mp3',
  '/sounds/crit-success-2.mp3',
  '/sounds/crit-success-3.mp3',
];
let currentSound = null;
let currentSoundTimer = null;

// Обычные эффекты: один звук одновременно, по умолчанию максимум 5 секунд.
// Полный звук играет отдельно и не останавливается общим таймером или следующими эффектами.
function playSound(src, { full = false, maxDurationMs = SOUND_MAX_DURATION_MS } = {}) {
  if (full) {
    try {
      const audio = new Audio(src);
      audio.onended = () => audio.pause();
      audio.onerror = () => audio.pause();
      const playing = audio.play();
      if (playing && playing.catch) playing.catch(() => audio.pause());
    } catch {
      // Ошибка воспроизведения не должна ломать обработку броска.
    }
    return;
  }
  let timer = null;
  try {
    if (currentSoundTimer) clearTimeout(currentSoundTimer);
    if (currentSound) currentSound.pause();
    const audio = new Audio(src);
    currentSound = audio;
    timer = setTimeout(() => {
      audio.pause();
      if (currentSound === audio) {
        currentSound = null;
        currentSoundTimer = null;
      }
    }, maxDurationMs);
    currentSoundTimer = timer;
    const finish = () => {
      clearTimeout(timer);
      audio.pause();
      if (currentSound === audio) {
        currentSound = null;
        currentSoundTimer = null;
      }
    };
    audio.onended = finish;
    audio.onerror = finish;
    audio.ontimeupdate = () => {
      if (audio.currentTime >= maxDurationMs / 1000) finish();
    };
    const playing = audio.play();
    if (playing && playing.catch) playing.catch(finish);
  } catch {
    if (timer) clearTimeout(timer);
    if (currentSound) currentSound.pause();
    currentSound = null;
    currentSoundTimer = null;
  }
}

// При выпадении 1 на любом кубике случайно выбирается полный звук критического провала
function playCritFail() {
  const src = CRIT_FAIL_SOUNDS[Math.floor(Math.random() * CRIT_FAIL_SOUNDS.length)];
  playSound(src, { full: true });
}

// Скрытый бросок («не скажу») — отдельный звук
function playNeskazhu() {
  playSound('/sounds/neskazhu.mp3');
}

// Критический успех: случайно выбираем эффект и даём ему до 10 секунд
function playCritSuccess() {
  const src = CRIT_SUCCESS_SOUNDS[Math.floor(Math.random() * CRIT_SUCCESS_SOUNDS.length)];
  playSound(src, { maxDurationMs: CRIT_SUCCESS_MAX_DURATION_MS });
}

function checkNewRoll() {
  const log = state.diceLog || [];
  const lastEntry = log[log.length - 1];
  const id = lastEntry ? lastEntry.id : null;
  const players = Object.values(state.players || {});
  if (!rollInitDone) {
    // При первой загрузке состояния не мигаем — только при новых событиях
    rollInitDone = true;
    knownRollId = id;
    players.forEach((p) => {
      const k = appliedKey(p);
      if (k) seenApplied.add(k);
    });
    return;
  }
  if (id !== knownRollId) {
    knownRollId = id;
    if (lastEntry) {
      blinkRoll(lastEntry);
      if (lastEntry.hidden) {
        // Скрытый бросок — «не скажу» и соответствующий звук
        playNeskazhu();
      } else {
        const groups = entryGroups(lastEntry);
        const hasCritFail = groups.some((g) => (g.rolls || []).includes(1));
        const hasCritSuccess = groups.some((g) => (g.rolls || []).includes(g.sides));
        // Сохраняем приоритет критического провала, если в броске есть и 1, и максимум
        if (hasCritFail) playCritFail();
        else if (hasCritSuccess) playCritSuccess();
      }
    }
  }
  // Пересчёт: игрок применил свой последний бросок к стату — одно мигание
  players.forEach((p) => {
    const k = appliedKey(p);
    if (k && !seenApplied.has(k)) {
      seenApplied.add(k);
      blinkRoll(p.lastRoll, true);
    }
  });
}

function blinkRoll(entry, single) {
  const liClass = single ? 'blink-once' : 'blink';
  const cardClass = single ? 'card-blink-once' : 'card-blink';
  const li = Array.from(document.querySelectorAll('#diceLog li'))
    .find((el) => el.dataset.id === String(entry.id));
  if (li) {
    li.classList.add(liClass);
    setTimeout(() => li.classList.remove(liClass), 2000);
  }
  const card = Array.from(document.querySelectorAll('.card'))
    .find((c) => c.dataset.id === entry.playerId);
  if (card) {
    card.classList.add(cardClass);
    setTimeout(() => card.classList.remove(cardClass), 2000);
  }
}

/* ---------- Общий бюджет ---------- */

function budgetRowHtml(s, editable) {
  if (!editable) {
    return `<div class="savings-row readonly">
      <span class="sav-name">${esc(s.name)}</span>
      <b class="sav-amount">${esc(s.amount)}</b>
    </div>`;
  }
  return `<div class="savings-row">
    <input class="sav-name" value="${esc(s.name)}" placeholder="Валюта (медяк, серебро, золото…)" maxlength="40" />
    <input class="sav-amount" type="number" value="${esc(s.amount)}" step="1" />
    <button class="sav-del" title="Удалить">×</button>
  </div>`;
}

function bindBudgetRows() {
  document.querySelectorAll('#budgetList .sav-del').forEach((btn) => {
    btn.onclick = () => {
      btn.closest('.savings-row').remove();
      budgetEditing = true;
    };
  });
}

function renderBudget() {
  if (!state || budgetEditing) return;
  const dm = isDm();
  $('#budgetList').innerHTML = (state.budget || []).map((s) => budgetRowHtml(s, dm)).join('')
    || '<div class="empty">Бюджета нет</div>';
  $('#budgetActions').hidden = !dm;
  bindBudgetRows();
}

// Пока ДМ печатает в панели бюджета, не перерендериваем её при обновлениях state
$('#budgetList').addEventListener('input', () => { budgetEditing = true; });

$('#addBudget').addEventListener('click', () => {
  const empty = $('#budgetList').querySelector('.empty');
  if (empty) empty.remove();
  $('#budgetList').insertAdjacentHTML('beforeend', budgetRowHtml({ name: '', amount: 0 }, true));
  bindBudgetRows();
  budgetEditing = true;
});

$('#saveBudget').addEventListener('click', () => {
  const budget = [];
  document.querySelectorAll('#budgetList .savings-row').forEach((row) => {
    const name = row.querySelector('.sav-name').value.trim();
    const amount = Number(row.querySelector('.sav-amount').value);
    if (name) budget.push({ name, amount: Number.isFinite(amount) ? amount : 0 });
  });
  socket.emit('budget:update', { budget }, (res) => {
    if (res.ok) {
      budgetEditing = false;
      $('#budgetError').textContent = '';
      renderBudget();
    } else {
      $('#budgetError').textContent = res.error || 'Ошибка сохранения';
    }
  });
});

/* ---------- Квесты ----------
   Панель над историей бросков: общие квесты для всей команды
   и личные квесты для каждого игрока. Редактирует ТОЛЬКО ДМ,
   видят все (личные — каждый видит свои, ДМ — любые). */

function questData(q) {
  if (!q || typeof q !== 'object') return { text: String(q ?? ''), description: '' };
  return {
    text: String(q.text ?? q.title ?? ''),
    description: String(q.description ?? q.desc ?? ''),
  };
}

function questText(q) {
  return questData(q).text;
}

function questRowHtml(q, editable, withDescription = false) {
  const quest = questData(q);
  if (!editable) {
    if (!withDescription) return `<div class="quest-row readonly"><span>${esc(quest.text)}</span></div>`;
    const description = quest.description
      ? `<div class="quest-description-view">${esc(quest.description)}</div>`
      : '';
    return `<div class="quest-row readonly personal-quest-row">
      <div class="quest-view"><span class="quest-title">${esc(quest.text)}</span>${description}</div>
    </div>`;
  }
  if (!withDescription) {
    return `<div class="quest-row">
      <input class="quest-text" value="${esc(quest.text)}" maxlength="200" placeholder="Квест" />
      <button class="quest-del" title="Удалить">×</button>
    </div>`;
  }
  return `<div class="quest-row personal-quest-row">
    <div class="quest-edit">
      <input class="quest-text" value="${esc(quest.text)}" maxlength="200" placeholder="Личный квест" />
      <textarea class="quest-description" rows="2" maxlength="1000" placeholder="Описание: что нужно сделать и зачем">${esc(quest.description)}</textarea>
    </div>
    <button class="quest-del" title="Удалить">×</button>
  </div>`;
}

function bindQuestRows() {
  document.querySelectorAll('.quest-del').forEach((btn) => {
    btn.onclick = () => {
      btn.closest('.quest-row').remove();
      questsEditing = true;
    };
  });
}

let questsPrevCommon = null;
let questsPrevPersonal = null;

// Новые квесты появляются с анимацией сверху вниз
function animateNewQuestRows(container, prevTexts) {
  if (!prevTexts) return; // первая отрисовка — без анимации
  container.querySelectorAll('.quest-row').forEach((row) => {
    const title = row.querySelector('.quest-text, .quest-title');
    const text = title
      ? (title.tagName === 'INPUT' || title.tagName === 'TEXTAREA' ? title.value : title.textContent)
      : row.textContent;
    if (!prevTexts.includes(text)) row.classList.add('quest-enter');
  });
}

function renderQuests() {
  if (!state || questsEditing) return;
  const dm = isDm();
  const quests = state.quests || { common: [], personal: {} };

  // Общие квесты для команды
  $('#questsCommon').innerHTML = (quests.common || []).map((t) => questRowHtml(t, dm)).join('')
    || '<div class="empty">Общих квестов нет</div>';
  animateNewQuestRows($('#questsCommon'), questsPrevCommon);
  questsPrevCommon = (quests.common || []).map(questText);
  $('#questsCommonActions').hidden = !dm;

  // Личные квесты: ДМ выбирает игрока, остальные видят только свои
  if (dm) {
    const players = Object.values(state.players).filter((p) => !p.removed).sort((a, b) => a.joinedAt - b.joinedAt);
    if (!questsPlayerId || !state.players[questsPlayerId]) {
      questsPlayerId = state.players[myId] ? myId : (players[0] ? players[0].id : null);
    }
    $('#questsPlayer').hidden = false;
    $('#questsPlayer').innerHTML = players.map((p) =>
      `<option value="${esc(p.id)}" ${p.id === questsPlayerId ? 'selected' : ''}>${esc(p.name)}</option>`
    ).join('');
    const list = (quests.personal && quests.personal[questsPlayerId]) || [];
    $('#questsPersonal').innerHTML = list.map((q) => questRowHtml(q, true, true)).join('')
      || '<div class="empty">Личных квестов нет</div>';
    animateNewQuestRows($('#questsPersonal'), questsPrevPersonal);
    questsPrevPersonal = list.map(questText);
    $('#questsPersonalActions').hidden = false;
  } else {
    $('#questsPlayer').hidden = true;
    const myQuests = (quests.personal && quests.personal[myId]) || [];
    $('#questsPersonal').innerHTML = myQuests.map((q) => questRowHtml(q, false, true)).join('')
      || '<div class="empty">Личных квестов нет</div>';
    animateNewQuestRows($('#questsPersonal'), questsPrevPersonal);
    questsPrevPersonal = myQuests.map(questText);
    $('#questsPersonalActions').hidden = true;
  }
  $('#saveQuestsRow').hidden = !dm;
  bindQuestRows();
}

// Пока ДМ печатает в квестах, не перерендериваем панель при обновлениях state
$('#questsCommon').addEventListener('input', () => { questsEditing = true; });
$('#questsPersonal').addEventListener('input', () => { questsEditing = true; });
$('#questsPlayer').addEventListener('change', (e) => {
  questsPlayerId = e.target.value;
  questsEditing = false;
  renderQuests();
});

function addQuestRow(containerSel, withDescription = false) {
  const container = $(containerSel);
  const empty = container.querySelector('.empty');
  if (empty) empty.remove();
  container.insertAdjacentHTML('beforeend', questRowHtml('', true, withDescription));
  const rows = container.querySelectorAll('.quest-row');
  const lastRow = rows[rows.length - 1];
  if (lastRow) lastRow.classList.add('quest-enter');
  bindQuestRows();
  questsEditing = true;
}

$('#addQuestCommon').addEventListener('click', () => addQuestRow('#questsCommon'));
$('#addQuestPersonal').addEventListener('click', () => addQuestRow('#questsPersonal', true));

function collectQuests(containerSel, withDescription = false) {
  const arr = [];
  document.querySelectorAll(containerSel + ' .quest-row').forEach((row) => {
    const input = row.querySelector('.quest-text');
    if (!input) return;
    const text = input.value.trim();
    if (!text) return;
    if (!withDescription) {
      arr.push(text);
      return;
    }
    const description = row.querySelector('.quest-description');
    arr.push({ text, description: description ? description.value.trim() : '' });
  });
  return arr;
}

$('#saveQuests').addEventListener('click', () => {
  socket.emit('quests:update', {
    common: collectQuests('#questsCommon'),
    personalPlayerId: questsPlayerId,
    personal: collectQuests('#questsPersonal', true),
  }, (res) => {
    if (res.ok) {
      questsEditing = false;
      $('#questsError').textContent = '';
      renderQuests();
    } else {
      $('#questsError').textContent = res.error || 'Ошибка сохранения';
    }
  });
});

/* ---------- Магазин ---------- */
// Управлять магазином может только ДМ (хост без статуса ДМ — как обычный игрок);
// остальные видят товары только при открытом магазине
let shopEditing = false;
let shopExpandedId = null;

function shopCanManage() {
  return isDm();
}

function shopItemEditHtml(it) {
  return `<div class="shop-row" data-id="${esc(it.id)}">
    <div class="shop-row-top">
      <input class="shop-name" value="${esc(it.name)}" maxlength="60" placeholder="Товар" />
      <input class="shop-price" type="number" value="${it.price}" step="1" title="Стоимость" />
      <button class="shop-del" title="Удалить">×</button>
    </div>
    <input class="shop-desc" value="${esc(it.desc)}" maxlength="500" placeholder="Описание товара" />
  </div>`;
}

function shopItemViewHtml(it) {
  const expanded = shopExpandedId === it.id;
  return `<div class="shop-row view ${expanded ? 'expanded' : ''}" data-id="${esc(it.id)}">
    <div class="shop-view-head">
      <span class="shop-view-name">${esc(it.name)}</span>
      <b class="shop-view-price">${it.price}</b>
    </div>
    ${expanded && it.desc ? `<div class="shop-view-desc">${esc(it.desc)}</div>` : ''}
  </div>`;
}

function bindShopRows() {
  document.querySelectorAll('#shopList .shop-del').forEach((btn) => {
    btn.onclick = () => {
      btn.closest('.shop-row').remove();
      shopEditing = true;
    };
  });
}

function bindShopView() {
  document.querySelectorAll('#shopList .shop-row.view').forEach((row) => {
    row.onclick = () => {
      shopExpandedId = shopExpandedId === row.dataset.id ? null : row.dataset.id;
      renderShop();
    };
  });
}

let shopWasOpen = null; // null — первая отрисовка, без анимации
let shopClosing = false;

function renderShop() {
  if (!state) return;
  const panel = $('#shopPanel');
  const canManage = shopCanManage();
  const shop = state.shop || { open: false, items: [] };
  const items = shop.items || [];
  const isOpen = Boolean(shop.open);
  const justOpened = isOpen && shopWasOpen === false;
  const justClosed = !isOpen && shopWasOpen === true;
  shopWasOpen = isOpen;

  // Пока магазин закрыт, игроки его вообще не видят
  if (!canManage && !isOpen) {
    if (shopClosing) return; // затухание уже запущено
    if (justClosed) {
      // Плавное затухание при закрытии магазина
      shopClosing = true;
      panel.classList.add('shop-leave');
      setTimeout(() => {
        if (!shopClosing) return; // магазин снова открыт — не скрываем
        panel.hidden = true;
        panel.classList.remove('shop-leave');
        shopClosing = false;
      }, 320);
    } else {
      panel.hidden = true;
    }
    return;
  }
  if (shopClosing) {
    // Магазин снова открылся во время затухания — отменяем скрытие
    shopClosing = false;
    panel.classList.remove('shop-leave');
  }
  panel.hidden = false;

  if (canManage) {
    if (!shopEditing) {
      $('#shopList').innerHTML = items.map((it) => shopItemEditHtml(it)).join('')
        || '<div class="empty">Товаров нет — добавьте первый</div>';
      bindShopRows();
    }
    $('#shopActions').hidden = false;
    $('#toggleShop').hidden = false;
    $('#toggleShop').textContent = shop.open ? 'Закрыть магазин' : 'Открыть магазин';
    $('#toggleShop').classList.toggle('btn-open', !shop.open);
    $('#toggleShop').classList.toggle('btn-close', shop.open);
  } else {
    $('#shopList').innerHTML = items.length
      ? items.map((it) => shopItemViewHtml(it)).join('')
      : '<div class="empty">Товаров пока нет</div>';
    bindShopView();
    $('#shopActions').hidden = true;
    $('#toggleShop').hidden = true;
  }

  if (justOpened) playShopOpenEffects(panel);
}

// Эффекты открытия магазина проигрываются по очереди:
// появление панели → золотое мигание контура и волна блеска одновременно
let shopEffectsToken = 0;

function playShopOpenEffects(panel) {
  const token = ++shopEffectsToken;
  panel.classList.remove('shop-enter', 'shop-gold-blink');
  panel.style.animationDuration = '';
  void panel.offsetWidth; // перезапуск анимаций
  // 1) Плавное появление панели
  panel.classList.add('shop-enter');
  setTimeout(() => {
    if (token !== shopEffectsToken) return;
    // 2) Золотое мигание контура и волна блеска — одновременно, одной длительностью
    panel.classList.remove('shop-enter');
    panel.classList.add('shop-gold-blink');
    const waveMs = playShopWave(panel);
    panel.style.animationDuration = `${waveMs}ms`;
    setTimeout(() => {
      if (token !== shopEffectsToken) return;
      panel.classList.remove('shop-gold-blink');
      panel.style.animationDuration = '';
    }, waveMs);
  }, 380);
}

// Волна блеска: от первого товара к последнему. Шаг между товарами меньше
// длительности блеска, поэтому следующий товар начинает загораться,
// пока предыдущий ещё затухает — получается плавный перелив.
// Возвращает общую длительность волны в мс.
function playShopWave(panel) {
  const list = panel.querySelector('#shopList');
  const rows = Array.from(list.querySelectorAll('.shop-row'));
  if (!rows.length) return 500;
  const step = 150;
  const duration = 500;
  rows.forEach((row, i) => {
    row.classList.remove('wave');
    void row.offsetWidth; // перезапуск анимации
    row.style.animationDelay = `${i * step}ms`;
    row.classList.add('wave');
  });
  return (rows.length - 1) * step + duration;
}

// Не перерендериваем строки редактирования, пока ДМ печатает
$('#shopList').addEventListener('input', () => { if (shopCanManage()) shopEditing = true; });

$('#addShopItem').addEventListener('click', () => {
  const container = $('#shopList');
  const empty = container.querySelector('.empty');
  if (empty) empty.remove();
  container.insertAdjacentHTML('beforeend', shopItemEditHtml({ id: uid(), name: '', desc: '', price: 0 }));
  bindShopRows();
  shopEditing = true;
});

function collectShopItems() {
  const arr = [];
  document.querySelectorAll('#shopList .shop-row').forEach((row) => {
    const name = row.querySelector('.shop-name');
    if (!name) return;
    arr.push({
      id: row.dataset.id,
      name: name.value.trim(),
      desc: row.querySelector('.shop-desc').value.trim(),
      price: Number(row.querySelector('.shop-price').value) || 0,
    });
  });
  return arr;
}

$('#saveShop').addEventListener('click', () => {
  socket.emit('shop:update', { items: collectShopItems() }, (res) => {
    if (res.ok) {
      shopEditing = false;
      $('#shopError').textContent = '';
      renderShop();
    } else {
      $('#shopError').textContent = res.error || 'Ошибка сохранения';
    }
  });
});

$('#toggleShop').addEventListener('click', () => {
  const shop = state.shop || { open: false };
  socket.emit('shop:update', { open: !shop.open }, (res) => {
    if (!res.ok) $('#shopError').textContent = res.error || 'Ошибка';
  });
});

/* ---------- Инвентарь ---------- */
let inventoryPlayerId = null;
let inventoryEditing = false;

function invRowEditHtml(t) {
  return `<div class="inv-row">
    <input class="inv-text" value="${esc(t)}" maxlength="200" placeholder="Предмет" />
    <button class="inv-del" title="Удалить">×</button>
  </div>`;
}

function invRowViewHtml(t) {
  return `<div class="inv-row readonly"><span>${esc(t)}</span></div>`;
}

function bindInventoryRows() {
  document.querySelectorAll('#inventoryList .inv-del').forEach((btn) => {
    btn.onclick = () => {
      btn.closest('.inv-row').remove();
      inventoryEditing = true;
    };
  });
}

function renderInventory() {
  const p = state.players[inventoryPlayerId];
  // Игрок видит только свой инвентарь, ДМ — всех; редактирует только ДМ
  if (!p || (!isDm() && inventoryPlayerId !== myId)) {
    closeInventory();
    return;
  }
  const canEdit = isDm();
  $('#inventoryTitle').textContent = `🎒 Инвентарь — ${p.name}`;
  const items = p.inventory || [];
  if (!inventoryEditing) {
    $('#inventoryList').innerHTML = items.length
      ? items.map((t) => (canEdit ? invRowEditHtml(t) : invRowViewHtml(t))).join('')
      : '<div class="empty">Инвентарь пуст</div>';
    bindInventoryRows();
  }
  $('#inventoryActions').hidden = !canEdit;
}

function openInventory(playerId) {
  if (!isDm() && playerId !== myId) return;
  inventoryPlayerId = playerId;
  inventoryEditing = false;
  renderInventory();
  openModalAnimated($('#inventoryModal'));
}

function closeInventory() {
  closeModalAnimated($('#inventoryModal'));
  inventoryPlayerId = null;
  inventoryEditing = false;
}

$('#inventoryClose').addEventListener('click', closeInventory);
$('#inventoryList').addEventListener('input', () => { inventoryEditing = true; });

$('#addInventoryItem').addEventListener('click', () => {
  const container = $('#inventoryList');
  const empty = container.querySelector('.empty');
  if (empty) empty.remove();
  container.insertAdjacentHTML('beforeend', invRowEditHtml(''));
  bindInventoryRows();
  inventoryEditing = true;
});

function collectInventory() {
  const arr = [];
  document.querySelectorAll('#inventoryList .inv-row').forEach((row) => {
    const input = row.querySelector('.inv-text');
    if (input) {
      const t = input.value.trim();
      if (t) arr.push(t);
    }
  });
  return arr;
}

$('#saveInventory').addEventListener('click', () => {
  socket.emit('inventory:update', { playerId: inventoryPlayerId, items: collectInventory() }, (res) => {
    if (res.ok) {
      inventoryEditing = false;
      $('#inventoryError').textContent = '';
    } else {
      $('#inventoryError').textContent = res.error || 'Ошибка сохранения';
    }
  });
});

/* ---------- Модальное окно игрока ---------- */

// Отображение ЭФФЕКТИВНОГО модификатора, чтобы знак на экране совпадал со счётом сервера
function formatMod(s, mod) {
  const eff = effectiveMod(s, mod);
  if (eff === null) return '';
  return eff < 0 ? `−${Math.abs(eff)} к броскам` : `+${eff} к броскам`;
}

function levelStatRowHtml(p, editable) {
  const value = p.level ?? 1;
  if (!editable) {
    return `<div class="std-stat-row level-stat-row">
      <span class="std-name">Lvl</span>
      <span class="std-value">${esc(value)}</span>
    </div>`;
  }
  return `<div class="std-stat-row editable level-stat-row">
    <span class="std-name">Lvl</span>
    <input class="std-value-input level-value-input" data-field="level" type="number" min="1" step="1" value="${esc(value)}" title="Уровень персонажа" />
  </div>`;
}

function stdStatRowHtml(p, s, editable) {
  const st = (p.stats && p.stats[s.key]) || { value: '', mod: '' };
  if (!editable) {
    const value = st.value !== '' && st.value != null ? esc(st.value) : '—';
    const mod = formatMod(s, st.mod);
    return `<div class="std-stat-row">
      <span class="std-name">${s.name}</span>
      <span class="std-value">${value}</span>
      <span class="std-mod">${mod ? esc(mod) : '—'} ${applyControlsHtml(p, s)}</span>
    </div>`;
  }
  return `<div class="std-stat-row editable">
    <span class="std-name">${s.name}</span>
    <input class="std-value-input" data-key="${s.key}" data-field="value" type="number" value="${esc(st.value)}" title="Значение стата" />
    <input class="std-mod-input" data-key="${s.key}" data-field="mod" type="number" value="${esc(st.mod)}" title="Модификатор к броскам" />
    <span class="std-mod-hint">к броскам</span>
  </div>`;
}

function customStatRowHtml(k, v, editable) {
  if (!editable) {
    return `<div class="stat-row"><span class="stat-k">${esc(k)}</span><span class="stat-v">${esc(v)}</span></div>`;
  }
  return `<div class="stat-row">
    <input class="stat-k" value="${esc(k)}" placeholder="Стат" maxlength="40" />
    <input class="stat-v" value="${esc(v)}" placeholder="Значение" maxlength="200" />
    <button class="stat-del" title="Удалить">×</button>
  </div>`;
}

function openModal(playerId, keepEditing) {
  const p = state.players[playerId];
  if (!p) return;
  modalPlayerId = playerId;
  if (!keepEditing) modalEditing = false;

  const isSelf = p.id === myId;
  const dm = isDm();
  const host = isHost();
  const canEditLore = isSelf || dm;

  const debuffBadges = (p.debuffs || []).map((d) =>
    `<span class="debuff">${esc(d)}${dm ? ` <button class="debuff-x" data-debuff="${esc(d)}" title="Снять">×</button>` : ''}</span>`
  ).join('');

  const customRows = Object.entries(p.customStats || {}).map(([k, v]) => customStatRowHtml(k, v, dm)).join('');

  $('#modalCard').innerHTML = `
    <button class="modal-close" id="modalClose">×</button>
    <div class="modal-head">
      ${avatarHtml(p, true)}
      <div>
        <h2>${esc(p.name)} ${p.characterName ? `<span class="char">(${esc(p.characterName)})</span>` : ''}</h2>
        <div class="badges">
          ${p.id === state.dmId ? '<span class="badge dm">👑 ДМ</span>' : ''}
          ${p.id === state.hostId ? '<span class="badge host">⭐ Хост</span>' : ''}
          ${p.online ? '' : '<span class="badge off">offline</span>'}
          ${p.removed ? '<span class="badge off">удалён</span>' : ''}
        </div>
      </div>
    </div>

    <div class="debuffs modal-debuffs">${debuffBadges || '<span class="empty">Дебаффов нет</span>'}</div>

    ${isSelf && !p.removed ? `
    <section class="modal-section">
      <h3>Мой профиль</h3>
      <div class="profile-edit">
        <label>Аватар <input type="file" id="avatarInput" accept="image/*,.gif" /></label>
        <label>Имя <input id="editName" maxlength="40" value="${esc(p.name)}" /></label>
        <label>Персонаж <input id="editCharacter" maxlength="40" value="${esc(p.characterName)}" /></label>
        <button id="saveProfile">Сохранить профиль</button>
        <button id="profileLogout" class="danger">Выйти из аккаунта</button>
      </div>
    </section>` : ''}

    <section class="modal-section">
      <h3>Статы</h3>
      <div class="std-stats">
        ${levelStatRowHtml(p, dm && !p.removed)}
        ${STANDARD_STATS.map((s) => stdStatRowHtml(p, s, dm && !p.removed)).join('')}
      </div>
      <h3>Дополнительные статы</h3>
      <div id="statsRows">${customRows || '<div class="empty">Доп. статов нет</div>'}</div>
      ${dm && !p.removed ? `
        <div class="stats-actions">
          <button id="addStat">+ Добавить стат</button>
          <button id="saveStats">Сохранить статы</button>
        </div>` : ''}
    </section>

    <section class="modal-section">
      <h3>Лор / описание</h3>
      ${canEditLore && !p.removed
        ? `<textarea id="editLore" rows="4">${esc(p.lore)}</textarea>
           <button id="saveLore">Сохранить лор</button>`
        : `<p class="lore-text">${esc(p.lore) || '<span class="empty">Лора нет</span>'}</p>`}
    </section>

    ${host && !p.removed && !p.accountId ? `
    <section class="modal-section">
      <h3>Привязка аккаунта</h3>
      <div class="debuff-add">
        <input id="linkAccountLogin" maxlength="40" placeholder="Логин аккаунта игрока" />
        <button id="linkAccount">Привязать</button>
      </div>
    </section>` : ''}

    ${dm && !p.removed ? `
    <section class="modal-section dm-panel">
      <h3>Панель ДМ</h3>
      <div class="debuff-add">
        <input id="debuffInput" maxlength="50" placeholder="Дебафф, например Отравлен" />
        <button id="addDebuff">Добавить дебафф</button>
      </div>
    </section>` : ''}

    ${isHost() && !p.removed ? `
    <section class="modal-section">
      <h3>Панель хоста</h3>
      <div class="host-actions">
        <button id="assignDm">${p.id === state.dmId ? 'Снять с ДМ' : 'Назначить ДМ'}</button>
        ${p.id !== state.hostId ? '<button id="removePlayer" class="danger">Удалить игрока</button>' : ''}
      </div>
    </section>` : ''}
  `;

  openModalAnimated($('#modal'));
  bindModal(p, canEditLore);
  $('#modalCard').querySelectorAll('.apply-btn').forEach((b) => {
    b.onclick = () => applyRoll(b.dataset.stat);
  });
}

function bindModal(p, canEditLore) {
  $('#modalClose').onclick = closeModal;

  if (p.id === myId && !p.removed) {
    let avatarData = p.avatar;
    $('#avatarInput').onchange = (e) => {
      const file = e.target.files[0];
      if (file) readAvatar(file, (data) => { avatarData = data; });
    };
    $('#saveProfile').onclick = () => {
      const profile = {
        name: $('#editName').value.trim(),
        characterName: $('#editCharacter').value.trim(),
        avatar: avatarData,
      };
      socket.emit('profile:update', profile, (res) => {
        if (res.ok) {
          myProfile = profile;
          localStorage.setItem('dndProfile', JSON.stringify(myProfile));
          modalEditing = false;
          render();
        }
      });
    };
    $('#profileLogout').onclick = logoutFromAccount;
  }

  // Статы (стандартные и дополнительные) доступны для редактирования только ДМ
  if (isDm() && !p.removed) {
    $('#addStat').onclick = () => {
      $('#statsRows').insertAdjacentHTML('beforeend', customStatRowHtml('', '', true));
      bindStatRows();
    };
    bindStatRows();
    $('#saveStats').onclick = () => {
      const standardStats = {};
      document.querySelectorAll('.std-stat-row input[data-key]').forEach((inp) => {
        const key = inp.dataset.key;
        standardStats[key] = standardStats[key] || { value: '', mod: '' };
        standardStats[key][inp.dataset.field] = inp.value.trim();
      });
      const customStats = {};
      document.querySelectorAll('#statsRows .stat-row').forEach((row) => {
        const k = row.querySelector('.stat-k').value.trim();
        const v = row.querySelector('.stat-v').value.trim();
        if (k) customStats[k] = v;
      });
      const levelInput = $('#modalCard .level-value-input');
      socket.emit('character:update', { playerId: p.id, standardStats, customStats, level: levelInput ? levelInput.value.trim() : p.level }, (res) => {
        if (res.ok) {
          modalEditing = false;
          render();
        } else {
          alert(res.error || 'Ошибка сохранения');
        }
      });
    };
  }

  if (canEditLore && !p.removed) {
    $('#saveLore').onclick = () => {
      socket.emit('character:update', { playerId: p.id, lore: $('#editLore').value }, (res) => {
        if (res.ok) {
          modalEditing = false;
          render();
        } else {
          alert(res.error || 'Ошибка сохранения');
        }
      });
    };
  }

  if (isDm() && !p.removed) {
    $('#addDebuff').onclick = () => {
      const val = $('#debuffInput').value.trim();
      if (!val) return;
      socket.emit('debuff:add', { playerId: p.id, debuff: val }, () => {
        modalEditing = false;
        render();
      });
    };
    document.querySelectorAll('.debuff-x').forEach((btn) => {
      btn.onclick = () => {
        socket.emit('debuff:remove', { playerId: p.id, debuff: btn.dataset.debuff }, () => {
          modalEditing = false;
          render();
        });
      };
    });
  }

  if (isHost() && !p.removed && !p.accountId) {
    $('#linkAccount').onclick = () => {
      const login = $('#linkAccountLogin').value.trim();
      if (!login) return;
      socket.emit('host:linkPlayer', { playerId: p.id, login }, (res) => {
        if (!res.ok) return alert(res.error || 'Не удалось привязать аккаунт');
        modalEditing = false;
        render();
      });
    };
  }

  if (isHost() && !p.removed) {
    $('#assignDm').onclick = () => {
      socket.emit('dm:assign', { playerId: state.dmId === p.id ? null : p.id }, () => {
        modalEditing = false;
        render();
      });
    };
    const removeBtn = $('#removePlayer');
    if (removeBtn) {
      removeBtn.onclick = () => {
        if (!confirm(`Удалить игрока «${p.name}»? Он исчезнет из списка и отключится, но данные персонажа сохранятся. При перезаходе он восстановится автоматически.`)) return;
        socket.emit('player:remove', { playerId: p.id }, (res) => {
          if (!res.ok) alert(res.error || 'Ошибка');
          closeModal();
        });
      };
    }
  }
}

function bindStatRows() {
  document.querySelectorAll('#statsRows .stat-del').forEach((btn) => {
    btn.onclick = () => btn.closest('.stat-row').remove();
  });
}

// Плавное открытие/закрытие модальных окон (профиль, лог, заметки, инвентарь, поселение)
const modalCloseTimers = new Map();

function openModalAnimated(modal) {
  const timer = modalCloseTimers.get(modal);
  if (timer) {
    clearTimeout(timer);
    modalCloseTimers.delete(modal);
  }
  modal.classList.remove('modal-fade-out');
  const card = modal.querySelector('.modal-card, .map-full');
  if (card) card.classList.remove('modal-closing', 'map-closing');
  modal.hidden = false;
}

function closeModalAnimated(modal, onClosed) {
  if (!modal || modal.hidden) {
    if (onClosed) onClosed();
    return;
  }
  if (modalCloseTimers.has(modal)) return; // уже закрывается
  const card = modal.querySelector('.modal-card, .map-full');
  if (card) card.classList.add(card.classList.contains('map-full') ? 'map-closing' : 'modal-closing');
  modal.classList.add('modal-fade-out');
  const timer = setTimeout(() => {
    modalCloseTimers.delete(modal);
    modal.hidden = true;
    modal.classList.remove('modal-fade-out');
    if (card) card.classList.remove('modal-closing', 'map-closing');
    if (onClosed) onClosed();
  }, 250);
  modalCloseTimers.set(modal, timer);
}

function closeModal() {
  modalPlayerId = null;
  modalEditing = false;
  closeModalAnimated($('#modal'));
}

$('#modal').addEventListener('click', (e) => {
  if (e.target.id === 'modal') closeModal();
});
// Пока пользователь печатает в модалке, не перерендериваем её при обновлениях state
$('#modalCard').addEventListener('input', () => { modalEditing = true; });

/* ---------- Лог событий (хост редактирует, все видят) ---------- */

$('#openEventLog').addEventListener('click', () => {
  const host = isHost();
  $('#eventLogText').value = state ? (state.eventLog || '') : '';
  $('#eventLogText').disabled = !host;
  $('#saveEventLog').hidden = !host;
  $('#eventLogHint').textContent = host ? '' : 'Только для чтения. Лог событий редактирует хост.';
  eventLogEditing = false;
  openModalAnimated($('#eventLogModal'));
});
$('#eventLogClose').addEventListener('click', () => { closeModalAnimated($('#eventLogModal')); });
$('#eventLogModal').addEventListener('click', (e) => {
  if (e.target.id === 'eventLogModal') closeModalAnimated($('#eventLogModal'));
});
$('#eventLogText').addEventListener('input', () => { eventLogEditing = true; });
$('#saveEventLog').addEventListener('click', () => {
  socket.emit('eventlog:update', { text: $('#eventLogText').value }, (res) => {
    if (res.ok) {
      eventLogEditing = false;
      closeModalAnimated($('#eventLogModal'));
    } else {
      alert(res.error || 'Ошибка сохранения');
    }
  });
});

/* ---------- Личные заметки (каждый редактирует свои) ---------- */

$('#openNotes').addEventListener('click', () => {
  const p = me();
  if (!p) {
    alert('Сначала войдите в сессию');
    return;
  }
  $('#notesText').value = p.notes || '';
  notesEditing = false;
  openModalAnimated($('#notesModal'));
});
$('#notesClose').addEventListener('click', () => { closeModalAnimated($('#notesModal')); });
$('#notesModal').addEventListener('click', (e) => {
  if (e.target.id === 'notesModal') closeModalAnimated($('#notesModal'));
});
$('#notesText').addEventListener('input', () => { notesEditing = true; });
$('#saveNotes').addEventListener('click', () => {
  socket.emit('notes:update', { notes: $('#notesText').value }, (res) => {
    if (res.ok) {
      notesEditing = false;
      closeModalAnimated($('#notesModal'));
    } else {
      alert(res.error || 'Ошибка сохранения');
    }
  });
});

/* ---------- Стрим карты: ДМ делится вкладкой, игроки смотрят ---------- */

let streamActive = false;
let streamBroadcasterId = null;
let currentStreamId = null;
let dismissedStreamId = null;
let localStream = null;
let watchingStream = false;
let viewerPeer = null;
let viewerSocketId = null;
const streamPeers = new Map();
const pendingIce = new Map();
const RTC_CONFIG = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };

function updateStreamPreview() {
  const preview = $('#streamPreview');
  preview.hidden = !streamActive;
  const video = $('#previewStreamVideo');
  if (!streamActive) {
    video.srcObject = null;
  } else if (isDm() && localStream) {
    video.srcObject = localStream;
  }
}

function updateStreamUI() {
  const dm = isDm();
  const amBroadcaster = streamActive && streamBroadcasterId === myId;
  $('#dmStreamControls').hidden = !dm;
  $('#viewerStreamControls').hidden = dm;
  $('#openStreamFullscreen').hidden = !streamActive || (dm && !amBroadcaster);
  if (dm) {
    $('#startStream').hidden = amBroadcaster || streamActive;
    $('#stopStream').hidden = !amBroadcaster;
    $('#localStreamVideo').hidden = !amBroadcaster || !localStream;
    $('#remoteStreamVideo').hidden = true;
    $('#streamStatus').textContent = amBroadcaster
      ? 'Стрим активен'
      : (streamActive ? 'Стрим уже активен' : 'Стрим не активен');
  } else {
    $('#watchStream').hidden = !streamActive || watchingStream;
    $('#remoteStreamVideo').hidden = !watchingStream;
    $('#localStreamVideo').hidden = true;
    $('#streamStatus').textContent = watchingStream
      ? 'Подключаемся к стриму…'
      : (streamActive ? 'Стрим карты доступен' : 'Стрим не активен');
  }
  updateStreamPreview();
}

function closeViewerPeer() {
  if (viewerPeer) viewerPeer.close();
  if (viewerSocketId) pendingIce.delete(viewerSocketId);
  viewerPeer = null;
  viewerSocketId = null;
  watchingStream = false;
  $('#remoteStreamVideo').srcObject = null;
  $('#remoteStreamVideo').hidden = true;
  $('#previewStreamVideo').srcObject = null;
}

function stopLocalStream() {
  if (localStream) {
    localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
  }
  for (const pc of streamPeers.values()) pc.close();
  streamPeers.clear();
  pendingIce.clear();
  streamActive = false;
  streamBroadcasterId = null;
  currentStreamId = null;
  $('#localStreamVideo').srcObject = null;
  updateStreamUI();
}

async function flushPendingIce(from, pc) {
  const list = pendingIce.get(from) || [];
  pendingIce.delete(from);
  for (const candidate of list) {
    try { await pc.addIceCandidate(candidate); } catch { /* игнорируем */ }
  }
}

function startWatching() {
  if (!streamActive || watchingStream || isDm()) return;
  watchingStream = true;
  updateStreamUI();
  socket.emit('stream:watch', {}, (res) => {
    if (!res.ok) {
      watchingStream = false;
      $('#streamStatus').textContent = res.error || 'Не удалось подключиться к стриму';
      updateStreamUI();
    }
  });
}

function openStreamFullscreen(force = false) {
  if (!streamActive) return;
  if (!force && dismissedStreamId === currentStreamId) return;
  if ($('#streamFullscreen').hidden) openModalAnimated($('#streamFullscreen'));
  if (!isDm()) startWatching();
}

function autoOpenStream() {
  if (!streamActive || dismissedStreamId === currentStreamId) return;
  openStreamFullscreen();
}

$('#openStreamModal').addEventListener('click', () => {
  updateStreamUI();
  openModalAnimated($('#streamModal'));
});

$('#openStreamFullscreen').addEventListener('click', () => openStreamFullscreen(true));

$('#streamPreview').addEventListener('click', () => {
  if (!streamActive) return;
  updateStreamUI();
  openStreamFullscreen(true);
});

function closeStreamWindow() {
  if (currentStreamId) dismissedStreamId = currentStreamId;
  closeModalAnimated($('#streamFullscreen'));
}
$('#streamFullscreenClose').addEventListener('click', closeStreamWindow);
$('#streamFullscreen').addEventListener('click', (e) => {
  if (e.target.id === 'streamFullscreen') closeStreamWindow();
});
$('#streamClose').addEventListener('click', () => closeModalAnimated($('#streamModal')));
$('#streamModal').addEventListener('click', (e) => {
  if (e.target.id === 'streamModal') closeModalAnimated($('#streamModal'));
});

$('#startStream').addEventListener('click', async () => {
  if (!isDm()) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    $('#streamStatus').textContent = 'Стрим требует HTTPS или localhost';
    return;
  }
  try {
    localStream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 60, max: 60 } },
      audio: false,
    });
    $('#localStreamVideo').srcObject = localStream;
    localStream.getVideoTracks()[0].onended = () => {
      socket.emit('stream:stop', {}, () => stopLocalStream());
    };
    socket.emit('stream:start', {}, (res) => {
      if (!res.ok) {
        $('#streamStatus').textContent = res.error || 'Не удалось начать стрим';
        if (localStream) localStream.getTracks().forEach((t) => t.stop());
        localStream = null;
        $('#localStreamVideo').srcObject = null;
        updateStreamPreview();
        return;
      }
      streamActive = true;
      streamBroadcasterId = myId;
      updateStreamUI();
    });
  } catch {
    $('#streamStatus').textContent = 'Не удалось захватить вкладку';
  }
});

$('#stopStream').addEventListener('click', () => {
  socket.emit('stream:stop', {}, () => stopLocalStream());
});

$('#watchStream').addEventListener('click', () => openStreamFullscreen(true));

socket.on('stream:state', (s) => {
  const newId = s.active ? s.id : null;
  if (s.active && newId !== currentStreamId) dismissedStreamId = null;
  currentStreamId = newId;
  streamActive = s.active;
  streamBroadcasterId = s.broadcasterId;
  if (!s.active) {
    if (isDm() && localStream) stopLocalStream();
    closeViewerPeer();
    closeModalAnimated($('#streamFullscreen'));
  }
  updateStreamUI();
  if (s.active && dismissedStreamId !== currentStreamId) autoOpenStream();
});

socket.on('stream:viewer', async ({ viewerId }) => {
  if (!localStream) return;
  const pc = new RTCPeerConnection(RTC_CONFIG);
  streamPeers.set(viewerId, pc);
  localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));
  pc.onicecandidate = (e) => {
    if (e.candidate) socket.emit('stream:ice', { to: viewerId, candidate: e.candidate });
  };
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    socket.emit('stream:offer', { to: viewerId, offer: pc.localDescription });
  } catch (e) {
    console.error('Stream offer error:', e);
  }
});

socket.on('stream:answer', async ({ from, answer }) => {
  const pc = streamPeers.get(from);
  if (!pc) return;
  try {
    await pc.setRemoteDescription(answer);
    await flushPendingIce(from, pc);
  } catch (e) {
    console.error('Stream answer error:', e);
  }
});

socket.on('stream:viewer-left', ({ viewerId }) => {
  const pc = streamPeers.get(viewerId);
  if (pc) {
    pc.close();
    streamPeers.delete(viewerId);
  }
  pendingIce.delete(viewerId);
});

socket.on('stream:offer', async ({ from, offer }) => {
  if (viewerPeer) viewerPeer.close();
  viewerSocketId = from;
  viewerPeer = new RTCPeerConnection(RTC_CONFIG);
  viewerPeer.ontrack = (e) => {
    $('#remoteStreamVideo').srcObject = e.streams[0];
    $('#remoteStreamVideo').hidden = false;
    $('#previewStreamVideo').srcObject = e.streams[0];
    $('#streamStatus').textContent = 'Стрим идёт';
  };
  viewerPeer.onicecandidate = (e) => {
    if (e.candidate) socket.emit('stream:ice', { to: from, candidate: e.candidate });
  };
  try {
    await viewerPeer.setRemoteDescription(offer);
    await flushPendingIce(from, viewerPeer);
    const answer = await viewerPeer.createAnswer();
    await viewerPeer.setLocalDescription(answer);
    socket.emit('stream:answer', { to: from, answer: viewerPeer.localDescription });
  } catch (e) {
    console.error('Stream answer error:', e);
  }
});

socket.on('stream:ice', async ({ from, candidate }) => {
  const pc = streamPeers.get(from) || (viewerPeer && viewerSocketId === from ? viewerPeer : null);
  if (!pc) return;
  if (pc.remoteDescription) {
    try { await pc.addIceCandidate(candidate); } catch { /* игнорируем */ }
  } else {
    if (!pendingIce.has(from)) pendingIce.set(from, []);
    pendingIce.get(from).push(candidate);
  }
});

/* ---------- Конструктор дайсов ---------- */

const DICE_RE = /^\s*(\d{1,2})?\s*d\s*(\d{1,4})\s*(?:([+-])\s*(\d{1,4}))?\s*$/i;

function isValidDiceNotation(expression) {
  const m = DICE_RE.exec(expression || '');
  if (!m) return false;
  const count = m[1] ? parseInt(m[1], 10) : 1;
  const sides = parseInt(m[2], 10);
  const mod = m[4] ? parseInt(m[4], 10) * (m[3] === '-' ? -1 : 1) : 0;
  return count >= 1 && count <= 20 && sides >= 2 && sides <= 1000 && Math.abs(mod) <= 100;
}

function normalizeTray(dice) {
  const list = Array.isArray(dice) ? dice : ['d20'];
  return list.slice(0, 10)
    .map((die) => String(die ?? '').trim().slice(0, 30))
    .filter(isValidDiceNotation);
}

// Лоток кубиков хранится на сервере за игроком: по умолчанию d20 и сохраняется между сессиями
function trayDice() {
  const p = me();
  return p && Array.isArray(p.tray) ? p.tray : [];
}

function saveTray(dice) {
  const next = normalizeTray(dice);
  const player = me();
  if (player) {
    // Лоток виден сразу; серверный ответ только подтверждает или очищает его.
    player.tray = next;
    renderTray();
  }
  socket.emit('tray:update', { dice: next }, () => {});
}

let prevTray = null;

function renderTray() {
  const tray = trayDice();
  const container = $('#diceTray');
  container.innerHTML = tray.map((d, i) =>
    `<span class="tray-die">${esc(d)}<button class="tray-x" data-i="${i}" title="Убрать">×</button></span>`
  ).join('') || '<span class="empty">Лоток пуст — добавьте кубики слева</span>';
  // Новые кубики выдвигаются снизу вверх
  if (prevTray) {
    const remaining = prevTray.slice();
    const diceEls = container.querySelectorAll('.tray-die');
    tray.forEach((d, i) => {
      const idx = remaining.indexOf(d);
      if (idx >= 0) remaining.splice(idx, 1);
      else if (diceEls[i]) diceEls[i].classList.add('tray-enter');
    });
  }
  prevTray = tray.slice();
  container.querySelectorAll('.tray-x').forEach((b) => {
    b.onclick = () => {
      const die = b.closest('.tray-die');
      const next = trayDice().slice();
      next.splice(Number(b.dataset.i), 1);
      // Удаление — выдвижение вниз, затем обновление лотка
      if (die) {
        die.classList.add('tray-leave');
        setTimeout(() => saveTray(next), 200);
      } else {
        saveTray(next);
      }
    };
  });
}

function addToTray(notation) {
  const val = String(notation || '').trim();
  if (!val) return;
  if (!isValidDiceNotation(val)) {
    $('#diceError').textContent = 'Некорректно. Примеры: d20, 2d6+3';
    return;
  }
  const tray = trayDice();
  if (tray.length >= 10) {
    $('#diceError').textContent = 'Максимум 10 кубиков в одном броске';
    return;
  }
  saveTray([...tray, val]);
  $('#diceError').textContent = '';
}

$('#diceForm').addEventListener('submit', (e) => {
  e.preventDefault();
  addToTray($('#diceInput').value);
  $('#diceInput').value = '';
});

const QUICK = ['d4', 'd6', 'd8', 'd10', 'd12', 'd20', 'd100'];
$('#quickDice').innerHTML = QUICK.map((d) => `<button type="button" data-dice="${d}">+ ${d}</button>`).join('');
$('#quickDice').querySelectorAll('button').forEach((b) => {
  b.onclick = () => addToTray(b.dataset.dice);
});

$('#rollBtn').onclick = () => {
  const tray = trayDice();
  if (!tray.length) {
    $('#rollError').textContent = 'Сначала добавьте кубики';
    return;
  }
  socket.emit('dice:roll', { dice: tray }, (res) => {
    $('#rollError').textContent = res.ok ? '' : (res.error || 'Ошибка');
  });
};

$('#clearTray').onclick = () => {
  const dice = Array.from(document.querySelectorAll('#diceTray .tray-die'));
  if (!dice.length) {
    saveTray([]);
    return;
  }
  dice.forEach((d, i) => {
    d.classList.add('tray-leave');
    d.style.animationDelay = `${i * 40}ms`;
  });
  setTimeout(() => saveTray([]), 200 + dice.length * 40);
};

renderTray();

/* ---------- Карта мира ---------- */
// Процедурная генерация ландшафта по seed + метки локаций.
// Миникарта плавно раскрывается на весь экран; вид карты синхронизирован с ДМ.
const MAP_W = 1024;
const MAP_H = 640;

let selectedLocId = null;
let mapEditorFocused = false;
let panState = null;
let lastViewEmit = 0;
let terrainCacheSeed = null;
let terrainCacheCanvas = null;

// Ландшафт рисуется по общему модулю MapGen: та же геометрия, что проверяет сервер
function generateTerrain(seed) {
  const terrain = MapGen.createTerrain(seed);
  const canvas = document.createElement('canvas');
  canvas.width = MAP_W;
  canvas.height = MAP_H;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(MAP_W, MAP_H);
  for (let py = 0; py < MAP_H; py++) {
    for (let px = 0; px < MAP_W; px++) {
      const e = terrain.sample(px / MAP_W, py / MAP_H);
      let r;
      let g;
      let b;
      // Тёмная фэнтези-палитра
      if (e < MapGen.LAND_MIN) { const t = e / MapGen.LAND_MIN; r = 8 + t * 14; g = 20 + t * 26; b = 34 + t * 34; }
      else if (e < 0.53) { r = 94; g = 84; b = 58; }
      else if (e < 0.65) { r = 44; g = 66; b = 40; }
      else if (e < 0.77) { r = 28; g = 46; b = 28; }
      else if (e < 0.87) { r = 66; g = 58; b = 48; }
      else { const t = Math.min(1, (e - 0.87) / 0.1); r = 90 + t * 60; g = 90 + t * 60; b = 92 + t * 60; }
      const i = (py * MAP_W + px) * 4;
      img.data[i] = r;
      img.data[i + 1] = g;
      img.data[i + 2] = b;
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

function getTerrain(seed) {
  if (terrainCacheSeed !== seed || !terrainCacheCanvas) {
    terrainCacheCanvas = generateTerrain(seed);
    terrainCacheSeed = seed;
  }
  return terrainCacheCanvas;
}

// Видимая область карты с clamp'ом, чтобы не было пустых полей
function getViewRect(view) {
  const zoom = Math.min(4, Math.max(1, view.zoom || 1));
  const sw = MAP_W / zoom;
  const sh = MAP_H / zoom;
  let sx = (view.x / 100) * MAP_W - sw / 2;
  let sy = (view.y / 100) * MAP_H - sh / 2;
  sx = sw >= MAP_W ? (MAP_W - sw) / 2 : Math.min(Math.max(sx, 0), MAP_W - sw);
  sy = sh >= MAP_H ? (MAP_H - sh) / 2 : Math.min(Math.max(sy, 0), MAP_H - sh);
  return { sx, sy, sw, sh };
}

function mapToScreen(loc, rect, cw, ch) {
  return {
    x: ((loc.x / 100 * MAP_W - rect.sx) / rect.sw) * cw,
    y: ((loc.y / 100 * MAP_H - rect.sy) / rect.sh) * ch,
  };
}

function drawMapLabel(ctx, text, x, y, color, size) {
  ctx.font = `bold ${size || 14}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(0,0,0,0.8)';
  ctx.strokeText(text, x, y);
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
}

// Пин в форме логотипа Google Maps: круглая головка и заострённый низ
// (x, y — остриё пина на карте, r — радиус головки)
function drawMapPin(ctx, x, y, r, color) {
  const headY = y - r * 1.6;
  ctx.save();
  ctx.fillStyle = color || '#e53935';
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)';
  ctx.lineWidth = 1.5;
  // Заострённый низ
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x - r * 0.72, headY + r * 0.72);
  ctx.lineTo(x + r * 0.72, headY + r * 0.72);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  // Круглая головка
  ctx.beginPath();
  ctx.arc(x, headY, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  // Внутренний круг
  ctx.beginPath();
  ctx.arc(x, headY, r * 0.42, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
  ctx.fill();
  ctx.restore();
}

let regionOverlayCacheKey = null;
let regionOverlayCanvas = null;
const REGION_OVERLAY_W = 256;
const REGION_OVERLAY_H = 160;
// Integral image масок территорий регионов и их рамки:
// позволяет проверить, целиком ли прямоугольник текста внутри территории региона
let regionIntegralsCache = [];
let regionBoundsCache = [];

// Территории регионов: Voronoi с искривлёнными координатами → нелинейные границы,
// каждая точка карты принадлежит ровно одному региону (в т.ч. водным просторам)
function getRegionOverlay(map) {
  const regions = (map.locations || []).filter((l) => l.type === 'region');
  const key = `${map.seed}|${regions.map((r) => `${r.id}:${r.x}:${r.y}`).join('|')}`;
  if (regionOverlayCacheKey === key && regionOverlayCanvas) return regionOverlayCanvas;
  const OW = REGION_OVERLAY_W;
  const OH = REGION_OVERLAY_H;
  const canvas = document.createElement('canvas');
  canvas.width = OW;
  canvas.height = OH;
  if (regions.length) {
    const warp = MapGen.createWarp(map.seed);
    const palette = [
      [109, 74, 255], [34, 197, 94], [59, 130, 246],
      [245, 158, 11], [236, 72, 153], [20, 184, 166],
    ];
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(OW, OH);
    const masks = regions.map(() => new Uint8Array(OW * OH));
    const integrals = regions.map(() => new Uint32Array((OW + 1) * (OH + 1)));
    const bounds = regions.map(() => ({ x0: OW, y0: OH, x1: -1, y1: -1 }));
    for (let py = 0; py < OH; py++) {
      for (let px = 0; px < OW; px++) {
        const near = MapGen.nearestRegion(warp, regions, px / OW, py / OH);
        const idx = regions.indexOf(near.region);
        const color = palette[idx % palette.length];
        const boundary = near.d2 - near.d1 < 0.02;
        const i = (py * OW + px) * 4;
        masks[idx][py * OW + px] = 1;
        const bnd = bounds[idx];
        if (px < bnd.x0) bnd.x0 = px;
        if (px > bnd.x1) bnd.x1 = px;
        if (py < bnd.y0) bnd.y0 = py;
        if (py > bnd.y1) bnd.y1 = py;
        if (boundary) {
          img.data[i] = 230;
          img.data[i + 1] = 225;
          img.data[i + 2] = 245;
          img.data[i + 3] = 70;
        } else {
          img.data[i] = color[0];
          img.data[i + 1] = color[1];
          img.data[i + 2] = color[2];
          img.data[i + 3] = 38;
        }
      }
    }
    ctx.putImageData(img, 0, 0);
    // Integral image маски: быстрая O(1) проверка, целиком ли прямоугольник внутри территории
    const stride = OW + 1;
    regions.forEach((_, idx) => {
      const m = masks[idx];
      const integ = integrals[idx];
      for (let y = 0; y < OH; y++) {
        let rowSum = 0;
        for (let x = 0; x < OW; x++) {
          rowSum += m[y * OW + x];
          integ[(y + 1) * stride + (x + 1)] = integ[y * stride + (x + 1)] + rowSum;
        }
      }
    });
    regionIntegralsCache = integrals;
    regionBoundsCache = bounds;
  } else {
    regionIntegralsCache = [];
    regionBoundsCache = [];
  }
  regionOverlayCacheKey = key;
  regionOverlayCanvas = canvas;
  return canvas;
}

// true, если прямоугольник (в пикселях маски региона) целиком внутри территории
function maskBoxInside(integral, x0, y0, x1, y1) {
  if (x0 < 0 || y0 < 0 || x1 > REGION_OVERLAY_W || y1 > REGION_OVERLAY_H) return false;
  const ax = Math.floor(x0);
  const ay = Math.floor(y0);
  const bx = Math.ceil(x1);
  const by = Math.ceil(y1);
  if (bx <= ax || by <= ay) return false;
  const stride = REGION_OVERLAY_W + 1;
  const sum = integral[by * stride + bx] - integral[ay * stride + bx] -
    integral[by * stride + ax] + integral[ay * stride + ax];
  return sum === (bx - ax) * (by - ay);
}

let roadsCacheKey = null;
let roadsCache = [];

function getMapRoads(map) {
  const settlements = (map.locations || []).filter((l) => l.type !== 'region');
  const key = `${map.seed}|${settlements.map((s) => `${s.id}:${s.x}:${s.y}`).join('|')}`;
  if (roadsCacheKey !== key) {
    roadsCache = MapGen.generateRoads(map.seed, settlements);
    roadsCacheKey = key;
  }
  return roadsCache;
}

function drawMapCanvas(canvas, map, view, detailed) {
  const ctx = canvas.getContext('2d');
  const cw = canvas.width;
  const ch = canvas.height;
  ctx.clearRect(0, 0, cw, ch);
  const dm = isDm();
  if (!map.seed) {
    ctx.fillStyle = '#14111f';
    ctx.fillRect(0, 0, cw, ch);
    if (detailed) drawMapLabel(ctx, 'Карта не сгенерирована', cw / 2, ch / 2, '#9a92b8', 20);
    return;
  }
  const terrain = getTerrain(map.seed);
  const rect = getViewRect(view);
  ctx.drawImage(terrain, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, cw, ch);
  const overlay = getRegionOverlay(map);
  ctx.drawImage(
    overlay,
    (rect.sx / MAP_W) * overlay.width,
    (rect.sy / MAP_H) * overlay.height,
    (rect.sw / MAP_W) * overlay.width,
    (rect.sh / MAP_H) * overlay.height,
    0, 0, cw, ch
  );
  // Дороги между ближайшими поселениями, по рельефу примерно одного уровня
  ctx.strokeStyle = 'rgba(150, 125, 85, 0.6)';
  ctx.lineWidth = detailed ? 2 : 1;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const road of getMapRoads(map)) {
    ctx.beginPath();
    road.forEach((p, i) => {
      const s = mapToScreen(p, rect, cw, ch);
      if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
    });
    ctx.stroke();
  }
  const labelBoxes = [];
  for (const loc of map.locations || []) {
    if (!dm && !loc.open) continue;
    const s = mapToScreen(loc, rect, cw, ch);
    if (s.x < -60 || s.y < -60 || s.x > cw + 60 || s.y > ch + 60) continue;
    if (loc.type === 'region') {
      // Название региона — полупрозрачный текст, целиком внутри своей территории:
      // размер и позиция подбираются по маске региона, поэтому текст не обрезается,
      // не заходит на другие регионы и не вылезает за карту.
      // Названия не наслаиваются друг на друга — подбираем свободную позицию.
      if (!detailed) continue;
      const zoom = MAP_W / rect.sw;
      const fade = Math.max(0, 1 - (zoom - 1) / 1.5);
      if (fade <= 0) continue;
      const regions = (map.locations || []).filter((l) => l.type === 'region');
      const idx = regions.findIndex((l) => l.id === loc.id);
      const integral = regionIntegralsCache[idx];
      const bound = regionBoundsCache[idx];
      if (!integral || !bound || bound.x1 < bound.x0 || bound.y1 < bound.y0) continue;
      // Рамка территории региона в экранных координатах
      const bx0 = ((bound.x0 / REGION_OVERLAY_W) * MAP_W - rect.sx) / rect.sw * cw;
      const bx1 = ((bound.x1 / REGION_OVERLAY_W) * MAP_W - rect.sx) / rect.sw * cw;
      const by0 = ((bound.y0 / REGION_OVERLAY_H) * MAP_H - rect.sy) / rect.sh * ch;
      const by1 = ((bound.y1 / REGION_OVERLAY_H) * MAP_H - rect.sy) / rect.sh * ch;
      if (bx1 < 0 || by1 < 0 || bx0 > cw || by0 > ch) continue; // территория вне экрана
      const regionsCount = regions.length || 1;
      const cellSide = Math.sqrt((MAP_W * MAP_H) / regionsCount);
      const baseFont = Math.min(90, Math.max(14, cellSide * (cw / rect.sw) * 0.22));
      const text = loc.name.toUpperCase();
      // Прямоугольник текста в экранных координатах -> проверка по маске территории
      const boxInside = (cx, cy, w, h) => {
        const x0 = ((rect.sx + ((cx - w / 2) / cw) * rect.sw) / MAP_W) * REGION_OVERLAY_W;
        const y0 = ((rect.sy + ((cy - h / 2) / ch) * rect.sh) / MAP_H) * REGION_OVERLAY_H;
        const x1 = ((rect.sx + ((cx + w / 2) / cw) * rect.sw) / MAP_W) * REGION_OVERLAY_W;
        const y1 = ((rect.sy + ((cy + h / 2) / ch) * rect.sh) / MAP_H) * REGION_OVERLAY_H;
        return maskBoxInside(integral, x0, y0, x1, y1);
      };
      // Сетка кандидатов по рамке территории
      const candidates = [];
      for (let gy = 1; gy <= 3; gy++) {
        for (let gx = 1; gx <= 5; gx++) {
          candidates.push({
            x: bx0 + ((bx1 - bx0) * gx) / 6,
            y: by0 + ((by1 - by0) * gy) / 4,
          });
        }
      }
      ctx.save();
      let placed = null;
      let finalFont = baseFont;
      for (let attempt = 0; attempt < 8 && !placed && finalFont >= 9; attempt++) {
        ctx.font = `bold ${finalFont}px Georgia, serif`;
        const tw = ctx.measureText(text).width;
        const th = finalFont * 1.1;
        for (const c of candidates) {
          const box = { x: c.x - tw / 2, y: c.y - th / 2, w: tw, h: th };
          const hit = labelBoxes.some((b) =>
            box.x < b.x + b.w + 8 && box.x + box.w + 8 > b.x &&
            box.y < b.y + b.h + 8 && box.y + box.h + 8 > b.y);
          if (hit || !boxInside(c.x, c.y, tw, th)) continue;
          placed = { x: c.x, y: c.y, box };
          break;
        }
        if (!placed) finalFont *= 0.85;
      }
      if (placed) {
        labelBoxes.push(placed.box);
        ctx.globalAlpha = 0.35 * fade;
        if ('filter' in ctx && zoom > 1) ctx.filter = `blur(${((zoom - 1) * 2).toFixed(1)}px)`;
        ctx.font = `bold ${finalFont}px Georgia, serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = loc.open ? '#d9ccff' : '#9a92b8';
        ctx.fillText(text, placed.x, placed.y);
      }
      ctx.restore();
      if (loc.id === selectedLocId) {
        ctx.beginPath();
        ctx.arc(s.x, s.y, 14, 0, Math.PI * 2);
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    } else if (loc.type === 'city') {
      // Город — тёмно-синий ромб, больше круга деревни, название крупнее
      const r = detailed ? 10 : 5;
      ctx.beginPath();
      ctx.moveTo(s.x, s.y - r);
      ctx.lineTo(s.x + r, s.y);
      ctx.lineTo(s.x, s.y + r);
      ctx.lineTo(s.x - r, s.y);
      ctx.closePath();
      ctx.fillStyle = !loc.open && dm ? '#555566' : '#1e3a8a';
      ctx.fill();
      ctx.strokeStyle = '#3b5aa0';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      if (loc.id === selectedLocId) {
        ctx.beginPath();
        ctx.arc(s.x, s.y, r + 4, 0, Math.PI * 2);
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      if (detailed) drawMapLabel(ctx, loc.name, s.x, s.y + r + 16, loc.open || dm ? '#e6e1f5' : '#9a92b8', 18);
    } else {
      // Деревня — серый круг поменьше
      const r = detailed ? 5 : 3;
      ctx.beginPath();
      ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
      ctx.fillStyle = !loc.open && dm ? '#666666' : '#9a9a9a';
      ctx.fill();
      ctx.strokeStyle = '#1c1830';
      ctx.lineWidth = 1;
      ctx.stroke();
      if (loc.id === selectedLocId) {
        ctx.beginPath();
        ctx.arc(s.x, s.y, r + 4, 0, Math.PI * 2);
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      if (detailed) drawMapLabel(ctx, loc.name, s.x, s.y + r + 12, loc.open || dm ? '#e6e1f5' : '#9a92b8', 13);
    }
  }
  // Маркеры ДМ: пины в форме Google Maps, видны всем, кто видит карту
  for (const m of map.markers || []) {
    const s = mapToScreen(m, rect, cw, ch);
    if (s.x < -40 || s.y < -40 || s.x > cw + 40 || s.y > ch + 40) continue;
    drawMapPin(ctx, s.x, s.y, detailed ? 9 : 5, m.color);
    if (detailed && m.label) drawMapLabel(ctx, m.label, s.x, s.y + 14, '#e6e1f5', 12);
  }
}

/* ---------- Посещение поселений ---------- */
let settlementLoc = null;

function settlementSeed(mapSeed, locId) {
  let h = 0;
  for (let i = 0; i < locId.length; i++) h = (Math.imul(h, 31) + locId.charCodeAt(i)) | 0;
  return (Math.imul(mapSeed, 31) ^ h) >>> 0;
}

function openSettlement(loc) {
  if (!isDm()) return; // открыть поселение может только ДМ — оно откроется у всех
  socket.emit('map:update', { visited: loc.id }, () => {});
}

// Генерация поселения детерминирована (map seed + id локации): все видят одно и то же
function drawPolyline(ctx, pts, cw, ch, color, width) {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  pts.forEach((p, i) => {
    const x = p.x * cw;
    const y = p.y * ch;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

// Угол ближайшего сегмента полилинии к точке — для ориентации моста
function roadAngleAt(pts, pt) {
  let bestD = Infinity;
  let angle = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    let t = len2 ? ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(pt.x - (a.x + dx * t), pt.y - (a.y + dy * t));
    if (d < bestD) {
      bestD = d;
      angle = Math.atan2(dy, dx);
    }
  }
  return angle;
}

function renderSettlement() {
  if (!settlementLoc || !state.map || !state.map.seed) return;
  const canvas = $('#settlementCanvas');
  const stage = $('#settlementStage');
  const cw = stage.clientWidth || MAP_W;
  const ch = stage.clientHeight || MAP_H;
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw;
    canvas.height = ch;
  }
  const ctx = canvas.getContext('2d');
  const seed = settlementSeed(state.map.seed, settlementLoc.id);
  const layout = MapGen.generateSettlementLayout(seed, settlementLoc.type);

  // Фон плана местности + сетка
  ctx.fillStyle = '#c9c8ba';
  ctx.fillRect(0, 0, cw, ch);
  ctx.strokeStyle = 'rgba(120, 120, 105, 0.25)';
  ctx.lineWidth = 1;
  for (let x = 0; x <= cw; x += 64) {
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, ch); ctx.stroke();
  }
  for (let y = 0; y <= ch; y += 64) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(cw, y); ctx.stroke();
  }

  // Река (города)
  if (layout.river) drawPolyline(ctx, layout.river, cw, ch, '#9fb4c0', 26);
  // Дороги города: серая обводка + светлая середина
  for (const road of layout.roads) {
    drawPolyline(ctx, road, cw, ch, '#8a8a80', 16);
    drawPolyline(ctx, road, cw, ch, '#efede4', 10);
  }
  // Земляные тропы деревни
  for (const p of layout.paths) drawPolyline(ctx, p, cw, ch, '#a89a7a', 6);

  // Мосты там, где дорога пересекает реку
  if (layout.river) {
    for (const road of layout.roads) {
      for (const pt of MapGen.polylineIntersections(road, layout.river)) {
        const x = pt.x * cw;
        const y = pt.y * ch;
        const angle = roadAngleAt(road, pt);
        const bl = 34;
        const bw = 20;
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(angle);
        ctx.fillStyle = '#6b6259';
        ctx.fillRect(-bl / 2, -bw / 2, bl, bw);
        ctx.strokeStyle = '#3f3a34';
        ctx.lineWidth = 2;
        ctx.strokeRect(-bl / 2, -bw / 2, bl, bw);
        ctx.beginPath();
        ctx.moveTo(-bl / 2, -bw / 2 + 3);
        ctx.lineTo(bl / 2, -bw / 2 + 3);
        ctx.moveTo(-bl / 2, bw / 2 - 3);
        ctx.lineTo(bl / 2, bw / 2 - 3);
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  // Стены вокруг города + башни по углам
  if (layout.walls) {
    const w = layout.walls;
    ctx.strokeStyle = '#6b6259';
    ctx.lineWidth = 14;
    ctx.strokeRect(w.x * cw, w.y * ch, w.w * cw, w.h * ch);
    ctx.fillStyle = '#55504a';
    const t = 26;
    for (const [cx, cy] of [[w.x, w.y], [w.x + w.w, w.y], [w.x, w.y + w.h], [w.x + w.w, w.y + w.h]]) {
      ctx.fillRect(cx * cw - t / 2, cy * ch - t / 2, t, t);
    }
  }

  // Здания разных размеров, повёрнутые по дорогам
  for (const b of layout.buildings) {
    ctx.save();
    ctx.translate(b.x * cw, b.y * ch);
    ctx.rotate(b.angle || 0);
    const bw = b.w * cw;
    const bh = b.h * ch;
    ctx.fillStyle = '#5f6f8f';
    ctx.fillRect(-bw / 2, -bh / 2, bw, bh);
    ctx.strokeStyle = '#3f4a63';
    ctx.lineWidth = 1;
    ctx.strokeRect(-bw / 2, -bh / 2, bw, bh);
    ctx.restore();
  }

  // Деревья в деревнях (генерация не размещает их внутри зданий)
  ctx.fillStyle = '#2c5a2c';
  for (const t of layout.trees || []) {
    ctx.beginPath();
    ctx.arc(t.x * cw, t.y * ch, t.r * cw, 0, Math.PI * 2);
    ctx.fill();
  }

}

function updateMapLocation(id, patch) {
  const locations = (state.map.locations || []).map((l) => (l.id === id ? { ...l, ...patch } : l));
  socket.emit('map:update', { locations }, () => {});
}

function renderMapEditor(map, dm) {
  const editor = $('#mapEditor');
  // Поселения открывает только ДМ — у игроков панели редактора нет
  if (!dm) {
    selectedLocId = null;
    editor.hidden = true;
    return;
  }
  const loc = selectedLocId ? (map.locations || []).find((l) => l.id === selectedLocId) : null;
  if (!loc) {
    selectedLocId = null;
    editor.hidden = true;
    return;
  }
  if (mapEditorFocused) return; // не перезаписываем панель, пока ДМ печатает
  editor.hidden = false;
  editor.innerHTML = `
    <b>Локация</b>
    <input class="me-name" value="${esc(loc.name)}" maxlength="60" placeholder="Название" />
    <select class="me-type">
      <option value="region" ${loc.type === 'region' ? 'selected' : ''}>Регион</option>
      <option value="city" ${loc.type === 'city' ? 'selected' : ''}>Город</option>
      <option value="village" ${loc.type === 'village' ? 'selected' : ''}>Деревня</option>
    </select>
    <label class="me-open-label"><input type="checkbox" class="me-open" ${loc.open ? 'checked' : ''} /> Открыта для игроков</label>
    ${loc.type !== 'region' ? '<button class="me-visit">🏘 Посетить</button>' : ''}
    <button class="me-delete">Удалить</button>
  `;
  editor.querySelector('.me-name').onchange = (e) => updateMapLocation(loc.id, { name: e.target.value });
  editor.querySelector('.me-type').onchange = (e) => updateMapLocation(loc.id, { type: e.target.value });
  editor.querySelector('.me-open').onchange = (e) => updateMapLocation(loc.id, { open: e.target.checked });
  const visitBtn = editor.querySelector('.me-visit');
  if (visitBtn) visitBtn.onclick = () => openSettlement(loc);
  editor.querySelector('.me-delete').onclick = () => {
    selectedLocId = null;
    socket.emit('map:update', { locations: (state.map.locations || []).filter((l) => l.id !== loc.id) }, () => {});
  };
}

let mapAnimId = null;
let mapViewRender = null;

// У игроков вид «догоняет» вид ДМ плавной анимацией, чтобы движение не дёргалось
function animateMapView(canvas) {
  if ($('#mapModal').hidden || isDm() || !state.map) {
    mapAnimId = null;
    mapViewRender = null;
    return;
  }
  const target = state.map.view;
  if (!mapViewRender) mapViewRender = { ...target };
  const dx = target.x - mapViewRender.x;
  const dy = target.y - mapViewRender.y;
  const dz = target.zoom - mapViewRender.zoom;
  if (Math.abs(dx) < 0.05 && Math.abs(dy) < 0.05 && Math.abs(dz) < 0.005) {
    mapViewRender = { ...target };
    drawMapCanvas(canvas, state.map, mapViewRender, true);
    mapAnimId = null;
    return;
  }
  mapViewRender.x += dx * 0.3;
  mapViewRender.y += dy * 0.3;
  mapViewRender.zoom += dz * 0.3;
  drawMapCanvas(canvas, state.map, mapViewRender, true);
  mapAnimId = requestAnimationFrame(() => animateMapView(canvas));
}

function renderMapFull(map, dm) {
  const canvas = $('#mapCanvas');
  const stage = $('#mapStage');
  const cw = stage.clientWidth || MAP_W;
  const ch = stage.clientHeight || MAP_H;
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw;
    canvas.height = ch;
  }
  if (dm) {
    if (mapAnimId) { cancelAnimationFrame(mapAnimId); mapAnimId = null; }
    mapViewRender = null;
    drawMapCanvas(canvas, map, map.view, true);
  } else if (!mapAnimId) {
    mapAnimId = requestAnimationFrame(() => animateMapView(canvas));
  }
  $('#mapGenerate').hidden = !dm;
  $('#mapGenerate').textContent = map.seed ? '🎲 Сгенерировать заново' : '🎲 Сгенерировать карту';
  $('#mapZoomIn').hidden = !dm || !map.seed;
  $('#mapZoomOut').hidden = !dm || !map.seed;
  if (!dm) mapMarkerMode = false;
  $('#mapAddMarker').hidden = !dm || !map.seed;
  $('#mapAddMarker').classList.toggle('btn-open', mapMarkerMode);
  $('#mapHint').textContent = dm
    ? (mapMarkerMode
      ? 'Клик по карте — новый маркер, клик по маркеру — удалить'
      : (map.seed ? 'Перетаскивание — сдвиг карты, колесо — зум, клик по метке — редактирование и посещение' : ''))
    : 'Вид карты управляется мастером.';
  renderMapEditor(map, dm);
}

let mapLocalOpen = false;
let mapWasOpen = false;
let mapClosing = false;
let mapMarkerMode = false;
let markerDraft = null;
let markerColor = '#e53935';
const MARKER_COLORS = ['#e53935', '#fb8c00', '#fdd835', '#43a047', '#1e88e5', '#8e24aa'];
let settlementDismissedFor = null;

const MAP_ENABLED = false; // Временно отключает текущую карту; поставь true для возврата
function renderMap() {
  if (!state) return;
  if (!MAP_ENABLED) {
    $('#minimap').hidden = true;
    $('#mapModal').hidden = true;
    $('#settlementModal').hidden = true;
    return;
  }
  const map = state.map || { seed: null, open: false, visited: null, locations: [], view: { x: 50, y: 50, zoom: 1 } };
  const dm = isDm();
  // Когда ДМ открывает карту, она открывается у всех
  const shouldOpen = Boolean(map.open) || (!dm && mapLocalOpen);
  const modal = $('#mapModal');
  if (shouldOpen) {
    if (mapClosing) {
      // Закрытие отменено — карта снова открыта
      mapClosing = false;
      modal.classList.remove('modal-fade-out');
      const full = modal.querySelector('.map-full');
      if (full) full.classList.remove('map-closing');
    }
    modal.hidden = false;
    mapWasOpen = true;
  } else if (mapWasOpen && !mapClosing) {
    // Плавное закрытие карты
    mapClosing = true;
    const full = modal.querySelector('.map-full');
    if (full) full.classList.add('map-closing');
    modal.classList.add('modal-fade-out');
    setTimeout(() => {
      if (!mapClosing) return; // карта снова открыта — не скрываем
      modal.hidden = true;
      modal.classList.remove('modal-fade-out');
      if (full) full.classList.remove('map-closing');
      mapClosing = false;
      mapWasOpen = false;
    }, 260);
  } else if (!mapClosing) {
    modal.hidden = true;
    mapWasOpen = false;
  }
  const mini = $('#minimap');
  mini.hidden = !map.seed && !dm;
  if (!mini.hidden) drawMapCanvas($('#minimapCanvas'), map, { x: 50, y: 50, zoom: 1 }, false);
  if (!modal.hidden) renderMapFull(map, dm);
  // Открытое ДМ поселение показывается у всех
  const visited = map.visited ? (map.locations || []).find((l) => l.id === map.visited) : null;
  if (visited && settlementDismissedFor !== map.visited) {
    if (!settlementLoc || settlementLoc.id !== visited.id) {
      settlementLoc = visited;
      const typeName = { region: 'Регион', city: 'Город', village: 'Деревня' }[visited.type];
      $('#settlementTitle').textContent = `${visited.name} — ${typeName}`;
    }
    openModalAnimated($('#settlementModal'));
  } else if (!visited && settlementLoc) {
    settlementLoc = null;
    closeModalAnimated($('#settlementModal'));
  }
  if (settlementLoc && !$('#settlementModal').hidden) renderSettlement();
}

function emitMapView(view) {
  lastViewEmit = Date.now();
  socket.emit('map:update', { view }, () => {});
}

function zoomMap(factor) {
  if (!isDm() || !state.map || !state.map.seed) return;
  const view = { ...state.map.view, zoom: Math.min(4, Math.max(1, (state.map.view.zoom || 1) * factor)) };
  state.map.view = view;
  emitMapView(view);
  renderMap();
}

function mapClick(e) {
  if (!isDm()) return; // поселения открывает только ДМ
  const canvas = $('#mapCanvas');
  if (!state.map || !state.map.seed) {
    selectedLocId = null;
    renderMap();
    return;
  }
  const dm = isDm();
  const dom = canvas.getBoundingClientRect();
  const px = ((e.clientX - dom.left) / dom.width) * canvas.width;
  const py = ((e.clientY - dom.top) / dom.height) * canvas.height;
  const rect = getViewRect(state.map.view);
  if (mapMarkerMode) {
    // Клик по существующему маркеру — удалить его
    const markers = state.map.markers || [];
    const hit = markers.find((m) => {
      const s = mapToScreen(m, rect, canvas.width, canvas.height);
      return Math.hypot(s.x - px, s.y - py) < 26;
    });
    if (hit) {
      socket.emit('map:update', { markers: markers.filter((m) => m.id !== hit.id) }, () => {});
      return;
    }
    // Иначе — открыть форму нового маркера в точке клика
    const mapX = rect.sx + (px / canvas.width) * rect.sw;
    const mapY = rect.sy + (py / canvas.height) * rect.sh;
    markerDraft = {
      x: Math.round((mapX / MAP_W) * 1000) / 10,
      y: Math.round((mapY / MAP_H) * 1000) / 10,
    };
    openMarkerModal();
    return;
  }
  let best = null;
  let bestScore = 1;
  for (const loc of state.map.locations || []) {
    // Игроки выбирают только открытые поселения
    if (!dm && (loc.type === 'region' || !loc.open)) continue;
    const s = mapToScreen(loc, rect, canvas.width, canvas.height);
    const threshold = loc.type === 'region' ? 30 : 16;
    const score = Math.hypot(s.x - px, s.y - py) / threshold;
    if (score < bestScore) {
      bestScore = score;
      best = loc;
    }
  }
  selectedLocId = best ? best.id : null;
  renderMap();
}

const mapCanvasEl = $('#mapCanvas');
mapCanvasEl.addEventListener('pointerdown', (e) => {
  if (!isDm() || !state.map || !state.map.seed) return;
  panState = { startX: e.clientX, startY: e.clientY, view: { ...state.map.view }, moved: false };
  mapCanvasEl.setPointerCapture(e.pointerId);
});
mapCanvasEl.addEventListener('pointermove', (e) => {
  if (!panState) return;
  const dx = e.clientX - panState.startX;
  const dy = e.clientY - panState.startY;
  if (!panState.moved && Math.abs(dx) + Math.abs(dy) > 4) panState.moved = true;
  if (!panState.moved) return;
  const rect = getViewRect(panState.view);
  const dxMap = (dx / mapCanvasEl.clientWidth) * (rect.sw / MAP_W) * 100;
  const dyMap = (dy / mapCanvasEl.clientHeight) * (rect.sh / MAP_H) * 100;
  const view = {
    x: Math.min(100, Math.max(0, panState.view.x - dxMap)),
    y: Math.min(100, Math.max(0, panState.view.y - dyMap)),
    zoom: panState.view.zoom,
  };
  state.map.view = view;
  drawMapCanvas(mapCanvasEl, state.map, view, true);
  if (Date.now() - lastViewEmit > 60) emitMapView(view);
});
mapCanvasEl.addEventListener('pointerup', () => {
  if (!panState) return;
  const moved = panState.moved;
  panState = null;
  if (moved) emitMapView(state.map.view);
});
// Клик по метке (выбор локации / посещение); сразу после перетаскивания игнорируется
mapCanvasEl.addEventListener('click', (e) => {
  if (Date.now() - lastViewEmit < 400) return;
  mapClick(e);
});
mapCanvasEl.addEventListener('wheel', (e) => {
  if (!isDm()) return;
  e.preventDefault();
  zoomMap(e.deltaY < 0 ? 1.1 : 0.9);
}, { passive: false });

$('#minimap').addEventListener('click', () => {
  if (isDm()) {
    // ДМ открывает карту — она открывается у всех
    socket.emit('map:update', { open: true }, () => {});
  } else {
    mapLocalOpen = true;
    renderMap();
  }
});
$('#mapClose').addEventListener('click', () => {
  if (isDm()) socket.emit('map:update', { open: false }, () => {});
  else {
    mapLocalOpen = false;
    renderMap();
  }
});
$('#mapGenerate').addEventListener('click', () => {
  selectedLocId = null;
  socket.emit('map:generate', {}, (res) => {
    if (!res.ok) $('#mapHint').textContent = res.error || 'Ошибка генерации';
  });
});
$('#mapZoomIn').addEventListener('click', () => zoomMap(1.25));
$('#mapZoomOut').addEventListener('click', () => zoomMap(0.8));

/* ---------- Маркеры на карте (только ДМ ставит и удаляет, все видят) ---------- */

$('#mapAddMarker').addEventListener('click', () => {
  mapMarkerMode = !mapMarkerMode;
  if (state && state.map) renderMapFull(state.map, isDm());
});

function renderMarkerColors() {
  const box = $('#markerColors');
  box.innerHTML = MARKER_COLORS.map((c) =>
    `<button type="button" class="marker-color ${c === markerColor ? 'selected' : ''}" data-color="${c}" style="background:${c}" title="${c}"></button>`
  ).join('') + `<input type="color" id="markerColorInput" value="${markerColor}" title="Свой цвет" />`;
  box.querySelectorAll('.marker-color').forEach((b) => {
    b.onclick = () => {
      markerColor = b.dataset.color;
      renderMarkerColors();
    };
  });
  box.querySelector('#markerColorInput').oninput = (e) => {
    markerColor = e.target.value;
    box.querySelectorAll('.marker-color').forEach((b) =>
      b.classList.toggle('selected', b.dataset.color === markerColor));
  };
}

function openMarkerModal() {
  if (!markerDraft) return;
  $('#markerCoords').textContent = `Координаты: ${markerDraft.x}, ${markerDraft.y}`;
  $('#markerLabel').value = '';
  markerColor = '#e53935';
  renderMarkerColors();
  openModalAnimated($('#markerModal'));
  setTimeout(() => $('#markerLabel').focus(), 60);
}

$('#markerSave').addEventListener('click', () => {
  if (!markerDraft) return;
  const label = $('#markerLabel').value.trim() || 'Маркер';
  const markers = (state.map.markers || []).concat([{
    id: uid(), x: markerDraft.x, y: markerDraft.y, color: markerColor, label,
  }]);
  socket.emit('map:update', { markers }, (res) => {
    if (res.ok) {
      markerDraft = null;
      closeModalAnimated($('#markerModal'));
    } else {
      alert(res.error || 'Не удалось добавить маркер');
    }
  });
});

function closeMarkerModal() {
  markerDraft = null;
  closeModalAnimated($('#markerModal'));
}
$('#markerClose').addEventListener('click', closeMarkerModal);
$('#markerModal').addEventListener('click', (e) => {
  if (e.target.id === 'markerModal') closeMarkerModal();
});
const mapEditorEl = $('#mapEditor');
mapEditorEl.addEventListener('focusin', () => { mapEditorFocused = true; });
mapEditorEl.addEventListener('focusout', () => {
  setTimeout(() => {
    if (!mapEditorEl.contains(document.activeElement)) mapEditorFocused = false;
  }, 0);
});
$('#settlementClose').addEventListener('click', () => {
  if (isDm()) {
    socket.emit('map:update', { visited: null }, () => {});
  } else {
    // Игрок сворачивает окно локально, не закрывая его у ДМ
    settlementDismissedFor = state.map ? state.map.visited : null;
    closeModalAnimated($('#settlementModal'));
    settlementLoc = null;
  }
});
window.addEventListener('resize', () => {
  if (!$('#mapModal').hidden) renderMap();
  if (settlementLoc && !$('#settlementModal').hidden) renderSettlement();
});

/* ---------- Регистрация, вход и сокеты ---------- */

let authMode = 'login';

function showJoin() {
  $('#joinScreen').hidden = false;
  $('#app').hidden = true;
}

function showApp() {
  $('#joinScreen').hidden = true;
  $('#app').hidden = false;
}

function setAuthMode(mode) {
  authMode = mode;
  const register = mode === 'register';
  $('#loginTab').classList.toggle('secondary', register);
  $('#registerTab').classList.toggle('secondary', !register);
  $('#joinNameRow').hidden = !register;
  $('#joinCharacterRow').hidden = !register;
  $('#joinName').required = register;
  $('#joinHint').textContent = register
    ? 'Создайте аккаунт. Первый аккаунт станет хостом, персонаж привязывается к нему.'
    : 'Войдите по логину и паролю';
  $('#joinSubmit').textContent = register ? 'Зарегистрироваться' : 'Войти';
  $('#joinPassword').autocomplete = register ? 'new-password' : 'current-password';
  $('#joinError').textContent = '';
}

$('#loginTab').addEventListener('click', () => setAuthMode('login'));
$('#registerTab').addEventListener('click', () => setAuthMode('register'));

function showAuthError(message) {
  $('#joinError').textContent = message || 'Ошибка подключения';
}

function authSucceeded(res) {
  myId = res.playerId;
  if (res.token) localStorage.setItem('dndAuthToken', res.token);
  if (res.state) state = res.state;
  if (res.profile) {
    myProfile = res.profile;
    localStorage.setItem('dndProfile', JSON.stringify(myProfile));
  }
  showApp();
  if (state) render();
}

function authenticate() {
  const payload = {
    login: $('#joinLogin').value.trim(),
    password: $('#joinPassword').value,
  };
  if (authMode === 'register') {
    payload.name = $('#joinName').value.trim();
    payload.characterName = $('#joinCharacter').value.trim();
  }
  $('#joinError').textContent = '';
  socket.emit(authMode === 'register' ? 'auth:register' : 'auth:login', payload, (res) => {
    if (!res.ok) {
      showAuthError(res.error);
      return;
    }
    authSucceeded(res);
  });
}

$('#joinForm').addEventListener('submit', (e) => {
  e.preventDefault();
  authenticate();
});

function resumeAuth() {
  const token = localStorage.getItem('dndAuthToken');
  if (!token) {
    showJoin();
    return;
  }
  socket.emit('auth:resume', { token }, (res) => {
    if (!res.ok) {
      localStorage.removeItem('dndAuthToken');
      myId = null;
      showJoin();
      return;
    }
    authSucceeded(res);
  });
}

function logoutFromAccount() {
  const token = localStorage.getItem('dndAuthToken');
  closeModal();
  // Локальный выход не должен зависеть от callback disconnected-сокета.
  localStorage.removeItem('dndAuthToken');
  myId = null;
  state = null;
  showJoin();
  socket.emit('auth:logout', { token }, () => {});
}

socket.on('connect', () => {
  resumeAuth();
});
socket.on('auth:required', () => {
  localStorage.removeItem('dndAuthToken');
  myId = null;
  state = null;
  showJoin();
});
function applyTrayUpdate(playerId, tray) {
  if (!state || !Array.isArray(tray)) return;
  const player = state.players[playerId];
  if (!player) return;
  const previous = Array.isArray(player.tray) ? player.tray : [];
  const changed = previous.length !== tray.length || previous.some((die, i) => die !== tray[i]);
  player.tray = tray.slice();
  if (changed && playerId === myId) renderTray();
}

function applyDiceEntry(entry, full) {
  if (!state || !entry || !entry.playerId || full !== isDm()) return;
  const player = state.players[entry.playerId];
  if (!player) return;
  if (!Array.isArray(state.diceLog)) state.diceLog = [];
  const index = state.diceLog.findIndex((e) => String(e && e.id) === String(entry.id));
  if (index === -1) {
    state.diceLog.push(entry);
    if (state.diceLog.length > 200) state.diceLog = state.diceLog.slice(-200);
  } else {
    state.diceLog[index] = entry;
  }
  player.lastRoll = entry;
  scheduleRender(true);
}

socket.on('tray:updated', (payload) => applyTrayUpdate(payload && payload.playerId, payload && payload.tray));
socket.on('dice:updated', (payload) => applyDiceEntry(payload && payload.entry, false));
socket.on('dice:updated:full', (payload) => applyDiceEntry(payload && payload.entry, true));

socket.on('state', (s) => {
  if (!myId) return;
  // ДМ получает этот пакет сразу перед state:full. Не рендерим его дважды:
  // повторная перерисовка стирает анимации нового броска и зелёную рамку.
  if (s.dmId === myId) return;
  state = s;
  scheduleRender();
});
// ДМ получает полное состояние (реальные значения скрытых бросков).
// Роль определяем по payload: при назначении ДМ старое состояние ещё не обновлено.
socket.on('state:full', (s) => {
  if (!myId) return;
  if (s.dmId === myId) {
    state = s;
    scheduleRender();
  }
});

if (myProfile) {
  $('#joinName').value = myProfile.name || '';
  $('#joinCharacter').value = myProfile.characterName || '';
}
setAuthMode('login');
showJoin();
