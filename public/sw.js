// 앱 화면을 기기에 저장해 두고 저장된 것으로 바로 엽니다(서버가 자고 있어도 즉시 열림).
// 새 버전은 뒤에서 받아 두었다가 다음에 열 때 적용됩니다. API 요청과 음성은 캐시하지 않습니다.
const CACHE = "meeting-notes-v7";
const ASSETS = ["/", "/index.html", "/style.css", "/app.js", "/icon.svg", "/manifest.webmanifest", "/privacy.html",
  "/icon-192.png", "/icon-512.png", "/vendor/supabase/supabase.js"];

// 우리 서버가 보낸 진짜 파일인지 확인합니다. 서버가 잠에서 깨는 동안 Render가 보여 주는
// 대기 화면(검은 명령어 화면)은 이 표시가 없어서 저장하지 않습니다.
const isOurs = (r) => r && r.ok && r.headers.get("X-App") === "meeting-notes";

self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await Promise.all(ASSETS.map(async (u) => {
      const r = await fetch(u, { cache: "reload" });
      if (!isOurs(r)) throw new Error(`not ready: ${u}`); // 서버가 아직 안 깼으면 다음에 다시 설치
      await c.put(u, r);
    }));
    self.skipWaiting();
  })());
});
self.addEventListener("activate", (e) =>
  e.waitUntil((async () => {
    const ks = await caches.keys();
    await Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })())
);

async function refresh(req, key) {
  try {
    const r = await fetch(req);
    if (isOurs(r)) (await caches.open(CACHE)).put(key, r.clone());
    return r;
  } catch {
    return null;
  }
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.pathname.startsWith("/api/") || url.origin !== location.origin) return;
  // 화면 이동(앱 열기)은 주소 뒤의 ?code= 같은 값과 상관없이 저장된 첫 화면으로 엽니다.
  const key = url.pathname === "/" ? "/index.html" : url.pathname;
  e.respondWith((async () => {
    const hit = await caches.match(key, { ignoreSearch: true });
    if (hit) {
      e.waitUntil(refresh(req, key)); // 뒤에서 최신 파일로 바꿔 둠
      return hit;
    }
    const r = await refresh(req, key);
    return r || new Response("오프라인입니다", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  })());
});
