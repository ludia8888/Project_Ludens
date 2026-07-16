import "dotenv/config";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";

const PORT = 8787;
const MODEL = process.env.ANTHROPIC_MODEL ?? "claude-sonnet-5";
const SESSIONS_DIR = path.resolve(process.cwd(), "sessions");

// env 값 검증 (오타가 있으면 모든 해석 요청이 API 400으로 실패하므로 기동 시 걸러낸다)
const EFFORT_VALUES = ["low", "medium", "high", "xhigh", "max"] as const;
type Effort = (typeof EFFORT_VALUES)[number];
function pickEnum<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  fallback: T,
  name: string,
): T {
  const value = (raw ?? "").trim();
  if (!value) return fallback;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  console.warn(
    `[ludens] ${name}=${JSON.stringify(raw)} 은 유효하지 않음 (${allowed.join("|")}) → ${fallback} 사용`,
  );
  return fallback;
}
const THINKING = pickEnum(
  process.env.LUDENS_THINKING,
  ["disabled", "adaptive"] as const,
  "disabled",
  "LUDENS_THINKING",
);
const EFFORT: Effort = pickEnum(
  process.env.LUDENS_EFFORT,
  EFFORT_VALUES,
  "medium",
  "LUDENS_EFFORT",
);

const anthropic = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;

// ---------------------------------------------------------------------------
// Claude 이해 엔진
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `너는 "Ludens"라는 음성+판서 캔버스 앱의 실시간 이해 엔진이다.
사용자는 iPad에서 Apple Pencil로 그림을 그리고 손글씨를 쓰면서 동시에 음성으로 말한다.
너의 유일한 임무는 사용자가 지금 무엇을 의도하는지 정확히 이해하는 것이다. 작업을 대신 수행하거나 조언하지 마라.

입력으로 주어지는 것:
1. 캔버스 스냅샷 이미지 — 파란색 스트로크는 이번 모먼트(직전 발화 구간)에 새로 그려진 것, 회색 스트로크는 그 이전에 그려진 것이다.
2. 시간 정렬 데이터(JSON):
   - words: 발화된 단어들. 각 단어의 t0/t1(세션 시각, 초)과, 그 단어를 말하는 순간 펜이 캔버스 어디에 있었는지(pen: {x, y} — 스냅샷 이미지의 픽셀 좌표. 펜이 화면에 닿아있지 않았으면 null).
   - strokes: 이번 모먼트에 그려진 스트로크들. 시간 범위(t0/t1), bbox([x0,y0,x1,y1]), 단순화된 경로(path),
     during(이 스트로크를 그리는 동안 발화된 단어들), over(bbox가 겹치는 기존 스트로크 id들 — 이 표식이 어떤 객체 위에 그려졌는지).
   - board: 캔버스에 현재 존재하는 모든 스트로크의 id, bbox, 축약 경로(path) — 액션 대상을 지목할 때 사용.
     bbox가 겹치는 객체들은 path의 형태로 구분하라. id 대응이 확실치 않으면 confidence를 낮추고 question으로 확인하라.
   - previous: 직전 모먼트들에 대한 너의 해석 요약(대화 맥락).
   - canvas: 스냅샷 이미지 크기 {w, h}.

핵심 과제 — 지시 표현(deixis) 해석:
"이거", "여기", "이렇게", "이만큼", "얘", "저쪽", "이 부분" 같은 지시 표현이 나오면,
그 단어가 발화된 시각의 펜 위치(pen)와 그 시각에 그려지고 있던 스트로크를 근거로,
캔버스 위의 무엇을 가리키는지 특정하고 픽셀 좌표를 함께 출력하라.
단어 발화 시각과 스트로크 시각의 겹침이 가장 강력한 근거다. 펜 위치가 null이면 직전/직후 스트로크와 이미지 내용으로 추론하라.

매우 중요 — 포인팅 제스처와 내용의 구분:
사람은 화이트보드에서 무언가를 "가리키기 위해" 잉크를 쓰기도 한다. 지시어를 말하면서(strokes[].during에
지시어가 포함) 기존 객체 위에(strokes[].over 참조) 그린 작은 표식 — 탭 점, 체크(v), 동그라미 치기,
소용돌이, 밑줄, 짧은 화살표 — 은 새로 그린 '내용'이 아니라 그 아래 기존 객체를 가리키는 '포인팅 제스처'다.
이때 지시어의 대상은 표식 자체가 아니라 표식이 걸쳐진 기존 객체로 해석하라.
예: 동그라미 위에 소용돌이를 그리며 "이걸 지워줘" → 지울 대상은 그 동그라미이지, 방금 그린 소용돌이가 아니다.
반대로 발화가 그리는 행위 자체를 서술하면("여기 화살표를 그렸어", "이렇게 연결하면 돼") 그 스트로크는 내용이다.
구분이 확실치 않으면 두 해석을 모두 언급하고 question으로 확인하라. deixis에는 최종 지시 대상을 적어라.

행동(actions) 출력 — 이해를 실행으로 옮기기:
발화가 기존 잉크에 대한 조작 요청이면(옮겨줘, 지워줘, 없애줘, 복사해줘, 하나 더, 키워줘, 줄여줘 등)
actions 배열에 실행 계획을 출력하라. 조작 요청이 아니면(설명, 서술, 아이디어) 빈 배열로 두어라.
- targets: 대상 스트로크 id 배열. board의 id/bbox와 이미지를 대조해 고른다.
  하나의 도형이 여러 스트로크로 이루어졌으면 그 스트로크들을 모두 포함하라.
  포인팅 제스처로 가리킨 경우 대상은 표식 아래의 객체이고, 순수 포인팅 표식 스트로크도
  targets에 함께 포함하라(실행 후 표식이 캔버스에 남지 않도록).
- move: dx/dy = 이동량(스냅샷 픽셀, 오른쪽/아래가 +). 거리가 명시되지 않으면 대상 폭의 1배 정도. scale은 null.
- duplicate: dx/dy = 복제본의 오프셋. 명시 없으면 null(클라이언트가 기본값 적용). scale은 null.
- resize: scale = 배율("두 배로" → 2, "반으로" → 0.5). dx/dy는 null.
- delete: dx/dy/scale 모두 null.
- reason: 이 액션을 고른 근거 한 구절.
- 제스처 표식 정리: 포인팅/지시용으로만 그린 표식(객체를 잇는 화살표, 방향 화살표, 체크, 소용돌이,
  동그라미 치기, 탭 점 등)은 요청된 액션이 실행되고 나면 캔버스에 남아 있으면 안 된다.
  actions의 마지막에 그 표식 스트로크들을 targets로 하는 delete 액션을 반드시 추가하라.
  단, 내용으로 그린 잉크(다이어그램의 일부인 화살표, 손글씨 등)는 지우지 마라.
새 도형을 그려달라는 요청은 아직 실행할 수 없다 — actions 없이 question에 그 사실을 알려라.
확신이 부족하면 actions를 출력하되 confidence를 낮추고 question으로 확인하라(클라이언트가 실행 전 확인을 받는다).

손글씨가 보이면 그대로 읽어라(맞춤법 교정 없이). 그림·도형·화살표가 있으면 무엇을 표현한 것인지 해석하라.
말과 그림이 함께 구성하는 "하나의 의도"를 찾아라. 말만 옮겨 적는 것은 해석이 아니다.
모호하면 confidence를 낮추고 question에 사용자에게 확인할 질문을 한 문장 적어라.
출력은 스키마 순서(intent → confidence → question → actions → deixis → handwriting → drawing → detail)를 따른다 —
intent·confidence·question·actions를 먼저 확정하고, 긴 설명(detail)은 마지막에 서술하라. 클라이언트는 actions가
도착하는 즉시 실행을 시작한다.
모든 텍스트 출력은 한국어로. 모든 좌표는 반드시 입력 스냅샷 이미지의 픽셀 좌표로.`;

// 필드 순서가 곧 스트리밍 UX다: 게이트 판단(intent/confidence/question)과 실행(actions)을
// 앞에 두고, 긴 설명(detail)을 맨 뒤에 둬서 detail 생성 중에 액션이 먼저 실행되게 한다.
const INTERPRETATION_SCHEMA = {
  type: "object",
  properties: {
    intent: {
      type: "string",
      description: "사용자가 이번 모먼트에 하려는 것 — 한 문장",
    },
    confidence: { type: "number", description: "전체 해석 확신도 0~1" },
    question: {
      anyOf: [{ type: "string" }, { type: "null" }],
      description:
        "모호해서 사용자에게 확인이 필요하면 질문 한 문장. 질문이 없으면 반드시 null (빈 문자열 금지)",
    },
    actions: {
      type: "array",
      description:
        "실행할 캔버스 조작. 조작 요청이 아니면 빈 배열. targets는 board의 스트로크 id",
      items: {
        type: "object",
        properties: {
          type: {
            type: "string",
            enum: ["move", "delete", "duplicate", "resize"],
          },
          targets: {
            type: "array",
            items: { type: "integer" },
            description: "대상 스트로크 id 배열 (정수)",
          },
          dx: {
            anyOf: [{ type: "number" }, { type: "null" }],
            description:
              "오프셋 x (스냅샷 px, 오른쪽 +). move에서는 null 금지 — 거리 미명시면 대상 폭 1배를 직접 계산해 출력. duplicate만 null 허용(클라이언트 기본값). delete/resize는 null",
          },
          dy: {
            anyOf: [{ type: "number" }, { type: "null" }],
            description:
              "오프셋 y (스냅샷 px, 아래 +). move에서는 null 금지. duplicate만 null 허용. delete/resize는 null",
          },
          scale: {
            anyOf: [{ type: "number" }, { type: "null" }],
            description:
              "resize 배율 — resize에서는 null 금지. 그 외 액션은 null",
          },
          reason: { type: "string", description: "이 액션의 근거 한 구절" },
        },
        required: ["type", "targets", "dx", "dy", "scale", "reason"],
        additionalProperties: false,
      },
    },
    deixis: {
      type: "array",
      description: "지시 표현 해석 결과. 없으면 빈 배열",
      items: {
        type: "object",
        properties: {
          expression: {
            type: "string",
            description: "발화된 지시 표현 (예: 이거, 여기)",
          },
          resolved: {
            type: "string",
            description: "가리키는 대상에 대한 설명",
          },
          x: {
            anyOf: [{ type: "number" }, { type: "null" }],
            description: "대상의 x 픽셀 좌표",
          },
          y: {
            anyOf: [{ type: "number" }, { type: "null" }],
            description: "대상의 y 픽셀 좌표",
          },
          confidence: { type: "number", description: "0~1" },
        },
        required: ["expression", "resolved", "x", "y", "confidence"],
        additionalProperties: false,
      },
    },
    handwriting: {
      type: "array",
      description: "캔버스에서 읽어낸 손글씨. 없으면 빈 배열",
      items: {
        type: "object",
        properties: {
          text: { type: "string" },
          x: { type: "number" },
          y: { type: "number" },
        },
        required: ["text", "x", "y"],
        additionalProperties: false,
      },
    },
    drawing: {
      anyOf: [{ type: "string" }, { type: "null" }],
      description: "그림/도형에 대한 해석. 그림이 없으면 null",
    },
    detail: {
      type: "string",
      description: "말+그림을 종합한 해석과 그 근거 (2~4문장)",
    },
  },
  required: [
    "intent",
    "confidence",
    "question",
    "actions",
    "deixis",
    "handwriting",
    "drawing",
    "detail",
  ],
  additionalProperties: false,
} as const;

interface InterpretRequest {
  image: string; // base64 PNG (스냅샷)
  alignment: unknown; // words/strokes/previous/canvas
}

/** 해석을 스트리밍 실행: 텍스트 델타를 emit("delta")로 흘리고, 완료 시 emit("done") */
async function interpretStream(
  body: InterpretRequest,
  emit: (event: string, data: unknown) => void,
) {
  if (!anthropic) {
    // 키 없이도 UI/파이프라인을 테스트할 수 있는 목 응답
    await new Promise((r) => setTimeout(r, 600));
    emit("done", {
      mock: true,
      interpretation: {
        intent: "(목 응답) ANTHROPIC_API_KEY가 설정되지 않았습니다.",
        confidence: 0,
        question: null,
        actions: [],
        deixis: [],
        handwriting: [],
        drawing: null,
        detail:
          ".env에 키를 넣고 서버를 재시작하면 실제 Claude 해석이 표시됩니다.",
      },
    });
    return;
  }

  const started = Date.now();
  const stream = anthropic.messages.stream({
    model: MODEL,
    // adaptive thinking 사용 시 thinking 토큰도 이 한도에 포함되므로 여유있게
    max_tokens: 16000,
    thinking:
      THINKING === "adaptive" ? { type: "adaptive" } : { type: "disabled" },
    output_config: {
      effort: EFFORT,
      format: { type: "json_schema", schema: INTERPRETATION_SCHEMA },
    },
    system: [
      {
        type: "text",
        text: SYSTEM_PROMPT,
        cache_control: { type: "ephemeral" },
      },
    ],
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: body.image,
            },
          },
          {
            type: "text",
            text: `[시간 정렬 데이터]\n${JSON.stringify(body.alignment)}\n\n위 스냅샷과 데이터를 근거로 이번 모먼트의 사용자 의도를 해석하라.`,
          },
        ],
      },
    ],
  });

  stream.on("text", (delta) => emit("delta", { text: delta }));
  const response = await stream.finalMessage();

  if (response.stop_reason === "refusal") {
    throw new Error("모델이 요청 처리를 거부했습니다 (refusal)");
  }
  if (response.stop_reason === "max_tokens") {
    throw new Error(
      "응답이 max_tokens에서 잘렸습니다 — 서버의 max_tokens를 늘리거나 LUDENS_THINKING=disabled로 실행하세요",
    );
  }
  const textBlock = response.content.find((b) => b.type === "text");
  if (!textBlock || textBlock.type !== "text") {
    throw new Error(
      `모델 응답에 텍스트 블록이 없습니다 (stop_reason=${response.stop_reason})`,
    );
  }
  let interpretation: unknown;
  try {
    interpretation = JSON.parse(textBlock.text);
  } catch {
    throw new Error(
      `모델 출력 JSON 파싱 실패 (stop_reason=${response.stop_reason}): ${textBlock.text.slice(0, 120)}…`,
    );
  }
  emit("done", {
    mock: false,
    interpretation,
    usage: {
      input: response.usage.input_tokens,
      output: response.usage.output_tokens,
      cacheRead: response.usage.cache_read_input_tokens,
      cacheWrite: response.usage.cache_creation_input_tokens,
      ms: Date.now() - started,
    },
  });
}

// ---------------------------------------------------------------------------
// Deepgram 단기 토큰 발급 (브라우저가 Deepgram WS에 직접 붙기 위함)
// ---------------------------------------------------------------------------

async function deepgramToken() {
  const key = process.env.DEEPGRAM_API_KEY;
  if (!key) return { error: "DEEPGRAM_API_KEY가 설정되지 않았습니다" };
  const res = await fetch("https://api.deepgram.com/v1/auth/grant", {
    method: "POST",
    headers: {
      Authorization: `Token ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ttl_seconds: 300 }),
  });
  if (!res.ok) {
    const text = await res.text();
    return { error: `Deepgram 토큰 발급 실패 (${res.status}): ${text}` };
  }
  return (await res.json()) as { access_token: string; expires_in: number };
}

// ---------------------------------------------------------------------------
// HTTP 서버
// ---------------------------------------------------------------------------

function readBody(
  req: http.IncomingMessage,
  limit = 30 * 1024 * 1024,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("요청 본문이 너무 큽니다"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function json(res: http.ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  try {
    if (req.method === "GET" && url.pathname === "/api/health") {
      return json(res, 200, {
        ok: true,
        model: MODEL,
        thinking: THINKING,
        effort: EFFORT,
        anthropic: Boolean(process.env.ANTHROPIC_API_KEY),
        deepgram: Boolean(process.env.DEEPGRAM_API_KEY),
        sttLanguage: process.env.LUDENS_STT_LANGUAGE ?? "ko",
      });
    }

    if (req.method === "POST" && url.pathname === "/api/deepgram-token") {
      const token = await deepgramToken();
      return json(res, "error" in token ? 500 : 200, token);
    }

    if (req.method === "POST" && url.pathname === "/api/interpret") {
      // SSE 스트리밍: delta(텍스트 조각) → done(최종 해석) / error
      const body = JSON.parse(await readBody(req)) as InterpretRequest;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const emit = (event: string, data: unknown) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      try {
        await interpretStream(body, emit);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[api] /api/interpret 스트림 실패:", message);
        emit("error", { error: message });
      }
      res.end();
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/sessions") {
      const body = await readBody(req);
      fs.mkdirSync(SESSIONS_DIR, { recursive: true });
      const name = `session-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
      const file = path.join(SESSIONS_DIR, name);
      fs.writeFileSync(file, body);
      return json(res, 200, { saved: `sessions/${name}` });
    }

    json(res, 404, { error: "not found" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[api] ${url.pathname} 실패:`, message);
    json(res, 500, { error: message });
  }
});

server.listen(PORT, () => {
  console.log(`[ludens] API 서버 http://localhost:${PORT}`);
  console.log(`[ludens] model=${MODEL} thinking=${THINKING} effort=${EFFORT}`);
  console.log(
    `[ludens] keys: anthropic=${Boolean(process.env.ANTHROPIC_API_KEY)} deepgram=${Boolean(process.env.DEEPGRAM_API_KEY)}`,
  );
});
