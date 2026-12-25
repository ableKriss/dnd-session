/* Общий модуль генерации карты: используется и сервером (Node), и клиентом (браузер).
   Обеспечивает одинаковую геометрию: поселения не в воде, регионы — нелинейные
   непересекающиеся территории на всей карте, детерминированная генерация по seed. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MapGen = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const MAP_W = 1024;
  const MAP_H = 640;
  const LAND_MIN = 0.48; // ниже — вода
  const REGION_ASPECT = MAP_W / MAP_H;

  function mulberry32(a) {
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function makeNoise(rnd, gw, gh) {
    const g = [];
    for (let i = 0; i < gw * gh; i++) g.push(rnd());
    return { gw, gh, g };
  }

  function sampleNoise(n, u, v) {
    const x = Math.min(1, Math.max(0, u)) * (n.gw - 1);
    const y = Math.min(1, Math.max(0, v)) * (n.gh - 1);
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const x1 = Math.min(x0 + 1, n.gw - 1);
    const y1 = Math.min(y0 + 1, n.gh - 1);
    const tx = x - x0;
    const ty = y - y0;
    const sx = tx * tx * (3 - 2 * tx);
    const sy = ty * ty * (3 - 2 * ty);
    const top = n.g[y0 * n.gw + x0] + (n.g[y0 * n.gw + x1] - n.g[y0 * n.gw + x0]) * sx;
    const bottom = n.g[y1 * n.gw + x0] + (n.g[y1 * n.gw + x1] - n.g[y1 * n.gw + x0]) * sx;
    return top + (bottom - top) * sy;
  }

  // Рельеф: фрактальный шум по октавам; sample(u, v) → высота 0..1
  function createTerrain(seed) {
    const rnd = mulberry32(seed);
    const octaves = [
      { n: makeNoise(rnd, 5, 4), amp: 0.5 },
      { n: makeNoise(rnd, 9, 7), amp: 0.25 },
      { n: makeNoise(rnd, 17, 11), amp: 0.15 },
      { n: makeNoise(rnd, 33, 21), amp: 0.1 },
    ];
    return {
      seed,
      sample(u, v) {
        let e = 0;
        for (const o of octaves) e += sampleNoise(o.n, u, v) * o.amp;
        return e;
      },
    };
  }

  // Суша с окрестностью: поселение не должно стоять в воде или прямо на берегу
  function isLand(terrain, xPct, yPct) {
    const u = xPct / 100;
    const v = yPct / 100;
    const d = 0.02;
    return terrain.sample(u, v) >= LAND_MIN
      && terrain.sample(u + d, v) >= LAND_MIN
      && terrain.sample(u - d, v) >= LAND_MIN
      && terrain.sample(u, v + d) >= LAND_MIN
      && terrain.sample(u, v - d) >= LAND_MIN;
  }

  // --- Названия ---
  const NAME_START = ['Зар', 'Вел', 'Кос', 'Тен', 'Свер', 'Драк', 'Мор', 'Сталь', 'Тих', 'Бур', 'Снеж', 'Орл', 'Волк', 'Грим', 'Аль', 'Ноч', 'Степ', 'Лес', 'Пепел', 'Тень'];
  const NAME_MID = ['а', 'о', 'и', 'е', 'у', 'ы', 'я', 'э'];
  const NAME_END = ['н', 'р', 'л', 'м', 'в', 'с', 'т', 'к', 'ж', 'х'];

  function mapBaseName(rnd) {
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
    let n = pick(NAME_START) + pick(NAME_MID);
    if (rnd() < 0.5) n += pick(NAME_MID);
    return n + pick(NAME_END);
  }

  // --- Генерация локаций карты ---
  function generateMapLocations(seed) {
    const rnd = mulberry32(seed);
    const terrain = createTerrain(seed);
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
    const used = new Set();
    const locations = [];
    const uniqueName = (fn) => {
      let n = fn();
      let guard = 0;
      while (used.has(n) && guard++ < 50) n = fn();
      used.add(n);
      return n;
    };

    // Регионы: точки-центры; территории (Voronoi с искривлением) строятся на клиенте.
    // Точки могут быть в воде — регионы протягиваются по всей карте, в т.ч. по водным просторам.
    const addRegions = (count) => {
      for (let i = 0; i < count; i++) {
        let x = 50;
        let y = 50;
        for (let t = 0; t < 60; t++) {
          x = 10 + rnd() * 80;
          y = 10 + rnd() * 80;
          if (locations.every((l) => Math.hypot(l.x - x, l.y - y) > 25)) break;
        }
        locations.push({
          id: `loc-${seed}-${locations.length}`,
          type: 'region',
          name: uniqueName(() => `${pick(['Земли', 'Королевство', 'Владения', 'Край', 'Просторы'])} ${mapBaseName(rnd)}`),
          x: Math.round(x * 10) / 10,
          y: Math.round(y * 10) / 10,
          open: true,
        });
      }
    };

    // Поселения: только на суше, не ближе 7% друг к другу
    const addSettlements = (type, count, nameFn) => {
      for (let i = 0; i < count; i++) {
        let placed = false;
        for (let t = 0; t < 80 && !placed; t++) {
          const x = 8 + rnd() * 84;
          const y = 8 + rnd() * 84;
          const farEnough = locations
            .filter((l) => l.type !== 'region')
            .every((l) => Math.hypot(l.x - x, l.y - y) > 7);
          if (!farEnough || !isLand(terrain, x, y)) continue;
          locations.push({
            id: `loc-${seed}-${locations.length}`,
            type,
            name: uniqueName(nameFn),
            x: Math.round(x * 10) / 10,
            y: Math.round(y * 10) / 10,
            open: true,
          });
          placed = true;
        }
      }
    };

    addRegions(3 + Math.floor(rnd() * 3));
    addSettlements('city', 4 + Math.floor(rnd() * 4), () => mapBaseName(rnd) + pick(['град', 'бург', 'ополь', 'ск']));
    addSettlements('village', 6 + Math.floor(rnd() * 5), () => mapBaseName(rnd) + pick(['ово', 'ево', 'ино']));
    return locations;
  }

  // --- Нелинейные регионы: искривлённые координаты + nearest (Voronoi) ---
  function createWarp(seed) {
    const rnd = mulberry32((seed ^ 0x9e3779b9) >>> 0);
    return { nx: makeNoise(rnd, 6, 4), ny: makeNoise(rnd, 6, 4) };
  }

  function warpPoint(warp, u, v) {
    const amp = 0.12;
    return [
      u + (sampleNoise(warp.nx, u, v) - 0.5) * amp,
      v + (sampleNoise(warp.ny, u, v) - 0.5) * amp,
    ];
  }

  // Ближайший регион для точки: каждая точка принадлежит ровно одному региону,
  // территории покрывают всю карту и не пересекаются
  function nearestRegion(warp, regions, u, v) {
    const [wu, wv] = warpPoint(warp, u, v);
    let best = null;
    let bestD = Infinity;
    let secondD = Infinity;
    for (const r of regions) {
      const dx = (wu - r.x / 100) * REGION_ASPECT;
      const dy = wv - r.y / 100;
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        secondD = bestD;
        bestD = d;
        best = r;
      } else if (d < secondD) {
        secondD = d;
      }
    }
    return { region: best, d1: Math.sqrt(bestD), d2: Math.sqrt(secondD) };
  }

  // --- Генерация поселения в стиле плана города ---
  // Точка и угол на полилинии по параметру t 0..1
  function polylinePoint(pts, t) {
    const segs = [];
    let total = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const dx = pts[i + 1].x - pts[i].x;
      const dy = pts[i + 1].y - pts[i].y;
      const len = Math.hypot(dx, dy);
      segs.push({ a: pts[i], b: pts[i + 1], len, angle: Math.atan2(dy, dx) });
      total += len;
    }
    let dist = t * total;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (dist <= s.len || i === segs.length - 1) {
        const k = s.len ? Math.min(1, dist / s.len) : 0;
        return {
          x: s.a.x + (s.b.x - s.a.x) * k,
          y: s.a.y + (s.b.y - s.a.y) * k,
          angle: s.angle,
        };
      }
      dist -= s.len;
    }
    return { x: pts[0].x, y: pts[0].y, angle: 0 };
  }

  // Извилистая дорога/река через всю территорию
  function makeRoad(rnd) {
    const horizontal = rnd() < 0.5;
    const base = 0.2 + rnd() * 0.6;
    const n = 4 + Math.floor(rnd() * 3);
    const pts = [];
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      const jitter = (rnd() - 0.5) * 0.25;
      const fixed = Math.min(0.95, Math.max(0.05, base + jitter));
      pts.push(horizontal ? { x: t, y: fixed } : { x: fixed, y: t });
    }
    return pts;
  }

  // Минимальное расстояние от точки до полилинии
  function distToPolyline(pts, p) {
    let min = Infinity;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      let t = len2 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      min = Math.min(min, Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t)));
    }
    return min;
  }

  // Пересекаются ли два отрезка (коллинеарные касания считаем пересечением)
  function segmentsIntersect(p1, p2, p3, p4) {
    const d = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    const d1 = d(p3, p4, p1);
    const d2 = d(p3, p4, p2);
    const d3 = d(p1, p2, p3);
    const d4 = d(p1, p2, p4);
    if (((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0))) return true;
    const onSeg = (a, b, p) => Math.abs(d(a, b, p)) < 1e-9 &&
      p.x >= Math.min(a.x, b.x) - 1e-9 && p.x <= Math.max(a.x, b.x) + 1e-9 &&
      p.y >= Math.min(a.y, b.y) - 1e-9 && p.y <= Math.max(a.y, b.y) + 1e-9;
    return onSeg(p1, p2, p3) || onSeg(p1, p2, p4) || onSeg(p3, p4, p1) || onSeg(p3, p4, p2);
  }

  function segDist(a, b, c, d) {
    if (segmentsIntersect(a, b, c, d)) return 0;
    return Math.min(
      distToPolyline([a, b], c), distToPolyline([a, b], d),
      distToPolyline([c, d], a), distToPolyline([c, d], b)
    );
  }

  // Дороги наслаиваются, если непересекающиеся участки ближе порога.
  // Пересечения дорог в узлах разрешены — это нормальные перекрёстки.
  function roadsOverlap(a, b, threshold) {
    const minDist = threshold || 0.035;
    for (let i = 0; i < a.length - 1; i++) {
      for (let j = 0; j < b.length - 1; j++) {
        if (!segmentsIntersect(a[i], a[i + 1], b[j], b[j + 1]) &&
            segDist(a[i], a[i + 1], b[j], b[j + 1]) < minDist) return true;
      }
    }
    return false;
  }

  // Точная точка пересечения двух отрезков (null для параллельных)
  function segmentIntersectionPoint(p1, p2, p3, p4) {
    const denom = (p2.x - p1.x) * (p4.y - p3.y) - (p2.y - p1.y) * (p4.x - p3.x);
    if (Math.abs(denom) < 1e-9) return null;
    const t = ((p3.x - p1.x) * (p4.y - p3.y) - (p3.y - p1.y) * (p4.x - p3.x)) / denom;
    const u = ((p3.x - p1.x) * (p2.y - p1.y) - (p3.y - p1.y) * (p2.x - p1.x)) / denom;
    if (t < 0 || t > 1 || u < 0 || u > 1) return null;
    return { x: p1.x + t * (p2.x - p1.x), y: p1.y + t * (p2.y - p1.y) };
  }

  // Точки пересечения двух полилиний — здесь будут мосты
  function polylineIntersections(a, b) {
    const points = [];
    for (let i = 0; i < a.length - 1; i++) {
      for (let j = 0; j < b.length - 1; j++) {
        const p = segmentIntersectionPoint(a[i], a[i + 1], b[j], b[j + 1]);
        if (p) points.push(p);
      }
    }
    return points;
  }

  function generateSettlementLayout(seed, type) {
    const rnd = mulberry32(seed);
    const isCity = type === 'city';
    const roads = [];
    const paths = [];
    const roadCount = isCity ? 3 + Math.floor(rnd() * 2) : 1;
    for (let i = 0; i < roadCount; i++) {
      // Дорога не должна наслаиваться на уже существующие (перекрёстки разрешены)
      let pts = null;
      for (let attempt = 0; attempt < 8 && !pts; attempt++) {
        const candidate = makeRoad(rnd);
        if (roads.every((r) => !roadsOverlap(r, candidate))) pts = candidate;
      }
      if (!pts) continue;
      if (isCity) roads.push(pts); else paths.push(pts);
    }
    const river = isCity ? makeRoad(rnd) : null; // река у городов
    const walls = isCity ? { x: 0.03, y: 0.03, w: 0.94, h: 0.94 } : null;
    const allRoads = isCity ? roads : paths;

    const buildings = [];
    // Здание не должно наслаиваться на другие здания и наезжать на дороги
    // Консервативная проверка по описанной окружности (полудиагональ):
    // здания не пересекаются друг с другом и не наезжают на дороги
    const fits = (x, y, r) => {
      for (const b of buildings) {
        if (Math.hypot(x - b.x, y - b.y) < r + b.r + 0.004) return false;
      }
      for (const pts of allRoads) {
        if (distToPolyline(pts, { x, y }) < r + 0.012) return false;
      }
      if (river && distToPolyline(river, { x, y }) < r + 0.02) return false; // не на реке
      if (walls) { // строго внутри стен, не на самой стене
        const m = 0.012;
        if (x - r < walls.x + m || x + r > walls.x + walls.w - m) return false;
        if (y - r < walls.y + m || y + r > walls.y + walls.h - m) return false;
      }
      return true;
    };
    const addBuilding = (x, y, w, h, angle, roof) => {
      buildings.push({ x, y, w, h, angle, roof, r: Math.hypot(w, h) / 2 });
    };

    // Крупная постройка в городе — в точке с максимальным отступом от дорог
    if (isCity) {
      let best = { x: 0.5, y: 0.5, d: -1 };
      for (let gy = 0.2; gy <= 0.8; gy += 0.15) {
        for (let gx = 0.2; gx <= 0.8; gx += 0.15) {
          let d = Infinity;
          for (const pts of allRoads) d = Math.min(d, distToPolyline(pts, { x: gx, y: gy }));
          if (river) d = Math.min(d, distToPolyline(river, { x: gx, y: gy })); // и от реки
          if (d > best.d) best = { x: gx, y: gy, d };
        }
      }
      if (best.d >= 0.05) addBuilding(best.x, best.y, 0.07, 0.05, 0, 0);
    }

    // Здания вдоль дорог без наложений
    const perRoad = isCity ? 14 : 6;
    for (const pts of allRoads) {
      for (let i = 0; i < perRoad; i++) {
        for (let attempt = 0; attempt < 4; attempt++) {
          const p = polylinePoint(pts, 0.05 + rnd() * 0.9);
          const side = rnd() < 0.5 ? 1 : -1;
          const offset = 0.03 + rnd() * 0.04;
          const nx = -Math.sin(p.angle);
          const ny = Math.cos(p.angle);
          const x = Math.min(0.96, Math.max(0.04, p.x + nx * offset * side));
          const y = Math.min(0.96, Math.max(0.04, p.y + ny * offset * side));
          const w = 0.018 + rnd() * 0.03;
          const h = 0.012 + rnd() * 0.02;
          const r = Math.hypot(w, h) / 2;
          if (!fits(x, y, r)) continue;
          addBuilding(x, y, w, h, p.angle + (rnd() - 0.5) * 0.3, Math.floor(rnd() * 4));
          break;
        }
      }
    }

    // Деревья в деревнях — не внутри зданий
    const trees = [];
    if (!isCity) {
      for (let i = 0; i < 16; i++) {
        const x = 0.05 + rnd() * 0.9;
        const y = 0.05 + rnd() * 0.9;
        const r = 0.008 + rnd() * 0.01;
        const blocked = buildings.some((b) => Math.hypot(x - b.x, y - b.y) < b.r + r + 0.005);
        if (!blocked) trees.push({ x, y, r });
      }
    }

    return { type, walls, roads, paths, river, buildings, trees };
  }

  // --- Дороги между ближайшими поселениями ---
  // A* по сетке рельефа: дорога держится примерно одного уровня высоты,
  // воду и горы обходит, если есть путь по суше
  function findPath(elevAt, GW, GH, a, b) {
    const toCell = (p) => ({
      x: Math.min(GW - 1, Math.max(0, Math.floor((p.x / 100) * GW))),
      y: Math.min(GH - 1, Math.max(0, Math.floor((p.y / 100) * GH))),
    });
    const start = toCell(a);
    const goal = toCell(b);
    const keyOf = (x, y) => y * GW + x;
    const open = [{ x: start.x, y: start.y, g: 0, f: 0 }];
    const cameFrom = new Map();
    const gScore = new Map([[keyOf(start.x, start.y), 0]]);
    const closed = new Set();
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
    const heuristic = (x, y) => Math.hypot(x - goal.x, y - goal.y);
    let found = false;
    let iterations = 0;
    while (open.length && iterations++ < 4000) {
      open.sort((p, q) => p.f - q.f);
      const current = open.shift();
      const ck = keyOf(current.x, current.y);
      if (closed.has(ck)) continue;
      closed.add(ck);
      if (current.x === goal.x && current.y === goal.y) {
        found = true;
        break;
      }
      for (const [dx, dy] of dirs) {
        const nx = current.x + dx;
        const ny = current.y + dy;
        if (nx < 0 || ny < 0 || nx >= GW || ny >= GH) continue;
        const nk = keyOf(nx, ny);
        if (closed.has(nk)) continue;
        const e0 = elevAt(current.x, current.y);
        const e1 = elevAt(nx, ny);
        let step = Math.hypot(dx, dy);
        step += Math.abs(e1 - e0) * 30; // держимся примерно одного уровня
        if (e1 < LAND_MIN) step += 40; // вода — нежелательно
        if (e1 > 0.85) step += 15; // горы — нежелательно
        const tentative = current.g + step;
        if (tentative < (gScore.get(nk) ?? Infinity)) {
          cameFrom.set(nk, ck);
          gScore.set(nk, tentative);
          open.push({ x: nx, y: ny, g: tentative, f: tentative + heuristic(nx, ny) });
        }
      }
    }
    if (!found) return null;
    const path = [];
    let k = keyOf(goal.x, goal.y);
    while (k !== undefined) {
      path.push({ x: ((k % GW) + 0.5) / GW * 100, y: (Math.floor(k / GW) + 0.5) / GH * 100 });
      k = cameFrom.get(k);
    }
    path.reverse();
    path.unshift({ x: a.x, y: a.y });
    path.push({ x: b.x, y: b.y });
    // Упрощаем: оставляем каждый второй пункт
    return path.filter((_, i) => i === 0 || i === path.length - 1 || i % 2 === 0);
  }

  function generateRoads(seed, settlements) {
    if (!Array.isArray(settlements) || settlements.length < 2) return [];
    const terrain = createTerrain(seed);
    const GW = 40;
    const GH = 25;
    const grid = [];
    for (let y = 0; y < GH; y++) {
      for (let x = 0; x < GW; x++) grid.push(terrain.sample((x + 0.5) / GW, (y + 0.5) / GH));
    }
    const elevAt = (x, y) => grid[y * GW + x];
    // Каждый посёлок соединяем с двумя ближайшими, без дублей пар
    const pairs = new Set();
    const edges = [];
    settlements.forEach((s, i) => {
      const nearest = settlements
        .map((o, j) => ({ j, d: Math.hypot(o.x - s.x, o.y - s.y) }))
        .filter((o) => o.j !== i)
        .sort((a, b) => a.d - b.d)
        .slice(0, 2);
      for (const n of nearest) {
        const key = i < n.j ? `${i}-${n.j}` : `${n.j}-${i}`;
        if (!pairs.has(key)) {
          pairs.add(key);
          edges.push([i, n.j]);
        }
      }
    });
    const roads = [];
    for (const [a, b] of edges) {
      const path = findPath(elevAt, GW, GH, settlements[a], settlements[b]);
      if (path) roads.push(path);
    }
    return roads;
  }

  return {
    MAP_W,
    MAP_H,
    LAND_MIN,
    mulberry32,
    createTerrain,
    isLand,
    generateMapLocations,
    createWarp,
    warpPoint,
    nearestRegion,
    generateSettlementLayout,
    generateRoads,
    distToPolyline,
    roadsOverlap,
    polylineIntersections,
  };
});
