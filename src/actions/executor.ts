import type { CanvasAction, Stroke } from "../lib/types";
import { InkStore, bbox } from "../ink/store";

// 모델이 출력한 캔버스 액션을 실제로 실행한다.
// 좌표/거리는 스냅샷 픽셀 → exportScale로 나눠 논리 px로 변환.
// move/resize/duplicate는 rAF 애니메이션으로 적용해 "말대로 움직이는" 체감을 만든다.
//
// undo는 전체 스냅샷 복원이 아니라 "역연산" 방식이다 — 액션 실행 이후
// 사용자가 새로 그린 잉크를 건드리지 않고 해당 액션만 정확히 되돌린다.

const ANIM_MS = 320;

export interface ActionResult {
  summary: string;
  applied: boolean;
  invert: (() => void) | null; // 이 액션만 정확히 되돌리는 역연산
}

function redraw() {
  window.dispatchEvent(new Event("ludens:redraw"));
}

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

/** 시작 좌표 → 목표 좌표로 스트로크 포인트들을 보간 애니메이션 */
function animatePoints(
  strokes: Stroke[],
  targetOf: (s: Stroke, i: number) => { x: number; y: number }[],
): Promise<void> {
  const starts = strokes.map((s) => s.points.map((p) => ({ x: p.x, y: p.y })));
  const targets = strokes.map((s, i) => targetOf(s, i));
  return new Promise((resolve) => {
    const t0 = performance.now();
    const tick = () => {
      const k = easeOutCubic(Math.min(1, (performance.now() - t0) / ANIM_MS));
      strokes.forEach((s, si) => {
        s.points.forEach((p, pi) => {
          p.x = starts[si][pi].x + (targets[si][pi].x - starts[si][pi].x) * k;
          p.y = starts[si][pi].y + (targets[si][pi].y - starts[si][pi].y) * k;
        });
      });
      redraw();
      if (k < 1) requestAnimationFrame(tick);
      else resolve();
    };
    requestAnimationFrame(tick);
  });
}

/** 액션 하나를 실행 */
async function executeAction(
  store: InkStore,
  action: CanvasAction,
  exportScale: number,
): Promise<ActionResult> {
  // 모델이 3.0 대신 3.4 같은 값을 내도 매칭되도록 정수화
  const targetIds = action.targets.map((n) => Math.round(n));
  const targets = store.byIds(targetIds);
  const label = `#${targetIds.join(",#")}`;
  if (targets.length === 0) {
    return {
      summary: `대상 없음 (${label})`,
      applied: false,
      invert: null,
    };
  }

  switch (action.type) {
    case "move": {
      // 프롬프트는 move에서 dx/dy 명시를 요구하지만, null이 오면 방어적으로
      // duplicate와 같은 기본값(대상 폭만큼 오른쪽)을 적용한다.
      const [mx0, , mx1] = bbox(targets.flatMap((s) => s.points));
      const dx =
        action.dx !== null ? action.dx / exportScale : Math.max(40, mx1 - mx0);
      const dy = action.dy !== null ? action.dy / exportScale : 0;
      await animatePoints(targets, (s) =>
        s.points.map((p) => ({ x: p.x + dx, y: p.y + dy })),
      );
      return {
        summary: `이동 ${label} (${Math.round(dx * exportScale)}, ${Math.round(dy * exportScale)}px)`,
        applied: true,
        invert: () => {
          for (const s of targets) {
            for (const p of s.points) {
              p.x -= dx;
              p.y -= dy;
            }
          }
        },
      };
    }

    case "delete": {
      // 원본 참조를 보관했다가 undo 시 그대로 되살린다
      const removed = targets;
      store.removeByIds(targetIds);
      redraw();
      return {
        summary: `삭제 ${label}`,
        applied: true,
        invert: () => {
          store.strokes.push(...removed);
        },
      };
    }

    case "duplicate": {
      const [x0, , x1] = bbox(targets.flatMap((s) => s.points));
      const defaultDx = (x1 - x0) * 1.2;
      const dx = action.dx !== null ? action.dx / exportScale : defaultDx;
      const dy = action.dy !== null ? action.dy / exportScale : 0;
      const clones = store.cloneStrokes(targetIds, 0, 0);
      const cloneIds = clones.map((c) => c.id);
      await animatePoints(clones, (s) =>
        s.points.map((p) => ({ x: p.x + dx, y: p.y + dy })),
      );
      return {
        summary: `복제 ${label} → #${cloneIds.join(",#")}`,
        applied: true,
        invert: () => {
          store.removeByIds(cloneIds);
        },
      };
    }

    case "resize": {
      if (action.scale === null || action.scale <= 0) {
        return {
          summary: `크기 조절 실패 ${label} (배율 없음)`,
          applied: false,
          invert: null,
        };
      }
      const scale = action.scale;
      const [x0, y0, x1, y1] = bbox(targets.flatMap((s) => s.points));
      const cx = (x0 + x1) / 2;
      const cy = (y0 + y1) / 2;
      await animatePoints(targets, (s) =>
        s.points.map((p) => ({
          x: cx + (p.x - cx) * scale,
          y: cy + (p.y - cy) * scale,
        })),
      );
      return {
        summary: `크기 ${scale}× ${label}`,
        applied: true,
        invert: () => {
          for (const s of targets) {
            for (const p of s.points) {
              p.x = cx + (p.x - cx) / scale;
              p.y = cy + (p.y - cy) / scale;
            }
          }
        },
      };
    }
  }
}

export interface ExecutionOutcome {
  summaries: string[];
  appliedCount: number;
  /** 실행된 액션들을 정확히 되돌리는 역연산 (역순 적용은 undoAll이 처리) */
  undoAll: () => void;
}

/** 모먼트의 액션들을 순차 실행 */
export async function executeActions(
  store: InkStore,
  actions: CanvasAction[],
  exportScale: number,
): Promise<ExecutionOutcome> {
  const results: ActionResult[] = [];
  for (const action of actions) {
    results.push(await executeAction(store, action, exportScale));
  }
  const inverts = results
    .filter((r) => r.invert !== null)
    .map((r) => r.invert as () => void);
  return {
    summaries: results.map((r) => r.summary),
    appliedCount: results.filter((r) => r.applied).length,
    undoAll: () => {
      for (const invert of [...inverts].reverse()) invert();
      redraw();
    },
  };
}
