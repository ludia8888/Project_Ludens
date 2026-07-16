// 마이크 캡처: getUserMedia → AudioWorklet → Int16 PCM 청크(~100ms 단위).
// 다운샘플링 없이 컨텍스트의 네이티브 샘플레이트를 그대로 쓰고,
// Deepgram에 sample_rate 파라미터로 알려준다.
//
// iOS Safari 주의: AudioContext는 사용자 제스처의 동기 구간에서 생성해야 한다.
// 호출자(App)가 클릭 핸들러 최상단에서 만들어 providedCtx로 넘겨주는 것을 권장.

export interface MicSession {
  sampleRate: number;
  stop: () => void;
}

export async function startMic(
  providedCtx: AudioContext | null,
  onChunk: (pcm: Int16Array) => void,
  onLevel: (level: number) => void,
  onFirstChunk: (chunkDurationSec: number) => void,
): Promise<MicSession> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  const ctx = providedCtx ?? new AudioContext();

  let node: AudioWorkletNode;
  let source: MediaStreamAudioSourceNode;
  let silent: GainNode;
  try {
    if (ctx.state !== "running") {
      // Safari에서 resume()이 영원히 pending일 수 있으므로 타임아웃과 경쟁시킨다
      await Promise.race([
        ctx.resume(),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
      // resume() 이후 state가 바뀌므로 다시 읽는다 (TS 좁히기 우회)
      if ((ctx.state as AudioContextState) !== "running") {
        throw new Error(
          "AudioContext가 시작되지 않았습니다 — 화면을 한 번 탭한 뒤 다시 시도하세요",
        );
      }
    }
    await ctx.audioWorklet.addModule("/pcm-worklet.js");

    source = ctx.createMediaStreamSource(stream);
    node = new AudioWorkletNode(ctx, "pcm-capture", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    // 일부 브라우저는 그래프가 destination까지 이어져야 worklet을 구동한다.
    // 무음 게인으로 연결해 에코 없이 유지.
    silent = ctx.createGain();
    silent.gain.value = 0;
    source.connect(node);
    node.connect(silent);
    silent.connect(ctx.destination);
  } catch (err) {
    // 초기화 실패 시 마이크 점유 해제 (iPad 상태바 마이크 표시 방지)
    stream.getTracks().forEach((t) => t.stop());
    if (!providedCtx) void ctx.close();
    throw err;
  }

  const flushSize = Math.round(ctx.sampleRate * 0.1); // ~100ms
  let buffer = new Float32Array(flushSize);
  let filled = 0;
  let firstChunkSent = false;

  node.port.onmessage = (e: MessageEvent<Float32Array>) => {
    const frame = e.data;
    let offset = 0;
    while (offset < frame.length) {
      const take = Math.min(frame.length - offset, flushSize - filled);
      buffer.set(frame.subarray(offset, offset + take), filled);
      filled += take;
      offset += take;
      if (filled === flushSize) {
        flush();
      }
    }
  };

  function flush() {
    if (filled === 0) return;
    const chunk = buffer.subarray(0, filled);
    // 레벨 미터
    let peak = 0;
    for (let i = 0; i < chunk.length; i += 8) {
      const v = Math.abs(chunk[i]);
      if (v > peak) peak = v;
    }
    onLevel(peak);
    // Float32 → Int16
    const pcm = new Int16Array(chunk.length);
    for (let i = 0; i < chunk.length; i++) {
      const s = Math.max(-1, Math.min(1, chunk[i]));
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    if (!firstChunkSent) {
      firstChunkSent = true;
      onFirstChunk(filled / ctx.sampleRate);
    }
    onChunk(pcm);
    filled = 0;
    buffer = new Float32Array(flushSize);
  }

  return {
    sampleRate: ctx.sampleRate,
    stop: () => {
      node.port.onmessage = null;
      node.disconnect();
      source.disconnect();
      silent.disconnect();
      stream.getTracks().forEach((t) => t.stop());
      void ctx.close();
    },
  };
}
