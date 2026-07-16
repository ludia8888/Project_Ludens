# Ludens Lab — 음성+판서 실시간 이해 검증 PoC

사람이 **말하면서 동시에 그리고/쓰는** 것을 LLM이 얼마나 정확히 이해하는지 검증하는 실험 도구.
iPad Safari에서 Apple Pencil로 그리며 말하면, 발화가 끝날 때마다 AI가 "지금 사용자가 무엇을 의도했는지"를
해석해 우측 로그에 표시하고, 사람이 ✅/🟡/❌로 채점한다.

핵심 메커니즘: **잉크 포인트별 타임스탬프 × STT 단어별 타임스탬프의 시간 정렬**.
"이걸 여기로 옮겨줘"의 "이걸"이 발화된 순간 펜이 캔버스 어디에 있었는지를 계산해서 모델에 전달한다.

## 빠른 시작

```bash
npm install

# 환경변수 설정 — 프로젝트 루트에 .env 파일을 만들고 아래 두 줄을 채운다
#   ANTHROPIC_API_KEY=sk-ant-...     (console.anthropic.com)
#   DEEPGRAM_API_KEY=...             (console.deepgram.com — 가입 시 무료 크레딧)

npm run dev
```

- Mac에서 열기: `https://localhost:5173` (self-signed 인증서 경고 → 계속 진행)
- **iPad에서 열기**: 같은 Wi-Fi에서 `https://<맥의 IP>:5173`
  - 맥 IP 확인: `ipconfig getifaddr en0`
  - Safari 인증서 경고에서 "상세 정보 보기 → 웹 사이트 방문" 선택
  - 마이크 권한 허용
- HTTPS 없이 로컬 디버그만: `npm run dev:http` → `http://localhost:5173`

## 사용법

1. **세션 시작** → 마이크가 켜지고 Deepgram 스트리밍 STT 연결
2. 말하면서 Apple Pencil(또는 마우스)로 그리기 — 예: 동그라미를 그리며 _"이걸 오른쪽으로 옮기고 싶어"_
3. 발화가 끝나면(Deepgram endpointing) 자동으로 "모먼트"가 생성되어 Claude에게 전달됨
4. 우측 **AI 이해 로그**에서 해석 확인 — 지시 표현 칩을 누르면 캔버스에 해석된 위치가 마커로 표시됨
5. 각 해석을 ✅(정확)/🟡(부분)/❌(오해)로 채점 → 상단에 이해율 점수 누적
6. **세션 저장** → `sessions/*.json`에 시간 정렬 이벤트 로그 전체가 저장됨 (나중에 다른 모델/프롬프트로 리플레이 비교용)

- 마이크 없이 테스트: 하단 입력창에 문장을 치고 Enter (발화 시뮬레이션)
- `ANTHROPIC_API_KEY`가 없으면 목(mock) 해석이 표시됨 (파이프라인 테스트용)

## 모먼트에 담기는 것

발화 경계마다 Claude(기본: `claude-sonnet-5`)에 전송:

- **캔버스 스냅샷 PNG** — 이번 모먼트의 새 스트로크는 파란색, 이전 잉크는 회색
- **시간 정렬 JSON** — 단어별 `{t0, t1, 발화 순간의 펜 좌표}`, 새 스트로크의 시간범위·bbox·경로, 직전 해석 요약
- 응답은 structured output(JSON): 의도, 해석 근거, 지시 표현 해석(좌표 포함), 손글씨 OCR, 그림 해석, 확신도, 확인 질문

## 설정 (.env)

| 변수                  | 기본              | 설명                                        |
| --------------------- | ----------------- | ------------------------------------------- |
| `ANTHROPIC_API_KEY`   | —                 | 필수. Claude 해석 엔진                      |
| `DEEPGRAM_API_KEY`    | —                 | 필수. 한국어 스트리밍 STT (단어 타임스탬프) |
| `ANTHROPIC_MODEL`     | `claude-sonnet-5` | 해석 모델                                   |
| `LUDENS_THINKING`     | `disabled`        | `adaptive`로 바꾸면 지연↑ 이해 깊이↑        |
| `LUDENS_EFFORT`       | `medium`          | `low` / `medium` / `high`                   |
| `LUDENS_STT_LANGUAGE` | `ko`              | Deepgram 언어 (`en` 등)                     |

## 구조

```
server/index.ts      로컬 API 서버 (:8787) — Deepgram 토큰 발급, Claude 프록시, 세션 저장
src/lib/clock.ts     세션 단일 클록 (모든 타임스탬프의 기준)
src/ink/             잉크 캡처 (포인터 이벤트 + getCoalescedEvents, 포인트별 t/x/y/필압)
src/audio/mic.ts     마이크 → AudioWorklet → Int16 PCM
src/stt/deepgram.ts  Deepgram Nova-3 스트리밍 (단어 타임스탬프 → 세션 시각 정렬)
src/moments/         모먼트 패킷 생성 (스냅샷 + 단어↔펜 정렬 데이터)
src/session/         세션 녹화 (리플레이/모델 비교용 이벤트 로그)
docs/                기술 리서치 문서
sessions/            저장된 세션 로그 (gitignore)
```

## 알려진 한계 (v0)

- 손가락 입력은 무시함 (팜 리젝션 대용) — Apple Pencil 또는 마우스로만 그리기
- Deepgram `language=ko`는 한·영 혼용 발화(code-switching)를 공식 지원하지 않음
- 펜 hover 위치는 캡처하지 않음 — 지시 표현 시점에 펜이 화면에 닿아있지 않으면 ±0.7초 내 가장 가까운 잉크 샘플로 대체
- 발화 없이 그림만 그린 경우 자동 모먼트가 생기지 않음 → "지금 해석" 버튼 사용
- iPad에서 앱 전환·화면 잠금 후 복귀 시 오디오/STT 자동 재연결 없음 → 세션을 재시작해야 함
