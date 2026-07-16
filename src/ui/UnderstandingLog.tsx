import type { CanvasAction, Grade, Moment } from "../lib/types";

interface Props {
  moments: Moment[];
  onGrade: (momentId: number, grade: Grade) => void;
  onShowDeixis: (moment: Moment) => void;
  onConfirmActions: (moment: Moment) => void;
  onCancelActions: (moment: Moment) => void;
}

function fmtTime(t: number): string {
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function actionLabel(a: CanvasAction): string {
  const t = `#${a.targets.join(" #")}`;
  switch (a.type) {
    case "move":
      return `이동 ${t} (${Math.round(a.dx ?? 0)}, ${Math.round(a.dy ?? 0)})`;
    case "delete":
      return `삭제 ${t}`;
    case "duplicate":
      return `복제 ${t}`;
    case "resize":
      return `크기 ${a.scale ?? 1}× ${t}`;
  }
}

export default function UnderstandingLog({
  moments,
  onGrade,
  onShowDeixis,
  onConfirmActions,
  onCancelActions,
}: Props) {
  const graded = moments.filter((m) => m.grade);
  const correct = graded.filter((m) => m.grade === "correct").length;
  const partial = graded.filter((m) => m.grade === "partial").length;
  const wrong = graded.filter((m) => m.grade === "wrong").length;
  const score =
    graded.length > 0
      ? Math.round(((correct + partial * 0.5) / graded.length) * 100)
      : null;

  return (
    <aside className="log-panel">
      <div className="log-header">
        <h2>AI 이해 로그</h2>
        <div className="log-stats">
          {score !== null ? (
            <>
              <span className="score">{score}점</span>
              <span className="counts">
                ✅{correct} 🟡{partial} ❌{wrong}
              </span>
            </>
          ) : (
            <span className="counts muted">채점 전</span>
          )}
        </div>
      </div>

      <div className="log-list">
        {moments.length === 0 && (
          <p className="log-empty">
            세션을 시작하고 말하면서 그려보세요.
            <br />
            발화가 끝날 때마다 AI의 해석이 여기 표시됩니다.
          </p>
        )}
        {[...moments].reverse().map((m) => (
          <div
            key={m.id}
            className={`moment-card ${m.error ? "has-error" : ""}`}
          >
            <div className="moment-head">
              <span className="moment-time">
                {fmtTime(m.t0)}–{fmtTime(m.t1)}
              </span>
              {m.usage && (
                <span className="moment-ms">
                  {(m.usage.ms / 1000).toFixed(1)}s
                </span>
              )}
              {m.mock && <span className="moment-mock">MOCK</span>}
            </div>

            {m.words.length > 0 && (
              <p className="moment-words">
                “{m.words.map((w) => w.w).join(" ")}”
              </p>
            )}
            {m.strokeCount > 0 && (
              <p className="moment-strokes">✏️ 새 스트로크 {m.strokeCount}개</p>
            )}

            {m.pending && (
              <p className="moment-pending">
                {m.liveIntent ? `⚡ ${m.liveIntent}` : "해석 중…"}
              </p>
            )}
            {m.error && <p className="moment-error">⚠ {m.error}</p>}

            {m.interpretation && (
              <div className="interp">
                <p className="interp-intent">{m.interpretation.intent}</p>
                <p className="interp-detail">{m.interpretation.detail}</p>

                {m.interpretation.deixis.length > 0 && (
                  <div className="interp-deixis">
                    {m.interpretation.deixis.map((d, i) => (
                      <button
                        key={i}
                        className="deixis-chip"
                        onClick={() => onShowDeixis(m)}
                      >
                        “{d.expression}” → {d.resolved}
                        {d.x !== null &&
                          ` (${Math.round(d.x)}, ${Math.round(d.y ?? 0)})`}
                      </button>
                    ))}
                  </div>
                )}

                {(m.interpretation.actions ?? []).length > 0 && (
                  <div className="interp-actions">
                    {m.interpretation.actions.map((a, i) => (
                      <span key={i} className="action-chip" title={a.reason}>
                        ▶ {actionLabel(a)}
                      </span>
                    ))}
                    {m.actionState === "awaiting" && (
                      <span className="action-confirm">
                        <button
                          className="action-run"
                          onClick={() => onConfirmActions(m)}
                        >
                          실행
                        </button>
                        <button
                          className="action-cancel"
                          onClick={() => onCancelActions(m)}
                        >
                          취소
                        </button>
                      </span>
                    )}
                    {m.actionState === "executing" && (
                      <span className="action-state">⏳ 실행 중…</span>
                    )}
                    {m.actionState === "executed" && (
                      <span className="action-state done">✓ 실행됨</span>
                    )}
                    {m.actionState === "failed" && (
                      <span className="action-state fail">
                        ⚠ 실행 안 됨 (대상 없음)
                      </span>
                    )}
                    {m.actionState === "cancelled" && (
                      <span className="action-state">취소됨</span>
                    )}
                    {m.actionState === "undone" && (
                      <span className="action-state">↩ 되돌림</span>
                    )}
                  </div>
                )}

                {m.interpretation.handwriting.length > 0 && (
                  <p className="interp-hw">
                    ✍️{" "}
                    {m.interpretation.handwriting
                      .map((h) => h.text)
                      .join(" / ")}
                  </p>
                )}
                {m.interpretation.drawing && (
                  <p className="interp-drawing">
                    🎨 {m.interpretation.drawing}
                  </p>
                )}
                {m.interpretation.question && (
                  <p className="interp-question">
                    ❓ {m.interpretation.question}
                  </p>
                )}

                <div className="interp-footer">
                  <div className="conf-bar">
                    <div
                      className="conf-fill"
                      style={{
                        width: `${Math.round(m.interpretation.confidence * 100)}%`,
                      }}
                    />
                  </div>
                  <div className="grade-buttons">
                    <button
                      className={m.grade === "correct" ? "active" : ""}
                      onClick={() => onGrade(m.id, "correct")}
                      title="정확히 이해함"
                    >
                      ✅
                    </button>
                    <button
                      className={m.grade === "partial" ? "active" : ""}
                      onClick={() => onGrade(m.id, "partial")}
                      title="부분적으로 이해함"
                    >
                      🟡
                    </button>
                    <button
                      className={m.grade === "wrong" ? "active" : ""}
                      onClick={() => onGrade(m.id, "wrong")}
                      title="잘못 이해함"
                    >
                      ❌
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
    </aside>
  );
}
