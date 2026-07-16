# 실시간 멀티모달 이해 PoC — 기술 리서치

- 날짜: 2026-07-16 (5개 병렬 리서치 에이전트가 공식 문서를 당일 웹에서 직접 확인)
- 목적: "사람이 **말하면서 동시에 그리고/쓰는** 것을 LLM이 실시간으로 이해하는가"를 검증하는 PoC의 기술 스택 선정

## 핵심 결론

1. **음성 + 이미지 동시 실시간 입력 API는 두 개 실존**: Google Gemini Live API(프리뷰), OpenAI Realtime API(GA). Anthropic Claude는 음성 API가 없음 — 대신 비전(손글씨·좌표 해석)이 가장 강력하고 측정 가능한 출력을 줌.
2. **비어 있는 지점(차별화 포인트)**: 기존 제품·데모(tldraw, Gemini Live 화면공유, 음성 화이트보드 튜터 등)는 전부 캔버스를 **~1FPS 스크린샷**으로만 봄. **스트로크 포인트 단위 타임스탬프(잉크) × 단어 단위 타임스탬프(음성)의 정밀 시간 정렬**로 지시대명사("이걸 여기로")를 해석하는 시스템은 아무도 출시하지 않았음. (개념적 선례는 1980년 MIT "Put-That-There" — 음성+포인팅 융합의 원조)
3. **한국어 스트리밍 STT + 단어 타임스탬프**는 두 경로 확보:
   - 네이티브 iPad: Apple **SpeechTranscriber** (iPadOS 26+, ko_KR 지원, `.audioTimeRange`로 단어 타이밍, 온디바이스·무료·오프라인)
   - 웹: **Deepgram Nova-3** (한국어 스트리밍 + 단어 타임스탬프 표준 제공, TTFT <300ms, 브라우저 직결 WebSocket + 단기 JWT)
   - 탈락: AssemblyAI(한국어 스트리밍 미지원), OpenAI 실시간 전사(단어 타임스탬프 없음), Google STT v2(gRPC 전용이라 서버 릴레이 필요)
4. **잉크 타임스탬프**:
   - PencilKit: `PKStrokePoint.timeOffset` (iOS 14+) — 포인트별 타이밍 내장. 절대시각 = `PKStrokePath.creationDate + timeOffset`. 단, 스트로크 진행 중 실시간 스트리밍은 UITouch 병행 캡처 필요.
   - 웹: Safari 18.2+ `getCoalescedEvents()`로 Apple Pencil 최대 240Hz 샘플 + 필압/틸트. 단 tldraw/Excalidraw/perfect-freehand 모두 포인트 타임스탬프를 저장하지 않으므로 `event.timeStamp`를 직접 기록해야 함.

## 옵션 비교 (이해 엔진)

|             | Gemini Live                                                | OpenAI Realtime                        | Claude (Messages)                                  |
| ----------- | ---------------------------------------------------------- | -------------------------------------- | -------------------------------------------------- |
| 상태        | Preview                                                    | GA (2025-08)                           | GA (음성 없음)                                     |
| 모델        | gemini-3.1-flash-live-preview                              | gpt-realtime-2.1                       | claude-sonnet-5 / opus-4-8                         |
| 음성 입력   | 네이티브 스트리밍 (16kHz PCM)                              | 네이티브 (WebRTC/WS)                   | 없음 → 외부 STT 필요                               |
| 캔버스 입력 | 프레임 최대 1FPS, 권장 768px                               | 세션 중 이미지 주입 (`input_image`)    | 이미지 (고해상도 2576px, 4784 tok)                 |
| 출력        | 음성(+전사 옵션), structured output 불가                   | 음성/텍스트, function calling          | 텍스트 스트리밍, structured output + **픽셀 좌표** |
| 세션        | A+V는 압축 없이 ~2분 (압축 시 무제한), WS 10분 단위 재접속 | 최대 60분, 128k ctx                    | 턴 기반 (제한 없음)                                |
| 지연        | 서브초 표방 (간헐 7–15s 스파이크 보고)                     | 낮음 (reasoning effort로 조절)         | 턴당 ~1–2s (스트리밍)                              |
| 비용 감각   | 오디오 in ~$0.005/분, 이미지 $1/1M tok                     | 오디오 in $32/1M tok, 이미지 $5/1M     | 1MP 스냅샷 ≈ $0.004 (Sonnet 5)                     |
| 강점        | 진짜 풀듀플렉스, 붙이기 쉬움                               | GA 안정성, 함수호출로 구조화           | 이해 깊이·좌표 근거·측정 가능성                    |
| 약점        | 1FPS·768px → 세밀 손글씨 유실 위험, 프리뷰 불안정          | 오디오 단가 높음, 이미지 한계 미문서화 | 풀듀플렉스 아님, STT 직접 조립                     |

## 엔진별 상세 메모

### Gemini Live API

- 한 WebSocket 세션에 오디오(16kHz PCM)와 이미지 프레임(JPEG/PNG, 최대 1FPS, 세션당 3,000장)을 인터리브 입력.
- 출력은 네이티브 오디오(24kHz) — 텍스트가 필요하면 output transcription 활성화. Structured output 미지원.
- 자동 VAD/barge-in 내장. gemini-3.1-flash-live는 SEQUENTIAL 함수호출만, 2.5-flash native audio는 NON_BLOCKING 지원.
- 오디오+비디오 세션은 context window compression을 켜야 2분 제한이 풀림 → **초기에 실검증 필요한 최대 리스크**.
- 클라이언트 인증: ephemeral token (`client.authTokens.create`). 브라우저는 `@google/genai` SDK `live.connect()`, 네이티브 Swift는 Firebase AI Logic SDK가 공식 지원.

### OpenAI Realtime API

- `conversation.item.create`에 `input_image`(base64 data URL) 콘텐츠 파트로 **세션 중 캔버스 스냅샷 주입** 공식 지원 (gpt-realtime GA 스냅샷, -2, -2.1).
- 브라우저/모바일은 WebRTC 권장(데이터 채널 "oai-events"), 서버 파이프라인은 WebSocket. Structured outputs 미지원 → function calling으로 구조화.
- 이미지 해상도/토큰/세션당 장수 한계 미문서화. 실시간 전사에 단어 타임스탬프 없음.

### Claude

- 음성/오디오 API 없음 (2026-07 기준, SDK 이슈 #1198 오픈 상태).
- 고해상도 비전 티어(Fable 5, Opus 4.8/4.7, Sonnet 5): 2576px 장변, 4784 비주얼 토큰, 베타 플래그 불필요.
- **공식 "Coordinates and bounding boxes" 가이드**: 픽셀 좌표로 객체 위치 반환 → 지시 해석("이거"가 가리키는 객체)을 기계가 채점 가능한 형태로 출력 가능. structured output(json_schema)과 결합.
- 프롬프트 캐싱: 시스템 프롬프트+이전 턴은 0.1x로 재사용, 새 스냅샷만 신규 과금. 1000×1000 스냅샷 ≈ 1296 tok ≈ $0.004 (Sonnet 5).
- 인터랙티브 루프에는 Sonnet 5(빠름, ~8월까지 인트로 $2/$10) 또는 Haiku 4.5(최속, 단 표준 비전 티어 1568px). Fable 5는 턴이 느려 실시간 루프 부적합.

### 스트리밍 STT (한국어 + 단어 타임스탬프 필수 조건)

- **Apple SpeechTranscriber** (iPadOS 26+): ko_KR 포함, `.audioTimeRange` 속성으로 단어 타이밍(CMTimeRange), `.volatileResults`로 실시간 부분 결과. 온디바이스·무료. 네이티브 앱 전용(Safari 불가). 구형 iPad는 하드웨어 요건 확인 필요.
- **Deepgram Nova-3**: 한국어(ko) 스트리밍 지원 확정, 단어별 start/end/confidence 표준 제공. 브라우저 직결: `wss://api.deepgram.com/v1/listen` + `/v1/auth/grant` 단기 JWT. ≈$0.46/시간. 주의: `language=multi`(코드스위칭)에 한국어 미포함 → 세션당 ko 또는 en 선택(또는 듀얼 스트림).
- Safari 내장 Web Speech API는 단어 타임스탬프가 없어 시간 정렬용으로 부적합.

## 선행 사례와 갭

- **tldraw**: Make Real(스케치→HTML), tldraw computer, agents starter kit, fairies(공간 에이전트). 에이전트는 스크린샷+구조화된 shape JSON으로 캔버스를 읽음. **음성 구동은 전무**. $10M Series A (2025-04).
- **Gemini Live / ChatGPT 화면공유**: 말하면서 화면을 보여주는 소비자 기능은 보편화됐지만 전부 화면 전체를 ~1FPS 비디오로 소비 — 잉크·스트로크 타이밍 인지 없음.
- **음성+화이트보드 튜터류** (BoardSpace, Pengi 등): 전부 스크린샷 기반.
- **갭**: 잉크 타임라인 × 음성 타임라인 융합으로 지시 해석을 하는 출시 제품 없음.

## 추천 PoC 아키텍처 (v0)

핵심 원칙: **캡처 레이어와 이해 레이어를 분리**하고, 세션을 시간 정렬된 이벤트 로그로 녹화한다.

```
[캡처]  펜 스트로크 (포인트별 t, x, y, 필압)
        음성 단어 (단어별 t_start, t_end, 텍스트)
        캔버스 스냅샷 (주요 시점 PNG)
           │  모두 하나의 세션 클록으로 정렬 → session.jsonl 녹화
           ▼
[세그먼터] 발화 경계 / 펜 휴지 감지 → "모먼트 패킷" 생성
           = 스냅샷 + 정렬된 트랜스크립트 + 스트로크 메타 JSON
             ("'이거'라고 말한 t=12.4s에 펜은 (312,208), 직전 스트로크는 원형")
           ▼
[이해]    LLM 호출 (스트리밍) → structured output:
           { 의도 요약, 지시 해석: {표현: "이거", 대상 객체, 좌표}, 신뢰도 }
           ▼
[검증 UI] 캔버스 옆 "AI 이해 로그" 패널 — 사람이 맞음/틀림 채점
[리플레이] 녹화된 세션을 다른 모델/프롬프트에 재생 → 이해율 비교 (A/B)
```

- 녹화-리플레이 덕분에 "완벽하게 이해하는가"가 감(vibe)이 아니라 **측정 가능한 지표**(지시 해석 정확도, 손글씨 인식률, 의도 요약 정확도)가 됨.
- 캡처 레이어는 엔진 독립적 → 나중에 Gemini Live 풀듀플렉스 모드를 병렬 추가 가능.

## 주요 리스크

1. Gemini Live의 오디오+비디오 세션 안정성(압축 켠 장시간 세션)은 실검증 전까지 미지수.
2. 1FPS·768px 프레임 경로의 손글씨 판독 품질은 벤치마크가 없음 — 정적 이미지 OCR 성능(우수)에서 유추한 것.
3. Safari `event.timeStamp` 정밀도(핑거프린팅 방지용 라운딩)가 ms 단위 정렬에 충분한지 실기기 확인 필요.
4. 프리뷰 모델 ID는 수개월 단위로 회전 — 빌드 시점에 고정하고 교체 대비.

## 출처 (주요)

- Gemini Live: ai.google.dev/gemini-api/docs/live-api (+capabilities, session-management, ephemeral-tokens, pricing), firebase.google.com/docs/ai-logic/live-api
- OpenAI: developers.openai.com/api/docs/guides/realtime (+realtime-conversations, realtime-webrtc, models/gpt-realtime-2.1, pricing)
- Claude: platform.claude.com/docs — vision.md, vision-coordinates.md, prompt-caching.md, models/overview.md
- STT: developer.apple.com/documentation/speech/speechtranscriber, WWDC25 #277, developers.deepgram.com (models-languages, auth/grant), assemblyai.com/docs, developers.openai.com speech-to-text
- 잉크/선행 사례: developer.apple.com PKStrokePoint.timeOffset, webkit.org Safari 18.2 release notes, tldraw.dev/docs/ai, tldraw Substack (Make Real)
