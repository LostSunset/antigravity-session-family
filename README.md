# Antigravity Session Family (`session-family`)

為 **Google Antigravity 2.0** 加入「主子對話樹（**Main ↔ Side Session / BTW / Fork**）」、「跨對話安全通訊（`<cross-session-message>`）」與「**拖拉（Drag & Drop）＋右鍵選單** MCP App 管理面板」的原生 Plugin。

## 核心功能

1. **互動式主子對話樹面板（MCP App UI）**：
   - 同時掛載於 **右側輔助面板（`aux_pane`）** 與 **左側欄全頁入口（`global`）**。
   - **拖拉（Drag & Drop）**：
     - 將任意對話拖曳到另一個對話上 → 立刻設為其子對話（內建防循環偵測）。
     - 將子對話拖曳到頂部「Root 區域」→ 立刻解除父子關係、升級為獨立主對話（Detach）。
   - **滑鼠右鍵選單（Right-Click Context Menu）**：
     - 設為主對話（Detach） / 設為其他對話的子對話
     - 切換角色類型：**`Side`** / **`BTW`** / **`Fork`**
     - 直接從任一對話開新子對話（自動繼承父對話 `transcript.jsonl` 上下文）
     - 發送跨對話訊息並檢視 **Peer Receipts** 回執狀態
     - 在聊天室貼出可點擊的 `conversation://` 跳轉連結、或封存整個家族
2. **跨對話 MCP 工具組（`session-family_tree`）**：
   - `open_session_tree`：開啟互動面板
   - `session_start_child`：建立 `side` / `btw` / `fork` 子對話並同步 `conversationGroupId`
   - `session_set_parent` / `session_detach`：調整主子關係
   - `session_list_family`：查詢家族樹與即時 `runState`
   - `session_send_message` / `session_check_inbox`：支援 `"parent"`（自動往血緣樹上找最近活著的父節點）或別名尋址，並內建 Prompt Injection 標籤與指令淨化
3. **Lifecycle Hooks（`hooks.json`）**：
   - `SessionStart`：自動登記對話並向子對話注入主子身份提示
   - `PreInvocation`：自動把佇列中的 `<cross-session-message>` 與 `<side-sessions-event>` 注入對話
   - `Stop`：子對話完成 turn 後自動擷取結論回報給父對話；父對話準備結束時若有新回報會自動 `continue` 整合

## 安裝方式（Antigravity 2.0）

需求：**Node.js >= 22.5**（使用內建 `node:sqlite`，無需編譯原生套件）。

### Windows (PowerShell)
```powershell
git clone https://github.com/LostSunset/antigravity-session-family.git
cd antigravity-session-family
.\scripts\install.ps1
```

### macOS / Linux
```bash
git clone https://github.com/LostSunset/antigravity-session-family.git
cd antigravity-session-family
./scripts/install.sh
```

安裝完成後 Antigravity 2.0 會自動探索 `~/.gemini/config/plugins/session-family/`，不需重啟；即可在左側欄或右側輔助面板 `+` 選單打開 **Session Family**。

## 開發與測試

```bash
npm install
npm run build   # 打包單檔 MCP App HTML -> dist/app.html
npm test        # 執行單元測試（SQLite 血緣、防循環、淨化器、Hooks、MCP stdio）
```

## License

MIT
