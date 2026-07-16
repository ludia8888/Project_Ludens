// 세션 단일 클록. 모든 타임스탬프(잉크 포인트, 음성 단어)가 이 클록 기준 초 단위로 정렬된다.
// performance.now()와 PointerEvent.timeStamp는 같은 timeOrigin을 공유한다.
// 세션 종료 후에도 now()가 0으로 붕괴하지 않도록, 정지 시각에 클록을 "동결"한다.
// (종료 후 도착하는 해석 응답·채점 이벤트의 타임스탬프 보존)

let epochMs: number | null = null;
let frozenMs: number | null = null;

export function startClock(): void {
  epochMs = performance.now();
  frozenMs = null;
}

export function stopClock(): void {
  if (epochMs !== null) frozenMs = performance.now();
}

/** 클록이 살아있는가 (세션 진행 중) */
export function clockRunning(): boolean {
  return epochMs !== null && frozenMs === null;
}

/** 현재 세션 시각(초). 정지 후에는 정지 시각에 고정 */
export function now(): number {
  if (epochMs === null) return 0;
  return ((frozenMs ?? performance.now()) - epochMs) / 1000;
}

/** 이벤트 타임스탬프(ms, performance 타임라인) → 세션 시각(초) */
export function fromEventTime(timeStampMs: number): number {
  return epochMs === null ? 0 : (timeStampMs - epochMs) / 1000;
}
