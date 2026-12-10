# 회의노트 (Meeting Notes)

오픈소스(MIT) 회의 녹음·정리 앱

앱을 열면 바로 녹음하고, 버튼을 누르면 멈춘 뒤 화자를 구분한 대화 전문을 보여 주는 웹앱(PWA)입니다.
갤럭시(크롬·삼성 인터넷) 우선, 아이폰(사파리)도 지원합니다.

## 흐름
1. 앱 실행 → 바로 녹음 (처음 한 번만 녹음 동의와 끊김 방지 안내)
2. 녹음 버튼 → 녹음 종료 → ElevenLabs Scribe로 받아쓰기 + 화자 구분 → 화자별 대화 표시
   - 화자 이름을 눌러 실제 이름으로 바꿀 수 있음
3. 정리 버튼 3개: ① 텍스트 원문 ② 간단 요약 ③ 정밀 요약
   - 옵션(Claude 추가 분석): 플로우차트(Mermaid), 그래프(막대·선·원), 수치·계산표
4. 내보내기: PDF(인쇄 → PDF로 저장), 노션(설정에서 통합 토큰과 페이지 입력), Claude 아티팩트(클립보드 복사 후 Claude 열기, 또는 HTML 받기)

## 녹음 끊김 대비
- 3초마다 녹음 조각을 휴대폰(IndexedDB)에 저장, 백그라운드로 갈 때 즉시 저장
- 앱이 꺼졌다가 3시간 안에 다시 열면 같은 회의로 이어서 녹음, 서버에서 ffmpeg로 하나로 합침
- 변환 실패나 오래된 녹음은 첫 화면 배너에서 "대화로 변환"으로 복구
- 녹음 중 화면 꺼짐 방지(Wake Lock), 갤럭시 배터리 최적화 제외 안내

## 로그인과 회의록 저장 (Supabase, 선택)
- `SUPABASE_URL`, `SUPABASE_ANON_KEY`를 넣으면 이메일 코드 로그인이 켜지고, 회의록(대화·정리 결과)이 계정에 저장돼 기기 간에 동기화돼요. 음성은 저장하지 않아요.
- 받아쓰기·분석 API는 로그인한 사용자만 쓸 수 있어요.
- 테이블과 권한(RLS)은 `supabase/migrations/0001_meetings.sql`을 적용하세요.
- 아이폰 홈 화면 앱에서는 메일 링크가 다른 창으로 열리므로, Supabase 대시보드의 Authentication → Emails → Magic Link 템플릿에 `{{ .Token }}`(6자리 코드)을 넣어 주세요.
- 두 값을 비워 두면 로그인 없이 각 기기에만 저장하는 모드로 동작해요.

## 실행
```bash
npm install
cp .env.example .env   # ELEVENLABS_API_KEY, ANTHROPIC_API_KEY (+ 선택: SUPABASE_URL, SUPABASE_ANON_KEY)
npm start              # http://localhost:3000
```
마이크와 PWA 설치는 HTTPS(또는 localhost)에서만 됩니다. 폰에서 쓰려면 HTTPS로 배포해야 합니다.

## 알려진 한계
- 브라우저 앱이라 화면에서 완전히 내려가 오래 있으면 OS가 녹음을 멈출 수 있음(저장된 부분까지는 남고 이어서 녹음됨)
- 노션은 사용자별 내부 통합 토큰 방식(공개 출시 시 노션 OAuth로 바꾸는 것을 권장)
- Claude 아티팩트는 외부 앱이 직접 만들 수 있는 API가 없어 복사·붙여넣기 방식
- 개인정보처리방침은 초안

## 배포 (Render)
`render.yaml`이 들어 있어 Render Blueprint로 바로 배포할 수 있어요. 키는 Render 환경변수 화면에 넣으세요.

## 라이선스
MIT
