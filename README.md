# 揪團投票（routine group voting）

主揪開活動投票，把連結貼到 LINE 或 IG 群組，大家用 LINE 登入按「參加 / 不參加」，截止時間一到自動鎖定。

- 前端：`docs/`，純 HTML + JS，用 GitHub Pages 發布（Settings → Pages → Branch `main` / 資料夾 `/docs`）。
- 後端：Supabase Edge Functions `vote-api`、`vote-line-webhook`（放在 invite-bot 專案）。
- 資料庫：invite-bot 專案裡獨立的 `voting` schema，與 invite-bot 原本的資料表分開。

## 網址參數

| 網址 | 頁面 |
| --- | --- |
| `?` | 我的活動台 |
| `?e=<代碼>` | 活動投票頁 |
| `?e=<代碼>&manage=1` | 主揪管理 |
| `?g=<代碼>` | 群組頁 / 加入群組 |
| `?new=1` | 開新活動（`&from=<代碼>` 複製舊活動） |

分享出去的連結是 `https://liff.line.me/<LIFF_ID>?e=<代碼>`，在 LINE 裡點開會自動登入。

## LINE 設定步驟

請另外建立一個「新的」LINE 官方帳號給投票用，不要用 invite-bot 原本那個，否則兩邊的 webhook 會互相衝突。

1. 到 [LINE Developers](https://developers.line.biz/console/) 建立一個 Provider，例如「揪團投票」。
2. 到 [LINE Official Account Manager](https://manager.line.biz/) 建立官方帳號，在「設定 → Messaging API」啟用，選剛才的 Provider。
3. 回 LINE Developers 的這個 Messaging API channel：
   - Basic settings 抄下 **Channel secret**。
   - Messaging API 分頁最下面發行 **Channel access token (long-lived)**。
   - Webhook URL 填 `https://owrqzldzlbqndtpsocjj.supabase.co/functions/v1/vote-line-webhook`，打開 **Use webhook**。
   - 「自動回應訊息」和「加入好友的歡迎訊息」關掉（改由 bot 回覆）。
4. 在同一個 Provider 下建立 **LINE Login** channel：
   - 抄下 **Channel ID**。
   - LIFF 分頁新增 LIFF app：Size 選 Full，Endpoint URL 填 GitHub Pages 網址：`https://beccalzh.github.io/routine-group-voting/docs/`，Scopes 勾 `openid`、`profile`，Bot link feature 選 On (Aggressive)。抄下 **LIFF ID**。
   - 把 channel 狀態從 Developing 改成 **Published**，不然只有你自己能登入。
   - Basic settings 的 Linked LINE Official Account 選步驟 2 的官方帳號。
5. 在 Supabase（invite-bot 專案）→ Edge Functions → Secrets 新增：

   | 名稱 | 值 |
   | --- | --- |
   | `VOTE_LINE_CHANNEL_SECRET` | 步驟 3 的 Channel secret |
   | `VOTE_LINE_ACCESS_TOKEN` | 步驟 3 的 Channel access token |
   | `VOTE_LINE_LOGIN_CHANNEL_ID` | 步驟 4 的 Channel ID |
   | `VOTE_LIFF_ID` | 步驟 4 的 LIFF ID |
   | `VOTE_ALLOWED_ORIGINS`（選填） | `https://beccalzh.github.io` |

6. 在 `docs/config.js` 填入 `LIFF_ID` 與官方帳號 ID（`LINE_OA_ID`，例如 `@123abcde`）。

## 部署 Edge Functions

```
supabase functions deploy vote-api --no-verify-jwt --project-ref owrqzldzlbqndtpsocjj
supabase functions deploy vote-line-webhook --no-verify-jwt --project-ref owrqzldzlbqndtpsocjj
```

兩個 function 都自己驗證身分（session token / LINE 簽章），所以關掉 Supabase 的 JWT 檢查。`shared.ts` 在兩個資料夾各有一份，修改時要同步。

## 第一版之後

截止前提醒、人數上限與候補、+N、每週自動開投票、匯出 CSV。資料表欄位已經預留。

## 更新前端

改完 `docs/` 裡的檔案後，先跑 `sh scripts/bump-version.sh` 再 commit，手機和 LINE 內建瀏覽器才會抓到新版。
