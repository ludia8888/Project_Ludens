import { useEffect, useRef } from "react";
import { fromEventTime, clockRunning } from "../lib/clock";
import type { InkStore } from "./store";
import type { TimedPoint } from "../lib/types";

interface Props {
  store: InkStore;
  enabled: boolean;
  /** 스냅샷 픽셀 좌표계의 마커 (deixis 시각화). exportScale로 나눠서 표시한다 */
  markers: { x: number; y: number; label: string }[];
  markerScale: number; // 마커 좌표 → 논리 px 변환용 exportScale
  onStrokeEnd?: () => void;
}

const INK_COLOR = "#1c1c1e";

export default function InkCanvas({
  store,
  enabled,
  markers,
  markerScale,
  onStrokeEnd,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const drawingPointerId = useRef<number | null>(null);

  // 캔버스 리사이즈 + 전체 다시 그리기
  useEffect(() => {
    const canvas = canvasRef.current!;
    const wrap = wrapRef.current!;
    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(wrap.clientWidth * dpr);
      canvas.height = Math.round(wrap.clientHeight * dpr);
      canvas.style.width = `${wrap.clientWidth}px`;
      canvas.style.height = `${wrap.clientHeight}px`;
      redrawAll();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(wrap);
    // 일부 환경(가상 뷰포트, iPad 회전)에서 RO가 늦게 울리는 경우 대비
    window.addEventListener("resize", resize);
    resize();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", resize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function ctx2d(): CanvasRenderingContext2D {
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext("2d")!;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return ctx;
  }

  function redrawAll() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = ctx2d();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const stroke of store.all()) {
      drawSegment(ctx, stroke.points);
    }
  }

  function drawSegment(ctx: CanvasRenderingContext2D, points: TimedPoint[]) {
    if (points.length === 0) return;
    ctx.strokeStyle = INK_COLOR;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1];
      const b = points[i];
      ctx.lineWidth = 1.5 + 3 * ((a.p + b.p) / 2);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
  }

  function toPoints(e: PointerEvent): TimedPoint[] {
    const rect = canvasRef.current!.getBoundingClientRect();
    const events =
      typeof e.getCoalescedEvents === "function" &&
      e.getCoalescedEvents().length > 0
        ? e.getCoalescedEvents()
        : [e];
    return events.map((ev) => ({
      t: fromEventTime(ev.timeStamp),
      x: ev.clientX - rect.left,
      y: ev.clientY - rect.top,
      p: ev.pressure > 0 ? ev.pressure : 0.5,
    }));
  }

  useEffect(() => {
    const canvas = canvasRef.current!;

    const onDown = (e: PointerEvent) => {
      if (!enabled || !clockRunning()) return;
      // 팜 리젝션: iPad에서는 pen만, 데스크톱 개발용으로 mouse 허용
      if (e.pointerType === "touch") return;
      if (drawingPointerId.current !== null) return;
      e.preventDefault();
      drawingPointerId.current = e.pointerId;
      canvas.setPointerCapture(e.pointerId);
      const pts = toPoints(e);
      store.beginStroke(pts[pts.length - 1]);
    };

    const onMove = (e: PointerEvent) => {
      if (drawingPointerId.current !== e.pointerId) return;
      e.preventDefault();
      const pts = toPoints(e);
      const ctx = ctx2d();
      const prev = store.active?.points[store.active.points.length - 1];
      if (prev) drawSegment(ctx, [prev, ...pts]);
      store.appendPoints(pts);
    };

    const onUp = (e: PointerEvent) => {
      if (drawingPointerId.current !== e.pointerId) return;
      drawingPointerId.current = null;
      store.endStroke();
      onStrokeEnd?.();
    };

    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointercancel", onUp);
    return () => {
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointercancel", onUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, store, onStrokeEnd]);

  // 외부에서 store.clear() 후 다시 그릴 수 있도록 커스텀 이벤트 지원
  useEffect(() => {
    const handler = () => redrawAll();
    window.addEventListener("ludens:redraw", handler);
    return () => window.removeEventListener("ludens:redraw", handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div ref={wrapRef} className="ink-wrap">
      <canvas ref={canvasRef} className="ink-canvas" />
      {markers.map((m, i) => (
        <div
          key={i}
          className="deixis-marker"
          style={{ left: m.x / markerScale, top: m.y / markerScale }}
        >
          <span className="deixis-dot" />
          <span className="deixis-label">{m.label}</span>
        </div>
      ))}
    </div>
  );
}
