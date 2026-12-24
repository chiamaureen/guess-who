import { competitionEnabled } from "../lib/features";
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuestionGroups } from "../hooks/useQuestionGroups";
import { useAction } from "../hooks/useAction";
import { roomService } from "../services/rooms";
import { Feedback } from "../components/Feedback";
import { QUESTIONS_PER_GAME } from "../types/game";
import { MagneticButton } from "../components/MagneticButton";
import { ArrowUpRight } from "../components/ArrowUpRight";

export function CreateRoomPage() {
  const [selected, setSelected] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [retryCompetition, setRetryCompetition] = useState(false);
  const [savedCodes, setSavedCodes] = useState<string[]>([]);
  const [storageError, setStorageError] = useState("");
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const legacy = !competitionEnabled || (pending && !retryCompetition);
  const { groups, loading, error, retry } = useQuestionGroups(legacy);
  const navigate = useNavigate();
  const action = useAction();
  useEffect(() => {
    try {
      const request = roomService.pendingCreation();
      if (request) { setRetryCompetition(request.mode === "competition"); setPending(true); setSelected(request.groupIds ?? []); }
      setSavedCodes(roomService.savedCodes());
    } catch (cause) { setStorageError(cause instanceof Error ? cause.message : "無法讀取本機身分。"); }
  }, []);
  function toggle(categoryId: string) {
    setSelected((current) =>
      current.includes(categoryId)
        ? current.filter((id) => id !== categoryId)
        : [...current, categoryId],
    );
  }
  return (
    <section className="inner-page">
      <Link className="back-link" to="/">
        ← 回到首頁
      </Link>
      <p className="eyebrow">( be the host )</p>
      <h1>{legacy ? "今天，想猜哪一種？" : "主持雙隊競賽"}</h1>
      <p className="page-description">
        {legacy ? "選擇已開放的題庫分組。人數已排除這位主持人跨場使用過的人物。" : "用這支手機出題和判定。開房後，在公共螢幕輸入房號即可配對。"}
      </p>
      {/* <p className="mock-label">分類來自 Supabase · 遊戲需要後端引擎與足夠的已審核題庫</p> */}
      {savedCodes.length > 0 && <div className="saved-rooms"><p>繼續已保存的房間：</p>{savedCodes.map(code => <Link key={code} to={`/room/${code}`}>{code} <ArrowUpRight /></Link>)}</div>}
      {((competitionEnabled && !legacy) || retryCompetition) && (
        <button type="button" className="button button-primary button-static"
          disabled={action.loading || !!storageError || (pending && !retryCompetition)}
          onClick={() => void action.run(async () => {
            try {
              const state = await roomService.create("competition");
              void navigate(`/room/${state.room.code}`);
              return "";
            } finally {
              const request = roomService.pendingCreation();
              setRetryCompetition(request?.mode === "competition");
              setPending(!!request);
            }
          })}>
          {retryCompetition ? "確認上次競賽建房結果" : "建立雙隊競賽房間"}
        </button>
      )}
      {legacy ? <>
      {pending && !retryCompetition && <p className="feedback" role="status">上次建立結果尚待確認，重試會沿用原模式與請求，不會另開房間。</p>}
      {loading && <p className="feedback" role="status">正在讀取分類…</p>}
      <Feedback error={error || storageError} message="" />
      {error && <button type="button" className="button button-outline button-static" onClick={retry}>重試讀取分類</button>}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void action.run(async () => {
            try {
              const state = await roomService.create([], selected);
              void navigate(`/room/${state.room.code}`);
              return "";
            } finally { setPending(!!roomService.pendingCreation()); }
          });
        }}
      >
        <fieldset disabled={action.loading || pending || loading}>
          <legend className="selection-heading">
            選擇人物分組 <span>可複選 · 每組至少 15 位</span>
          </legend>
          <div className="category-grid">
            {groups.map((category, index) => (
              <label
                key={category.id}
                className={`category-card ${["peach", "yellow", "green", "blue", "purple", "pink"][index % 6]} ${selected.includes(category.id) ? "selected" : ""}`}
              >
                <input
                  type="checkbox"
                  disabled={!category.selectable}
                  checked={selected.includes(category.id)}
                  onChange={() => toggle(category.id)}
                />
                <span className="category-symbol" aria-hidden="true">
                  {["✳", "♫", "◎", "✷", "◇", "☺"][index % 6]}
                </span>
                <span className="category-english">{category.slug.replace(/-/g, " ").toUpperCase()}</span>
                <strong>{category.name}</strong>
                <span className="category-description">
                  {category.selectable ? `${category.available} 位未使用人物 · READY` : `${category.reason} · NOT READY`}
                </span>
              </label>
            ))}
          </div>
          {!loading && !error && groups.length === 0 && (
            <p className="feedback">目前沒有可選分組，請稍後再試。</p>
          )}
        </fieldset>
        <div className="selection-summary">
          <p>
            <strong>已選 {selected.length} 個分組</strong>
            <span>
              每場固定 {QUESTIONS_PER_GAME} 題 ·
              進入等待室後由主持人開始，人物跨場不重複
            </span>
          </p>
          <MagneticButton
            icon="↗"
            disabled={retryCompetition || action.loading || loading || !!error || !!storageError || (!selected.length && !pending)}
          >
            {action.loading ? "建立中…" : pending && !retryCompetition ? "確認上次建立結果" : "建立房間"}
          </MagneticButton>
        </div>
        <Feedback error={action.error} message={action.message} />
      </form>
      </> : <Feedback error={action.error || storageError} message={action.message} />}
      <p className="form-note">身分只保存在此瀏覽器，請勿清除網站資料或在共用裝置操作。房間 24 小時後過期。</p>
      <details className="identity-settings"><summary>主持人身分與安全</summary><p>清除此身分後無法恢復舊房間控制權，舊歷史不會刪除。請先關閉所有房間；這不是重置題目歷史。</p>{!confirmRevoke ? <button type="button" className="text-button" onClick={() => setConfirmRevoke(true)}>撤銷此裝置主持人身分</button> : <div className="lobby-actions"><button type="button" className="button button-outline button-static" disabled={action.loading} onClick={() => { void action.run(async () => { await roomService.revokeHost(); setSavedCodes(roomService.savedCodes()); setPending(false); setConfirmRevoke(false); return "舊主持人憑證已撤銷，下次建立房間會建立新身分。"; }); }}>確認撤銷身分</button><button type="button" className="text-button" onClick={() => setConfirmRevoke(false)}>取消</button></div>}</details>
    </section>
  );
}
