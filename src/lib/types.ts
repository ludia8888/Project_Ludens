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

export interface Interpretation {
  intent: string;
  detail: string;
  deixis: Deixis[];
  handwriting: { text: string; x: number; y: number }[];
  drawing: string | null;
  confidence: number;
  question: string | null;
}

export type Grade = "correct" | "partial" | "wrong";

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
  previous: { intent: string; detail: string }[];
}
