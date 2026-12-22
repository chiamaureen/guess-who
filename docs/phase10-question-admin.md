# Phase 10 管理員題庫後台

入口為 `/guess-who/#/admin`。玩家仍可免登入遊玩。沒有開放註冊、玩家投稿、Google 登入或檢舉。管理員可以自行送審及核准。後台使用記憶體中的 Supabase Auth 工作階段，重新載入需再登入。

## 使用流程

1. 管理員以已驗證的 Email 和密碼登入。總覽計算各啟用分組有已核准私有圖片且分類相符的不同人物，未扣除個別主持人的歷史。
2. 新增人物，填寫 QID、來源頁面、原圖網址、作者、授權證據和署名。動畫另填角色權利證據。首版只收公有領域及 CC0 1.0，仍須逐張核實。原圖在瀏覽器內裁切、轉為單一 VP8 的 WebP。只上傳最終圖，限制 1024px、300 KiB。草稿也需完整欄位及圖片。
3. 送審後從待審核清單查看實際保存的圖片。可填原因退回修改，或確認人物、權利、裁切及署名時機並填寫審核備註後核准。核准交易檢查同名、QID、圖片摘要，新增人物、分類、群組、私有圖片並記錄操作。更新衝突時重新整理再審。
4. 停用只關閉人物核准旗標，保留圖片、房間和歷史。後台建立的人物可重新審核啟用。既有人物只能停用，無法從此入口恢復。操作紀錄顯示最近 100 筆。

## 驗證與上線邊界

- `npm run test:admin` 使用 PGlite、合成圖片及隔離的 Edge handler。已加入 `npm test`。
- `node scripts/check-admin-browser.mjs` 需要 Chrome 與 Playwright，可設定 PLAYWRIGHT_MODULE 指向本機安裝。腳本自行啟動 Vite，攔截 Auth 和後台呼叫，使用測試身分及真實草案 SQL，不連 Cloud。此測試不驗證真實 Supabase Auth 或 Deno 部署。
- SQL 仍在 `supabase/migration-drafts/20261222000000_question_admin.sql`。上線前先獨立核對目標、已部署 migrations、現有資料與授權。工作區另有未提交的外部圖片 migration，不應隨後台一併推送。實際 db push 需另行明確確認。
- 經核准後才部署草案及 question-admin，核對 ROOM_SYSTEM_ALLOWED_ORIGINS、執行環境的 publishable 與 secret keys。Edge 驗證 Auth 使用者，RPC 只開放 service_role，依 question_admins.user_id 再核對管理權。由受信任維運者在 Supabase Auth 建立或確認管理員，再以該帳號 UUID 加入私有名單。不得將密碼或私鑰寫入前端。名單為空時所有人均無管理權。
- 最後驗證真實登入、非管理員拒絕、圖片與審核交易，再按批准範圍發布 Pages。未經授權不寫入雲端或建立測試人物。
