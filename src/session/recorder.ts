// 세션 녹화: 모든 이벤트(스트로크, 단어, 모먼트, 해석, 채점)를 시간 정렬된
// 로그로 축적한다. 같은 세션을 나중에 다른 모델/프롬프트로 리플레이해서
// 이해율을 비교하기 위한 데이터가 된다.

export interface SessionEvent {
  type: string;
  t: number; // 세션 시각(초)
  [key: string]: unknown;
}

export class Recorder {
  events: SessionEvent[] = [];
  meta: Record<string, unknown> = {};

  start(meta: Record<string, unknown>): void {
    this.events = [];
    this.meta = { ...meta, startedAt: new Date().toISOString() };
  }

  add(event: SessionEvent): void {
    this.events.push(event);
  }

  async save(): Promise<string> {
    const body = JSON.stringify(
      { meta: this.meta, events: this.events },
      null,
      1,
    );
    const res = await fetch("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    const data = (await res.json()) as { saved?: string; error?: string };
    if (!data.saved) throw new Error(data.error ?? "세션 저장 실패");
    return data.saved;
  }
}
