// 회의노트: 버튼으로 녹음 시작 → 버튼으로 종료 → 화자 구분 대화 → 원문/간단/정밀 정리 → PDF·노션·Claude로 내보내기
const $ = (s) => document.querySelector(s);
const SPEAKER_COLORS = ["#2f6fdb", "#d9822b", "#2e9d62", "#a24bd1", "#c23b6b", "#4a8a99", "#7a6a2f", "#5b5fc7"];
const MODE_LABEL = { original: "텍스트 원문", brief: "간단 요약", detailed: "정밀 요약" };

// ---------- 저장소 ----------
const ls = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set: (k, v) => localStorage.setItem(k, JSON.stringify(v)),
};
let settings = { keepAwake: true, notionToken: "", notionPage: "", ...ls.get("settings", {}) };
let meetings = ls.get("meetings", []);
const saveMeetings = () => ls.set("meetings", meetings);
// 회의 하나가 바뀌면 기기에 저장하고, 로그인돼 있으면 Supabase에도 저장합니다.
function saveMeeting(m) {
  m.updatedAt = Date.now();
  saveMeetings();
  cloud.push(m);
}
function deleteMeeting(id) {
  meetings = meetings.filter((m) => m.id !== id);
  saveMeetings();
  cloud.remove(id);
}

// ---------- 로그인과 회의록 동기화 (Supabase) ----------
// 서버에 Supabase 설정이 없으면 로그인 없이 기기에만 저장합니다.
let sb = null;
let session = null;
const cloud = {
  async init() {
    // 설정은 기기에 저장해 둔 것을 바로 쓰고, 서버에서 최신 값은 뒤에서 받아 둡니다.
    // (서버가 자고 있어도 앱이 기다리지 않게)
    const fresh = fetch("/api/config").then((r) => r.json()).then((c) => { ls.set("serverConfig", c); return c; }).catch(() => null);
    let cfg = ls.get("serverConfig", null) || (await fresh) || {};
    if (!cfg.supabaseUrl) return;
    await loadScript("/vendor/supabase/supabase.js");
    sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    });
    session = (await sb.auth.getSession()).data.session;
    sb.auth.onAuthStateChange((event, s) => {
      const wasOut = !session;
      session = s;
      renderAccount();
      if (s && wasOut) cloud.pull();
    });
    renderAccount();
    if (session) cloud.pull();
  },
  async token() {
    if (!sb) return null;
    return (await sb.auth.getSession()).data.session?.access_token || null;
  },
  toRow: (m) => ({
    id: m.id, title: m.title || null, recorded_at: m.recordedAt, duration: m.duration || 0,
    utterances: m.utterances, names: m.names || {}, analyses: m.analyses || {},
  }),
  fromRow: (r) => ({
    id: r.id, title: r.title || undefined, recordedAt: r.recorded_at, duration: r.duration,
    utterances: r.utterances || [], names: r.names || {}, analyses: r.analyses || {},
    updatedAt: new Date(r.updated_at).getTime(),
  }),
  async push(m) {
    if (!sb || !session) { m.unsynced = true; return saveMeetings(); }
    const { error } = await sb.from("meetings").upsert(cloud.toRow(m));
    m.unsynced = !!error;
    saveMeetings();
  },
  async remove(id) {
    if (!sb || !session) return;
    await sb.from("meetings").delete().eq("id", id);
  },
  // 서버와 기기의 회의록을 합칩니다(더 최근에 바뀐 쪽을 씀). 기기에만 있는 건 올립니다.
  async pull() {
    if (!sb || !session) return;
    const { data, error } = await sb.from("meetings").select("*").order("recorded_at", { ascending: false }).limit(500);
    if (error) return;
    const remote = new Map(data.map((r) => [r.id, cloud.fromRow(r)]));
    const merged = new Map();
    for (const m of meetings) {
      const r = remote.get(m.id);
      if (!r) { merged.set(m.id, m); await cloud.push(m); }
      else merged.set(m.id, (m.updatedAt || 0) > (r.updatedAt || 0) && m.unsynced ? m : r);
    }
    for (const [id, r] of remote) if (!merged.has(id)) merged.set(id, r);
    meetings = [...merged.values()].sort((a, b) => new Date(b.recordedAt) - new Date(a.recordedAt));
    for (const m of meetings) if (m.unsynced && remote.has(m.id)) await cloud.push(m);
    saveMeetings();
    if (!$("#historyView").classList.contains("hidden")) renderHistory();
  },
};

function loadScript(src) {
  return new Promise((ok, fail) => {
    const s = document.createElement("script");
    s.src = src; s.onload = ok; s.onerror = fail;
    document.head.appendChild(s);
  });
}

// 이메일로 받은 6자리 코드(또는 메일의 링크)로 로그인합니다.
function ensureLogin({ allowLater = true } = {}) {
  if (!sb || session) return Promise.resolve(true);
  const dlg = $("#loginDlg");
  $("#loginStep1").classList.remove("hidden");
  $("#loginStep2").classList.add("hidden");
  $("#loginLater").classList.toggle("hidden", !allowLater);
  $("#loginMsg").textContent = "";
  dlg.showModal();
  return new Promise((ok) => {
    const done = (v) => { dlg.close(); ok(v); };
    $("#loginSend").onclick = async () => {
      const email = $("#loginEmail").value.trim();
      if (!/^\S+@\S+\.\S+$/.test(email)) return ($("#loginMsg").textContent = "이메일 주소를 확인해 주세요.");
      $("#loginSend").disabled = true;
      const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin } });
      $("#loginSend").disabled = false;
      if (error) return ($("#loginMsg").textContent = `보내지 못했어요: ${error.message}`);
      $("#loginStep1").classList.add("hidden");
      $("#loginStep2").classList.remove("hidden");
      $("#loginMsg").textContent = `${email}로 메일을 보냈어요. 메일의 6자리 코드를 넣거나 링크를 눌러 주세요.`;
      $("#loginCode").focus();
    };
    $("#loginVerify").onclick = async () => {
      const { error } = await sb.auth.verifyOtp({ email: $("#loginEmail").value.trim(), token: $("#loginCode").value.trim(), type: "email" });
      if (error) return ($("#loginMsg").textContent = "코드가 맞지 않거나 만료됐어요.");
      done(true);
    };
    $("#loginLater").onclick = () => done(false);
    dlg.addEventListener("cancel", (e) => e.preventDefault(), { once: true });
    // 다른 탭에서 메일 링크로 로그인한 경우
    const t = setInterval(() => { if (session) { clearInterval(t); done(true); } else if (!dlg.open) clearInterval(t); }, 1000);
  });
}

function renderAccount() {
  const box = $("#accountBox");
  if (!sb) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  $("#accountText").textContent = session ? `${session.user.email}로 로그인됨 · 회의록이 계정에 저장돼요` : "로그인하면 받아쓰기·요약을 쓸 수 있고, 회의록이 계정에 저장돼요.";
  $("#loginBtn").classList.toggle("hidden", !!session);
  $("#logoutBtn").classList.toggle("hidden", !session);
}

// 녹음 조각을 IndexedDB에 계속 저장해서, 앱이 꺼져도 녹음을 살릴 수 있게 합니다.
const idb = {
  db: null,
  async open() {
    if (this.db) return this.db;
    this.db = await new Promise((ok, fail) => {
      const r = indexedDB.open("meeting-audio", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("chunks", { autoIncrement: true }).createIndex("session", "session");
      r.onsuccess = () => ok(r.result);
      r.onerror = () => fail(r.error);
    });
    return this.db;
  },
  async tx(mode, fn) {
    const db = await this.open();
    return new Promise((ok, fail) => {
      const t = db.transaction("chunks", mode);
      const out = fn(t.objectStore("chunks"));
      t.oncomplete = () => ok(out?.result ?? out);
      t.onerror = () => fail(t.error);
    });
  },
  // 조각마다 part 번호를 붙입니다. 앱이 끊겼다가 이어서 녹음하면 part가 하나 늘어납니다.
  add(session, part, blob, mime) { return this.tx("readwrite", (s) => s.add({ session, part, blob, mime, at: Date.now() })); },
  async sessions() {
    const all = await this.tx("readonly", (s) => s.getAll());
    const map = new Map();
    for (const c of all) {
      const v = map.get(c.session) || { session: c.session, parts: 0, last: 0, first: Infinity, bytes: 0 };
      v.parts = Math.max(v.parts, (c.part ?? 0) + 1); v.last = Math.max(v.last, c.at); v.first = Math.min(v.first, c.at); v.bytes += c.blob.size;
      map.set(c.session, v);
    }
    return [...map.values()].sort((a, b) => b.last - a.last);
  },
  // part별로 하나의 파일(Blob)을 돌려줍니다.
  async parts(session) {
    const rows = await this.tx("readonly", (s) => s.index("session").getAll(session));
    const by = new Map();
    for (const r of rows) { const p = r.part ?? 0; if (!by.has(p)) by.set(p, []); by.get(p).push(r); }
    return [...by.keys()].sort((a, b) => a - b).map((p) => new Blob(by.get(p).map((r) => r.blob), { type: by.get(p)[0].mime }));
  },
  async clear(session) {
    const db = await this.open();
    await new Promise((ok) => {
      const t = db.transaction("chunks", "readwrite");
      const idx = t.objectStore("chunks").index("session");
      idx.openCursor(IDBKeyRange.only(session)).onsuccess = (e) => { const c = e.target.result; if (c) { c.delete(); c.continue(); } };
      t.oncomplete = ok;
    });
  },
};

// 진행 중 녹음 정보(끊겼을 때 이어 붙이기용)
const active = {
  get: () => ls.get("activeRec", null),
  set: (v) => ls.set("activeRec", v),
  clear: () => localStorage.removeItem("activeRec"),
};
const RESUME_WINDOW_MS = 3 * 60 * 60 * 1000; // 3시간 안에 다시 열어 버튼을 누르면 같은 회의로 이어서 녹음

// ---------- 공통 ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const uid = () => Math.random().toString(36).slice(2, 8) + Date.now().toString(36);
const fmtDate = (d) => new Date(d).toLocaleString("ko-KR", { year: "numeric", month: "long", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" });
const fmtDur = (sec) => {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60, p = (n) => String(n).padStart(2, "0");
  return h ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
};
function toast(msg, ms = 2500) {
  const t = $("#toast"); t.textContent = msg; t.classList.remove("hidden");
  clearTimeout(toast.timer); toast.timer = setTimeout(() => t.classList.add("hidden"), ms);
}
function show(view) {
  for (const v of ["recView", "busyView", "resultView", "historyView"]) $(`#${v}`).classList.toggle("hidden", v !== view);
  window.scrollTo(0, 0);
}
async function api(path, body, isForm = false) {
  if (sb && !session && !(await ensureLogin())) throw new Error("로그인이 필요해요");
  const headers = isForm ? {} : { "Content-Type": "application/json" };
  const token = await cloud.token();
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(path, { method: "POST", headers, body: isForm ? body : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && sb) { session = null; renderAccount(); }
  if (!res.ok) throw new Error(data.error || `요청 실패 (${res.status})`);
  return data;
}

// ---------- 서버 깨우기 ----------
// 무료 서버는 15분 동안 요청이 없으면 잠들고, 깨는 데 20초 넘게 걸립니다.
// 앱을 열 때 미리 깨우고, 녹음하는 동안 4분마다 신호를 보내 녹음이 끝났을 때 바로 받아쓰게 합니다.
const wakeServer = () => fetch("/api/ping", { cache: "no-store" }).catch(() => {});
let keepWarmTimer = null;
function keepServerWarm(on) {
  clearInterval(keepWarmTimer);
  keepWarmTimer = on ? setInterval(wakeServer, 4 * 60 * 1000) : null;
  if (on) wakeServer();
}

// ---------- 녹음 ----------
let rec = null;
const CHUNK_MS = 3000; // 3초마다 기기에 저장

function pickMime() {
  return ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || "";
}

// resume: { session, part, elapsed, startedAt } 를 넘기면 끊긴 녹음에 이어 붙입니다.
async function startRecording(resume = null) {
  if (rec) return;
  $("#recStatus").textContent = "마이크 연결 중...";
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (err) {
    setIdle(err.name === "NotAllowedError" ? "마이크 권한이 필요해요. 버튼을 눌러 허용해 주세요." : "녹음을 시작하지 못했어요. 버튼을 눌러 다시 시도해 주세요.");
    if (resume) $("#recHint").textContent = "누르면 끊긴 녹음에 이어서 녹음해요.";
    pendingResume = resume;
    return;
  }
  pendingResume = null;
  const mime = pickMime();
  const session = resume?.session || uid();
  const part = resume ? resume.part : 0;
  const recorder = new MediaRecorder(stream, { mimeType: mime || undefined, audioBitsPerSecond: 32000 });
  const r = {
    session, part, stream, recorder, mime: recorder.mimeType || mime || "audio/webm",
    firstStartedAt: resume?.startedAt || Date.now(), elapsedBefore: resume?.elapsed || 0, segStart: Date.now(),
    timer: null, wakeLock: null, writes: [],
  };
  r.elapsed = () => r.elapsedBefore + (Date.now() - r.segStart) / 1000;
  rec = r;
  recorder.ondataavailable = (e) => {
    if (!e.data.size) return;
    r.writes.push(idb.add(session, part, e.data, r.mime).catch(() => {}));
    active.set({ session, part, elapsed: r.elapsed(), startedAt: r.firstStartedAt, lastAt: Date.now() });
  };
  recorder.start(CHUNK_MS);
  keepServerWarm(true);
  active.set({ session, part, elapsed: r.elapsedBefore, startedAt: r.firstStartedAt, lastAt: Date.now() });
  await keepAwake();
  r.timer = setInterval(() => ($("#recTimer").textContent = fmtDur(r.elapsed())), 500);
  $("#recBtn").className = "rec-btn recording";
  $("#recBtn").setAttribute("aria-label", "녹음 끝내기");
  $("#recStatus").textContent = resume ? "끊긴 녹음에 이어서 녹음 중" : "녹음 중";
  $("#recHint").textContent = "버튼을 누르면 녹음이 끝나고 대화를 정리해요.";
  if (resume) toast("끊기기 전까지 녹음은 저장돼 있어요. 이어서 녹음할게요.", 4000);
}
let pendingResume = null;

// 녹음 중 화면 꺼짐 방지(설정에서 끌 수 있음). 화면이 다시 켜지면 다시 요청합니다.
async function keepAwake() {
  if (!rec || settings.keepAwake === false || !navigator.wakeLock) return;
  try { rec.wakeLock = await navigator.wakeLock.request("screen"); } catch {}
}
document.addEventListener("visibilitychange", () => {
  if (!rec) return;
  if (document.visibilityState === "hidden") {
    try { rec.recorder.requestData(); } catch {} // 백그라운드로 가는 순간 바로 저장
  } else {
    keepAwake();
  }
});
window.addEventListener("pagehide", () => { try { rec?.recorder.requestData(); } catch {} });

function setIdle(msg) {
  $("#recBtn").className = "rec-btn idle";
  $("#recBtn").setAttribute("aria-label", "녹음 시작");
  $("#recStatus").textContent = msg || "녹음 대기";
  $("#recTimer").textContent = "00:00";
  $("#recHint").textContent = "버튼을 누르면 녹음을 시작해요.";
}

async function stopRecording() {
  if (!rec) return;
  const r = rec;
  rec = null;
  clearInterval(r.timer);
  keepServerWarm(false);
  await new Promise((ok) => { r.recorder.addEventListener("stop", ok, { once: true }); r.recorder.stop(); });
  await Promise.all(r.writes); // 마지막 조각까지 저장될 때까지 기다림
  r.stream.getTracks().forEach((t) => t.stop());
  try { await r.wakeLock?.release(); } catch {}
  const duration = r.elapsed();
  active.clear();
  setIdle();
  await processSession(r.session, { recordedAt: new Date(r.firstStartedAt).toISOString(), duration });
}

$("#recBtn").addEventListener("click", () => (rec ? stopRecording() : startRecording(pendingResume)));

// 녹음 파일(여러 part) → 화자 구분 받아쓰기
async function processSession(session, info) {
  const parts = (await idb.parts(session)).filter((b) => b.size > 0);
  const total = parts.reduce((a, b) => a + b.size, 0);
  if (!parts.length || total < 1000) { await idb.clear(session); toast("녹음된 내용이 없어요."); return show("recView"); }
  show("busyView");
  $("#busyText").textContent = "대화자를 구분하며 받아쓰는 중이에요...";
  try {
    const fd = new FormData();
    parts.forEach((b, i) => fd.append("audio", b, `part-${i}.${b.type.includes("mp4") ? "m4a" : "webm"}`));
    fd.append("language", "ko");
    const { utterances, duration } = await api("/api/transcribe", fd, true);
    if (!utterances.length) throw new Error("알아들을 수 있는 대화가 없어요.");
    const m = {
      id: uid(), recordedAt: info.recordedAt || new Date().toISOString(),
      duration: info.duration || duration || utterances.at(-1)?.end || 0,
      utterances, names: {}, analyses: {}, resumed: parts.length > 1,
    };
    meetings.unshift(m); saveMeeting(m);
    await idb.clear(session); // 받아쓰기가 끝나면 음성은 기기에서도 지웁니다.
    if (active.get()?.session === session) active.clear();
    openMeeting(m.id);
  } catch (err) {
    show("recView");
    toast(`변환 실패: ${err.message}. 녹음은 기기에 보관돼 있어 다시 시도할 수 있어요.`, 6000);
    checkRecovery();
  }
}

// 끝나지 않은 녹음(앱이 끊긴 경우)
async function checkRecovery() {
  const pending = (await idb.sessions()).filter((s) => s.session !== rec?.session);
  const banner = $("#recoverBanner");
  banner.classList.toggle("hidden", !pending.length);
  if (pending.length) {
    const p = pending[0];
    $("#recoverText").textContent = `저장된 녹음이 있어요 (${new Date(p.first).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}, 약 ${Math.max(1, Math.round(p.bytes / 4000 / 60))}분).`;
  }
  return pending;
}
$("#recoverBtn").addEventListener("click", async () => {
  const [p] = await checkRecovery();
  if (!p) return;
  if (rec?.session === p.session) return;
  $("#recoverBanner").classList.add("hidden");
  if (pendingResume?.session === p.session) { pendingResume = null; setIdle(); }
  const a = active.get();
  processSession(p.session, a?.session === p.session ? { recordedAt: new Date(a.startedAt).toISOString(), duration: a.elapsed } : { recordedAt: new Date(p.first).toISOString() });
});
$("#discardBtn").addEventListener("click", async () => {
  if (!confirm("저장된 녹음을 버릴까요? 되돌릴 수 없어요.")) return;
  for (const p of await checkRecovery()) await idb.clear(p.session);
  if (!rec) { active.clear(); pendingResume = null; setIdle(); }
  checkRecovery();
});

// ---------- 결과 화면 ----------
let current = null;
const nameOf = (m, spk) => m.names[spk] || spk;
const speakersOf = (m) => [...new Set(m.utterances.map((u) => u.speaker))];
const colorOf = (m, spk) => SPEAKER_COLORS[speakersOf(m).indexOf(spk) % SPEAKER_COLORS.length];
const transcriptText = (m) => m.utterances.map((u) => `${nameOf(m, u.speaker)}: ${u.text}`).join("\n");

function openMeeting(id) {
  current = meetings.find((x) => x.id === id);
  if (!current) return;
  renderTranscript();
  const last = ["detailed", "brief", "original"].find((k) => current.analyses[k]);
  if (last) renderReport(last); else $("#reportCard").classList.add("hidden");
  show("resultView");
}

function renderTranscript() {
  const m = current;
  $("#resMeta").textContent = `${fmtDate(m.recordedAt)} · ${fmtDur(m.duration)} · 화자 ${speakersOf(m).length}명`;
  $("#speakerChips").innerHTML = speakersOf(m).map((s) =>
    `<button class="chip" style="background:${colorOf(m, s)}" data-spk="${esc(s)}">${esc(nameOf(m, s))} ✎</button>`).join("");
  $("#transcript").innerHTML = m.utterances.map((u) => `<div class="utt">
      <div class="who" style="color:${colorOf(m, u.speaker)}">${esc(nameOf(m, u.speaker))}<time>${fmtDur(u.start)}</time></div>
      <p>${esc(u.text)}</p></div>`).join("");
}

$("#speakerChips").addEventListener("click", (e) => {
  const spk = e.target.closest("[data-spk]")?.dataset.spk;
  if (!spk) return;
  const name = prompt(`${nameOf(current, spk)}의 이름`, current.names[spk] || "");
  if (name === null) return;
  current.names[spk] = name.trim();
  saveMeeting(current); renderTranscript();
});

document.querySelectorAll(".mode").forEach((b) => b.addEventListener("click", () => analyze(b.dataset.mode)));

async function analyze(mode) {
  const options = { flowchart: $("#optFlow").checked, chart: $("#optChart").checked, table: $("#optTable").checked };
  const anyViz = options.flowchart || options.chart || options.table;
  if (mode === "original" && !anyViz) {
    current.analyses.original = { analysis: null, options, at: Date.now() };
    saveMeeting(current);
    return renderReport("original");
  }
  const btn = document.querySelector(`.mode[data-mode="${mode}"]`);
  const label = btn.innerHTML;
  document.querySelectorAll(".mode").forEach((b) => (b.disabled = true));
  btn.textContent = "Claude가 분석 중...";
  try {
    const { analysis } = await api("/api/analyze", { transcript: transcriptText(current), mode, options, recordedAt: fmtDate(current.recordedAt) });
    current.analyses[mode] = { analysis, options, at: Date.now() };
    if (analysis.title && !current.title) current.title = analysis.title;
    saveMeeting(current);
    renderReport(mode);
  } catch (err) {
    toast(`분석 실패: ${err.message}`, 5000);
  } finally {
    btn.innerHTML = label;
    document.querySelectorAll(".mode").forEach((b) => (b.disabled = false));
  }
}

// ---------- 보고서 렌더링 ----------
let currentMode = null;

async function renderReport(mode) {
  currentMode = mode;
  document.querySelectorAll(".mode").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
  const { analysis: a } = current.analyses[mode];
  const title = a?.title || current.title || "회의록";
  let html = `<p class="muted small">${MODE_LABEL[mode]} · ${esc(fmtDate(current.recordedAt))} · ${fmtDur(current.duration)}</p><h2>${esc(title)}</h2>`;
  if (mode === "original") {
    html += `<h3>대화 원문</h3>` + current.utterances.map((u) =>
      `<p><b style="color:${colorOf(current, u.speaker)}">${esc(nameOf(current, u.speaker))}</b> <span class="muted small">${fmtDur(u.start)}</span><br>${esc(u.text)}</p>`).join("");
  }
  for (const s of a?.sections || []) {
    html += `<h3>${esc(s.heading)}</h3>`;
    if (s.paragraph) html += `<p>${esc(s.paragraph)}</p>`;
    if (s.bullets?.length) html += `<ul>${s.bullets.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>`;
  }
  if (a?.flowchart?.mermaid) html += `<div class="viz"><h3>${esc(a.flowchart.title || "대화 흐름")}</h3><pre class="mermaid">${esc(a.flowchart.mermaid)}</pre></div>`;
  for (const c of a?.charts || []) html += `<div class="viz"><h3>${esc(c.title)}</h3>${chartSvg(c)}<div class="chart-note">${esc(c.note)}</div></div>`;
  for (const t of a?.tables || []) html += `<div class="viz"><h3>${esc(t.title)}</h3>${tableHtml(t.columns, t.rows)}</div>`;
  $("#report").innerHTML = html;
  $("#reportCard").classList.remove("hidden");
  if (a?.flowchart?.mermaid) await renderMermaid();
  $("#reportCard").scrollIntoView({ behavior: "smooth", block: "start" });
}

const tableHtml = (cols, rows) =>
  `<table><thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((v) => `<td>${esc(v)}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

let mermaidLib = null;
async function renderMermaid() {
  try {
    mermaidLib ??= (await import("/vendor/mermaid/mermaid.esm.min.mjs")).default;
    const dark = matchMedia("(prefers-color-scheme: dark)").matches;
    mermaidLib.initialize({ startOnLoad: false, theme: dark ? "dark" : "default", securityLevel: "strict", flowchart: { htmlLabels: false } });
    await mermaidLib.run({ querySelector: "#report .mermaid" });
  } catch {
    // 그리기에 실패하면 코드 그대로 둡니다.
  }
}

// 외부 라이브러리 없이 막대/선/원 그래프를 SVG로 그립니다(PDF에도 그대로 나옴).
function chartSvg(c) {
  const W = 600, H = 320, P = { l: 64, r: 16, t: 16, b: 72 };
  const palette = SPEAKER_COLORS;
  const labels = c.labels || [];
  const series = (c.series || []).filter((s) => s.values?.length);
  if (!labels.length || !series.length) return "";
  if (c.kind === "pie") {
    const vals = series[0].values.map((v) => Math.max(0, +v || 0));
    const total = vals.reduce((a, b) => a + b, 0) || 1;
    let ang = -Math.PI / 2, out = "";
    const cx = 145, cy = 160, r = 135;
    vals.forEach((v, i) => {
      const a2 = ang + (v / total) * Math.PI * 2;
      const large = a2 - ang > Math.PI ? 1 : 0;
      const p = (a) => `${cx + r * Math.cos(a)},${cy + r * Math.sin(a)}`;
      out += vals.length === 1 || v === total
        ? `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${palette[i % palette.length]}"/>`
        : `<path d="M${cx},${cy} L${p(ang)} A${r},${r} 0 ${large} 1 ${p(a2)} Z" fill="${palette[i % palette.length]}"/>`;
      ang = a2;
    });
    const legend = labels.map((l, i) => `<g transform="translate(290,${40 + i * 34})"><rect width="20" height="20" rx="4" fill="${palette[i % palette.length]}"/><text x="28" y="17" font-size="20" fill="currentColor">${esc(l)} (${Math.round((vals[i] / total) * 100)}%)</text></g>`).join("");
    return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(c.title)}">${out}${legend}</svg>`;
  }
  const all = series.flatMap((s) => s.values.map(Number));
  const max = Math.max(0, ...all), min = Math.min(0, ...all);
  const span = max - min || 1;
  const iw = W - P.l - P.r, ih = H - P.t - P.b;
  const y = (v) => P.t + ih - ((v - min) / span) * ih;
  const step = iw / labels.length;
  let g = "";
  for (let i = 0; i <= 4; i++) {
    const v = min + (span * i) / 4;
    g += `<line x1="${P.l}" x2="${W - P.r}" y1="${y(v)}" y2="${y(v)}" stroke="currentColor" stroke-opacity=".12"/><text x="${P.l - 6}" y="${y(v) + 4}" font-size="17" text-anchor="end" fill="currentColor" opacity=".7">${+v.toFixed(1)}</text>`;
  }
  labels.forEach((l, i) => {
    g += `<text x="${P.l + step * i + step / 2}" y="${H - P.b + 26}" font-size="19" text-anchor="middle" fill="currentColor">${esc(String(l).slice(0, 10))}</text>`;
  });
  series.forEach((s, si) => {
    const col = palette[si % palette.length];
    if (c.kind === "line") {
      const pts = s.values.map((v, i) => `${P.l + step * i + step / 2},${y(+v || 0)}`).join(" ");
      g += `<polyline points="${pts}" fill="none" stroke="${col}" stroke-width="2.5"/>` + s.values.map((v, i) => `<circle cx="${P.l + step * i + step / 2}" cy="${y(+v || 0)}" r="3.5" fill="${col}"/>`).join("");
    } else {
      const bw = (step * 0.7) / series.length;
      s.values.forEach((v, i) => {
        const x = P.l + step * i + step * 0.15 + bw * si;
        const top = y(Math.max(0, +v || 0)), bot = y(Math.min(0, +v || 0));
        g += `<rect x="${x}" y="${top}" width="${bw - 2}" height="${Math.max(1, bot - top)}" rx="3" fill="${col}"><title>${esc(s.name)} ${v}</title></rect>`;
      });
    }
  });
  if (series.length > 1) g += series.map((s, si) => `<g transform="translate(${P.l + si * 150},${H - 14})"><rect width="18" height="18" rx="3" fill="${palette[si % palette.length]}"/><text x="24" y="15" font-size="18" fill="currentColor">${esc(s.name)}</text></g>`).join("");
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(c.title)}">${g}</svg>`;
}

// ---------- 내보내기 ----------
function reportMarkdown() {
  const { analysis: a } = current.analyses[currentMode];
  const cell = (v) => String(v ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
  const table = (cols, rows) => `| ${cols.map(cell).join(" | ")} |\n| ${cols.map(() => "---").join(" | ")} |\n${rows.map((r) => `| ${r.map(cell).join(" | ")} |`).join("\n")}\n`;
  let md = `${MODE_LABEL[currentMode]} · ${fmtDate(current.recordedAt)} · ${fmtDur(current.duration)}\n\n`;
  if (currentMode === "original") {
    md += `## 대화 원문\n\n` + current.utterances.map((u) => `**${nameOf(current, u.speaker)}** (${fmtDur(u.start)}): ${u.text}`).join("\n\n") + "\n\n";
  }
  for (const s of a?.sections || []) {
    md += `## ${s.heading}\n\n`;
    if (s.paragraph) md += `${s.paragraph}\n\n`;
    if (s.bullets?.length) md += s.bullets.map((b) => `- ${b}`).join("\n") + "\n\n";
  }
  if (a?.flowchart?.mermaid) md += `## ${a.flowchart.title || "대화 흐름"}\n\n\`\`\`mermaid\n${a.flowchart.mermaid}\n\`\`\`\n\n`;
  for (const c of a?.charts || []) {
    md += `## ${c.title}\n\n` + table(["항목", ...c.series.map((s) => s.name)], c.labels.map((l, i) => [l, ...c.series.map((s) => s.values[i] ?? "")])) + `\n${c.note}\n\n`;
  }
  for (const t of a?.tables || []) md += `## ${t.title}\n\n` + table(t.columns, t.rows) + "\n";
  return md.trim() + "\n";
}
const reportTitle = () => current.analyses[currentMode]?.analysis?.title || current.title || `회의록 ${fmtDate(current.recordedAt)}`;

$("#pdfBtn").addEventListener("click", () => {
  const old = document.title;
  document.title = reportTitle(); // PDF 파일 이름으로 쓰임
  window.print();
  setTimeout(() => (document.title = old), 1000);
});

$("#notionBtn").addEventListener("click", async () => {
  if (!settings.notionToken || !settings.notionPage) { toast("먼저 설정에서 노션을 연결해 주세요."); return openSettings(); }
  const b = $("#notionBtn"); b.disabled = true; b.textContent = "보내는 중...";
  try {
    const { url } = await api("/api/notion", { token: settings.notionToken, parentPageId: settings.notionPage, title: reportTitle(), markdown: reportMarkdown() });
    toast("노션에 저장했어요.");
    if (url && confirm("노션에서 열어 볼까요?")) window.open(url, "_blank");
  } catch (err) {
    toast(err.message, 6000);
  } finally {
    b.disabled = false; b.textContent = "노션";
  }
});

// Claude 앱으로 바로 넘기기. 외부 앱이 Claude 아티팩트를 직접 만드는 공개 API는 없어서,
// 아티팩트를 만들어 달라는 요청과 회의록을 함께 넘깁니다(입력창 미리 채우기 + 클립보드).
const CLAUDE_PKG = "com.anthropic.claude";
const isAndroid = /Android/i.test(navigator.userAgent);
const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
function claudeLink(text) {
  const q = encodeURIComponent(text);
  const query = text.length <= 6000 ? `?q=${q}` : ""; // 너무 길면 클립보드로만 넘김
  if (isAndroid) {
    // 설치된 Claude 앱을 직접 지정해서 엽니다. 앱이 없으면 Play 스토어 설치 화면으로.
    const fallback = encodeURIComponent(`https://play.google.com/store/apps/details?id=${CLAUDE_PKG}`);
    return `intent://claude.ai/new${query}#Intent;scheme=https;package=${CLAUDE_PKG};S.browser_fallback_url=${fallback};end`;
  }
  return `https://claude.ai/new${query}`; // 아이폰·PC: 앱이 있으면 앱으로 열리는 링크
}
$("#claudeBtn").addEventListener("click", async () => {
  const text = `아래 회의록으로 보기 좋은 아티팩트(한 페이지 웹 문서)를 바로 만들어 줘. 플로우차트와 표, 그래프가 있으면 시각적으로 살려 줘.\n\n# ${reportTitle()}\n\n${reportMarkdown()}`;
  let copied = false;
  try { await navigator.clipboard.writeText(text); copied = true; } catch {}
  toast(copied ? "Claude를 열어요. 입력창이 비어 있으면 길게 눌러 붙여 넣고 보내 주세요." : "Claude를 열어요.", 5000);
  const link = claudeLink(text);
  if (isAndroid || isIOS) location.href = link;
  else window.open(link, "_blank");
});
$("#htmlBtn").addEventListener("click", () => downloadHtml());

function downloadHtml() {
  const css = [...document.styleSheets].flatMap((s) => { try { return [...s.cssRules].map((r) => r.cssText); } catch { return []; } }).join("\n");
  const html = `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(reportTitle())}</title><style>${css} body{padding:20px} #report{max-width:760px;margin:0 auto}</style></head><body><div id="report">${$("#report").innerHTML}</div></body></html>`;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  a.download = `${reportTitle().replace(/[\\/:*?"<>|]/g, "_")}.html`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// ---------- 지난 회의 ----------
function renderHistory() {
  const ul = $("#historyList");
  if (!meetings.length) { ul.innerHTML = `<li class="empty">아직 기록이 없어요.</li>`; return; }
  ul.innerHTML = meetings.map((m) => `<li>
    <button class="open" data-open="${m.id}"><div>${esc(m.title || m.utterances[0]?.text.slice(0, 30) || "회의")}</div>
    <div class="sub">${esc(fmtDate(m.recordedAt))} · ${fmtDur(m.duration)}</div></button>
    <button class="btn small ghost" data-del="${m.id}" aria-label="삭제">✕</button></li>`).join("");
}
$("#historyList").addEventListener("click", (e) => {
  const open = e.target.closest("[data-open]")?.dataset.open;
  const del = e.target.closest("[data-del]")?.dataset.del;
  if (open) openMeeting(open);
  if (del && confirm("이 기록을 삭제할까요?")) { deleteMeeting(del); renderHistory(); }
});
$("#historyBtn").addEventListener("click", () => { renderHistory(); show("historyView"); cloud.pull(); });
$("#homeBtn").addEventListener("click", () => { show("recView"); checkRecovery(); });

// ---------- 설정 ----------
function openSettings() {
  const f = $("#settingsForm");
  f.keepAwake.checked = settings.keepAwake !== false;
  f.notionToken.value = settings.notionToken;
  f.notionPage.value = settings.notionPage;
  $("#settings").showModal();
}
$("#settingsBtn").addEventListener("click", openSettings);
$("#loginBtn").addEventListener("click", () => { $("#settings").close(); ensureLogin(); });
$("#logoutBtn").addEventListener("click", async () => {
  if (!confirm("로그아웃할까요? 이 기기에 있는 회의록은 지워지고, 계정에 저장된 회의록은 남아 있어요.")) return;
  await sb.auth.signOut();
  meetings = []; saveMeetings();
  $("#settings").close();
  toast("로그아웃했어요.");
});
$("#settings").addEventListener("close", () => {
  if ($("#settings").returnValue !== "ok") return;
  const f = $("#settingsForm");
  settings = { keepAwake: f.keepAwake.checked, notionToken: f.notionToken.value.trim(), notionPage: f.notionPage.value.trim() };
  ls.set("settings", settings);
  toast("저장했어요.");
});

// ---------- 녹음 끊김 방지 안내 ----------
function showBatteryGuide() {
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
  $("#guideAndroid").classList.toggle("hidden", isIOS);
  $("#guideIOS").classList.toggle("hidden", !isIOS);
  const dlg = $("#batteryDlg");
  dlg.showModal();
  return new Promise((ok) => dlg.addEventListener("close", ok, { once: true }));
}
$("#guideBtn").addEventListener("click", () => { $("#settings").close(); showBatteryGuide(); });

// ---------- 시작 ----------
function firstRunConsent() {
  if (ls.get("consented", false)) return Promise.resolve();
  const dlg = $("#consent");
  $("#consentCheck").addEventListener("change", (e) => ($("#consentOk").disabled = !e.target.checked));
  dlg.addEventListener("cancel", (e) => e.preventDefault());
  dlg.showModal();
  return new Promise((ok) => dlg.addEventListener("close", () => { ls.set("consented", true); ok(true); }, { once: true }));
}

window.addEventListener("beforeunload", (e) => { if (rec) { e.preventDefault(); e.returnValue = ""; } });

async function init() {
  wakeServer(); // 화면이 뜨는 동안 서버를 미리 깨워 둠
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
  if (!window.MediaRecorder || !navigator.mediaDevices?.getUserMedia) {
    setIdle("이 브라우저는 녹음을 지원하지 않아요. 크롬, 삼성 인터넷, 사파리 최신 버전을 써 주세요.");
    return;
  }
  setIdle();
  await cloud.init();
  const firstRun = !ls.get("consented", false);
  await firstRunConsent();
  if (firstRun) await showBatteryGuide();
  if (sb && !session) await ensureLogin(); // 처음 한 번만 로그인

  // 앱이 녹음 중에 끊겼다면: 3시간 안이면 같은 회의로 이어서 녹음, 아니면 복구 안내
  const a = active.get();
  const pending = await idb.sessions();
  const resumable = a && pending.some((p) => p.session === a.session) && Date.now() - a.lastAt < RESUME_WINDOW_MS;
  // 녹음은 빨간 버튼을 눌러야 시작합니다. 끊긴 녹음이 있으면 버튼을 눌렀을 때 이어서 녹음합니다.
  if (resumable) {
    pendingResume = { session: a.session, part: (pending.find((p) => p.session === a.session).parts), elapsed: a.elapsed, startedAt: a.startedAt };
    $("#recStatus").textContent = "끊긴 녹음이 있어요";
    $("#recHint").textContent = "버튼을 누르면 끊긴 녹음에 이어서 녹음해요.";
  } else if (a) {
    active.clear();
  }
  checkRecovery();
}
init();
