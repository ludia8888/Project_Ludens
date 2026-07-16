// 세션 클록 기준(초)으로 시간이 정렬된 코어 타입들.

export interface TimedPoint {
  t: number; // 세션 시각(초)
  x: number; // 캔버스 논리(CSS px) 좌표
  y: number;
  p: number; // 필압 0~1 (마우스는 0.5)
}

export interface Stroke {
  id: number;
  t0: number;
  t1: number;
  points: TimedPoint[];
}

export interface Word {
  w: string;
  t0: number; // 세션 시각(초)
  t1: number;
  conf: number;
}

export interface Deixis {
  expression: string;
  resolved: string;
  x: number | null; // 스냅샷 픽셀 좌표
  y: number | null;
  confidence: number;
}

export type ActionType = "move" | "delete" | "duplicate" | "resize";

// 모델이 출력하는 캔버스 조작 액션. 좌표/거리는 스냅샷 픽셀 기준.
export interface CanvasAction {
  type: ActionType;
  targets: number[]; // 대상 스트로크 id (board/strokes에서 선택)
  dx: number | null; // move/duplicate 이동량 (스냅샷 px)
  dy: number | null;
  scale: number | null; // resize 배율
  reason: string;
}

export interface Interpretation {
  intent: string;
  detail: string;
  deixis: Deixis[];
  actions: CanvasAction[];
  handwriting: { text: string; x: number; y: number }[];
  drawing: string | null;
  confidence: number;
  question: string | null;
}

export type Grade = "correct" | "partial" | "wrong";

export type ActionState =
  "awaiting" | "executing" | "executed" | "failed" | "cancelled" | "undone";

export interface Moment {
  id: number;
  t0: number;
  t1: number;
  words: Word[];
  strokeCount: number;
  exportScale: number; // 스냅샷 픽셀 = 논리 px × exportScale
  pending: boolean;
  interpretation?: Interpretation;
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    ms: number;
  };
  mock?: boolean;
  error?: string;
  grade?: Grade;
  actionState?: ActionState;
  liveIntent?: string; // 스트리밍 중 먼저 도착한 intent (해석 완료 전 표시용)
}

// Claude에 보내는 정렬 데이터
export interface AlignmentPayload {
  canvas: { w: number; h: number };
  words: {
    w: string;
    t0: number;
    t1: number;
    pen: { x: number; y: number } | null; // 스냅샷 픽셀 좌표
  }[];
  strokes: {
    id: number;
    t0: number;
    t1: number;
    bbox: [number, number, number, number];
    path: [number, number][]; // 단순화된 경로 (스냅샷 픽셀 좌표)
    continued?: boolean; // 이전 모먼트에서 시작되어 이어진 스트로크
    during?: string[]; // 이 스트로크를 그리는 동안 발화된 단어들 (제스처/내용 구분 근거)
    over?: number[]; // bbox가 겹치는 기존 스트로크 id들 (표식이 어떤 객체 위에 그려졌는지)
  }[];
  // 캔버스에 현재 존재하는 모든 스트로크 (액션 대상 지목용 — id + bbox + 축약 경로)
  board: {
    id: number;
    bbox: [number, number, number, number];
    path: [number, number][];
  }[];
  previous: { intent: string; detail: string }[];
}
