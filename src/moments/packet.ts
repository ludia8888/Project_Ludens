import type {
  AlignmentPayload,
  Interpretation,
  Stroke,
  Word,
} from "../lib/types";
import { InkStore, simplifyPath, bbox } from "../ink/store";

// 스냅샷 장변 픽셀. 클수록 손글씨 판독에 유리하고 작을수록 TTFT가 짧다.
// 1024: ~777 비주얼 토큰 (1280: ~1196). 도형+간단 손글씨 검증에는 충분.
const EXPORT_LONG_EDGE = 1024;

export interface MomentPacket {
  imageBase64: string;
  alignment: AlignmentPayload;
  exportScale: number;
}

/**
 * 모먼트 패킷 생성:
 * - 캔버스 스냅샷 PNG (이번 모먼트의 새 스트로크는 파란색, 이전 잉크는 회색)
 * - 단어별 발화 시각 ↔ 펜 위치 정렬 데이터
 */
export function buildMomentPacket(
  store: InkStore,
  words: Word[],
  newStrokes: Stroke[], // 이번 모먼트의 새 잉크 (호출자가 중복 필터링해서 전달)
  sinceT: number,
  logicalW: number,
  logicalH: number,
  previous: Interpretation[],
): MomentPacket {
  const scale = EXPORT_LONG_EDGE / Math.max(logicalW, logicalH, 1);
  const w = Math.max(1, Math.round(logicalW * scale));
  const h = Math.max(1, Math.round(logicalH * scale));

  const newIds = new Set(newStrokes.map((s) => s.id));
  const oldStrokes = store.all().filter((s) => !newIds.has(s.id));

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, w, h);

  const draw = (strokes: Stroke[], color: string) => {
    ctx.strokeStyle = color;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const stroke of strokes) {
      for (let i = 1; i < stroke.points.length; i++) {
        const a = stroke.points[i - 1];
        const b = stroke.points[i];
        ctx.lineWidth = Math.max(2, (1.5 + 3 * ((a.p + b.p) / 2)) * scale);
        ctx.beginPath();
        ctx.moveTo(a.x * scale, a.y * scale);
        ctx.lineTo(b.x * scale, b.y * scale);
        ctx.stroke();
      }
    }
  };
  draw(oldStrokes, "#8e8e93"); // 이전 잉크: 회색
  draw(newStrokes, "#0a58ff"); // 이번 모먼트: 파란색

  const imageBase64 = canvas.toDataURL("image/png").split(",")[1];

  const round1 = (n: number) => Math.round(n * 10) / 10;
  const round2 = (n: number) => Math.round(n * 100) / 100;

  const alignment: AlignmentPayload = {
    canvas: { w, h },
    words: words.map((word) => {
      const mid = (word.t0 + word.t1) / 2;
      const pen = store.penAt(mid);
      return {
        w: word.w,
        t0: round2(word.t0),
        t1: round2(word.t1),
        pen: pen
          ? { x: round1(pen.x * scale), y: round1(pen.y * scale) }
          : null,
      };
    }),
    strokes: newStrokes.map((stroke) => {
      const [x0, y0, x1, y1] = bbox(stroke.points);
      // 이 스트로크를 그리는 동안(±0.15s 여유) 발화된 단어 — 제스처/내용 구분 근거
      const during = words
        .filter(
          (word) =>
            Math.min(word.t1, stroke.t1) - Math.max(word.t0, stroke.t0) > -0.15,
        )
        .map((word) => word.w);
      // 이 스트로크와 bbox가 겹치는 다른 스트로크 — 표식이 어떤 객체 위에 그려졌는지
      const margin = 12; // 논리 px
      const over = store
        .all()
        .filter((other) => {
          if (other.id === stroke.id) return false;
          const [ox0, oy0, ox1, oy1] = bbox(other.points);
          return (
            x0 - margin < ox1 &&
            x1 + margin > ox0 &&
            y0 - margin < oy1 &&
            y1 + margin > oy0
          );
        })
        .map((other) => other.id);
      return {
        id: stroke.id,
        t0: round2(stroke.t0),
        t1: round2(stroke.t1),
        bbox: [
          round1(x0 * scale),
          round1(y0 * scale),
          round1(x1 * scale),
          round1(y1 * scale),
        ] as [number, number, number, number],
        path: simplifyPath(stroke.points).map(
          (p) => [round1(p.x * scale), round1(p.y * scale)] as [number, number],
        ),
        // 이전 모먼트에서 시작되어 이어진 스트로크 표시
        ...(stroke.t0 < sinceT ? { continued: true } : {}),
        ...(during.length > 0 ? { during } : {}),
        ...(over.length > 0 ? { over } : {}),
      };
    }),
    board: store.all().map((s) => {
      const [bx0, by0, bx1, by1] = bbox(s.points);
      return {
        id: s.id,
        bbox: [
          round1(bx0 * scale),
          round1(by0 * scale),
          round1(bx1 * scale),
          round1(by1 * scale),
        ] as [number, number, number, number],
        // 형태 식별용 축약 경로 — bbox가 겹치는 객체들을 구분할 근거
        path: simplifyPath(s.points, 10).map(
          (p) => [round1(p.x * scale), round1(p.y * scale)] as [number, number],
        ),
      };
    }),
    previous: previous
      .slice(-4)
      .map((p) => ({ intent: p.intent, detail: p.detail })),
  };

  return { imageBase64, alignment, exportScale: scale };
}
