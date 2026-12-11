// 여러 PC/브라우저 간 실시간 동기화 + 기록 보호. Firebase Realtime Database에 "작업 코드"(workspace code)
// 단위로 전체 데이터를 저장/구독한다.
//
// 기본 동작: 아무 설정 없이 사이트에 접속하기만 하면 공용 작업공간(DEFAULT_WORKSPACE)에 자동으로
// 연결되어, 접속하는 모든 기기가 같은 시간표를 실시간으로 함께 본다. 코드 입력·버튼 클릭이 필요 없다.
// 대신 이 사이트 주소를 아는 사람은 누구나 같은 데이터를 보고 수정할 수 있다(사용자가 이 방식을
// 명시적으로 선택함 — 로그인 없이 "어느 PC에서 열어도 그대로"를 만들려면 이 방법뿐이다).
//
// ── 기록이 사라지지 않게 하는 장치 ──────────────────────────────────────────────────────────
// (2026-12에 Firebase 규칙이 만료돼 두 달 가까이 서버 저장이 조용히 실패했고, 그 사이 기록이 남아
//  있던 브라우저 프로필이 지워지면서 기록을 잃은 일이 있었다. 아래는 그 재발을 막기 위한 것이다.)
//  1. 버전 번호(syncRev): 서버 데이터에 버전 번호를 붙이고, "내가 마지막으로 본 버전" 위에서만
//     저장한다(트랜잭션). 그 사이 다른 기기가 바꿨다면 덮어쓰지 않고 3방향 병합(SyncMerge.merge3)
//     후 다시 저장한다 → 오래된 탭·오프라인이던 기기가 다른 기기의 기록을 덮어쓰지 못한다.
//  2. 못 올린 변경 보존: 서버와 마지막으로 맞춘 상태(base)를 이 기기에 저장해 두고, 지금 내용이 그와
//     다르면 "아직 못 올린 변경"으로 본다. 연결이 돌아오면 자동으로 올린다(예전에는 다시 연결되는
//     순간 서버 내용으로 덮어써져 사라졌다).
//  3. 눈에 보이는 경고: 서버 저장이 실패하거나 연결이 안 되면 화면 상단에 빨간/노란 띠를 띄운다
//     (예전에는 콘솔에만 찍혀 아무도 몰랐다). 30초마다 자동으로 다시 시도한다.
//  4. 지울 수 없는 기록 보관함: 저장이 성공하면 한 시간에 한 번 전체 상태를 서버의 history/에
//     보관하고, 학기말 초기화·가져오기·되돌리기·학급/일지 삭제·병합 직전에도 보관한다. Firebase 규칙이
//     "새로 쓰기만 허용, 덮어쓰기·삭제 금지"라 앱에서도, 주소를 아는 다른 사람도 지울 수 없다.
//     같은 내용을 이 기기(localStorage)에도 최근 몇 개 보관한다.
//  5. 이 기기에만 있던 기록: 새 버전으로 처음 접속했을 때 이 기기에 서버에 없는 기록이 있으면,
//     서버 내용으로 바꾸기 전에 따로 보관하고 "확인하고 합치기"를 안내한다.
const SyncUI = (() => {
  const WORKSPACE_KEY = 'classSwapApp.workspaceCode';
  const DISABLED_KEY = 'classSwapApp.syncDisabled';
  const LEGACY_BACKUP_KEY = 'classSwapApp.localBackup'; // 예전 버전이 남긴 1회성 백업(읽기만 한다)
  const LOCAL_BACKUPS_KEY = 'classSwapApp.localBackups';
  const MAX_LOCAL_BACKUPS = 4; // "이 기기에만 있던 기록"(pinned)은 이 개수와 별개로 사용자가 처리할 때까지 남긴다
  // 코드 입력 없이 모든 기기가 자동으로 만나는 공용 작업공간 경로
  const DEFAULT_WORKSPACE = 'ljh-class-swap-main';
  const RETRY_MS = 30000;
  const CONNECT_WARN_MS = 15000;
  const firebaseConfig = {
    apiKey: "AIzaSyACVRIhkAWhGdsfzt3yVoqTdv1berWVlHA",
    authDomain: "class-change.firebaseapp.com",
    databaseURL: "https://class-change-default-rtdb.firebaseio.com",
    projectId: "class-change",
    storageBucket: "class-change.firebasestorage.app",
    messagingSenderId: "920854840948",
    appId: "1:920854840948:web:530725b082cd49c6e0f321"
  };

  let db = null;
  let code = null;
  let ref = null;
  let connRef = null;
  let base = null;        // 이 기기가 마지막으로 서버와 맞춘 상태(3방향 병합의 기준)
  let baseCanon = null;
  let baseRev = null;     // 그 상태의 서버 버전 번호. null이면 이 작업공간과 아직 한 번도 맞춘 적 없음
  let gotFirstValue = false;
  let inFlight = false;
  let pushTimer = null;
  let retryTimer = null;
  let online = false;
  let attachedAt = 0;
  let lastError = null;
  let lastSavedAt = null;
  let lastAutoSnapKey = null;
  let pinnedInfo = { count: 0, records: 0 };
  let bannerDismissed = false;

  const enc = c => encodeURIComponent(c);
  const plain = s => JSON.parse(JSON.stringify(s));
  const syncKey = name => `classSwapApp.sync.${code}.${name}`;
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

  function genCode() {
    // 헷갈리는 문자(0/O, 1/I)는 빼고, 사람이 손으로 옮겨 적기 쉬운 8자리 코드를 만든다.
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let s = '';
    for (let i = 0; i < 8; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return s.slice(0, 4) + '-' + s.slice(4);
  }

  function ensureFirebase() {
    if (db) return db;
    const app = (firebase.apps && firebase.apps.length) ? firebase.apps[0] : firebase.initializeApp(firebaseConfig);
    db = firebase.database(app);
    return db;
  }

  function fmtTime(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function countsText(c) {
    if (!c) return '';
    return `학급 ${c.classes || 0} · 시간표 ${c.cells || 0}칸 · 교체 ${c.swaps || 0}건 · 일지 ${c.logs || 0}건(${c.rows || 0}행)`;
  }

  function showToast(msg) {
    const toast = document.getElementById('toast');
    if (!toast) return;
    toast.textContent = msg;
    toast.classList.add('active');
    clearTimeout(showToast.t);
    showToast.t = setTimeout(() => toast.classList.remove('active'), 7000);
  }

  function downloadJson(obj, filename) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function rerenderAll() {
    TimetableUI.renderBase();
    TimetableUI.renderDaily();
    const logsPanel = document.getElementById('panel-logs');
    if (logsPanel && logsPanel.classList.contains('active')) SwapLog.renderList();
  }

  function rerenderIfIdle() {
    if (ModalUI.isOpen()) return; // 사용자가 뭔가 입력 중일 수 있으니 모달이 열려있으면 화면을 건드리지 않는다
    rerenderAll();
  }

  // ── 이 기기 보관본(localStorage) ─────────────────────────────────────────────

  function readLocalBackups() {
    try {
      const v = JSON.parse(localStorage.getItem(LOCAL_BACKUPS_KEY) || '[]');
      return Array.isArray(v) ? v : [];
    } catch (e) { return []; }
  }

  function writeLocalBackups(list) {
    const pinned = list.filter(e => e.pinned);
    let others = list.filter(e => !e.pinned).sort((a, b) => b.at - a.at).slice(0, MAX_LOCAL_BACKUPS);
    // 저장 공간이 모자라면 오래된 일반 보관본부터 하나씩 뺀다.
    for (;;) {
      try {
        localStorage.setItem(LOCAL_BACKUPS_KEY, JSON.stringify(pinned.concat(others)));
        break;
      } catch (e) {
        if (!others.length) { console.warn('이 기기 보관 공간이 부족합니다', e); break; }
        others = others.slice(0, -1);
      }
    }
    refreshPinnedInfo();
  }

  function refreshPinnedInfo() {
    const pinned = readLocalBackups().filter(e => e.pinned);
    pinnedInfo = { count: pinned.length, records: pinned.reduce((n, e) => n + ((e.diff && e.diff.total) || 0), 0) };
  }

  function addLocalBackup(reason, stateObj, extra) {
    const entry = Object.assign({ id: uid(), at: Date.now(), reason, counts: SyncMerge.counts(stateObj), state: plain(stateObj) }, extra || {});
    writeLocalBackups([entry].concat(readLocalBackups()));
    return entry;
  }

  function readLegacyBackup() {
    try {
      const raw = localStorage.getItem(LEGACY_BACKUP_KEY);
      if (!raw) return null;
      const st = JSON.parse(raw);
      if (!SyncMerge.hasData(st)) return null;
      return { id: 'legacy', at: 0, reason: '예전 버전이 남긴 이 기기 백업(처음 동기화될 때의 내용)', counts: SyncMerge.counts(st), state: st };
    } catch (e) { return null; }
  }

  // ── 서버 기록 보관함(history/ — 새로 쓰기만 되고 지울 수 없음) ────────────────────

  function stampKey(withSeconds) {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    const day = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
    if (!withSeconds) return `${day}-${p(d.getHours())}`;
    return `${day}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`;
  }

  function writeHistory(key, reason, stateObj) {
    if (!db || !code) return Promise.resolve(false);
    const meta = Object.assign({ at: Date.now(), reason }, SyncMerge.counts(stateObj));
    return db.ref(`history/${enc(code)}/${key}`).set(Object.assign({}, meta, { state: plain(stateObj) }))
      .then(() => db.ref(`historyIndex/${enc(code)}/${key}`).set(meta))
      .then(() => true)
      .catch(err => { console.warn('서버 기록 보관함 저장 실패', key, err && err.code); return false; });
  }

  // 데이터를 크게 바꾸기 직전에 부른다. 지금 상태를 이 기기와 서버 보관함 양쪽에 남긴다.
  function protect(reason, stateObj) {
    const snap = plain(stateObj || Store.get());
    if (!SyncMerge.hasData(snap)) return Promise.resolve(false);
    addLocalBackup(reason, snap);
    return writeHistory(stampKey(true), reason, snap);
  }

  // 저장이 성공할 때마다 부르지만, 한 시간에 한 번만 실제로 보관한다(같은 시간대 키는 서버가 덮어쓰기를 거부).
  function autoSnapshot(stateObj) {
    const key = stampKey(false);
    if (lastAutoSnapKey === key) return;
    lastAutoSnapKey = key;
    writeHistory(key, '자동 보관(1시간마다)', stateObj);
  }

  // ── 동기화 기준(base) ────────────────────────────────────────────────────────

  function loadBase() {
    base = null; baseCanon = null; baseRev = null;
    try {
      const raw = localStorage.getItem(syncKey('base'));
      const rev = localStorage.getItem(syncKey('rev'));
      if (raw !== null && rev !== null) {
        base = JSON.parse(raw);
        baseCanon = SyncMerge.dataCanon(base);
        baseRev = Number(rev);
      }
    } catch (e) { base = null; baseCanon = null; baseRev = null; }
  }

  function setBase(stateObj, rev) {
    base = plain(stateObj);
    baseCanon = SyncMerge.dataCanon(base);
    baseRev = rev;
    try {
      localStorage.setItem(syncKey('base'), JSON.stringify(base));
      localStorage.setItem(syncKey('rev'), String(rev));
    } catch (e) { console.warn('동기화 기준을 이 기기에 저장하지 못했습니다(저장 공간 부족)', e); }
  }

  // 서버에 아직 올라가지 않은 변경이 이 기기에 있는가
  function isDirty() {
    const s = Store.get();
    if (baseCanon === null) return SyncMerge.hasData(s);
    return SyncMerge.dataCanon(s) !== baseCanon;
  }

  // ── 서버에서 받은 값 처리 ────────────────────────────────────────────────────

  function adoptRemote(rState, rev) {
    const keep = Store.getActiveClassId(); // 고르고 있던 학급은 기기마다 유지
    const next = Object.assign({}, rState);
    if (keep && (next.classes || []).some(c => c.id === keep)) next.activeClassId = keep;
    Store.applyRemoteState(next);
    setBase(Store.get(), rev);
    rerenderIfIdle();
  }

  // 새 버전으로 이 작업공간에 처음 접속: 이 기기에 서버에 없는 기록이 있으면 따로 보관하고 안내한다.
  function firstContact(rState, rev) {
    const local = plain(Store.get());
    if (SyncMerge.hasData(local)) {
      const d = SyncMerge.describeMissing(rState, local);
      if (d.total > 0) {
        addLocalBackup('이 기기에만 있던 기록', local, { pinned: true, diff: { total: d.total, missing: d.missing, differ: d.differ } });
        writeHistory(stampKey(true), '이 기기에만 있던 기록', local);
        bannerDismissed = false;
      }
    }
    adoptRemote(rState, rev);
  }

  // 이 기기에 못 올린 변경이 있는데 서버도 그 사이 바뀜 → 덮어쓰지 않고 합친 뒤 올린다.
  function mergeWithRemote(rState, rev) {
    const local = plain(Store.get());
    const result = SyncMerge.merge3(base, local, rState);
    const merged = result.state;
    if (result.conflicts > 0) {
      protect('동시 수정 병합 전(이 기기 내용)', local);
      protect('동시 수정 병합 전(서버 내용)', rState);
    }
    if (local.activeClassId && merged.classes.some(c => c.id === local.activeClassId)) merged.activeClassId = local.activeClassId;
    Store.applyRemoteState(merged);
    setBase(rState, rev);
    rerenderIfIdle();
    schedulePush(0);
    if (result.conflicts > 0) {
      showToast('다른 기기에서 같은 기록을 동시에 고쳐 양쪽 내용을 합쳤습니다. 합치기 전 내용은 🕘 기록 보관함에 있습니다.');
    }
  }

  function onRemoteValue(remote) {
    if (!remote) {
      // 서버가 비어 있음: 이 기기에 데이터가 있을 때만 채운다(빈 기기가 남의 내용을 지우는 일 방지)
      if (SyncMerge.hasData(Store.get())) schedulePush(0);
      return;
    }
    const rev = typeof remote.syncRev === 'number' ? remote.syncRev : 0;
    const rest = Object.assign({}, remote);
    delete rest.syncRev;
    const rState = Store.normalize(rest);
    const rCanon = SyncMerge.dataCanon(rState);

    if (baseRev !== null && rev === baseRev && rCanon === baseCanon) {
      // 서버는 이 기기가 아는 그대로 → 이 기기에 못 올린 변경이 있으면 올린다
      if (isDirty()) schedulePush(0);
      return;
    }
    if (SyncMerge.dataCanon(Store.get()) === rCanon) { setBase(Store.get(), rev); return; } // 내용이 이미 같음
    if (base === null) { firstContact(rState, rev); return; }
    if (!isDirty()) { adoptRemote(rState, rev); return; }
    mergeWithRemote(rState, rev);
  }

  // ── 서버로 저장 ──────────────────────────────────────────────────────────────

  function schedulePush(delay) {
    if (!ref) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(pushNow, delay == null ? 400 : delay);
  }

  function pushNow() {
    clearTimeout(pushTimer);
    if (!ref || !gotFirstValue || inFlight) return; // 진행 중인 저장이 끝나면 다시 확인한다
    if (!isDirty()) { setStatus(); return; }
    inFlight = true;
    setStatus();
    const myRef = ref;
    let sent = null;
    let sentRev = 0;
    myRef.transaction(cur => {
      const curRev = (cur && typeof cur.syncRev === 'number') ? cur.syncRev : 0;
      // 서버에 이 기기가 모르는 변경이 있으면 덮어쓰지 않고 중단 → 받은 값으로 병합 후 다시 시도.
      // 버전 번호만으로 판단하지 않고 내용도 비교한다(버전 번호를 모르는 예전 버전 탭이 써서
      // 번호가 0으로 돌아간 경우에도 엉뚱하게 "같은 버전"으로 착각하지 않도록).
      if (cur) {
        if (baseRev === null || curRev !== baseRev) return;
        const rest = Object.assign({}, cur);
        delete rest.syncRev;
        if (SyncMerge.dataCanon(Store.normalize(rest)) !== baseCanon) return;
      }
      sent = plain(Store.get());
      sentRev = curRev + 1;
      return Object.assign({}, sent, { syncRev: sentRev });
    }, (err, committed, snap) => {
      inFlight = false;
      if (myRef !== ref) return;
      if (err) { onError(err); return; }
      lastError = null;
      if (committed) {
        setBase(sent, sentRev);
        lastSavedAt = Date.now();
        autoSnapshot(sent);
      } else if (snap) {
        onRemoteValue(snap.val());
      }
      if (isDirty()) schedulePush(committed ? 0 : 300);
      setStatus();
    }, false).catch(() => { /* 실패 처리는 위 콜백(onError)에서 이미 함 */ });
  }

  function onError(err) {
    console.error('동기화 오류', err);
    lastError = err || new Error('알 수 없는 오류');
    setStatus();
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { if (code) attach(code); }, RETRY_MS);
  }

  function errorText(err) {
    const c = String((err && (err.code || err.message)) || '').toLowerCase();
    if (c.includes('permission')) return '서버가 접근을 거부했습니다(Firebase 규칙을 확인해야 합니다)';
    if (c.includes('disconnect') || c.includes('network')) return '인터넷 연결 문제';
    return (err && err.message) || '알 수 없는 오류';
  }

  // ── 연결 ─────────────────────────────────────────────────────────────────────

  function detach() {
    if (ref) ref.off();
    if (connRef) connRef.off();
    ref = null; connRef = null; code = null;
    gotFirstValue = false; inFlight = false;
    clearTimeout(pushTimer); clearTimeout(retryTimer);
    base = null; baseCanon = null; baseRev = null;
    setStatus();
  }

  function attach(newCode, onFirstValue) {
    const keepError = lastError;
    detach();
    lastError = keepError; // 다시 시도하는 동안에도 경고 띠가 깜빡이지 않도록 유지
    code = newCode;
    localStorage.setItem(WORKSPACE_KEY, code);
    ensureFirebase();
    loadBase();
    lastAutoSnapKey = null;
    attachedAt = Date.now();
    const myRef = ref = db.ref('workspaces/' + enc(code));
    myRef.on('value', snap => {
      if (myRef !== ref) return;
      const remote = snap.val();
      const first = !gotFirstValue;
      gotFirstValue = true;
      lastError = null;
      clearTimeout(retryTimer);
      if (first && onFirstValue && onFirstValue(remote) === false) return;
      try { onRemoteValue(remote); } catch (e) { console.error('동기화 처리 오류', e); }
      setStatus();
    }, err => {
      if (myRef !== ref) return;
      gotFirstValue = false; // 구독이 끊겼으니 다시 연결될 때까지 서버로 올리지 않는다(이 기기에는 그대로 저장됨)
      onError(err);
    });
    connRef = db.ref('.info/connected');
    connRef.on('value', s => {
      online = !!s.val();
      setStatus();
      if (online && gotFirstValue && isDirty()) schedulePush(0);
    });
    setTimeout(setStatus, CONNECT_WARN_MS + 500);
    setStatus();
  }

  function createNew() {
    const newCode = genCode();
    attach(newCode); // 새 코드의 서버 자리는 비어 있으므로 첫 값을 받는 즉시 이 기기 내용으로 채워진다
    return newCode;
  }

  function connectExisting(existingCode) {
    attach(existingCode.trim(), (remote) => {
      if (!remote) {
        alert('그 코드로 저장된 데이터를 찾을 수 없습니다. 코드를 다시 확인해주세요.');
        detach();
        localStorage.removeItem(WORKSPACE_KEY);
        return false;
      }
      return true;
    });
  }

  function disconnect() {
    if (!confirm('동기화를 끊을까요?\n\n이 기기에 있는 데이터는 그대로 남지만, 앞으로는 다른 기기와 자동으로 공유되지 않고 서버 기록 보관함에도 남지 않습니다.\n(이 기기에서만 꺼지며, 다시 켤 수 있습니다.)')) return;
    localStorage.removeItem(WORKSPACE_KEY);
    localStorage.setItem(DISABLED_KEY, '1');
    detach();
  }

  function reconnectDefault() {
    localStorage.removeItem(DISABLED_KEY);
    attach(DEFAULT_WORKSPACE);
  }

  // ── 상태 표시(헤더 버튼 + 상단 경고 띠) ──────────────────────────────────────

  function setStatus() {
    const btn = document.getElementById('btn-sync');
    const banner = document.getElementById('sync-banner');
    const dirty = !!code && gotFirstValue && isDirty();
    let label;
    let level = '';
    if (!code) label = '🔌 동기화 꺼짐';
    else if (lastError) { label = '⚠ 서버 저장 안 됨'; level = 'danger'; }
    else if (!gotFirstValue) label = '⏳ 연결 중';
    else if (!online && dirty) { label = '📴 오프라인'; level = 'warn'; }
    else if (inFlight || dirty) label = '⏳ 저장 중';
    else label = '✅ 저장됨';
    if (btn) {
      btn.textContent = label;
      btn.classList.toggle('btn-sync-danger', level === 'danger');
      btn.classList.toggle('btn-sync-warn', level === 'warn');
      btn.title = lastSavedAt ? `마지막 서버 저장: ${fmtTime(lastSavedAt)}` : '';
    }
    if (!banner) return;

    const parts = [];
    if (code && lastError) {
      parts.push({
        cls: 'danger',
        html: `⚠ <b>서버에 저장되지 않고 있습니다.</b> 지금 입력하는 내용은 이 기기에만 남아 있어서, 브라우저 데이터가 지워지면 함께 사라집니다. 문제가 풀리면 자동으로 올라가지만, 그 전까지는 꼭 <b>파일로 백업</b>해 두세요.<br><small>원인: ${esc(errorText(lastError))} · 30초마다 다시 시도합니다</small>`,
        actions: [['backup-file', '⬇ 지금 파일로 백업'], ['retry', '다시 시도']]
      });
    } else if (code && !gotFirstValue && Date.now() - attachedAt > CONNECT_WARN_MS) {
      parts.push({
        cls: 'warn',
        html: '📴 서버에 연결하지 못하고 있습니다. 연결될 때까지 지금 입력하는 내용은 이 기기에만 저장됩니다.',
        actions: [['backup-file', '⬇ 파일로 백업']]
      });
    } else if (code && gotFirstValue && !online && dirty) {
      parts.push({
        cls: 'warn',
        html: '📴 인터넷 연결이 끊겨 변경 내용이 아직 서버에 올라가지 않았습니다. 연결되면 자동으로 올라갑니다.',
        actions: []
      });
    }
    if (pinnedInfo.count && !bannerDismissed) {
      parts.push({
        cls: 'info',
        html: `💾 이 기기에만 있던 기록(서버에 없거나 서버와 다른 기록 <b>${pinnedInfo.records}건</b>)을 지우지 않고 따로 보관해 두었습니다. 확인한 뒤 서버 기록에 합칠 수 있습니다.`,
        actions: [['open-history', '확인하고 합치기'], ['dismiss', '나중에']]
      });
    }
    banner.hidden = parts.length === 0;
    banner.innerHTML = parts.map(p => `
      <div class="sync-banner-item sync-banner-${p.cls}">
        <div class="sync-banner-text">${p.html}</div>
        ${p.actions.length ? `<div class="sync-banner-actions">${p.actions.map(([a, t]) => `<button class="btn btn-xs" data-banner-action="${a}">${t}</button>`).join('')}</div>` : ''}
      </div>`).join('');
  }

  function onBannerClick(e) {
    const btn = e.target.closest('[data-banner-action]');
    if (!btn) return;
    const action = btn.dataset.bannerAction;
    if (action === 'backup-file') {
      const exp = document.getElementById('btn-export');
      if (exp) exp.click();
    } else if (action === 'retry') {
      if (code) attach(code);
    } else if (action === 'open-history') {
      openHistoryModal();
    } else if (action === 'dismiss') {
      bannerDismissed = true;
      setStatus();
    }
  }

  // ── 기록 보관함 화면 ─────────────────────────────────────────────────────────

  function openHistoryModal() {
    const locals = readLocalBackups().sort((a, b) => (b.pinned - a.pinned) || (b.at - a.at));
    const legacy = readLegacyBackup();
    if (legacy) locals.push(legacy);
    renderHistory(locals, null, null);
    if (!code || !db) { renderHistory(locals, [], 'off'); return; }
    db.ref(`historyIndex/${enc(code)}`).orderByKey().limitToLast(150).once('value')
      .then(snap => {
        const list = [];
        snap.forEach(ch => { list.push(Object.assign({ key: ch.key }, ch.val())); });
        list.reverse();
        renderHistory(locals, list, null);
      })
      .catch(err => renderHistory(locals, [], err));
  }

  function renderHistory(locals, serverList, serverErr) {
    const row = (src, id, at, reason, counts, pinned) => `
      <div class="history-row${pinned ? ' history-row-pinned' : ''}">
        <div class="history-info">
          <div class="history-title">${at ? esc(fmtTime(at)) + ' · ' : ''}${esc(reason || '')}</div>
          <div class="history-counts">${esc(countsText(counts))}</div>
        </div>
        <div class="history-actions">
          <button class="btn btn-xs btn-primary" data-h="merge" data-src="${src}" data-id="${esc(id)}">빠진 기록만 합치기</button>
          <button class="btn btn-xs" data-h="restore" data-src="${src}" data-id="${esc(id)}">이 상태로 되돌리기</button>
          <button class="btn btn-xs" data-h="file" data-src="${src}" data-id="${esc(id)}">⬇ 파일</button>
          ${src === 'local' && id !== 'legacy' ? `<button class="btn btn-xs btn-danger" data-h="delete" data-src="${src}" data-id="${esc(id)}">삭제</button>` : ''}
        </div>
      </div>`;

    let serverHtml;
    if (serverList === null) serverHtml = '<p class="sheet-hint">서버 보관함을 불러오는 중…</p>';
    else if (serverErr === 'off') serverHtml = '<p class="sheet-hint">동기화가 꺼져 있어 서버 보관함을 쓸 수 없습니다.</p>';
    else if (serverErr) {
      const denied = String(serverErr.code || serverErr.message || '').toLowerCase().includes('permission');
      serverHtml = denied
        ? '<p class="history-warn">⚠ 서버 기록 보관함이 아직 켜져 있지 않습니다. Firebase 콘솔 → Realtime Database → 규칙에 <code>history</code>·<code>historyIndex</code> 항목을 추가해야 합니다(README의 "Firebase 규칙" 참고).</p>'
        : `<p class="history-warn">서버 보관함을 불러오지 못했습니다: ${esc(serverErr.message || serverErr)}</p>`;
    } else if (!serverList.length) serverHtml = '<p class="sheet-hint">아직 보관된 기록이 없습니다. 저장이 성공하면 1시간마다 자동으로 쌓입니다.</p>';
    else serverHtml = serverList.map(e => row('server', e.key, e.at, e.reason, e, false)).join('');

    const html = `
      <div class="modal-header"><h3>🕘 기록 보관함</h3><button class="btn-close" data-close>✕</button></div>
      <div class="modal-body" id="history-modal">
        <p class="sheet-hint">지금 내용은 그대로 두고 보관본에만 있는 기록을 더하려면 <b>빠진 기록만 합치기</b>, 그 시점 상태로 통째로 돌아가려면 <b>이 상태로 되돌리기</b>를 누르세요. 어느 쪽이든 실행 직전의 지금 내용이 먼저 보관되므로 언제든 다시 돌아올 수 있습니다.</p>
        <h4 class="history-h">서버 기록 보관함 <small>(지워지지 않음 · 최근 150개)</small></h4>
        <div class="history-list">${serverHtml}</div>
        <h4 class="history-h">이 기기에 보관된 기록</h4>
        <div class="history-list">${locals.length ? locals.map(e => row('local', e.id, e.at, e.reason, e.counts, e.pinned)).join('') : '<p class="sheet-hint">없음</p>'}</div>
      </div>`;
    if (serverList !== null && !document.getElementById('history-modal')) return; // 그 사이 창을 닫았음
    ModalUI.open(html, 'modal-wide');
    document.getElementById('history-modal').addEventListener('click', e => {
      const b = e.target.closest('[data-h]');
      if (!b) return;
      historyAction(b.dataset.h, b.dataset.src, b.dataset.id, locals, serverList || []);
    });
  }

  function loadEntry(src, id, locals) {
    if (src === 'local') {
      const e = locals.find(x => x.id === id);
      return e ? Promise.resolve({ entry: e, state: Store.normalize(e.state) }) : Promise.reject(new Error('보관본을 찾을 수 없습니다.'));
    }
    return db.ref(`history/${enc(code)}/${id}`).once('value').then(s => {
      const v = s.val();
      if (!v || !v.state) throw new Error('보관본을 찾을 수 없습니다.');
      return { entry: { id, at: v.at, reason: v.reason }, state: Store.normalize(v.state) };
    });
  }

  function historyAction(action, src, id, locals) {
    if (action === 'delete') {
      if (!confirm('이 기기에 보관된 이 기록을 삭제할까요?\n(서버 기록 보관함에 있는 기록은 지워지지 않습니다)')) return;
      writeLocalBackups(readLocalBackups().filter(e => e.id !== id));
      setStatus();
      openHistoryModal();
      return;
    }
    loadEntry(src, id, locals).then(({ entry, state }) => {
      const when = entry.at ? fmtTime(entry.at) : '예전 버전';
      if (action === 'file') {
        downloadJson(state, `수업교체앱_보관본_${when.replace(/[: ]/g, '-')}.json`);
      } else if (action === 'restore') {
        if (!confirm(`${when} (${entry.reason}) 상태로 되돌릴까요?\n\n지금 내용은 되돌리기 직전에 기록 보관함에 먼저 저장되므로, 필요하면 다시 돌아올 수 있습니다.`)) return;
        protect('되돌리기 전');
        Store.importState(JSON.stringify(state));
        unpin(src, id);
        ModalUI.close();
        rerenderAll();
        showToast(`${when} 상태로 되돌렸습니다.`);
      } else if (action === 'merge') {
        confirmMerge(src, id, entry, state);
      }
    }).catch(err => alert('보관본을 불러오지 못했습니다: ' + (err.message || err)));
  }

  function unpin(src, id) {
    if (src !== 'local') return;
    const list = readLocalBackups();
    const e = list.find(x => x.id === id);
    if (e && e.pinned) { e.pinned = false; writeLocalBackups(list); setStatus(); }
  }

  function confirmMerge(src, id, entry, state) {
    const cur = plain(Store.get());
    const d = SyncMerge.describeMissing(cur, state);
    if (d.total === 0) {
      alert('합칠 기록이 없습니다. 이 보관본의 기록은 이미 지금 내용에 모두 들어 있습니다.');
      unpin(src, id);
      return;
    }
    const logLines = d.logs.slice(0, 60).map(l =>
      `<li>${esc(l.date)} · ${esc(l.teacher)} · ${esc(l.reason)} · ${l.rows}행 ${l.isNew ? '<span class="tag-new">새 일지</span>' : '<span class="tag-diff">빠진 행 추가</span>'}</li>`).join('');
    const html = `
      <div class="modal-header"><h3>빠진 기록 합치기</h3><button class="btn-close" data-close>✕</button></div>
      <div class="modal-body">
        <p class="sheet-hint">${esc(entry.at ? fmtTime(entry.at) : '예전 버전')} · ${esc(entry.reason)}</p>
        <p>지금 내용에 없는 기록을 아래와 같이 더합니다. <b>지금 있는 기록은 지우거나 바꾸지 않습니다.</b>
           (일지에 빠진 행이 있으면 그 행만 덧붙입니다)</p>
        <ul class="merge-summary">
          ${d.logs.length ? `<li>교체일지 ${d.logs.length}건</li>` : ''}
          ${d.swaps ? `<li>교체 기록 ${d.swaps}곳(칸·날짜)</li>` : ''}
          ${d.cells ? `<li>기본 시간표 ${d.cells}칸</li>` : ''}
          ${d.classes.length ? `<li>학급: ${esc(d.classes.join(', '))}</li>` : ''}
        </ul>
        ${logLines ? `<details open><summary>교체일지 목록</summary><ul class="merge-logs">${logLines}</ul>${d.logs.length > 60 ? `<p class="sheet-hint">…외 ${d.logs.length - 60}건</p>` : ''}</details>` : ''}
        <p class="sheet-hint">⚠ 이미 일부러 지운 기록이 보관본에 남아 있었다면 다시 나타날 수 있습니다. 합친 뒤에도 마음에 들지 않으면 기록 보관함의 "합치기 전" 항목으로 되돌릴 수 있습니다.</p>
      </div>
      <div class="modal-footer">
        <button class="btn" data-close>취소</button>
        <button class="btn btn-primary" id="btn-do-merge">합치기</button>
      </div>`;
    ModalUI.open(html, 'modal-wide');
    document.getElementById('btn-do-merge').addEventListener('click', () => {
      protect('합치기 전');
      const result = SyncMerge.union(plain(Store.get()), state);
      Store.importState(JSON.stringify(result.state));
      unpin(src, id);
      ModalUI.close();
      rerenderAll();
      showToast(`기록 ${result.added}건을 합쳤습니다.`);
    });
  }

  // ── 동기화 설정 창 ───────────────────────────────────────────────────────────

  function openModal() {
    const saved = lastSavedAt ? `마지막 서버 저장: ${fmtTime(lastSavedAt)}` : '';
    const html = code ? `
      <div class="modal-header"><h3>🔗 여러 기기 동기화</h3><button class="btn-close" data-close>✕</button></div>
      <div class="modal-body">
        ${code === DEFAULT_WORKSPACE ? `
          <p class="sheet-current"><strong>자동 동기화가 켜져 있습니다.</strong></p>
          <p class="sheet-hint">이 사이트에 접속하는 모든 기기가 코드 입력 없이 자동으로 같은 시간표·교체 기록을
          함께 봅니다. 어느 PC에서 수정하든 다른 PC 화면에도 바로 반영됩니다.<br><br>
          ⚠ 이 사이트 주소를 아는 사람은 누구나 같은 내용을 보고 수정할 수 있으니, 주소 공유에 주의하세요.</p>
        ` : `
          <p class="sheet-current">현재 작업 코드: <strong>${esc(code)}</strong></p>
          <p class="sheet-hint">이 코드를 입력한 기기끼리만 실시간으로 같은 내용을 함께 봅니다.</p>
        `}
        <p class="sheet-hint">상태: ${esc(document.getElementById('btn-sync').textContent)} ${esc(saved)}</p>
        <button class="btn btn-block" id="btn-sync-history">🕘 기록 보관함 열기</button>
        <button class="btn btn-danger btn-block" id="btn-sync-disconnect">이 기기에서 동기화 끄기</button>
      </div>
    ` : `
      <div class="modal-header"><h3>🔗 여러 기기 동기화</h3><button class="btn-close" data-close>✕</button></div>
      <div class="modal-body">
        <p class="sheet-hint">현재 이 기기는 동기화가 꺼져 있어 데이터가 이 기기에만 저장됩니다.</p>
        <button class="btn btn-primary btn-block" id="btn-sync-default">자동 동기화 다시 켜기</button>
        <p class="sheet-hint" style="margin-top:14px;">또는 특정 기기끼리만 공유하는 별도 코드를 쓸 수도 있습니다.</p>
        <button class="btn btn-block" id="btn-sync-new">새 작업 코드 만들고 이 기기 데이터로 시작</button>
        <label style="margin-top:14px;display:block;">다른 기기에서 만든 코드 입력
          <input type="text" id="f-sync-code" placeholder="예: AB3D-4KXZ">
        </label>
        <button class="btn btn-block" id="btn-sync-join" style="margin-top:6px;">그 코드로 연결</button>
        <p class="sheet-hint">기존 코드로 연결하면 화면은 그 코드에 저장된 내용으로 바뀝니다. 이 기기에만 있던 기록은 지우지 않고 따로 보관해, 나중에 합칠 수 있습니다.</p>
      </div>
    `;
    ModalUI.open(html);
    if (code) {
      document.getElementById('btn-sync-history').addEventListener('click', openHistoryModal);
      document.getElementById('btn-sync-disconnect').addEventListener('click', () => { disconnect(); ModalUI.close(); });
    } else {
      document.getElementById('btn-sync-default').addEventListener('click', () => { reconnectDefault(); ModalUI.close(); });
      document.getElementById('btn-sync-new').addEventListener('click', () => {
        const c = createNew();
        ModalUI.close();
        alert(`새 작업 코드: ${c}\n\n다른 PC에서 이 코드를 입력하면 지금 이 기기의 시간표·교체 기록을 그대로 이어서 볼 수 있습니다. 코드를 꼭 메모해두세요.`);
      });
      document.getElementById('btn-sync-join').addEventListener('click', () => {
        const c = document.getElementById('f-sync-code').value.trim();
        if (!c) return;
        connectExisting(c);
        ModalUI.close();
      });
    }
  }

  function init() {
    refreshPinnedInfo();
    Store.onChange(() => { setStatus(); schedulePush(); });
    const banner = document.getElementById('sync-banner');
    if (banner) banner.addEventListener('click', onBannerClick);
    // 서버에 아직 못 올린 변경이 있는데 창을 닫으려 하면 브라우저가 한 번 확인하게 한다.
    window.addEventListener('beforeunload', e => {
      if (code && (inFlight || (gotFirstValue && isDirty()))) { e.preventDefault(); e.returnValue = ''; }
    });
    if (localStorage.getItem(DISABLED_KEY)) { setStatus(); return; } // 사용자가 이 기기에서 끈 경우
    // 저장된 코드가 없으면 공용 작업공간에 자동으로 연결한다 → 어느 PC에서 열어도 같은 화면.
    attach(localStorage.getItem(WORKSPACE_KEY) || DEFAULT_WORKSPACE);
  }

  return { init, openModal, openHistoryModal, protect };
})();
