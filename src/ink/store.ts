import type { Stroke, TimedPoint } from "../lib/types";

// 잉크 데이터 저장소. 캔버스 렌더링과 분리해서, 스냅샷 생성·시간 정렬 조회를 담당한다.
export class InkStore {
  strokes: Stroke[] = [];
  active: Stroke | null = null;
  private nextId = 1;

  beginStroke(point: TimedPoint): Stroke {
    const stroke: Stroke = {
      id: this.nextId++,
      t0: point.t,
      t1: point.t,
      points: [point],
    };
    this.active = stroke;
    return stroke;
  }

  appendPoints(points: TimedPoint[]): void {
    if (!this.active || points.length === 0) return;
    this.active.points.push(...points);
    this.active.t1 = points[points.length - 1].t;
  }

  endStroke(): void {
    if (!this.active) return;
    this.strokes.push(this.active);
    this.active = null;
  }

  clear(): void {
    this.strokes = [];
    this.active = null;
  }

  /** 완료된 스트로크 + 진행 중 스트로크 전체 */
  all(): Stroke[] {
    return this.active ? [...this.strokes, this.active] : this.strokes;
  }

  /** sinceT 이후에 끝났거나 아직 진행 중인 스트로크 (이번 모먼트의 "새 잉크") */
  since(sinceT: number): Stroke[] {
    return this.all().filter((s) => s.t1 > sinceT);
  }

  /**
   * 세션 시각 t에 펜이 어디 있었는지. 그리는 중이 아니었다면 ±tolerance 내
   * 가장 가까운 샘플을 반환하고, 그것도 없으면 null.
   */
  penAt(t: number, tolerance = 0.7): TimedPoint | null {
    let best: TimedPoint | null = null;
    let bestDist = tolerance;
    for (const stroke of this.all()) {
      if (stroke.t0 - tolerance > t || stroke.t1 + tolerance < t) continue;
      for (const p of stroke.points) {
        const d = Math.abs(p.t - t);
        if (d <= bestDist) {
          bestDist = d;
          best = p;
        }
      }
    }
    return best;
  }

  // ---------------- 액션 실행용 헬퍼 ----------------

  /** id로 스트로크 조회 — 진행 중(active) 스트로크도 포함 (board에 노출되므로) */
  byIds(ids: number[]): Stroke[] {
    const set = new Set(ids);
    return this.all().filter((s) => set.has(s.id));
  }

  removeByIds(ids: number[]): void {
    const set = new Set(ids);
    this.strokes = this.strokes.filter((s) => !set.has(s.id));
    // 진행 중 스트로크가 삭제 대상이면 함께 폐기 (이후 append/end는 자연히 no-op)
    if (this.active && set.has(this.active.id)) this.active = null;
  }

  /** 스트로크 복제 (새 id 부여, 논리 px 오프셋 적용) */
  cloneStrokes(ids: number[], dxLogical: number, dyLogical: number): Stroke[] {
    const clones = this.byIds(ids).map((s) => ({
      id: this.nextId++,
      t0: s.t0,
      t1: s.t1,
      points: s.points.map((p) => ({
        ...p,
        x: p.x + dxLogical,
        y: p.y + dyLogical,
      })),
    }));
    this.strokes.push(...clones);
    return clones;
  }
}

/** 경로 단순화: 최대 maxPoints개로 균등 샘플링 */
export function simplifyPath(
  points: TimedPoint[],
  maxPoints = 32,
): TimedPoint[] {
  if (points.length <= maxPoints) return points;
  const out: TimedPoint[] = [];
  const step = (points.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) {
    out.push(points[Math.round(i * step)]);
  }
  return out;
}

export function bbox(points: TimedPoint[]): [number, number, number, number] {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const p of points) {
    if (p.x < x0) x0 = p.x;
    if (p.y < y0) y0 = p.y;
    if (p.x > x1) x1 = p.x;
    if (p.y > y1) y1 = p.y;
  }
  return [x0, y0, x1, y1];
}
