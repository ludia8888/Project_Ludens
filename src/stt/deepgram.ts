import type { Word } from "../lib/types";

// Deepgram Nova-3 스트리밍 STT 클라이언트.
// 브라우저 → 서버(/api/deepgram-token)에서 단기 JWT를 받아 Deepgram WS에 직접 연결한다.
// 단어 타임스탬프는 오디오 스트림 기준(초)이므로 audioStartT(세션 시각)를 더해 정렬한다.

export interface SttHandlers {
  /** 확정(is_final) 단어들. speechFinal=true면 발화가 끝났다는 신호 */
  onFinalWords: (words: Word[], speechFinal: boolean) => void;
  onInterim: (text: string) => void;
  onStatus: (
    status: "connecting" | "open" | "closed" | "error",
    detail?: string,
  ) => void;
}

export interface SttSession {
  sendAudio: (pcm: Int16Array) => void;
  /** 첫 오디오 샘플이 캡처된 세션 시각(초). 늦게라도 설정되면 이후 단어부터 반영 */
  setAudioStart: (t: number) => void;
  stop: () => void;
}

export async function startStt(
  sampleRate: number,
  language: string,
  handlers: SttHandlers,
): Promise<SttSession> {
  handlers.onStatus("connecting");

  const tokenRes = await fetch("/api/deepgram-token", { method: "POST" });
  const token = (await tokenRes.json()) as {
    access_token?: string;
    error?: string;
  };
  if (!token.access_token) {
    throw new Error(token.error ?? "Deepgram 토큰 발급 실패");
  }

  const params = new URLSearchParams({
    model: "nova-3",
    language,
    encoding: "linear16",
    sample_rate: String(sampleRate),
    channels: "1",
    interim_results: "true",
    smart_format: "true",
    punctuate: "true",
    endpointing: "400",
  });

  // 브라우저 인증: 공식 지원 방식인 WebSocket 서브프로토콜로 JWT 전달
  // (Deepgram JS SDK와 동일 — URL 쿼리 파라미터는 비공식이며 토큰이 로그에 노출됨)
  const ws = new WebSocket(`wss://api.deepgram.com/v1/listen?${params}`, [
    "bearer",
    token.access_token,
  ]);
  ws.binaryType = "arraybuffer";

  let audioStartT = 0;
  const preOpenQueue: Int16Array[] = [];
  let keepAlive: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  ws.onopen = () => {
    handlers.onStatus("open");
    for (const chunk of preOpenQueue) {
      ws.send(chunk.buffer as ArrayBuffer);
    }
    preOpenQueue.length = 0;
    keepAlive = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "KeepAlive" }));
      }
    }, 8000);
  };

  ws.onmessage = (event) => {
    // stop() 이후 Deepgram이 flush하는 잔여 결과는 무시 (세션 종료 후 모먼트 생성 방지)
    if (closed) return;
    if (typeof event.data !== "string") return;
    let msg: any;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.type !== "Results") return;
    const alt = msg.channel?.alternatives?.[0];
    if (!alt) return;
    // 진단용: 빈 결과 포함 모든 인식 결과를 콘솔에 남긴다
    console.debug(
      `[deepgram] final=${msg.is_final} speech_final=${msg.speech_final} "${alt.transcript ?? ""}"`,
    );

    if (msg.is_final) {
      const words: Word[] = (alt.words ?? []).map((w: any) => ({
        w: w.punctuated_word ?? w.word,
        t0: audioStartT + w.start,
        t1: audioStartT + w.end,
        conf: w.confidence ?? 0,
      }));
      handlers.onFinalWords(words, Boolean(msg.speech_final));
      handlers.onInterim("");
    } else if (alt.transcript) {
      handlers.onInterim(alt.transcript);
    }
  };

  ws.onerror = () => {
    if (!closed) handlers.onStatus("error", "Deepgram WebSocket 오류");
  };
  ws.onclose = (e) => {
    if (keepAlive) clearInterval(keepAlive);
    if (!closed) handlers.onStatus("closed", `code=${e.code}`);
  };

  return {
    sendAudio: (pcm) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(pcm.buffer as ArrayBuffer);
      } else if (ws.readyState === WebSocket.CONNECTING) {
        preOpenQueue.push(pcm);
      }
    },
    setAudioStart: (t) => {
      audioStartT = t;
    },
    stop: () => {
      closed = true;
      if (keepAlive) clearInterval(keepAlive);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "CloseStream" }));
      }
      ws.close();
    },
  };
}
