<p align="center">
  <a href="README.md">简体中文</a> · <a href="README.en.md">English</a> · <b>日本語</b>
</p>

<p align="center">
  <img src="logo.png" alt="DSH Mobile Agent ロゴ" width="96">
</p>

<p align="center">
  <b>DSH Mobile Agent</b>：AI Agent にあなたの Android スマホを本当に任せる——一度教えれば、あとは自分で操作する。
</p>

<p align="center">
  <a href="https://github.com/msz-legend/dsh-mobile-agent/releases/latest"><img alt="Android 10+" src="https://img.shields.io/badge/Android-10%2B-4B67B4?style=flat-square&logo=android&logoColor=white&labelColor=2B3245"></a>
  <a href="https://nodejs.org"><img alt="Node v22+" src="https://img.shields.io/badge/Node-v22%2B-4B67B4?style=flat-square&logo=node.js&logoColor=white&labelColor=2B3245"></a>
  <a href="./LICENSE"><img alt="ライセンス Apache-2.0" src="https://img.shields.io/badge/%E3%83%A9%E3%82%A4%E3%82%BB%E3%83%B3%E3%82%B9-Apache--2.0-4B67B4?style=flat-square&labelColor=2B3245"></a>
  <a href="https://github.com/msz-legend/dsh-mobile-agent/releases"><img alt="バージョン" src="https://img.shields.io/github/v/release/msz-legend/dsh-mobile-agent?style=flat-square&color=4B67B4&labelColor=2B3245"></a>
</p>

<p align="center">
  <sub>本プロジェクトは <b>DSH Desktop のプラグイン</b>であり、単体の App ではありません。DSH Desktop の Web UI は <code>127.0.0.1</code> のみをリッスンし、スマホからは直接アクセスできません。本プラグインは PC とスマホの間に<b>エッジゲートウェイ</b>を一枚挟みます——スマホが読み込むのはデスクトップとまったく同じ Web UI（同一オリジンの WebSocket・RPC、ストリーミング出力もそのまま再利用）で、機能の欠落ゼロ、第二のフロントエンドも不要です。その上で、Agent はスマホを操作する能力を手に入れます。</sub>
</p>

<br>

<a id="download"></a>
<h3 align="center">Android APP をダウンロード</h3>

<p align="center">最新の APK は GitHub Releases から入手できます（Android 10+）。</p>

<p align="center">
  <a href="https://github.com/msz-legend/dsh-mobile-agent/releases/latest"><img alt="GitHub Releases からダウンロード" src="https://img.shields.io/badge/GitHub%20Releases-%E3%83%80%E3%82%A6%E3%83%B3%E3%83%AD%E3%83%BC%E3%83%89%20APK-4B67B4?style=for-the-badge&logo=github&logoColor=white&labelColor=2B3245"></a>
</p>

<p align="center">
  <a href="https://github.com/msz-legend/dsh-mobile-agent/stargazers"><img alt="GitHub Star 数" src="https://img.shields.io/github/stars/msz-legend/dsh-mobile-agent?style=flat-square&logo=github&label=Star&color=4B67B4&labelColor=2B3245"></a>
</p>

<p align="center">
  <sub>APK は本プロジェクト独自の鍵で署名されており、Google Play 掲載版ではありません。過去バージョンは <a href="https://github.com/msz-legend/dsh-mobile-agent/releases">Releases</a> を参照。プラグイン（npm）と APP（GitHub Releases）は独立にリリースされるため、バージョン番号は一致している必要はありません。</sub>
</p>

<br>

## できること

DSH Mobile Agent は二つの部分から成ります。PC 側のエッジゲートウェイプラグイン（本リポジトリ）と Android APP です。スマホ上で動くのは APP のユーザー補助サービスとフォアグラウンド接続サービスであり、モデルへのリクエストは引き続き DSH Desktop で設定したモデルプロバイダーが処理します。

- **Agent がスマホを操作**：17 の原子ケーパビリティ（タップ / テキスト入力 / スワイプ / アプリ起動 / 戻る / ホーム / 最近のタスク / UI 待機 / UI ツリー読み取り / スクリーンショット / オブザーブ / デバイス状態 / 明るさ / 音量 / 発信 / SMS / リスト収集）を Android のユーザー補助サービスで実行。PC 側は Agent に 15 個の一次原子ツール（`phone_tap` … `phone_show_notification`）を公開し、さらに `phone_flow` / `phone_profile` / `phone_learn` / `app_memory` / `skill_run` / `vision_locate` と互換エイリアス `phone_control` / `run_plan` を提供。`agent_route` は委譲前の人選を担います。
- **1 回の承認で複数ステップ**：`phone_flow` は `intent` / `steps` / `on_failure` / `max_steps` のみを含む計画（制御フローは禁止）を受け取り、1 回の承認内で連続実行。ステップ数は既定 32、ハード上限 64。高リスク能力は一切フローに入りません。
- **アプリ自律学習（AppMemory）**：デモを記録 → VerifyLoop が UI ツリー・システム状態・スクリーンショットで検証 → 検証済みレシピへ昇格し、同じアプリ・同じページでは決定的にリプレイ（`skill_run` が直配信し、モデルを経由しない）。自描画 UI / ゲーム / WebView は視覚定位でフォールバックし、認識は現在のセッションが参照する視覚モデルを使用。画面知覚はローカル OCR と Set-of-Marks 注釈（任意）に対応。
- **Agent ルーティング表**：サブタスクの委譲前に `agent_route` がタスクキーワードで人選。出荷時リスト：DSH 内蔵 subagent · Claude Code · Codex · OpenCode · pi · Hermes。デスクトップ設定ページで視覚的に編集し、`<storeDir>/agent-router.json` に保存。「どう接続するか」の説明だけを保存し、認証情報は保存せず、代わりに実行もしません。
- **セッション単位スマホモード**：入力欄の横のスイッチは現在のセッションのみに有効——スマホツールを追加し、承認カウントダウンを 15 秒に短縮。状態は `<storeDir>/phone-mode.json` に保存され、SSE で双方向同期。サブエージェントは継承しません。
- **パーソナルエージェント（Personal Agent）**：セッション単位のスマホモードとは別の常駐イベント自動化。Android の通知・画面・バッテリー／ネットワークイベントを端末内の永続 Outbox からローカル SQLite のイベントストアへ確実に送り、ルール v2 に一致すると通知・単発モデルタスク・決定論的ワークフロー・制御済みツールアクションを起動します。新規ルールは既定で shadow 試運用、自動化権限は明示付与、書き込み操作は fail-closed 承認、全プロセスが監査チェーンと記憶に残ります。詳しくは下の「パーソナルエージェント」を参照。
- **どこからでも接続**：メイン公開（Cloudflare クイック / ネームトンネル）、バックアップ公開（SakuraFrp TCP + 自動 HTTPS）、Tailscale、LAN の順で自動フェイルオーバー。Wi-Fi ↔ モバイル回線の切替は秒単位、PC のアドレス変更を能動通知。QUIC が管制されたら http2 へ自動降格し、固まったヘルス監視は自動再起動。
- **通知の直送**：承認リクエスト・セッション完了・追加確認の依頼を、制御チャネル経由でペアリング済み APP のシステム通知バーへ直送。通知をタップすると該当セッションへ直行します。サードパーティのプッシュサービス設定は一切不要です。

現時点の境界：発信と SMS は APP 側のみの実装で、対応する PC ツールは存在せず、自動許可にもフロー実行にも入りません。決済・パスワード・連絡先などの機微ページは禁学区として学習対象から除外され、スクリーンショット・ディスク保存・AppMemory 登録のいずれも行いません。スマホモードは現在のセッションにのみ適用され、サブエージェントは継承しません。

## スクリーンショット

<p align="center">
  <img src="docs/screenshots/01-home.png" width="170" alt="スマホのホーム">
  <img src="docs/screenshots/06-m-pairing.png" width="170" alt="QR スキャンでペアリング">
  <img src="docs/screenshots/07-m-streaming.png" width="170" alt="スマホでのストリーミング実行">
  <img src="docs/screenshots/08-m-approval.png" width="170" alt="スマホの承認カード">
</p>

<p align="center">
  <img src="docs/screenshots/09-desktop-bridge-settings.png" width="480" alt="デスクトップ設定：ペアリングコードとデバイス管理">
</p>

## 接続の信頼性（現在の状況）

接続はこのプロジェクトが継続的に投資している中核です。実機測定結果（OPPO / Huawei、2026-12、完全なテストマトリクスは [docs/reconnect-test-matrix.md](./docs/reconnect-test-matrix.md) 参照）。

- **4 チャネル自動選択**：LAN 直結、メイン公開（Cloudflare ネーム / クイックトンネル）、バックアップ公開（SakuraFrp）、Tailscale。接続時と障害時に到達可能性をスキャンして評価します。
- **障害フェイルオーバーの記帳**：同一障害エピソードで試した全チャネルを記録してスキップ——到達可能なチャネル（LAN / Tailscale IP）が不通チャネルのピンポンで飢餓状態になることはありません。復旧後は現チャネルを維持し、往復切替しません。
- **ネットワーク変更への秒次反応**：Wi-Fi ↔ モバイル、VPN の up/down 等のシステムイベントで即時再接続します。
- **ホット再開はページを維持**：バックグラウンド凍結、画面 OFF 時の一時切断、チャネル切替では再開時にページ全体をリロードせず、セッションを維持します。接続が本当に死んでいる場合のみフォアグラウンド復帰時に即時プローブし、バックオフを飛ばして一度で再接続。WebView のレンダラー进程をホストと同じ優先度に固定（Android 11+）し、「进程は生存、ページのみ回収」を防止します。
- **トンネルウォッチドッグ**：cloudflared サービス停止を ≤60 秒で自動再起動。「トンネル障害 / 復旧」通知は信頼性キュー経由——切断中は保留、再接続後に一括送信、ID で重複排除。
- **受信ファイアウォール保護**：設定ページでサードパーティが密かに追加した受信ブロックルールを検出して削除します（実事故由来の回帰シナリオ）。
- **実測再接続時間**：LAN 復旧 1〜2 秒；モバイルコールドスタートから公開 3.2 秒；トンネル停止後 7.6 秒で到達可能なチャネルへ、信頼通知 20 秒以内；受信ブロック後 44 秒で公開へ移行（切替 1 回、ストームなし）；スマホ側 Tailscale 断 / 復 1〜2 秒。
- **既知の限界**：中国 ROM の積極的なバックグラウンド管理が APP と Tailscale を殺すことがあります（ColorOS で signal 9 を確認）。両方をバッテリーホワイトリストに追加してください（APP 内に案内バナーあり）。Tailscale MagicDNS 名はモバイル回線で解決できないため IP 直結で補完。プロセス死後のステータスバー表示は一時的に遅れることがあります——サーバー側の状態を基準としてください。

## インストール

要件：PC 側は Node.js ≥ 22 と DSH Desktop ≥ 0.2.3。スマホ側は Android 10 以上。公衆トンネルツール（cloudflared / frpc / Tailscale）と Android ビルドツール（JDK 21 + Android SDK 35）は任意で、必要に応じて用意してください。

1. **プラグインをインストール**：いずれかを選んでから DSH Desktop を再起動——

   npm から（プリビルド、ビルド承認が不要なので推奨）：

   ```sh
   dsh plugin --profile desktop add dsh-mobile-agent
   ```

   pnpm の `minimumReleaseAge` により、公開から 24 時間未満のバージョンは解決されません。すぐ入れるには profile の `pnpm-workspace.yaml` に `minimumReleaseAgeExclude: dsh-mobile-agent@<バージョン>` を追記してください。

   ソースから：まず実行依存を入れ、DSH Desktop にプラグインディレクトリを登録——

   ```sh
   node scripts/install-deps.mjs              # Windows は scripts\install-deps.bat をダブルクリック可
   node scripts/install-deps.mjs --check-only # チェックのみ、変更なし
   ```

   ```text
   plugin_manager action=install_bundle target=<本リポジトリの絶対パス>
   ```

   上の「plugin_manager …」は DSH Desktop の会話内で Agent に実行させる**ツール呼び出し**であり、ターミナルコマンドではありません。

   実行に必要なのは `ws`・`qrcode`・`yaml` のみ。プラグインは `cordis.patch.yml` で 1 行だけ設定を追記する形でホストに組み込まれ、既存設定を上書きしません。再起動後、エッジゲートウェイが自動起動します（既定 `tunnelEnabled: false`、まず LAN）。

2. **バインドパスワードを確認**：デスクトップの **設定 → DSH Mobile Agent** でコピーまたは再生成できます。
3. **スマホを接続**：スマホブラウザでアクセス URL を開き、バインドパスワードを入力すればバインド完了、以後ログイン不要。または上の APP をインストールし、設定ページの「スキャンして接続」からデスクトップが生成した `dshmobile://pair/` QR をスキャン。APP 初回利用は知情同意へのチェックと**ユーザー補助サービスの手動有効化**が必要です（システムはプログラムからの代行を許可しません）。

## 設定

```yaml
- id: dsh-mobile-bridge
  name: 'dsh-mobile-agent'
  config:
    enabled: true
    edgeHost: '127.0.0.1'        # 'auto' で LAN + loopback を自動選択
    edgePort: 8787
    publicBase: ''               # メイン公開 URL。空なら自動検出
    backupPublicBase: ''         # バックアップ公開 URL（SakuraFrp / TCP+自動 HTTPS）
    tunnelEnabled: false
    tunnelMode: 'quick'          # quick | token | sakura
    enableLan: true
    maxDevices: 5                # APP 1 台 + Web 3 台
    approvalTimeoutMs: 60000
    approvalTimeoutRemoteMs: 30000
    approvalTimeoutAutoAllow: true   # スマホモードのセッションでは 5s に短縮
    storeDir: ''                 # 既定 ~/.dsh/dsh-mobile-bridge
```

`id` はプラグインの識別子（ルート接頭辞と状態ディレクトリがそれに従う）なので、アップグレードでも変更しないこと。`name` は実際に読み込むパッケージ名で、npm 導入時は `dsh-mobile-agent` です。

### `publicBase` の決め方

`publicBase` は**あなた自身の PC** への入口であって、公共リレーではありません。例示ドメインは書式の説明のみなので、必ず自分のものに置き換えてください。

| 用途 | `tunnelMode` | `publicBase` の例 | 説明 |
| --- | --- | --- | --- |
| 同一 Wi-Fi / ローカル | `quick`（トンネル任意） | `''` | 空なら LAN/loopback を自動検出 |
| 一時的な公開 | `quick` | `''` | 設定ページに表示されるランダムな `*.trycloudflare.com` アドレスを使用 |
| 固定ドメイン | `token` | `https://dsh.example.com` | 自分の Cloudflare ネームトンネル。`tunnelToken` はローカルのみに保存 |
| Tailscale 私設ネットワーク | — | `https://<machine>.<tailnet>.ts.net` | 自分の tailnet の固定アドレス |
| SakuraFrp メインチャネル（旧方式） | `sakura` | `''` または自分のドメイン | 空ならノードアドレスを自動識別 |
| 独立 frpc バックアップチャネル（推奨） | — | `https://<あなたのサブドメイン>:<リモートポート>` | `backupPublicBase` に入力。frpc は独立プロセスで動作 |

### バックアップ公開チャネル（SakuraFrp + frpc + 自動 HTTPS）

メイン公開チャネルが到達できないときのフォールバック。推奨は **TCP トンネル + 自動 HTTPS + 無料 `*.nyat.app` サブドメイン**——備案（ICP）不要で、スマホ側は標準の HTTPS/WSS を得られます。

1. **トンネルを作成**：https://www.natfrp.com/tunnel/ で TCP トンネルを作成（HTTP 建設トンネルは選ばない）。ローカルアドレス `127.0.0.1`、ポート `8787`、リモートポートは空のままでシステムに割り当てさせ、自動 HTTPS は「自動」を選択。
2. **サブドメインを紐付け**：https://www.natfrp.com/tunnel/domain/ で Hash プレフィックスを申請し、該当トンネルに紐付け。`https://api.<あなたのHashプレフィックス>.nyat.app:<リモートポート>` の形のアドレスが得られます。
3. **ローカルで frpc を起動**：https://www.natfrp.com/tunnel/download からダウンロードし、パネルのアクセスキーで実行：

   ```powershell
   & "C:\path\to\frpc.exe" -f "<あなたのアクセスキー>:<あなたのトンネルID>" --disable_log_color -n
   ```

   frpc は独立プロセスで、Desktop と一緒には起動しません。PC 再起動後は再度起動が必要です。

4. **アドレスを公開**：設定で `backupPublicBase` を入力するか、ログイン済み DSH Web と同一オリジンの環境から呼び出します：

   ```sh
   POST /plugins/dsh-mobile-bridge/backup-public/pin
   Content-Type: application/json

   {"backupPublicBase":"https://<あなたのサブドメイン>:<リモートポート>"}
   ```

5. **検証**：`GET /plugins/dsh-mobile-bridge/backup-public.json` の `reachable` が `true` であること。`GET /plugins/dsh-mobile-bridge/channels.json` に `public-backup` が現れること。APP のトップバーから「バックアップ公開」へ手動切替できます。

> 他人のドメインを既定値にしないでください。他人のインスタンスを指すとスマホは接続できません（相手のバインドパスワードを持っていないため）。相手がパスワードを共有した場合は、owner レベルの制御権を渡すことになります。

### Agent ルーティング表

デスクトップの **設定 → DSH Mobile Agent → Agent ルーティング表（委譲前の人選）** で視覚的に編集し、`<storeDir>/agent-router.json` に保存されます。セッション Agent は委譲前に `agent_route` を呼び出して照会：ルールがタスクキーワードで第一候補を選び、第一候補が無効ならバックアップへ退避し、未ヒットはフォールバックへ。

- **出荷時リスト**：DSH 内蔵 subagent · Claude Code · Codex · OpenCode · pi · Hermes · Cospan（`cospan ask --to <target>` による横断的な派遣入口）。
- **拡張**：新しい Agent には名称、接続方式（`builtin` / `cli` / `custom`）、説明、キーワードを入力し、続けてキーワード → 第一候補/バックアップのルールを設定。有効化・無効化、削除、ルート試行、出荷時設定への復元に対応。
- **反映**：保存後、次の `agent_route` 照会から新しい表が読まれます。ルーティング表は「どう接続するか」の説明（例：`claude -p "{task}"`）だけを保存し、認証情報は保存しません。本プラグインは提案のみを行い、CLI を代わりに実行しません。

### 承認通知

承認リクエスト / セッション完了 / 追加確認は制御チャネル経由で **Android APP のシステム通知バーへ直送**され、通知をタップすると該当セッションへ直行します。サードパーティサービスの設定は一切不要です。

> v0.8.2 で ntfy / Bark / 企業 WeChat / Feishu / DingTalk / Webhook の外部プッシュを削除しました。

## パーソナルエージェント

パーソナルエージェントはプラグイン起動とともに動くローカルの常駐パイプライン（イベント → 永続化 → ルール → 認可 → モデル／ツール → 監査 → 記憶）で、スマホモードの会話内操作とは独立しています。新規ルールは既定で shadow モードであり、決定を記録するだけで副作用は実行しません。実際に自動化するにはツールとリスクレベルに対する明示的な自動化権限が必要で、書き込み操作は必ず fail-closed 承認を通ります。

- **スマホ側の入口**：システム設定で「通知へのアクセス」とユーザー補助サービスを有効にし、APP をバッテリーホワイトリストへ追加してください。通知本文は既定でメタデータのみで、本文を保持するのはホワイトリスト掲載パッケージだけです（既定 `com.coloros.alarmclock,com.dsh.mobilebridge`）。APP の「个人智能体」（パーソナルエージェント）ネイティブ画面では、通知アクセスと WebSocket の状態を確認し、承認または実行のキャンセルを直接行えます。イベントは永続 Outbox に格納して送信し、ACK 後に削除、再接続時に未送信分を再送します。
- **管理台**：PC で `http://127.0.0.1:<DSH Web ポート>/plugins/dsh-mobile-bridge/personal-agent/` を開きます（loopback のみ。ページと `/personal-agent/*` JSON エンドポイントは外部へ公開されません）。ルールとバージョンのロールバック、ドライランとイベント再生、保留中の承認と受信箱、記憶、スキル、実行タイムライン、コストと診断エクスポート、kill switch を管理できます。
- **データと保存期間**：イベント・決定・実行・記憶は `<storeDir>/personal-agent.sqlite` に、大きなモデル出力は `<storeDir>/artifacts` に保存されます。イベントと終了済み実行は既定 14 日、Episode 記憶は 90 日保持し、イベントテーブルの上限は 50000 件です。コネクタの認証情報は AES-256-GCM 暗号化ボールトに保存できます（scrypt で鍵導出、パスフレーズは環境変数から注入）。
- **コネクタ**：受信 webhook（HMAC 検証、loopback 専用）、送信 HTTPS パブリック webhook、読み取り専用 HTTPS GET ポーリング、ICS カレンダーポーリング、読み取り専用 IMAP メール（ヘッダーのみ、本文と添付はディスクに保存しない）、Telegram 読み取り専用受信（送信は既定オフ）、および環境変数で設定する MCP stdio サービス。
- **安全境界**：ルールテンプレートとモデルコンテキストに流れ込む信頼できない本文は一律エスケープし、全体レート制限とイベントデバウンスでストームを抑止します。高リスク操作は既存の承認ブラックリストの対象のまま自動許可されません。ルールによる自動化はセッション単位のスマホモードとは別であり、サブタスクはセッション権限を継承しません。

主な環境変数（全一覧は [docs/design/IMPLEMENTATION-STATUS-PERSONAL-AGENT.md](./docs/design/IMPLEMENTATION-STATUS-PERSONAL-AGENT.md) 参照）：

| 変数 | 既定 | 役割 |
| --- | --- | --- |
| `DSH_PERSONAL_AGENT_CONTENT_PACKAGES` | `com.coloros.alarmclock,com.dsh.mobilebridge` | 通知本文を保持するパッケージのホワイトリスト |
| `DSH_PERSONAL_AGENT_WEBHOOK_SECRET` | 空 | 受信 webhook の HMAC 鍵。空なら無効 |
| `DSH_PERSONAL_AGENT_SECRETS_VAULT` | 空 | AES-256-GCM 認証情報ボールトのパス。パスフレーズは `DSH_PERSONAL_AGENT_SECRETS_PASSPHRASE` |
| `DSH_PERSONAL_AGENT_RATE_LIMIT_PER_MINUTE` | 60 | ルールアクションの全体レート上限（0 で無効） |
| `DSH_PERSONAL_AGENT_DEBOUNCE_WINDOW_MS` | 0 | 連発イベントのデバウンスウィンドウ（ミリ秒） |
| `DSH_PERSONAL_AGENT_QUIET_HOURS` | 空 | おやすみ時間 `HH:MM-HH:MM`。スマホ通知のみミュート |

## データと権限

- **モデルへ送るもの**：スマホモード有効時、タスクに必要な画面テキストとスクリーンショットは現在のセッションが参照するモデルへ送られます。視覚認識はセッションの視覚モデルを使用し、外部の識図ゲートウェイには依存しません。
- **ローカルに留めるもの**：トークン・バインドパスワード・トンネル token は `0600` のローカルファイルにのみ保存され、リポジトリには入りません。視覚定位のスクリーンショットは DSH アタッチメントとしてディスクに保存され、プロンプト本文には連結されません。機微ページ（決済 / パスワード / 連絡先など）はスクリーンショット・ディスク保存・AppMemory 登録のいずれも行いません。
- **デバイス枠**：APP 1 台 + Web 3 台、合計 5 台。超過時は先にデスクトップ側で旧デバイスを取り消してください。
- **ルートの受け入れ判定**：プラグインが登録する HTTP ルートはパスごとに受け入れ段階をホストへ宣言する（DSH ≥ 0.2.3 の `webServer.register({ auth })`）——ペアリング入口 `/pair*` と PWA マニフェスト / アイコンのみ匿名で到達可、その他はすべて `required`。デバイストークンとローカル限定の細かい検証は引き続きゲートウェイとルーター側で行う。

## リスクと免責

- **ペアリング済みデバイスは owner と同等の権限**：公衆への露出 ≈ リモートシェル。自分のデバイスのみペアリングしてください。
- **防御機構**：デバイストークンゲート → バインドパスワード → IP 別レート制限・サーキットブレーカー → 必須承認（fail-closed）。これらの確認・遮断機構がすべてのリスクを消せる保証はありません。
- **高リスク操作は自動許可されない**：ロック解除 / シャットダウン / 工場出荷時リセット / データ消去 / 支払い / 削除 / 発信 / SMS は二層ブラックリストで自動許可を禁止——15 秒自動許可のスマホモードでも越えられず、フロー実行と学習にも入りません。
- **入口は自分で管理**：他人のドメインを既定入口にしない。平文 `http://` の公開アドレスを設定しない——デバイストークンが漏洩する恐れがあります。
- **使う前に備える**：重要なデータをバックアップし、不可逆なタスクを Agent に無人で任せない。本ソフトウェアは「現状有姿」で提供され、無保証と責任の制限は [LICENSE](./LICENSE) を参照。

## よくある質問

<details>
<summary><b>再起動後にスマホで Cloudflare のエラーが出る？</b></summary>
<br>

クイックトンネルのアドレスが変わっています——trycloudflare の一時アドレスは再起動のたびに再割り当てされます。固定入口が必要な場合は Cloudflare ネームトンネルまたは Tailscale に切り替えてください。

</details>

<details>
<summary><b>SakuraFrp で HTTP トンネルを作ると備案（ICP）を求められる？</b></summary>
<br>

TCP トンネル + 自動 HTTPS + 無料 <code>*.nyat.app</code> サブドメインを使ってください。備案不要です。上のバックアップ公開チャネルの手順を参照。

</details>

<details>
<summary><b>バックアップ公開が reachable=false？</b></summary>
<br>

frpc プロセスが生存していてログにトンネル起動成功が出ているか確認してください。公開ドメインへのアクセスは DSH ページか 401 を返すはずです。その上で <code>backupPublicBase</code> を再公開してください。

</details>

<details>
<summary><b>接続できない？</b></summary>
<br>

edge 8787 に到達できるか、チャネルアドレスが正しいか、バインド済みかを確認。スマホ側はユーザー補助サービスが有効か確認してください。それでも直らない場合は [scripts/repair-connection.ps1](./scripts/repair-connection.ps1) を実行してください（使い方は [docs/repair-connection.md](./docs/repair-connection.md)、完全な切り分けマトリクスは [docs/reconnect-test-matrix.md](./docs/reconnect-test-matrix.md) 参照）。

</details>

<details>
<summary><b>ファイアウォール / サードパーティ製セキュリティソフトにブロックされる？</b></summary>
<br>

一部のセキュリティソフトはサービスポートへの受信ブロックルールを密かに追加し、スマホが突然接続できなくなることがあります。設定ページの「受信ファイアウォール保護」でそのようなルールをワンクリックで検出・削除できます（上の「接続の信頼性」を参照）。該当ルールがなければ「接続できない？」の手順に進んでください。

</details>

<details>
<summary><b>APP のビルドに失敗する？</b></summary>
<br>

JDK 21 + Android SDK 35 と <code>ANDROID_HOME</code> を確認し、<code>cd android && ./gradlew assembleDebug</code> を実行してください。

</details>

<details>
<summary><b>視覚定位が「モデルは画像非対応」と報告する？</b></summary>
<br>

セッションで image 入力に対応したモデルへ切り替えてください。

</details>

<details>
<summary><b>あるアプリを教えられない？</b></summary>
<br>

機微ページ（決済 / パスワード / 連絡先など）は意図的に禁学区にしており、想定内の動作です。設定では回避できません。

</details>

<details>
<summary><b>デスクトップと APP のスマホモードスイッチが同期しない？</b></summary>
<br>

両端が同じ DSH インスタンスとセッションに接続しているか確認してください。状態は SSE で即時通知され、15 秒以内のポーリングでも揃います。

</details>

<details>
<summary><b>再起動後もスイッチは残る？</b></summary>
<br>

残ります。セッションスイッチはディスクに保存されます。別のセッションは独立したスイッチを持ち、相互に影響せず、サブエージェントは継承しません。

</details>

<details>
<summary><b>「アプリ自動学習」を押しても反応しない？</b></summary>
<br>

先にサイドバーで設定パネルを展開してください。狭い画面では設定入口がサイドバーに格納されています。

</details>

<details>
<summary><b>パーソナルエージェントで通知本文が届かない？</b></summary>
<br>

既定ではメタデータのみを報告します。ルールで本文が必要な場合は <code>DSH_PERSONAL_AGENT_CONTENT_PACKAGES</code> にパッケージを追加してください。決済・パスワード・連絡先などの機微ページは引き続きディスク保存もモデルコンテキストへの注入も行いません。

</details>

<details>
<summary><b>パーソナルエージェント管理台が開かない？</b></summary>
<br>

管理台は <code>127.0.0.1</code> のみをリッスンします。PC のブラウザで <code>http://127.0.0.1:&lt;DSH Web ポート&gt;/plugins/dsh-mobile-bridge/personal-agent/</code> を開いてください。スマホでは APP の「个人智能体」ネイティブ画面をご利用ください。

</details>

## ソースからビルド

開発者向けの最小ガイドは [DEVELOPMENT.md](./DEVELOPMENT.md)：環境と依存、プラグインの読み込みとデバッグ、テスト実行、ディレクトリ構成、コミット前チェック。

Android APP のビルドには JDK 21 と Android SDK 35 が必要です：

```sh
cd android && ./gradlew assembleDebug
```

## ディレクトリ

| パス | 内容 |
| --- | --- |
| `index.js` | プラグイン入口：エッジゲートウェイ、スマホモード、ツール登録と既定設定 |
| `lib/` | チャネルフェイルオーバー、承認ブリッジ、知覚（UI ツリー / OCR / Set-of-Marks）、AppMemory、Agent ルーティング表、パーソナルエージェント（ルール／スケジューラ／実行器／コネクタ）などの実装 |
| `android/` | Android APP（Kotlin）：ユーザー補助サービス、フォアグラウンド接続サービス、通知イベントサービス、パーソナルエージェントのネイティブ画面と永続 Outbox |
| `locale/` | スマホバインドページの文言 |
| `scripts/` | 依存インストール、接続修復などの補助スクリプト |
| `test/` | ユニット・統合テスト |
| `docs/` | 設計ドキュメント、パーソナルエージェント MVP と実装状況、リリース資料とスクリーンショット |

## コントリビュート

問題報告と改善提案は [Issues](https://github.com/msz-legend/dsh-mobile-agent/issues) へ。コードを変更する前に [DEVELOPMENT.md](./DEVELOPMENT.md) と [NOTICE](./NOTICE) をお読みください。

## ライセンス

本プロジェクトは **Apache License 2.0**（SPDX：`Apache-2.0`、詳細は [LICENSE](./LICENSE) と [NOTICE](./NOTICE)）の下で提供されます。商用を含む利用・変更・配布は自由です。配布時はライセンスと NOTICE を保持し、変更したファイルには変更を明記してください。

<br>

<p align="center">
  <b>AI にチャットだけでなく、スマホの操作を覚えさせよう。</b> ⭐ <a href="https://github.com/msz-legend/dsh-mobile-agent">Star をお願いします</a>
</p>

<p align="center">
  <sub>Issues / Discussions: <https://github.com/msz-legend/dsh-mobile-agent></sub>
</p>
