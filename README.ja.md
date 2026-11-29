# DSH Phone Mirror

<p align="center">
  <img src="icon.svg" width="72" alt="DSH Phone Mirror logo" />
</p>

<p align="center">
  <img alt="MIT License" src="https://img.shields.io/badge/license-MIT%20%2B%20attribution-green" />
  <img alt="Node >= 22" src="https://img.shields.io/badge/node-%E2%89%A522-blue" />
  <img alt="DSH >= 0.1.0" src="https://img.shields.io/badge/dsh-%E2%89%A50.1.0-blue" />
</p>

> スマートフォンからローカルの **DSH Desktop** に安全にアクセスします。デスクトップと同じ Web UI を再利用し、専用のモバイル UI は不要です。
> また Android シンクライアントも同梱しており、DSH の Agent が**手動承認**の下でスマートフォンを操作（タップ / 入力 / UI ツリー / スクリーンショット）できます。
>
> [English](./README.en.md) | [中文](./README.md) | 日本語

---

## 1. 概要

DSH Desktop の Web UI は `127.0.0.1` のみをリッスンするため、スマートフォンから直接アクセスできません。本プラグインは間に**エッジゲートウェイ**を置き、スマートフォンにはデスクトップと同じ Web UI を読み込みます（同一オリジンの WebSocket / RPC、ストリーミング出力はそのまま）。そのためモバイル版の機能欠落や second frontend の保守は不要です。加えて以下を提供します。

- **ブラウザ / PWA アクセス**：合言葉を入力してバインド、長期ログイン不要。ツール承認カードはスマートフォン側に表示（今回のみ / 常に許可 / 拒否）。
- **Android シンクライアント**（`android/`）：軽量 APK が WebSocket 経由で PC 側 DSH から端末操作命令を受け取り、アクセシビリティサービスで実行。すべての命令に手動承認が必要で、高リスク操作は二段のブラックリストで遮断されます。
- **AI スマホ操作モード**：設定の 📱 スイッチを ON にすると、Agent のプロンプトが「すべてのタスクはスマホ制御チャネル経由」に切り替わり、承認カウントダウンが 5 秒に短縮されます。
- **デモによる自動学習**：操作をRecording → レシピ生成 → VerifyLoop 検証 → 検証済みレシピへ昇格し、以降は再利用可能。視覚的位置特定は**現在のセッションで参照されているモデル**を使用し、外部の画像認識ゲートウェイに依存しません。
- **デュアル公衆チャネル**：Cloudflare 名前付きトンネルと Tailscale を同時設定でき、設定パネルで手動切替、障害時は自動フェイルオーバー。Wi-Fi ↔ モバイルデータの切替時は自動再接続します。

## 2. スクリーンショット

<p align="center">
  <img src="docs/screenshots/cover.png" width="600" alt="メインフロー：バインド・デスクトップ Web UI 再利用・ツール承認" />
</p>

<p align="center">
  <sub><b>スマートフォン</b></sub><br/>
  <img src="docs/screenshots/06-m-pairing.png" width="180" alt="合言葉" />
  <img src="docs/screenshots/07-m-streaming.png" width="180" alt="ストリーミング出力" />
  <img src="docs/screenshots/08-m-approval.png" width="180" alt="ツール承認カード" />
  <img src="docs/screenshots/mobile-new.png" width="180" alt="セッション画面" />
</p>

<p align="center">
  <sub><b>デスクトップ</b></sub><br/>
  <img src="docs/screenshots/09-desktop-bridge-settings.png" width="380" alt="Phone Mirror 設定" />
  <img src="docs/screenshots/10-desktop-device-management.png" width="380" alt="端末管理" />
</p>

## 3. インストール（すぐに使える）

### 3.1 必要なもの

| 項目 | 要件 | 用途 |
|---|---|---|
| Node.js | **>= 22** | プラグインの実行時 |
| DSH Desktop | **>= 0.1.0** | プラグインのホスト |
| npm / pnpm | いずれか | 依存関係のインストール（自動検出） |
| cloudflared（任意） | 最新 | 一時 / 名前付きトンネル |
| frpc（任意） | >= 0.51.0-sakura-14 | SakuraFrp 無料トンネル |
| Tailscale（任意） | 公式クライアント | プライベート / Funnel |
| JDK 21 + Android SDK 35（任意） | APK ビルド時のみ | `./gradlew assembleDebug` |

### 3.2 依存関係のインストール（フォールバックスクリプト）

実行時に必要な npm パッケージは `ws` と `qrcode` の 2 つだけです。**リポジトリのルートで**実行します。

```sh
node scripts/install-deps.mjs
# Windows: scripts\install-deps.bat
```

スクリプトは Node バージョンと `ws`/`qrcode` の有無を確認し、不足していれば検出したパッケージマネージャでインストールします。`--check-only` は確認のみでファイルを変更しません。cloudflared / frpc / Tailscale は通知のみで、自動インストールはしません。手動の場合は `npm install ws qrcode`。

### 3.3 プラグインのインストール

```
plugin_manager action=install_bundle target=<このディレクトリの絶対パス>
```

その後 Desktop を再起動します。エッジゲートウェイは自動起動し、`tunnelEnabled` は既定で `false` です（LAN / トンネルは次で設定）。

### 3.4 スマートフォンのバインド

1. デスクトップの **設定 → Phone Mirror** で合言葉を表示（コピー / 再生成 / カスタマイズ可）。合言葉はローカルの `binding.json`（0600）にのみ保存され、アップロードやコミットはされません。
2. スマートフォンでアクセス先を開き（デスクトップに住所のみの QR を表示）、合言葉を入力すればバインド完了。以降は再ログイン不要です。
3. Android APK：設定の「スキャンして接続」で `dshmobile://pair/` の QR をスキャン。初回は同意文の確認とアクセシビリティサービスの手動有効化が必要です（OS がプログラムによる有効化を禁止しています）。

## 4. 主な機能

- **セッションと承認**：セッション一覧、送信、ストリーミング、停止、モデル選択、ファイルプレビューはデスクトップを再利用。承認は今回のみ / 常に許可 / 拒否、タイムアウトとオフラインは fail-closed。
- **端末管理**：`kind` で app / web を区別。既定は APP 1 台 + Web 3 台（全体上限 5）。個別／全取消、履歴消去に対応。
- **複数アクセス経路**：SakuraFrp（中国国内向け推奨）、cloudflared 一時 / 名前付きトンネル、Tailscale（プライベート / Serve / Funnel、海外向け）、LAN 直接続。2 経路を同時設定し、手動切替と自動フェイルオーバーが可能。
- **モバイルデータ**：Wi-Fi ↔ 4G/5G の切替を `NetworkMonitor` が検知し WS + SSE を即時再接続。ハートビート 20 秒。HTTPS/WSS ならモバイルデータでも利用可。
- **外部プッシュ**：ntfy / Bark / 企業 WeChat / Feishu / DingTalk / Telegram / 汎用 Webhook、タスク終了通知も対応。
- **端末側ケーパビリティ**：原子 Capability + 端末プロファイル + PlanRouter。スクリーンショットは API>=30 でシステム API、API29 では MediaProjection 認証を使用。
- **視覚的位置特定**：`vision_locate` は**現在のセッションで参照中のモデル**（DSH `ctx.llm` / `ctx.attachments` 経由）を使用し、スクリーンショットは DSH 添付として保存。画像入力非対応モデルの場合は明確なエラーでモデル切替を促します。

## 5. 設定

```yaml
- id: dsh-mobile-bridge
  name: 'dsh-mobile-bridge'
  config:
    enabled: true
    edgeHost: '127.0.0.1'   # 'auto' で LAN + loopback
    edgePort: 8787
    publicBase: ''          # 公開アドレス。空なら自動検出
    tunnelEnabled: false
    tunnelMode: 'quick'     # quick | token | sakura
    enableLan: true
    maxDevices: 5
    maxAppDevices: 1
    maxWebDevices: 3
    approvalTimeoutMs: 60000
    approvalTimeoutRemoteMs: 30000
    approvalTimeoutAutoAllow: true  # スマホモード ON で 5 秒に短縮
    taskNotifyEnabled: true
    storeDir: ''            # 既定 ~/.dsh/dsh-mobile-bridge
```

## 6. セキュリティ

- バインド済み端末は **owner 権限**と同等。公開すればリモートシェルと同義のため、自分の端末のみバインドしてください。
- 多層防御：端末トークンゲート → 合言葉 → IP 単位のレート制限 / サーキットブレーカー → 強制承認（fail-closed）。
- 高リスク操作（画面ロック解除 / シャットダウン / 工場出荷時リセット / データ消去 / 支払い / 削除など）は二段の拒否リストで遮断し、自動許可しません。
- トークン、合言葉、トンネルトークンはローカルの 0600 ファイルにのみ保存され、git には入りません。SakuraFrp の平文 HTTP は中間者攻撃のリスクがあるため、機密性が必要な場合は HTTPS/WSS 経路を使用してください。

## 7. よくある質問

- **再起動後に Cloudflare エラー**：一時トンネルのアドレスが変わりました。固定入口（名前付きトンネル / Tailscale / SakuraFrp）を使用してください。
- **接続できない**：edge 8787 への到達性、チャネルアドレス、バインド状態、アクセシビリティサービスの有効化を確認してください。
- **APK ビルド失敗**：JDK 21 + SDK 35 と `ANDROID_HOME` を確認し、`cd android && ./gradlew assembleDebug` を実行してください。
- **「モデルが画像をサポートしていません」**：セッションで画像入力対応モデルに切り替えてください。

## 8. ディレクトリ構成

```
index.js / client.js        ホスト側 / ブラウザ側
lib/                        エッジ、制御面、承認、ペアリング、学習、視覚ブリッジ
locale/{en,zh}.json         UI テキスト
android/                    Android シンクライアント（Gradle wrapper + Kotlin）
scripts/install-deps.mjs    依存関係の確認 / インストール
test/                       Node 単体テスト
docs/screenshots/           README 用スクリーンショット
```

## 9. ライセンス

本プロジェクトは **MIT ライセンス**を採用しています（帰属条項の追加あり、[LICENSE](./LICENSE) を参照）。本プロジェクトのコードを引用する場合、引用先の README に本ライブラリのコードを引用した旨とプロジェクト URL を明記する必要があります。明記しない場合、プロジェクト作者はリポジトリの削除を要求できます。

---

Issues / Discussions: <https://github.com/msz-legend/dsh-mobile-bridge>
