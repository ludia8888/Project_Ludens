import { useEffect, useRef, useState } from "react";
import InkCanvas from "./ink/InkCanvas";
import UnderstandingLog from "./ui/UnderstandingLog";
import { InkStore } from "./ink/store";
import { Recorder } from "./session/recorder";
import { buildMomentPacket } from "./moments/packet";
import { startMic, type MicSession } from "./audio/mic";
import { startStt, type SttSession } from "./stt/deepgram";
import { startClock, stopClock, now } from "./lib/clock";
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

let momentSeq = 1;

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

  const [running, setRunning] = useState(false);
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
      id: momentSeq++,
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
      const res = await fetch("/api/interpret", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          image: packet.imageBase64,
          alignment: packet.alignment,
        }),
      });
      const data = (await res.json()) as {
        interpretation?: Interpretation;
        usage?: Moment["usage"];
        mock?: boolean;
        error?: string;
      };
      if (!res.ok || !data.interpretation) {
        throw new Error(data.error ?? `해석 요청 실패 (${res.status})`);
      }
      interpretationsRef.current.push(data.interpretation);
      recorderRef.current.add({
        type: "interpretation",
        t: now(),
        momentId: moment.id,
        interpretation: data.interpretation,
        usage: data.usage,
        mock: data.mock,
      });
      setMoments((prev) =>
        prev.map((m) =>
          m.id === moment.id
            ? {
                ...m,
                pending: false,
                interpretation: data.interpretation,
                usage: data.usage,
                mock: data.mock,
              }
            : m,
        ),
      );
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
