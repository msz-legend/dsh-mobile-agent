<div align="center">

<img src="logo.png" width="88" alt="DSH Mobile Agent logo" />

# DSH Mobile Agent

**AI Agent にあなたの Android スマホを操作させよう — 一度教えれば、あとは自分で。**

<img alt="Apache License 2.0" src="https://img.shields.io/badge/license-Apache%202.0-blue" />
<img alt="Node 22+" src="https://img.shields.io/badge/node-v22-blue" />
<img alt="DSH 0.1.0+" src="https://img.shields.io/badge/dsh-v0.1.0-blue" />
<img alt="Android" src="https://img.shields.io/badge/Android-10-blue" />

[中文](./README.md) · [English](./README.en.md) · 日本語

</div>

---

## 📥 Android APP をダウンロード（v0.8.4 正式署名版）

**[⬇️ APK をダウンロード](https://github.com/msz-legend/dsh-mobile-agent/releases/download/v0.8.4/dsh-mobile-agent-v0.8.4.apk)**（Android 10+ 対応、14 MB）

インストール手順：
1. APK をスマホにダウンロードしてタップしてインストールします。「提供元不明」の警告が出たら**許可**を選択してください（初回は設定で「不明なアプリのインストール」を有効にする必要があります）。
2. APP を開き、注意事項に同意し、**ユーザー補助サービスを手動で有効に**します（システム上、アプリから自動で有効化できません）。
3. PC の DSH → 設定 → DSH Mobile Agent でペアリング用パスワードを取得するか QR をスキャンして接続完了です。

> 過去バージョンとチェックサムは [Releases](https://github.com/msz-legend/dsh-mobile-agent/releases) にあります。APK は本プロジェクト独自の鍵で署名されており、Google Play 掲載版ではありません。

---

> 🤖 **Agent がスマホを操作**：16 の原子ケーパビリティ + 計画実行 + 必須の承認ゲートで、DSH の AI が安全にスマホを操作します。
> 🧠 **一度教えれば永続利用**：デモを記録 → 検証 → 学習したアプリのレシピを再利用。
> 🔐 **安全可控**：すべての操作に承認が必要で、高リスク操作は自動放行されません。
> 🆕 **v0.8.4**：設定可能な Agent ルーティング表と `agent_route` ツール、ローディングロゴの専用 drawable 化。**v0.8.3**：ネットワーク切替時の秒級再接続（実機で 0.7 秒 LAN 復帰を確認）、cloudflared の QUIC 側卒時は http2 へ自動降格、PC 側から `channels_changed` を能動通知、承認/タスク通知は APP のシステム通知へ直送（外部プッシュ通道は削除）、待機 UI を刷新（呼吸ロゴ + プログレスバー + セッションカードのフォールバック画面）。

このプロジェクトが役に立ったら、⭐ [Star](https://github.com/msz-legend/dsh-mobile-agent) をお願いします — 継続メンテナの原動力です。

---


## ✨ DSH Mobile Agent が選ばれる理由

DSH Desktop の Web UI は `127.0.0.1` のみをリッスンします。本プラグインは間に**エッジゲートウェイ**を置き、スマホにはデスクトップとまったく同じ Web UI を読み込みます（同一オリジンの WebSocket / RPC、ストリーミングもそのまま再利用）——**機能の欠落ゼロ、第二のフロントエンド不要**。その上で DSH の Agent を「文章を書くだけ」から「スマホを操作できる」へ格上げします：

### 🤖 Agent がスマホを操作
- **16 の原子ケーパビリティ + 計画実行**：タップ / 入力 / スワイプ / アプリ起動 / 戻る / ホーム / 最近のタスク / UI 待機 / UI ツリー読み取り / スクリーンショット / デバイス状態 / 明るさ / 音量 / 発信 / SMS / システム通知……をアクセシビリティサービスで実行。複雑なタスクは `run_plan` が複数ステップを編成します。
- **6 つの Agent ツール**：`phone_profile`（能力プロファイル）/ `phone_control`（原子操作 + 計画）/ `run_plan` / `app_memory`（レシピ保管）/ `phone_learn`（記録と検証）/ `vision_locate`（視覚定位）。すべて MCP ツールとして DSH Agent に登録されます。
- **必須の承認ゲート**：各操作はまず PC に承認カードを表示（用途 / リスク / 選択肢をひと目で）し、「今回のみ / 常に許可 / 拒否」を選択。タイムアウトとオフラインは fail-closed。
- **AI スマホ操作モード（セッション単位）**：コンポーザーの横にあるスイッチ一つで、**そのセッションだけ** Agent のプロンプトを「すべてのタスクはスマホ制御チャネルへ」に切り替え、承認カウントダウンを 5 秒に短縮。セッションごとに独立し、サブエージェント/fork は継承しません。
- **永続化と双方向同期**：スイッチは `~/.dsh/dsh-mobile-bridge/phone-mode.json` に保存され、再起動後も維持。デスクトップと APP は `/events` の `phone-mode` SSE イベントでリアルタイム同期し、15 秒ごとのポーリングで補います。
- **セッション ID はホスト由来**：スイッチも承認もホストの `agent.id` をセッション ID とし、モデルが入力した `sessionId` は受け付けません（セッション間越権を防止）。

### 🧠 アプリ自律学習（AppMemory）
- **デモ記録**：あなたが一度操作すると、Agent が各ステップ（対象ウィジェット / アクション / ページ指紋）を記録。
- **VerifyLoop 検証**：ホスト側の証拠（UI ツリー、システム状態、スクリーンショット）で操作が本当に効いたか検証し、「モデルが成功だと思った」を排除。
- **レシピの蓄積と再利用**：検証済みなら「検証済みレシピ」へ昇格。次回同じアプリ・同じページなら直接再利用——**一度教えれば、ずっと覚えている**。
- **ビジョン補完**：意味のない自描画ビュー / ゲーム / WebView は正規化座標の視覚定位で補完。認識は**現在のセッションが参照する視覚モデル**経由で、外部 OCR ゲートウェイに依存しません。

> この「ホスト証拠 ＋ ハイブリッド知覚 ＋ レシピメモリ」の設計は 2026 年の Coati 論文と同型です（AndroidWorld 116 タスクで 86.5%）。

### 📱 Android APP トップバー
- **2 次元ステータスランプ**：左のドットと文言が「接続状態 × 操作可否」を同時に表現（例：「接続済み · スマホ操作可」/「接続済み · アクセシビリティ未看下」/「再接続中…」）。
- **⋮ オーバーフローメニュー**：右上に「デバイスプロファイル / アプリ自動学習 / issue を送る」を集約。アクセシビリティ未 ON 時は黄色バナーから「ここで有効化」へ直行できます。

### 💬 Star とフィードバック導線
- **ウェルカムカードの間隔**：初回インストール時に 1 回表示。Star を押していなければ 3 日後に一度だけ再表示し、以降は表示しません。Star または「通知しない」で即停止。
- **設定ページの常設導線**：Mobile Agent 設定ページの先頭に「★ Star する」「issue を送る」を常設（DmbNative / システムブラウザ経由、失敗時は可視フィードバック）。折りたたんで非表示にできます。

### 🌐 どこからでもアクセス
- **デュアル公衆チャネル**：Cloudflare ネームトンネル + Tailscale を同時設定、設定画面で手動切替、障害時自動フェイルオーバー。
- **モバイルネットワーク**：Wi-Fi ↔ 4G/5G 切替を `NetworkMonitor` が検知し WS + SSE を即再接続。ハートビート 20 秒、モバイルデータのみでも利用可。
- **マルチクライアント**：スマホブラウザ / PWA はバインドパスワードで即利用、Android APP は QR ペアリング。APP 1 台 + Web 3 台の枠。
- **承認プッシュ**：ntfy / Bark / 企業 WeChat 自作アプリ / 企業 WeChat メッセージプッシュ / Feishu ボット / DingTalk ボット / 汎用 Webhook — 承認カードとタスク終了通知がロック画面に表示。

---

## 🚀 クイックスタート（すぐ使える）

### 1. 動作要件

| 項目 | 要件 | 用途 |
|---|---|---|
| Node.js | **≥ 22** | プラグインのホストランタイム |
| DSH Desktop | **≥ 0.1.0** | プラグインのホスト |
| npm / pnpm | いずれか | 依存関係のインストール（自動検出） |
| cloudflared / frpc / Tailscale | 任意 | 公衆トンネル（必要時） |
| JDK 21 + Android SDK 35 | 任意 | Android APP のビルド時のみ |

### 2. 依存関係のインストール（スクリプトが不足を補完）

必要な npm パッケージは `ws` と `qrcode` の 2 つだけ。リポジトリのルートで：

```sh
node scripts/install-deps.mjs        # Windows は scripts\install-deps.bat をダブルクリック可
node scripts/install-deps.mjs --check-only   # チェックのみ、変更なし
```

スクリプトは Node バージョンと依存関係をチェックし、不足していれば検出したパッケージマネージャでインストール。cloudflared / frpc / Tailscale は通知のみで強制インストールしません。手動の場合：`npm install ws qrcode`。

### 3. プラグインのインストール

```
plugin_manager action=install_bundle target=<このディレクトリの絶対パス>
```

Desktop を再起動するとエッジゲートウェイが自動起動します（既定 `tunnelEnabled: false`、まずは LAN）。

### 4. スマホをペアリング

1. デスクトップの **設定 → DSH Mobile Agent** でバインドパスワードを表示（コピー / 再生成可）。
2. スマホブラウザでアクセス URL を開き、パスワードを入力してペアリング完了、長期ログイン不要。
3. Android APP：設定の「スキャンして接続」から PC が生成した `dshmobile://pair/` QR をスキャン。初回は同意チェックとアクセシビリティサービスの手動有効化が必要（OS がプログラムからの有効化を禁止）。

---

## ⚙️ 設定

```yaml
- id: dsh-mobile-bridge
  name: 'dsh-mobile-bridge'
  config:
    enabled: true
    edgeHost: '127.0.0.1'        # 'auto' で LAN + loopback を自動選択
    edgePort: 8787
    publicBase: ''               # 公開 URL。空なら自動検出
    tunnelEnabled: false
    tunnelMode: 'quick'          # quick | token | sakura
    enableLan: true
    maxDevices: 5
    maxAppDevices: 1
    maxWebDevices: 3
    approvalTimeoutMs: 60000
    approvalTimeoutRemoteMs: 30000
    approvalTimeoutAutoAllow: true   # スマホモードのセッションでは 5s に短縮
    # セッション単位スイッチは <storeDir>/phone-mode.json、Star 間隔は <storeDir>/onboarding.json に保存
    taskNotifyEnabled: true
    storeDir: ''                 # 既定 ~/.dsh/dsh-mobile-bridge
```

### `publicBase` の決め方

`publicBase` は**自分のコンピューター**への入口であり、共有リレーではありません。用途に合わせて選んでください。下のドメインは書式の例示のみなので、必ず自分のアドレスに置き換えてください。

| 用途 | `tunnelMode` | `publicBase` の例 | 説明 |
| --- | --- | --- | --- |
| 同一 Wi-Fi / ローカル | `quick`（トンネル任意） | `''` | 空なら LAN/loopback を自動検出 |
| 一時的な公開 | `quick` | `''` | 起動後にデスクトップの「設定 → DSH Mobile Agent」でランダムな `*.trycloudflare.com` URL を確認 |
| 固定ドメイン | `token` | `https://dsh.example.com` | 自分の Cloudflare ネームトンネル Public Hostname。`tunnelToken` はローカルのみ |
| Tailscale 私設ネットワーク | — | `https://<machine>.<tailnet>.ts.net` | 自分の tailnet の固定アドレス |
| SakuraFrp | `sakura` | `''` または自分のドメイン | 空ならノードアドレスを自動検出 |

- 他人的ドメインを既定値やサンプルにしないでください。他人のインスタンスを指すと、バインドパスワードがなくペアリングできないか、共有された場合は相手のマシンの owner 権限を握ることになります（自分の利用者にとっても同じです）。
- 実際のアドレスはデスクトップの **設定 → DSH Mobile Agent** に表示されるもの。`dsh.example.com` はプレースホルダーで、実在のサービスではありません。
- `tunnelToken`、バインドパスワード、デバイストークンはローカルの `0600` ファイルだけに保存し、リポジトリへコミットしないでください。

### 承認通知チャンネルの選び方

デスクトップの **設定 → DSH Mobile Agent → 外部プッシュチャンネル** で設定します。各チャンネルを展開すると公式管理画面での入力手順が表示されます。

- 第一候補：ntfy（ランダムなトピック名を使用；公共サーバーはプライバシー保証なし）、Bark（iOS のみ）、企業 WeChat 自作アプリ（WeChat サービス通知、信頼済み IP と可視範囲が必要）。
- グループbot：Feishu / DingTalk / 企業 WeChat メッセージプッシュ（旧グループロボットの新名称）。署名検証またはキーワードを有効にした場合、secret / キーワードを対応フィールドへ入力してください。プラグインが公式どおりに HMAC 署名を生成し、キーワードを各メッセージ先頭に付与します。
- 上級者向け：汎用 Webhook。HTTPS 受信エンドポイントと Bearer 認証は自分で用意する、すぐ使えるサービスではありません。
- 削除済み：Telegram（中国大陸では Bot API が到達不能、コミュニティではプロキシ/VPS 回避策が一般的）と企業 WeChat スマートボット長接続（BotID/Secret + chatid の取得 + 常駐 WebSocket 状態で設定・運用コストが高い）。

---

## 🔐 セキュリティ

- ペアリング済みデバイスは **owner と同等の権限**。公開暴露はリモートシェルと同義——自分のデバイスのみペアリングしてください。
- 4 層の防御：デバイストークン ゲート → バインドパスワード → IP 別レート制限 → 必須承認（fail-closed）。
- **高リスク操作**（ロック解除 / シャットダウン / 工場出荷リセット / データ消去 / 支払い / 削除 等）は 2 層のブラックリストで自動承認を禁止——5 秒自動許可のスマホモードでも例外はありません。
- トークン、パスワード、トンネル token はローカルの `0600` ファイルにのみ保存され、リポジトリには入りません。
- ビジョン用スクリーンショットは DSH アタッチメントとしてディスクに保存され、stdio 経由でプロンプト本文に連結されることはありません。

---

## ❓ FAQ

- **再起動後に Cloudflare エラー**：クイックトンネルのアドレスが変わったため、固定入口（ネームトンネル / Tailscale）を使用してください。
- **接続できない**：edge 8787 に到達できるか、チャネルアドレスが正しいか、ペアリング済みかを確認。スマホ側はアクセシビリティサービスを確認。
- **APP ビルド失敗**：JDK 21 + SDK 35 と `ANDROID_HOME` を確認し、`cd android && ./gradlew assembleDebug`。
- **ビジョンが「モデルは画像非対応」と報告**：セッションで画像入力対応モデルに切り替えてください。
- **あるアプリを教えられない**：機微ページ（決済 / パスワード / 連絡先など）は学習対象から意図的に除外されています。
- **デスクトップと APP のスイッチが同期しない**：両方が同じ DSH インスタンス・同じセッションに接続しているか確認してください。SSE で即時反映され、15 秒ごとのポーリングでも揃います。
- **再起動後もスイッチは残る？**：はい。セッションごとに保存され、別セッションは独立しています。
- 「アプリ自動学習」を押しても何も起きない」：先にサイドバーを開いてください。狭い画面では設定項目がサイドバー内に折りたたまれています。

---

## 📂 ディレクトリ構成

```
index.js / client.js        ホスト側エントリ / ブラウザ側ハーフ
lib/                        エッジゲートウェイ、制御面、承認、セッション単位スイッチ(phone-mode-store)、Star 間隔(star-cadence)、学習、ビジョンブリッジなど
locale/{en,zh}.json         多言語文字列
android/                    Android シンクライアント（Gradle wrapper + Kotlin）
scripts/install-deps.mjs    依存関係インストール / チェックスクリプト
test/                       Node 単体テスト
```

---

## 📄 ライセンス

本プロジェクトは **Apache License 2.0**（SPDX: `Apache-2.0`）の下でライセンスされています（[LICENSE](./LICENSE) と [NOTICE](./NOTICE) を参照）。商用を含む使用・変更・再配布が可能です。再配布時はライセンスと NOTICE を保持し、変更したファイルには変更通知を付けてください。特許権の付与や商標制限は LICENSE 本文に従います。

---

<div align="center">

**AI にチャットだけでなく、スマホの操作を覚えさせよう。** ⭐ [Star](https://github.com/msz-legend/dsh-mobile-agent)

Issues / Discussions: <https://github.com/msz-legend/dsh-mobile-agent>

</div>
