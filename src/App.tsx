import { useEffect, useRef, useState } from "react";
import InkCanvas from "./ink/InkCanvas";
import UnderstandingLog from "./ui/UnderstandingLog";
import { InkStore } from "./ink/store";
import { Recorder } from "./session/recorder";
import { buildMomentPacket } from "./moments/packet";
import { startMic, type MicSession } from "./audio/mic";
import { startStt, type SttSession } from "./stt/deepgram";
import { startClock, stopClock, now } from "./lib/clock";
import { postSSE, parseUpToKey } from "./lib/stream";
import { executeActions } from "./actions/executor";
import type { Grade, Interpretation, Moment, Word } from "./lib/types";

interface Health {
  ok: boolean;
  model: string;
  thinking: string;
  effort: string;
  anthropic: boolean;
  deepgram: boolean;
  sttLanguage: string;
}

export default function App() {
  const storeRef = useRef(new InkStore());
  const recorderRef = useRef(new Recorder());
  const micRef = useRef<MicSession | null>(null);
  const sttRef = useRef<SttSession | null>(null);
  const currentWordsRef = useRef<Word[]>([]);
  const lastMomentEndRef = useRef(0);
  const interpretationsRef = useRef<Interpretation[]>([]);
  const canvasAreaRef = useRef<HTMLDivElement>(null);
  // 이미 모먼트에 포함시킨 완료 스트로크 id (모먼트 경계에 걸친 스트로크 중복 방지)
  const sentStrokeIdsRef = useRef(new Set<number>());
  // STT 잔여 flush 등 비동기 콜백에서 stale state 대신 참조할 실행 플래그
  const runningRef = useRef(false);
  // 액션 undo 스택 — 역연산 방식: 해당 액션만 되돌리고 이후 그린 잉크는 보존
  const undoStackRef = useRef<{ momentId: number; undoAll: () => void }[]>([]);
  // 액션 실행 직렬화 큐 (연달아 도착한 모먼트의 애니메이션 동시 실행 방지)
  const actionChainRef = useRef<Promise<void>>(Promise.resolve());
  // 세션 세대 토큰 — 세션 재시작 후 도착하는 stale 비동기 결과 무시용
  const sessionGenRef = useRef(0);
  // 모먼트 id 시퀀스 (세션마다 리셋 — 모듈 전역이면 HMR/재시작 시 key 충돌)
  const momentSeqRef = useRef(1);

  const [running, setRunning] = useState(false);
  const [undoCount, setUndoCount] = useState(0);
  const [health, setHealth] = useState<Health | null>(null);
  const [sttStatus, setSttStatus] = useState<string>("대기");
  const [interim, setInterim] = useState("");
  const [micLevel, setMicLevel] = useState(0);
  const [micRate, setMicRate] = useState<number | null>(null);
  const [moments, setMoments] = useState<Moment[]>([]);
  const [markers, setMarkers] = useState<
    { x: number; y: number; label: string }[]
  >([]);
  const [markerScale, setMarkerScale] = useState(1);
  const [notice, setNotice] = useState<string>("");
  const [debugText, setDebugText] = useState("");

  useEffect(() => {
    fetch("/api/health")
      .then((r) => r.json())
      .then(setHealth)
      .catch(() =>
        setNotice(
          "API 서버에 연결할 수 없습니다. `npm run dev`가 켜져 있나요?",
        ),
      );
  }, []);

  // ---------------------------------------------------------------------
  // 세션 시작/종료
  // ---------------------------------------------------------------------

  async function startSession() {
    if (running) return;
    // iOS Safari: AudioContext는 사용자 제스처의 "동기 구간"에서 만들어야 한다.
    // 어떤 await보다 먼저 생성하고 resume을 걸어둔다.
    let audioCtx: AudioContext | null = null;
    try {
      audioCtx = new AudioContext();
      void audioCtx.resume();
    } catch {
      audioCtx = null;
    }

    storeRef.current.clear();
    window.dispatchEvent(new Event("ludens:redraw"));
    currentWordsRef.current = [];
    lastMomentEndRef.current = 0;
    interpretationsRef.current = [];
    sentStrokeIdsRef.current = new Set();
    undoStackRef.current = [];
    actionChainRef.current = Promise.resolve();
    sessionGenRef.current += 1;
    momentSeqRef.current = 1;
    setUndoCount(0);
    setMoments([]);
    setMarkers([]);
    setNotice("");
    startClock();
    recorderRef.current.start({
      model: health?.model,
      thinking: health?.thinking,
      effort: health?.effort,
      userAgent: navigator.userAgent,
    });
    setRunning(true);
    runningRef.current = true;

    // 마이크 + STT는 실패해도 세션은 유지 (펜 + 텍스트 시뮬레이션으로 검증 가능)
    try {
      // STT 연결(토큰 발급 왕복)이 끝나기 전에 도착하는 오디오를 버퍼링해서
      // "첫 캡처 샘플 = Deepgram 스트림 t=0" 정렬이 깨지지 않게 한다.
      let sttSession: SttSession | null = null;
      const pendingChunks: Int16Array[] = [];
      let pendingAudioStart: number | null = null;

      const mic = await startMic(
        audioCtx,
        (pcm) => {
          if (sttSession) sttSession.sendAudio(pcm);
          else pendingChunks.push(pcm);
        },
        (level) => setMicLevel(level),
        (chunkDur) => {
          const t = Math.max(0, now() - chunkDur);
          if (sttSession) sttSession.setAudioStart(t);
          else pendingAudioStart = t;
        },
      );
      micRef.current = mic;
      setMicRate(mic.sampleRate);

      const stt = await startStt(mic.sampleRate, health?.sttLanguage ?? "ko", {
        onFinalWords: (words, speechFinal) => {
          if (!runningRef.current) return;
          if (words.length > 0) {
            currentWordsRef.current.push(...words);
            recorderRef.current.add({ type: "words", t: now(), words });
          } else {
            // 빈 인식 결과도 기록 (오디오는 흐르는데 인식이 안 되는 상황 진단용)
            recorderRef.current.add({
              type: "empty_final",
              t: now(),
              speechFinal,
            });
          }
          if (speechFinal) void fireMoment("speech_final");
        },
        onInterim: setInterim,
        onStatus: (status, detail) => {
          recorderRef.current.add({
            type: "stt_status",
            t: now(),
            status,
            detail,
          });
          setSttStatus(
            status === "open"
              ? "듣는 중"
              : status === "connecting"
                ? "연결 중"
                : status === "closed"
                  ? "연결 끊김"
                  : `오류: ${detail ?? ""}`,
          );
        },
      });
      // 버퍼 재생: 시작 시각 보정 → 밀린 청크 순서대로 전송 → 이후 직송
      if (pendingAudioStart !== null) stt.setAudioStart(pendingAudioStart);
      for (const chunk of pendingChunks.splice(0)) stt.sendAudio(chunk);
      sttSession = stt;
      sttRef.current = stt;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setSttStatus("음성 사용 불가");
      setNotice(
        `마이크/STT 초기화 실패: ${message} — 펜과 텍스트 시뮬레이션은 사용 가능합니다.`,
      );
    }
  }

  function stopSession() {
    runningRef.current = false;
    micRef.current?.stop();
    micRef.current = null;
    sttRef.current?.stop();
    sttRef.current = null;
    setRunning(false);
    setInterim("");
    setMicLevel(0);
    setSttStatus("대기");
    stopClock();
  }

  // ---------------------------------------------------------------------
  // 모먼트 생성 → Claude 해석
  // ---------------------------------------------------------------------

  async function fireMoment(trigger: string, wordsOverride?: Word[]) {
    if (!runningRef.current) return;
    const store = storeRef.current;
    const words = wordsOverride ?? currentWordsRef.current.splice(0);
    const sinceT = lastMomentEndRef.current;
    // 이미 이전 모먼트에 (완성본으로) 보낸 스트로크는 제외.
    // 경계에 걸친 진행 중 스트로크는 이번엔 부분, 완료 후 모먼트에서 continued로 한 번 더 간다.
    const newStrokes = store
      .since(sinceT)
      .filter((s) => !sentStrokeIdsRef.current.has(s.id));
    if (words.length === 0 && newStrokes.length === 0) return;

    const area = canvasAreaRef.current;
    const logicalW = area?.clientWidth ?? 1024;
    const logicalH = area?.clientHeight ?? 768;

    const t1 = now();
    const packet = buildMomentPacket(
      store,
      words,
      newStrokes,
      sinceT,
      logicalW,
      logicalH,
      interpretationsRef.current,
    );
    lastMomentEndRef.current = t1;
    const activeId = store.active?.id;
    for (const s of newStrokes) {
      if (s.id !== activeId) sentStrokeIdsRef.current.add(s.id);
    }

    const moment: Moment = {
      id: momentSeqRef.current++,
      t0: sinceT,
      t1,
      words,
      strokeCount: newStrokes.length,
      exportScale: packet.exportScale,
      pending: true,
    };
    setMoments((prev) => [...prev, moment]);
    recorderRef.current.add({
      type: "moment",
      t: t1,
      momentId: moment.id,
      trigger,
      words,
      alignment: packet.alignment,
    });

    try {
      // SSE 스트리밍 소비: 스키마 필드 순서 덕분에
      //  - "confidence" 키 등장 → intent 완성 → 즉시 표시
      //  - "deixis" 키 등장 → confidence/question/actions 완성 → 게이트 판정 후 즉시 실행
      //  - detail은 아직 생성 중이어도 액션은 이미 움직인다
      let streamBuf = "";
      let intentShown = false;
      let earlyGateDone = false;
      let done: {
        interpretation?: Interpretation;
        usage?: Moment["usage"];
        mock?: boolean;
      } | null = null;
      let streamError: string | null = null;

      const gate = (interp: Interpretation): "executing" | "awaiting" => {
        const autoRun =
          interp.confidence >= 0.75 && !(interp.question ?? "").trim();
        return autoRun ? "executing" : "awaiting";
      };

      await postSSE(
        "/api/interpret",
        { image: packet.imageBase64, alignment: packet.alignment },
        (event, data) => {
          if (event === "delta") {
            streamBuf += data.text as string;
            if (!intentShown) {
              const p = parseUpToKey(streamBuf, "confidence") as {
                intent?: string;
              } | null;
              if (p?.intent) {
                intentShown = true;
                setMoments((prev) =>
                  prev.map((m) =>
                    m.id === moment.id ? { ...m, liveIntent: p.intent } : m,
                  ),
                );
              }
            }
            if (!earlyGateDone) {
              const p = parseUpToKey(streamBuf, "deixis") as
                (Partial<Interpretation> & { actions?: unknown[] }) | null;
              if (p && Array.isArray(p.actions)) {
                earlyGateDone = true;
                if (p.actions.length > 0) {
                  // 확인 버튼이 최종 응답 전에도 동작하도록 부분 해석을 임시 저장
                  const partial: Interpretation = {
                    intent: p.intent ?? "",
                    confidence: p.confidence ?? 0,
                    question: p.question ?? null,
                    actions: p.actions as Interpretation["actions"],
                    deixis: [],
                    handwriting: [],
                    drawing: null,
                    detail: "",
                  };
                  const state = gate(partial);
                  setMoments((prev) =>
                    prev.map((m) =>
                      m.id === moment.id
                        ? { ...m, interpretation: partial, actionState: state }
                        : m,
                    ),
                  );
                  if (state === "executing") {
                    runActions(moment.id, partial, packet.exportScale);
                  }
                }
              }
            }
          } else if (event === "done") {
            done = data;
          } else if (event === "error") {
            streamError = (data.error as string) ?? "해석 스트림 오류";
          }
        },
      );

      if (streamError && !done) throw new Error(streamError);
      const finalData = done as {
        interpretation?: Interpretation;
        usage?: Moment["usage"];
        mock?: boolean;
      } | null;
      if (!finalData?.interpretation) {
        throw new Error(streamError ?? "해석 응답이 비어 있습니다");
      }
      const interp = finalData.interpretation;
      interpretationsRef.current.push(interp);
      recorderRef.current.add({
        type: "interpretation",
        t: now(),
        momentId: moment.id,
        interpretation: interp,
        usage: finalData.usage,
        mock: finalData.mock,
      });
      const hasActions = interp.actions && interp.actions.length > 0;
      setMoments((prev) =>
        prev.map((m) =>
          m.id === moment.id
            ? {
                ...m,
                pending: false,
                liveIntent: undefined,
                interpretation: interp,
                usage: finalData.usage,
                mock: finalData.mock,
                // 조기 게이트가 이미 상태를 정했다면 유지
                actionState:
                  m.actionState ?? (hasActions ? gate(interp) : undefined),
              }
            : m,
        ),
      );
      // 조기 실행이 안 된 경우(스트림 순서가 예상과 달랐던 경우)의 안전망
      if (!earlyGateDone && hasActions && gate(interp) === "executing") {
        runActions(moment.id, interp, packet.exportScale);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      recorderRef.current.add({
        type: "interpretation_error",
        t: now(),
        momentId: moment.id,
        message,
      });
      setMoments((prev) =>
        prev.map((m) =>
          m.id === moment.id ? { ...m, pending: false, error: message } : m,
        ),
      );
    }
  }

  // ---------------------------------------------------------------------
  // 액션 실행 / 확인 / undo
  // ---------------------------------------------------------------------

  function runActions(
    momentId: number,
    interp: Interpretation,
    exportScale: number,
  ) {
    const gen = sessionGenRef.current;
    // 직렬화: 이전 모먼트의 액션/애니메이션이 끝난 뒤에만 실행
    actionChainRef.current = actionChainRef.current.then(async () => {
      if (gen !== sessionGenRef.current) return; // 세션이 재시작됨 — stale 실행 폐기
      const store = storeRef.current;
      try {
        const outcome = await executeActions(
          store,
          interp.actions,
          exportScale,
        );
        if (gen !== sessionGenRef.current) return;
        recorderRef.current.add({
          type: "actions_executed",
          t: now(),
          momentId,
          actions: interp.actions,
          results: outcome.summaries,
          appliedCount: outcome.appliedCount,
        });
        if (outcome.appliedCount > 0) {
          undoStackRef.current.push({ momentId, undoAll: outcome.undoAll });
          setUndoCount(undoStackRef.current.length);
        }
        setMoments((prev) =>
          prev.map((m) =>
            m.id === momentId
              ? {
                  ...m,
                  actionState: outcome.appliedCount > 0 ? "executed" : "failed",
                }
              : m,
          ),
        );
      } catch (err) {
        if (gen !== sessionGenRef.current) return;
        const message = err instanceof Error ? err.message : String(err);
        recorderRef.current.add({
          type: "actions_error",
          t: now(),
          momentId,
          message,
        });
        setMoments((prev) =>
          prev.map((m) =>
            m.id === momentId ? { ...m, actionState: "failed" } : m,
          ),
        );
        setNotice(`액션 실행 실패: ${message}`);
      }
    });
  }

  function onConfirmActions(moment: Moment) {
    // 재진입 가드: awaiting 상태에서만 실행 (더블클릭/중복 실행 방지)
    if (!moment.interpretation || moment.actionState !== "awaiting") return;
    setMoments((prev) =>
      prev.map((m) =>
        m.id === moment.id ? { ...m, actionState: "executing" } : m,
      ),
    );
    recorderRef.current.add({
      type: "actions_confirmed",
      t: now(),
      momentId: moment.id,
    });
    runActions(moment.id, moment.interpretation, moment.exportScale);
  }

  function onCancelActions(moment: Moment) {
    recorderRef.current.add({
      type: "actions_cancelled",
      t: now(),
      momentId: moment.id,
    });
    setMoments((prev) =>
      prev.map((m) =>
        m.id === moment.id ? { ...m, actionState: "cancelled" } : m,
      ),
    );
  }

  function undoLast() {
    const entry = undoStackRef.current.pop();
    if (!entry) return;
    setUndoCount(undoStackRef.current.length);
    entry.undoAll(); // 역연산 — 그 사이 그린 잉크는 보존됨
    recorderRef.current.add({
      type: "actions_undone",
      t: now(),
      momentId: entry.momentId,
    });
    setMoments((prev) =>
      prev.map((m) =>
        m.id === entry.momentId ? { ...m, actionState: "undone" } : m,
      ),
    );
  }

  // ---------------------------------------------------------------------
  // 채점 / deixis 마커 / 저장 / 시뮬레이션
  // ---------------------------------------------------------------------

  function onGrade(momentId: number, grade: Grade) {
    setMoments((prev) =>
      prev.map((m) => (m.id === momentId ? { ...m, grade } : m)),
    );
    recorderRef.current.add({ type: "grade", t: now(), momentId, grade });
  }

  function onShowDeixis(moment: Moment) {
    if (!moment.interpretation) return;
    const ms = moment.interpretation.deixis
      .filter((d) => d.x !== null && d.y !== null)
      .map((d) => ({
        x: d.x as number,
        y: d.y as number,
        label: d.expression,
      }));
    setMarkerScale(moment.exportScale);
    setMarkers(ms);
    window.setTimeout(() => setMarkers([]), 6000);
  }

  async function saveSession() {
    try {
      const path = await recorderRef.current.save();
      setNotice(`세션 저장됨: ${path}`);
    } catch (err) {
      setNotice(
        `저장 실패: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  function simulateSpeech() {
    const text = debugText.trim();
    if (!text || !running) return;
    const tokens = text.split(/\s+/);
    const t1 = now();
    const t0 = Math.max(lastMomentEndRef.current, t1 - 2.5);
    const dur = (t1 - t0) / tokens.length;
    const words: Word[] = tokens.map((w, i) => ({
      w,
      t0: t0 + i * dur,
      t1: t0 + (i + 1) * dur,
      conf: 1,
    }));
    setDebugText("");
    recorderRef.current.add({ type: "words", t: t1, words, simulated: true });
    void fireMoment("simulated", words);
  }

  const keysMissing =
    health && (!health.anthropic || !health.deepgram)
      ? [
          !health.anthropic ? "ANTHROPIC_API_KEY" : null,
          !health.deepgram ? "DEEPGRAM_API_KEY" : null,
        ]
          .filter(Boolean)
          .join(", ")
      : null;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <strong>Ludens Lab</strong>
          <span className="brand-sub">음성+판서 실시간 이해 검증</span>
        </div>

        <div className="controls">
          {!running ? (
            <button className="primary" onClick={() => void startSession()}>
              ● 세션 시작
            </button>
          ) : (
            <button className="danger" onClick={stopSession}>
              ■ 세션 종료
            </button>
          )}
          <button onClick={() => void fireMoment("manual")} disabled={!running}>
            지금 해석
          </button>
          <button
            onClick={() => void saveSession()}
            disabled={moments.length === 0}
          >
            세션 저장
          </button>
          <button onClick={undoLast} disabled={undoCount === 0}>
            ↩ 되돌리기
          </button>
        </div>

        <div className="status">
          <span
            className={`mic-dot ${running && micLevel > 0.02 ? "hot" : ""}`}
          />
          {running && micRate && (
            <span className="mic-meter">
              입력 {Math.min(100, Math.round(micLevel * 200))}% ·{" "}
              {Math.round(micRate / 1000)}kHz
            </span>
          )}
          <span className="stt-status">{running ? sttStatus : "대기"}</span>
          {health && (
            <span className="model-badge">
              {health.model} · {health.thinking}/{health.effort}
            </span>
          )}
        </div>
      </header>

      {(notice || keysMissing) && (
        <div className="notice">
          {keysMissing && (
            <span>⚠ .env에 {keysMissing} 설정 필요 (README 참고). </span>
          )}
          {notice}
        </div>
      )}

      <main className="workspace">
        <section className="canvas-area" ref={canvasAreaRef}>
          <InkCanvas
            store={storeRef.current}
            enabled={running}
            markers={markers}
            markerScale={markerScale}
          />
          {interim && <div className="interim">🎙 {interim}</div>}
          {!running && (
            <div className="canvas-hint">
              세션을 시작한 뒤, <b>말하면서</b> Apple Pencil(또는 마우스)로
              그려보세요.
              <br />
              예: 동그라미를 그리며 “이걸 오른쪽으로 옮기고 싶어”
            </div>
          )}
        </section>

        <UnderstandingLog
          moments={moments}
          onGrade={onGrade}
          onShowDeixis={onShowDeixis}
          onConfirmActions={onConfirmActions}
          onCancelActions={onCancelActions}
        />
      </main>

      <footer className="debugbar">
        <input
          value={debugText}
          onChange={(e) => setDebugText(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && simulateSpeech()}
          placeholder="말하기 시뮬레이션 (마이크 없이 테스트): 문장 입력 후 Enter"
          disabled={!running}
        />
        <button
          onClick={simulateSpeech}
          disabled={!running || !debugText.trim()}
        >
          발화로 전송
        </button>
      </footer>
    </div>
  );
}
