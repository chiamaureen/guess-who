import { competitionEnabled } from "../lib/features";
import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Feedback } from "../components/Feedback";
import { useAction } from "../hooks/useAction";
import { roomService } from "../services/rooms";

export function JoinRoomPage({ invitationCode }: { invitationCode?: string }) {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [roomCode, setRoomCode] = useState(
    (invitationCode ?? params.get("code") ?? "").toUpperCase().slice(0, 6),
  );
  const [nickname, setNickname] = useState("");
  const [display, setDisplay] = useState(competitionEnabled && !invitationCode && (!params.has("code") || params.get("display") === "1"));
  const action = useAction();
  return (
    <section className="inner-page join-page">
      <Link className="back-link" to="/">
        ← 回到首頁
      </Link>
      <div className="join-layout">
        <div>
          <p className="eyebrow">( come join the fun )</p>
          <h1>
            朋友都在，
            <br />
            <span className="accent">就等你啦！</span>
          </h1>
          <p className="page-description">
            {params.has("code") && roomCode ? "已帶入房間代碼，" : "輸入主持人分享的房間代碼，"}
            <br />
            {display ? "全場共用一台螢幕，不需暱稱。" : "再取個好記的名字，準備一起猜猜看。"}
          </p>
          <div className="join-doodle" aria-hidden="true">
            You<span>＋</span>Us<small>GOOD TIMES TOGETHER.</small>
          </div>
        </div>
        <form
          className="join-form"
          onSubmit={(event) => {
            event.preventDefault();
            void action.run(async () => {
              const state = await roomService.join(display ? { roomCode, display: true } : { roomCode, nickname });
              void navigate(`/room/${state.room.code}`, { replace: true });
              return "";
            });
          }}
        >
          <span className="form-kicker">( your seat is waiting )</span>
          <h2>{display ? "雙隊競賽" : "加入房間"}</h2>
          {competitionEnabled && (
            <button className="button button-outline button-static" type="button" disabled={action.loading}
              onClick={() => setDisplay(!display)}>{display ? "改用暱稱加入" : "公共螢幕配對"}</button>
          )}
          <label htmlFor="room-code">房間代碼</label>
          <input
            id="room-code"
            className="code-input"
            value={roomCode}
            onChange={(event) => setRoomCode(event.target.value.toUpperCase())}
            maxLength={6}
            placeholder="ABC123"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            required
            aria-describedby="code-help"
          />
          <p id="code-help" className="input-help">
            向主持人索取 6 碼英文字母或數字代碼。
          </p>
          {!display && <><label htmlFor="nickname">你的暱稱</label>
          <input
            id="nickname"
            value={nickname}
            onChange={(event) => setNickname(event.target.value)}
            placeholder="大家都怎麼叫你？"
            autoComplete="nickname"
            required
            aria-describedby="nickname-help"
          />
          <p id="nickname-help" className="input-help">
            1–20 個字，讓朋友一眼認出你。
          </p></>}
          <button
            type="submit"
            className="button button-primary button-static"
            disabled={action.loading}
          >
            {action.loading ? "加入中…" : display ? "連接螢幕" : "加入房間"}
            <span aria-hidden="true">→</span>
          </button>
          <Feedback error={action.error} message={action.message} />
          <p className="form-note">Session 保存在此瀏覽器，重新整理可恢復。等待室與遊戲狀態會定期自動同步。</p>
        </form>
      </div>
    </section>
  );
}
