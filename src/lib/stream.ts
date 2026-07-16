// SSE POST 클라이언트 + 스트리밍 중 부분 JSON 파싱 유틸.
//
// 해석 스키마는 스트리밍 친화적으로 필드 순서가 고정돼 있다:
//   intent → confidence → question → actions → deixis → handwriting → drawing → detail
// 따라서 뒤쪽 키가 등장했다는 것은 앞쪽 필드들이 완성됐다는 뜻이고,
// 그 지점에서 잘라 닫아주면 앞쪽 필드를 안전하게 파싱할 수 있다.

/** POST로 SSE 스트림을 열고 이벤트를 콜백으로 전달 */
export async function postSSE(
  url: string,
  body: unknown,
  onEvent: (event: string, data: any) => void,
): Promise<void> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const ctype = res.headers.get("content-type") ?? "";
  if (!res.ok || !ctype.includes("text/event-stream")) {
    const data = await res.json().catch(() => ({}) as { error?: string });
    throw new Error(
      (data as { error?: string }).error ?? `해석 요청 실패 (${res.status})`,
    );
  }
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let event = "message";
      let dataStr = "";
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
      }
      if (dataStr) onEvent(event, JSON.parse(dataStr));
    }
  }
}

/**
 * 누적 텍스트에서 `"key"` 가 등장하기 직전까지를 잘라 완결된 JSON으로 만들어 파싱.
 * key가 아직 없거나 파싱 불가면 null.
 */
export function parseUpToKey(text: string, key: string): unknown | null {
  const marker = `"${key}"`;
  const start = text.indexOf("{");
  if (start < 0) return null;
  const cutAt = text.indexOf(marker, start);
  if (cutAt < 0) return null;

  let cut = text.slice(start, cutAt).replace(/,\s*$/, "");

  // 문자열/이스케이프를 고려해 열린 괄호 추적 → 닫는 괄호 보충
  let inStr = false;
  let esc = false;
  const closers: string[] = [];
  for (const c of cut) {
    if (esc) {
      esc = false;
      continue;
    }
    if (c === "\\") {
      if (inStr) esc = true;
      continue;
    }
    if (c === '"') {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (c === "{") closers.push("}");
    else if (c === "[") closers.push("]");
    else if (c === "}" || c === "]") closers.pop();
  }
  if (inStr) cut += '"';
  cut += closers.reverse().join("");
  try {
    return JSON.parse(cut);
  } catch {
    return null;
  }
}
