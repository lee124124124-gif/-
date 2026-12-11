// 데이터 비교·병합 도구 (화면·서버와 무관한 순수 함수 모음).
//
// 왜 필요한가: 예전에는 "서버 내용으로 이 기기를 통째로 덮어쓰기 / 이 기기 내용으로 서버를 통째로
// 덮어쓰기" 두 가지뿐이라, 서버 연결이 끊긴 동안 쌓인 기록이나 다른 기기에서 동시에 고친 기록이
// 덮어쓰기 한 번에 사라질 수 있었다. 여기서는 데이터를 "기록 단위"(학급 1개, 시간표 칸 1개,
// 한 칸·한 날짜의 교체 기록, 교체일지 1건)로 쪼개 비교하고, 서로 다른 쪽에서 생긴 변경을 합친다.
const SyncMerge = (() => {
  const SEP = '\u0001';

  function asArray(v) {
    if (Array.isArray(v)) return v;
    if (v && typeof v === 'object') return Object.keys(v).sort((a, b) => a - b).map(k => v[k]);
    return [];
  }

  function each(obj, fn) {
    if (obj && typeof obj === 'object') Object.keys(obj).forEach(k => fn(k, obj[k]));
  }

  // 비교용 문자열. Firebase는 null·빈 배열·빈 객체를 저장하지 않고, 객체 키 순서도 바꿔서
  // 돌려준다. 내용이 같은데 그런 차이 때문에 "다르다"고 판단하지 않도록, 그런 값은 없는 것으로
  // 치고(빈 문자열 반환) 키는 정렬해서 만든다.
  function canon(v) {
    if (v === null || v === undefined) return '';
    if (Array.isArray(v)) {
      const parts = v.map(canon);
      return parts.length ? '[' + parts.join(',') + ']' : '';
    }
    if (typeof v === 'object') {
      const parts = [];
      Object.keys(v).sort().forEach(k => {
        const c = canon(v[k]);
        if (c !== '') parts.push(JSON.stringify(k) + ':' + c);
      });
      return parts.length ? '{' + parts.join(',') + '}' : '';
    }
    return JSON.stringify(v);
  }

  // 화면에서 고르는 학급(activeClassId)은 기기마다 따로 쓰는 값이라 "데이터가 바뀌었는가" 판단에서 뺀다.
  function dataCanon(state) {
    if (!state || typeof state !== 'object') return '';
    const { activeClassId, syncRev, ...rest } = state;
    return canon(rest);
  }

  function idOf(item) {
    return (item && item.id) ? String(item.id) : canon(item);
  }

  // 상태 → { 기록키: 값 } 목록
  function flatten(s) {
    const m = new Map();
    if (!s || typeof s !== 'object') return m;
    each(s.settings, (k, v) => m.set(['settings', k].join(SEP), v));
    asArray(s.classes).forEach(c => { if (c) m.set(['classes', idOf(c)].join(SEP), c); });
    each(s.timetables, (cid, t) => each(t, (cell, v) => m.set(['timetables', cid, cell].join(SEP), v)));
    each(s.swaps, (cid, cm) => each(cm, (cell, dm) => each(dm, (date, arr) =>
      m.set(['swaps', cid, cell, date].join(SEP), asArray(arr)))));
    asArray(s.logs).forEach(l => { if (l) m.set(['logs', idOf(l)].join(SEP), l); });
    return m;
  }

  // 순서 정보: 학급·일지는 배열이라 순서가 있다. 기준(primary) 쪽 순서를 먼저 따르고, 그쪽에
  // 없던 항목은 다른 쪽 순서대로 뒤에 붙인다.
  function hintsFrom(primary, secondary) {
    const ids = (s, key) => asArray(s && s[key]).map(idOf);
    const known = ['settings', 'classes', 'activeClassId', 'timetables', 'swaps', 'logs', 'syncRev'];
    const extras = {};
    each(primary, (k, v) => { if (!known.includes(k)) extras[k] = v; });
    return {
      classOrder: ids(primary, 'classes').concat(ids(secondary, 'classes')),
      logOrder: ids(primary, 'logs').concat(ids(secondary, 'logs')),
      activeClassId: primary && primary.activeClassId,
      extras
    };
  }

  function orderBy(list, order) {
    const pos = new Map();
    order.forEach((id, i) => { if (!pos.has(id)) pos.set(id, i); });
    const p = x => (pos.has(idOf(x)) ? pos.get(idOf(x)) : Infinity);
    return list.slice().sort((a, b) => p(a) - p(b));
  }

  // { 기록키: 값 } 목록 → 상태
  function unflatten(m, hints) {
    const s = { settings: {}, classes: [], activeClassId: null, timetables: {}, swaps: {}, logs: [] };
    const classes = [], logs = [];
    m.forEach((v, key) => {
      if (canon(v) === '') return;
      const p = key.split(SEP);
      if (p[0] === 'settings') s.settings[p[1]] = v;
      else if (p[0] === 'classes') classes.push(v);
      else if (p[0] === 'timetables') {
        if (!s.timetables[p[1]]) s.timetables[p[1]] = {};
        s.timetables[p[1]][p[2]] = v;
      } else if (p[0] === 'swaps') {
        const cm = s.swaps[p[1]] = s.swaps[p[1]] || {};
        const dm = cm[p[2]] = cm[p[2]] || {};
        dm[p[3]] = v;
      } else if (p[0] === 'logs') logs.push(v);
    });
    s.classes = orderBy(classes, hints.classOrder || []);
    s.classes.forEach(c => {
      if (!s.timetables[c.id]) s.timetables[c.id] = {};
      if (!s.swaps[c.id]) s.swaps[c.id] = {};
    });
    // 일지는 최신순(앱이 새 일지를 맨 앞에 넣는 순서와 같다). 만든 시각이 같거나 없으면 기존 순서대로.
    const ordered = orderBy(logs, hints.logOrder || []);
    const pos = new Map(ordered.map((l, i) => [l, i]));
    s.logs = ordered.sort((a, b) => ((b.createdAt || 0) - (a.createdAt || 0)) || (pos.get(a) - pos.get(b)));
    const ids = s.classes.map(c => c.id);
    s.activeClassId = ids.includes(hints.activeClassId) ? hints.activeClassId : (ids[0] || null);
    Object.assign(s, hints.extras || {});
    return s;
  }

  // 같은 기록이 양쪽에서 서로 다르게 바뀌었을 때, 한쪽을 버리지 않고 안쪽 항목까지 합친다.
  //  - 교체일지: 기준 쪽 일지에 다른 쪽에만 있는 행(id 기준)을 덧붙인다.
  //  - 교체 기록(한 칸·한 날짜의 교체 순서): 기준 쪽 뒤에 다른 쪽에만 있는 교체(id 기준)를 덧붙인다.
  //  - 그 밖의 것(시간표 칸, 학급 이름, 설정): 기준 쪽 값을 쓴다.
  function combine(key, primary, secondary) {
    const kind = key.split(SEP)[0];
    if (kind === 'logs' && primary && secondary) {
      const rows = asArray(primary.rows);
      const have = new Set(rows.map(idOf));
      const extra = asArray(secondary.rows).filter(r => !have.has(idOf(r)));
      return extra.length ? { ...primary, rows: rows.concat(extra) } : primary;
    }
    if (kind === 'swaps') {
      const a = asArray(primary);
      const have = new Set(a.map(idOf));
      const extra = asArray(secondary).filter(r => !have.has(idOf(r)));
      return extra.length ? a.concat(extra) : a;
    }
    return primary;
  }

  // 3방향 병합. base = 이 기기가 마지막으로 서버와 맞춰 둔 상태, local = 지금 이 기기, remote = 지금 서버.
  // 한쪽에서만 바뀐 기록은 바뀐 쪽을 따르고(지운 것도 그대로 반영), 양쪽에서 모두 바뀐 기록은
  // 남아 있는 쪽을 우선하며 둘 다 남아 있으면 내용을 합친다 → 어느 쪽 기록도 사라지지 않는다.
  function merge3(base, local, remote) {
    const B = flatten(base), L = flatten(local), R = flatten(remote);
    const keys = new Set([...B.keys(), ...L.keys(), ...R.keys()]);
    const out = new Map();
    let conflicts = 0;
    keys.forEach(k => {
      const lv = L.get(k), rv = R.get(k);
      const b = canon(B.get(k)), l = canon(lv), r = canon(rv);
      let pick;
      if (l === r) pick = lv;
      else if (l === b) pick = rv;      // 이 기기는 그대로 → 서버 쪽 변경을 따른다
      else if (r === b) pick = lv;      // 서버는 그대로 → 이 기기 변경을 따른다
      else {                            // 양쪽 모두 바뀜
        conflicts++;
        if (l === '') pick = rv;
        else if (r === '') pick = lv;
        else pick = combine(k, lv, rv);
      }
      if (canon(pick) !== '') out.set(k, pick);
    });
    return { state: unflatten(out, hintsFrom(local, remote)), conflicts };
  }

  // 합집합. primary(지금 내용)를 그대로 두고, secondary(보관본)에만 있는 기록을 더한다.
  // 양쪽에 다 있는데 내용이 다르면 primary를 따르되, 일지의 행·교체 기록은 빠진 것만 덧붙인다.
  function union(primary, secondary) {
    const P = flatten(primary), S = flatten(secondary);
    const out = new Map(P);
    let added = 0;
    S.forEach((sv, k) => {
      if (canon(sv) === '') return;
      const pv = P.get(k);
      if (canon(pv) === '') { out.set(k, sv); added++; return; }
      const merged = combine(k, pv, sv);
      if (canon(merged) !== canon(pv)) { out.set(k, merged); added++; }
    });
    return { state: unflatten(out, hintsFrom(primary, secondary)), added };
  }

  // union(primary, secondary)이 실제로 더하게 될 기록(primary에 없는 기록, 또는 일지의 빠진 행·
  // 빠진 교체)을 사람이 읽을 수 있게 요약한다. 단지 옛 버전이라 내용만 다른 기록은 합쳐도 바뀌는 게
  // 없으므로 세지 않는다.
  function describeMissing(primary, secondary) {
    const P = flatten(primary), S = flatten(secondary);
    const res = { total: 0, missing: 0, differ: 0, logs: [], swaps: 0, cells: 0, classes: [] };
    S.forEach((sv, k) => {
      if (canon(sv) === '') return;
      const pv = P.get(k);
      const isMissing = canon(pv) === '';
      if (!isMissing && canon(combine(k, pv, sv)) === canon(pv)) return;
      res.total++;
      if (isMissing) res.missing++; else res.differ++;
      const kind = k.split(SEP)[0];
      if (kind === 'logs') {
        const rows = asArray(sv.rows);
        res.logs.push({
          date: sv.periodStart || (rows[0] && rows[0].date) || '',
          teacher: sv.absentTeacher || '',
          reason: sv.reason || '',
          rows: rows.length,
          isNew: isMissing
        });
      } else if (kind === 'swaps') res.swaps++;
      else if (kind === 'timetables') res.cells++;
      else if (kind === 'classes') res.classes.push(sv.name || '');
    });
    res.logs.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    return res;
  }

  function counts(s) {
    const m = flatten(s);
    const c = { classes: 0, cells: 0, swaps: 0, logs: 0, rows: 0 };
    m.forEach((v, k) => {
      const kind = k.split(SEP)[0];
      if (kind === 'classes') c.classes++;
      else if (kind === 'timetables') c.cells++;
      else if (kind === 'swaps') c.swaps += asArray(v).length;
      else if (kind === 'logs') { c.logs++; c.rows += asArray(v.rows).length; }
    });
    return c;
  }

  function hasData(s) {
    return !!s && (asArray(s.classes).length > 0 || asArray(s.logs).length > 0);
  }

  return { canon, dataCanon, flatten, merge3, union, describeMissing, counts, hasData };
})();
