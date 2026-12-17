import "dotenv/config";
import express from "express";
import multer from "multer";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import ffmpegPath from "ffmpeg-static";
import { createClient } from "@supabase/supabase-js";
import { fileURLToPath } from "node:url";
import { fetch as longFetch, Agent, FormData as UFormData } from "undici";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const STT_MODEL = process.env.STT_MODEL || "scribe_v2";
const SUMMARY_MODEL = process.env.SUMMARY_MODEL || "claude-opus-5-5";
const ELEVEN_URL = process.env.ELEVENLABS_BASE_URL || "https://api.elevenlabs.io";
const NOTION_URL = process.env.NOTION_BASE_URL || "https://api.notion.com";

const app = express();
app.use(express.json({ limit: "5mb" }));
// 앱이 보낸 진짜 화면인지 서비스워커가 구분할 수 있게 표시합니다
// (서버가 잠에서 깨는 동안 Render가 보여 주는 대기 화면을 앱 화면으로 저장하지 않기 위해).
app.use((_req, res, next) => { res.setHeader("X-App", "meeting-notes"); next(); });
app.use(express.static(path.join(here, "public")));
// 앱을 열거나 녹음하는 동안 서버를 깨워 두는 용도. 아무 일도 하지 않습니다.
app.get("/api/ping", (_req, res) => res.set("Cache-Control", "no-store").json({ ok: true }));
// 플로우차트 그리기 라이브러리를 직접 제공(외부 CDN 없이 동작)
app.use("/vendor/supabase", express.static(path.join(here, "node_modules/@supabase/supabase-js/dist/umd"), { maxAge: "7d" }));
app.use("/vendor/mermaid", express.static(path.join(here, "node_modules/mermaid/dist"), { maxAge: "30d" }));

// 음성은 받아쓰기에만 쓰고 보관하지 않습니다(합치는 동안만 임시 파일, 직후 삭제).
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 300 * 1024 * 1024 } });

// ---------- 로그인 (Supabase, 선택) ----------
// SUPABASE_URL과 SUPABASE_ANON_KEY가 있으면 로그인한 사용자만 받아쓰기·분석을 쓸 수 있습니다.
// 없으면 로그인 없이 각자 기기에만 저장하는 모드로 동작합니다(직접 설치해 쓰는 경우).
const SUPABASE_URL = process.env.SUPABASE_URL || "";
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || "";
const supabase = SUPABASE_URL && SUPABASE_ANON_KEY
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  : null;
const tokenCache = new Map(); // 토큰 확인 결과를 1분간 기억

app.get("/api/config", (_req, res) => {
  res.json({ supabaseUrl: supabase ? SUPABASE_URL : null, supabaseAnonKey: supabase ? SUPABASE_ANON_KEY : null });
});

async function requireUser(req, _res, next) {
  if (!supabase) return next();
  try {
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!token) throw httpError(401, "로그인이 필요합니다.");
    const hit = tokenCache.get(token);
    if (hit && hit.until > Date.now()) { req.user = hit.user; return next(); }
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) throw httpError(401, "로그인이 만료됐습니다. 다시 로그인해 주세요.");
    tokenCache.set(token, { user: data.user, until: Date.now() + 60_000 });
    if (tokenCache.size > 5000) tokenCache.clear();
    req.user = data.user;
    next();
  } catch (err) {
    next(err);
  }
}

let anthropic = null;
const getAnthropic = () => (anthropic ??= new Anthropic());
function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// ---------- 1. 받아쓰기 + 화자 구분 (ElevenLabs Scribe) ----------
app.post("/api/transcribe", requireUser, upload.array("audio", 50), async (req, res, next) => {
  try {
    if (!req.files?.length) throw httpError(400, "audio 파일이 없습니다.");
    if (!process.env.ELEVENLABS_API_KEY) throw httpError(503, "서버에 ELEVENLABS_API_KEY가 설정되지 않았습니다.");
    const audio = await mergeParts(req.files);
    const fd = new UFormData();
    fd.append("model_id", STT_MODEL);
    fd.append("language_code", req.body.language || "ko");
    fd.append("diarize", "true");
    fd.append("tag_audio_events", "false");
    fd.append("timestamps_granularity", "word");
    fd.append("file", new Blob([audio.buffer], { type: audio.type }), audio.name);

    const t0 = Date.now();
    const r = await longFetch(`${ELEVEN_URL}/v1/speech-to-text`, {
      method: "POST",
      headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY },
      body: fd,
      dispatcher: sttAgent,
    });
    console.log(`[transcribe] ${(audio.buffer.length / 1e6).toFixed(1)}MB, ${req.files.length}개 파일, 합치기 ${audio.ms}ms, 받아쓰기 ${Date.now() - t0}ms`);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw httpError(502, `받아쓰기 실패: ${data?.detail?.message || data?.detail || r.statusText}`);
    res.json({ utterances: toUtterances(data.words || []), text: data.text || "" });
  } catch (err) {
    next(err);
  }
});

// 긴 회의는 받아쓰기 결과가 5분 넘게 걸릴 수 있어 기본 제한시간(5분)을 늘립니다.
const sttAgent = new Agent({ headersTimeout: 30 * 60 * 1000, bodyTimeout: 30 * 60 * 1000, connectTimeout: 30_000 });

// 녹음 파일은 그대로 ElevenLabs로 보냅니다. 예전에는 서버에서 음성을 다시 인코딩했는데,
// 무료 서버(CPU 0.15개)에서는 30분 녹음에 3분 넘게 걸려 가장 큰 지연 원인이었습니다.
// 앱이 끊겼다 이어서 녹음해 파일이 여러 개(part)면, 다시 인코딩하지 않고 이어 붙이기만 합니다(몇 초).
// 그게 안 될 때(손상된 파일 등)만 예전처럼 다시 인코딩합니다. 임시 파일은 직후 지웁니다.
const run = promisify(execFile);
const extOf = (f) => ((f.mimetype || "").includes("mp4") ? "m4a" : "webm");
async function mergeParts(files) {
  const t0 = Date.now();
  if (files.length === 1) {
    const f = files[0];
    return { buffer: f.buffer, type: f.mimetype || "audio/webm", name: `meeting.${extOf(f)}`, ms: 0 };
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mtg-"));
  try {
    const inputs = [];
    for (const [i, f] of files.entries()) {
      const p = path.join(dir, `in${i}.${extOf(f)}`);
      await fs.writeFile(p, f.buffer);
      inputs.push(p);
    }
    const ext = extOf(files[0]);
    const sameKind = files.every((f) => extOf(f) === ext);
    if (sameKind) {
      try {
        const list = path.join(dir, "list.txt");
        await fs.writeFile(list, inputs.map((p) => `file '${p}'`).join("\n"));
        const out = path.join(dir, `out.${ext === "m4a" ? "m4a" : "webm"}`);
        await run(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-fflags", "+genpts+discardcorrupt",
          "-f", "concat", "-safe", "0", "-i", list, "-vn", "-c", "copy", out], { timeout: 3 * 60 * 1000, maxBuffer: 10 * 1024 * 1024 });
        const buffer = await fs.readFile(out);
        if (buffer.length > 1000) return { buffer, type: ext === "m4a" ? "audio/mp4" : "audio/webm", name: path.basename(out), ms: Date.now() - t0 };
      } catch (err) {
        console.warn("[merge] 이어 붙이기 실패, 다시 인코딩합니다:", err.message);
      }
    }
    const out = path.join(dir, "out.ogg");
    const args = ["-hide_banner", "-loglevel", "error", "-y", "-fflags", "+genpts+discardcorrupt"];
    for (const p of inputs) args.push("-err_detect", "ignore_err", "-i", p);
    args.push("-filter_complex", `${inputs.map((_, i) => `[${i}:a]`).join("")}concat=n=${inputs.length}:v=0:a=1[a]`, "-map", "[a]",
      "-ac", "1", "-ar", "16000", "-c:a", "libopus", "-b:a", "24k", "-application", "voip", out);
    await run(ffmpegPath, args, { timeout: 15 * 60 * 1000, maxBuffer: 10 * 1024 * 1024 });
    return { buffer: await fs.readFile(out), type: "audio/ogg", name: "meeting.ogg", ms: Date.now() - t0 };
  } catch (err) {
    throw httpError(500, `녹음 파일을 합치지 못했습니다: ${err.message}`);
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// 단어 단위 결과를 "화자별 발화" 단위로 묶습니다.
function toUtterances(words) {
  const out = [];
  const speakerNo = new Map();
  for (const w of words) {
    if (w.type === "audio_event") continue;
    const raw = w.speaker_id ?? "speaker_0";
    if (!speakerNo.has(raw)) speakerNo.set(raw, speakerNo.size + 1);
    const speaker = `화자 ${speakerNo.get(raw)}`;
    const last = out[out.length - 1];
    if (last && last.speaker === speaker) {
      last.text += w.text;
      if (w.end != null) last.end = w.end;
    } else if (w.type === "spacing") {
      continue; // 화자가 바뀌는 지점의 공백은 버림
    } else {
      out.push({ speaker, start: w.start ?? 0, end: w.end ?? w.start ?? 0, text: w.text });
    }
  }
  return out.map((u) => ({ ...u, text: u.text.trim() })).filter((u) => u.text);
}

// ---------- 2. 분석 (Claude) ----------
const AnalysisSchema = z.object({
  title: z.string().describe("회의 내용을 대표하는 짧은 제목"),
  sections: z
    .array(
      z.object({
        heading: z.string(),
        paragraph: z.string().describe("문단. 필요 없으면 빈 문자열"),
        bullets: z.array(z.string()),
      })
    )
    .describe("요약 본문. 원문 모드에서는 빈 배열"),
  flowchart: z
    .object({ title: z.string(), mermaid: z.string().describe("Mermaid flowchart 코드") })
    .nullable()
    .describe("요청받았을 때만. 아니면 null"),
  charts: z
    .array(
      z.object({
        title: z.string(),
        kind: z.enum(["bar", "line", "pie"]),
        labels: z.array(z.string()),
        series: z.array(z.object({ name: z.string(), values: z.array(z.number()) })),
        note: z.string().describe("수치의 근거 한 줄"),
      })
    )
    .describe("요청받았을 때만. 아니면 빈 배열"),
  tables: z
    .array(z.object({ title: z.string(), columns: z.array(z.string()), rows: z.array(z.array(z.string())) }))
    .describe("요청받았을 때만. 아니면 빈 배열"),
});

const MODE_GUIDE = {
  original: `모드: 텍스트 원문. 원문은 앱이 그대로 보여 주므로 sections는 빈 배열로 두세요. 요청된 시각 자료만 만드세요.`,
  brief: `모드: 간단 요약. 한눈에 읽히게 짧게 쓰세요. sections는 "핵심 요약"(3~5개 bullet), "결정사항", "할 일" 정도로 구성하고, 내용이 없는 섹션은 빼세요.`,
  detailed: `모드: 정밀 요약. 놓치는 내용이 없게 자세히 쓰세요. sections는 "개요"(문단), 논의 주제별 섹션(주제마다 하나씩, 누가 어떤 입장이었는지 포함), "결정사항", "할 일"(담당자·기한 포함), "남은 질문과 후속 논의" 순서로 구성하세요.`,
};

const SYSTEM_PROMPT = `당신은 회의 기록 분석가입니다. 음성인식으로 받아쓰고 화자를 자동 구분한 회의 대화를 받아 한국어로 정리합니다.
- 받아쓰기에는 오인식과 화자 구분 오류가 섞여 있을 수 있습니다. 문맥으로 바로잡되, 대화에 없는 사실을 지어내지 마세요.
- 결정사항은 실제로 합의된 것만 적고, 담당자나 기한이 언급되지 않았으면 쓰지 마세요.
- 화자는 대화에 나온 이름(예: "화자 1" 또는 사용자가 바꾼 이름)을 그대로 쓰세요.

시각 자료 규칙:
- flowchart: 대화의 흐름(안건 → 논의 → 결정 → 할 일)이나 대화에서 설명된 절차를 Mermaid로 그립니다. "flowchart TD"로 시작하고, 노드 ID는 영문(A, B, C...), 라벨은 반드시 큰따옴표로 감싸세요. 예: A["예산 검토"] --> B{"승인?"}. 노드는 15개 이하로 하세요.
- charts: 대화에 나온 수치(금액, 수량, 일정, 비율 등)를 그래프로 만듭니다. 수치가 없으면 화자별 발언 비중이나 주제별 논의 비중처럼 대화에서 셀 수 있는 것을 쓰고, note에 근거를 적으세요. 1~3개.
- tables: 대화에 나온 수치·항목·계산을 표로 정리합니다. 계산이 언급됐다면 계산식과 결과를 열로 넣으세요. 할 일 표(할 일/담당/기한)도 좋습니다. 1~3개.
- 요청받지 않은 시각 자료는 만들지 마세요(flowchart는 null, charts와 tables는 빈 배열).`;

app.post("/api/analyze", requireUser, async (req, res, next) => {
  try {
    const { transcript, mode = "brief", options = {}, recordedAt } = req.body || {};
    if (!transcript || typeof transcript !== "string" || !transcript.trim()) throw httpError(400, "대화 내용이 비어 있습니다.");
    if (!MODE_GUIDE[mode]) throw httpError(400, "알 수 없는 모드입니다.");
    const wants = [
      options.flowchart && "flowchart(플로우차트)",
      options.chart && "charts(그래프)",
      options.table && "tables(수치·계산 표)",
    ].filter(Boolean);
    if (mode === "original" && !wants.length) throw httpError(400, "원문 모드는 시각 자료 옵션을 하나 이상 골라야 합니다.");

    const response = await getAnthropic().messages.parse({
      model: SUMMARY_MODEL,
      max_tokens: 16000,
      system: SYSTEM_PROMPT,
      output_config: { effort: mode === "detailed" ? "high" : "medium", format: zodOutputFormat(AnalysisSchema) },
      messages: [
        {
          role: "user",
          content:
            `${MODE_GUIDE[mode]}\n요청된 시각 자료: ${wants.length ? wants.join(", ") : "없음"}\n` +
            (recordedAt ? `녹음 시각: ${recordedAt}\n` : "") +
            `\n<transcript>\n${transcript}\n</transcript>`,
        },
      ],
    });
    if (response.stop_reason === "refusal") throw httpError(422, "분석 모델이 이 내용의 분석을 거절했습니다.");
    if (response.stop_reason === "max_tokens") throw httpError(500, "결과가 너무 길어 중간에 잘렸습니다.");
    if (!response.parsed_output) throw httpError(500, "분석 결과를 해석하지 못했습니다.");
    res.json({ analysis: response.parsed_output });
  } catch (err) {
    next(err);
  }
});

// ---------- 3. 노션으로 보내기 ----------
// 사용자가 앱 설정에 넣은 노션 통합 토큰과 페이지로 보냅니다(서버에 저장하지 않음).
app.post("/api/notion", requireUser, async (req, res, next) => {
  try {
    const { token, parentPageId, title, markdown } = req.body || {};
    if (!token || !parentPageId) throw httpError(400, "노션 토큰과 페이지 주소를 설정에서 입력해 주세요.");
    const pageId = extractNotionId(parentPageId);
    if (!pageId) throw httpError(400, "노션 페이지 주소에서 ID를 찾지 못했습니다.");
    const headers = {
      Authorization: `Bearer ${token}`,
      "Notion-Version": "2026-03-11",
      "Content-Type": "application/json",
    };
    // 주소가 데이터베이스(표)면 그 데이터베이스에 행(페이지)으로, 일반 페이지면 하위 페이지로 저장합니다.
    let parent = { type: "page_id", page_id: pageId };
    const db = await fetch(`${NOTION_URL}/v1/databases/${pageId}`, { headers });
    if (db.ok) {
      const info = await db.json().catch(() => ({}));
      const ds = info.data_sources?.[0]?.id;
      if (ds) parent = { type: "data_source_id", data_source_id: ds };
    }
    const r = await fetch(`${NOTION_URL}/v1/pages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        parent,
        // 제목 속성의 id는 페이지·데이터베이스 모두 "title"이라 이름이 '이름'이어도 그대로 씁니다.
        properties: { title: { title: [{ text: { content: String(title || "회의록").slice(0, 200) } }] } },
        markdown,
        markdown_version: "v2",
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const hint = r.status === 404 ? " (페이지나 데이터베이스의 ··· → 연결에서 만든 연결을 추가했는지 확인해 주세요)" : "";
      throw httpError(502, `노션 저장 실패: ${data.message || r.statusText}${hint}`);
    }
    res.json({ url: data.url || null });
  } catch (err) {
    next(err);
  }
});

function extractNotionId(s) {
  // URL의 쿼리·해시를 떼고, 끝에 붙은 32자리 ID를 씁니다(제목에 a~f 글자가 있어도 안전).
  const m = String(s).trim().split(/[?#]/)[0].replace(/-/g, "").match(/[0-9a-f]{32}$/i);
  if (!m) return null;
  const h = m[0];
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

app.use((err, _req, res, _next) => {
  const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
  console.error(`[${status}]`, err.message);
  res.status(status).json({ error: err.message || "서버 오류" });
});

app.listen(PORT, () => console.log(`회의노트: http://localhost:${PORT}`));
