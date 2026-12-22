# Phase 10 管理員題庫後台

入口為 `/guess-who/#/admin`。玩家仍可免登入遊玩。沒有開放註冊、玩家投稿、Google 登入或檢舉。管理員可以自行送審及核准。後台使用記憶體中的 Supabase Auth 工作階段，重新載入需再登入。

## 使用流程

1. 管理員以已驗證的 Email 和密碼登入。總覽計算各啟用分組有已核准私有圖片且分類相符的不同人物，未扣除個別主持人的歷史。
2. 新增人物，填寫姓名、分組、QID、來源頁面、原圖網址及作者。英文名稱選填。審核時仍須逐張核對公有領域或 CC0 依據，動畫另確認角色權利。原圖在瀏覽器內裁切、轉為單一 VP8 的 WebP。只上傳最終圖，限制 1024px、300 KiB。草稿也需完整欄位及圖片。
3. 送審後從待審核清單查看實際保存的圖片。可填原因退回修改，或確認人物、權利、裁切及署名時機並填寫審核備註後核准。核准交易檢查同名、QID、圖片摘要，新增人物、分類、群組、私有圖片並記錄操作。更新衝突時重新整理再審。
4. 停用只關閉人物核准旗標，保留圖片、房間和歷史。後台建立的人物可重新審核啟用。既有人物只能停用，無法從此入口恢復。操作紀錄顯示最近 100 筆。

## 驗證與上線邊界

- `npm run test:admin` 使用 PGlite、合成圖片及隔離的 Edge handler。已加入 `npm test`。
- `node scripts/check-admin-browser.mjs` 需要 Chrome 與 Playwright，可設定 PLAYWRIGHT_MODULE 指向本機安裝。腳本自行啟動 Vite，攔截 Auth 和後台呼叫，使用測試身分及正式 Migration SQL，不連 Cloud。此測試不驗證真實 Supabase Auth 或 Deno 部署。

## 2026-12-22 正式發布

- [公開後台](https://chiamaureen.github.io/guess-who/#/admin) 使用程式版本 `1e33ece`。[Pages run 50954608308](https://github.com/chiamaureen/guess-who/actions/runs/50954608308) build 與 deploy 成功。公開 Chrome 390px、1280px 登入頁及返回遊戲通過。
- 目標 `fgvajdnzrnptdjurhjfo` 的 PostgreSQL 17.11 原有六份 Migration。dry run 與實際 db push 均只有 `20261222000000_question_admin.sql`，SHA-256 為 `f929b6c4d5c08df51280287f9bad7b0133db8b5887527d6c5f20c298f32703c6`，已部署不可改寫。未部署的 external_question_images 已原樣移回草案。question-admin v1 ACTIVE，room-system、game-engine 保持 v4。未啟用 Realtime 或玩家投稿。
- 僅加入指定且信箱驗證完成的管理員一名。三張新表 ENABLE/FORCE RLS，anon 及 authenticated 無直接資料表及 RPC 權限。正式來源預檢 204，其他來源 403，缺少或無效登入憑證 401。管理員經 service_role RPC 讀取七組，台灣 YouTuber 上層分類仍停用。
- 雲端 SQL 交易用既有已審公有領域圖片驗證草稿、送審、退回、重送、圖片一致及非管理員拒絕。交易已回滾，零筆投稿及操作紀錄。原有 13 張業務表筆數與內容摘要相同。未重置歷史，沒有新增正式人物。
- npm test、build、本機隔離 Chrome 上傳至核准通過。尚未用本人帳密完成正式網站登入、上傳、核准與新題遊戲驗收。這些項目不計入本次通過範圍。

## 2026-12-22 簡化題目表單

已部署增量 Migration `20261222010000_simplify_question_form.sql`。移除授權、完整署名與原始聲明、角色權利證據網址、授權證據網址。新題核准後以「詳見來源頁面」呈現授權資訊，署名使用作者、圖片處理方式及來源頁面。未自動指定授權類型。
