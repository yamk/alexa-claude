# Alexa × Claude — Amazon Echo で Claude AI と会話する

Amazon Echo（Alexa デバイス）に話しかけると、Claude AI が回答するカスタムスキルです。

## こんなことができます

| ユーザーの発話 | Alexa の応答 |
| --- | --- |
| 「クロードを開いて」 | 「クロードに接続しました。何でも聞いてください。」 |
| 「富士山の高さを教えて」 | （Claude の回答、3文以内） |
| 「今日は何の日？」 | （現在日時を踏まえた Claude の回答） |
| 「トークン数を教えて」 | 「今回のセッションはここまで合計〇〇トークンです。」 |
| 「終わって」 | 「クロードを終了します。今回のセッションは合計〇〇トークンでした。」 |

---

## Amazon Echo から Claude AI への橋渡しで Cloudflare Workers を利用

Alexa デバイスは Claude AI と直接通信できません。そのため、両者の間を中継するサーバーが必要です。
このシステムでは Cloudflare Workers（無料枠）をその中継役として使用しています。

```plaintext
[Amazon Echo] → [Alexa Skills Kit] → [Cloudflare Workers] → [Anthropic API (Claude)]
 話しかける       音声→テキスト変換      中継・処理           AI が回答を生成
```

**主な機能:**

- 音声による Claude との自由会話
- セッション内の会話履歴保持（直近5往復）
- 現在日時の認識（「今日は何の日？」等に対応）
- トークン使用量の確認
- 6秒タイムアウト＋グレースフルなエラーメッセージ（Alexa の 8 秒制限に対応）
- アプリ ID ＋ タイムスタンプ検証による不正リクエストの排除

---

## セットアップの全体像

3つのシステムを経由するため、それぞれ設定・準備が必要です。
セットアップは大きく3つのフェーズに分かれます。

| フェーズ | 内容 |
| --- | --- |
| ① 準備 | アカウント作成・ツールのインストール |
| ② Alexa スキル作成 | スキル登録・インタラクションモデルの設定 |
| ③ Worker のデプロイと接続 | コードのデプロイ・Alexa との接続 |

目安として、初回は1〜2時間程度かかります。

---

## ① 準備

### 必要なアカウント

3つのサービスのアカウントが必要です。

| サービス | 費用 | 登録先 |
| --- | --- | --- |
| Amazon Developer | 無料 | [アカウント作成](https://developer.amazon.com/en-US/alexa/alexa-skills-kit) — 既存の Amazon アカウントで登録可能 |
| Cloudflare | 無料枠で OK | [アカウント作成](https://dash.cloudflare.com/sign-up) — 1日10万リクエスト、自動 HTTPS |
| Anthropic API | 従量課金（初回最低 $5） | [アカウント作成](https://platform.claude.com) — アカウント作成後、クレジットを購入して利用開始 |

> **Anthropic API の費用について:**
> このシステムは Claude Haiku（Claude ファミリーの中で最も低コストなモデル）を使用し、回答も最大300トークン（短め）に制限しています。
> 会話内容によりますが、初回の $5 で概ね数百回〜数千回程度のやりとりは可能かと思われます。
> 実際の使用量は [platform.claude.com](https://platform.claude.com) のダッシュボードでリアルタイムに確認できます。
>
> **Anthropic API と Claude Pro の違い:** claude.ai の有料プラン（Claude Pro 等）に API 利用権は含まれません。このシステムは API を直接呼び出すため、別途 Anthropic API のアカウントとクレジットが必要です。

### 必要なツール

ターミナル（コマンドプロンプト等）で以下の2つが使えることを確認してください。

| ツール | インストール先 | 確認コマンド |
| --- | --- | --- |
| [Node.js](https://nodejs.org/en/download) LTS | nodejs.org からインストーラーをダウンロード | `node -v` |
| [Git](https://git-scm.com/downloads) | git-scm.com からインストーラーをダウンロード（Windows は [GitHub Desktop](https://desktop.github.com/) でも可） | `git --version` |

> それぞれのコマンドを実行してバージョン番号が表示されればインストール完了です。npm は Node.js に同梱されているため、別途インストールは不要です。

---

## ② Alexa スキルの作成

Alexa Developer Console でスキルを作成します。ここでは「どんな名前で呼び出すか」と「どう発話を解釈するか」を設定します。

### スキルを登録する

1. [Alexa Developer Console](https://developer.amazon.com/alexa/console/ask) を開く
2. **スキルの作成** をクリック
3. モデル：**カスタム** → ホスティング方法：**独自のプロビジョニング**（「Alexa ホスト型」は選ばない）
4. **スキルの呼び出し名** を設定する（例：`クロード` → 「クロードを開いて」と話しかけると起動する）
5. スキル作成後、**スキル ID** を控えておく（スキル名の下に表示。形式：`amzn1.ask.skill.xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`）

### インタラクションモデルを設定する

Alexa がユーザーの発話をどう解釈するかを定義します。Alexa Developer Console の **インタラクションモデル** から設定します。

**手順 a — カスタムスロットタイプ `FREE_TEXT` を作成する**

スロットタイプとは、発話の「中身」の種類を定義するものです。自由なテキストを受け取るため `FREE_TEXT` という名前で作成します。

1. 左メニュー: **Slot Types > [Add Slot Type]**
2. 名前に `FREE_TEXT` と入力 → **[Create custom slot type]**
3. **Slot Values** に以下の20件を1行ずつ登録する（NLU の学習用サンプルです。ユーザーはこれ以外の発話も自由に行えます）:

```text
東京オリンピックはいつでしたか
睡眠は何時間とればいいですか
人工知能とは何ですか
日本で一番長い川はどこですか
ビタミンCが多い食べ物は何ですか
おすすめの映画を教えて
節分はいつですか
寿司の歴史を教えて
なぜ空は青いのですか
地球の年齢はどのくらいですか
インフレとはどういう意味ですか
猫と犬どちらが賢いですか
パスタの作り方を教えて
日本の総理大臣は誰ですか
東京から大阪の距離は
富士山の高さはどのくらいですか
夏目漱石について教えて
明日の天気を教えて
桜の見頃はいつですか
今日は何の日ですか
```

**手順 b — インテント `AskClaudeIntent` を作成する**

インテントとは、ユーザーの「意図」を表す単位です。Claude への質問を受け取るインテントを作成します。

1. 左メニュー: **Intents > [Add Intent]** → 名前 `AskClaudeIntent` → **[Create custom intent]**
2. **Intent Slots** の NAME 欄に `query` と入力 → SLOT TYPE のプルダウンで `FREE_TEXT` を選択
3. **Sample Utterances** に `{query}` の **1行だけ** 登録する

組み込みインテントも追加する：`AMAZON.StopIntent`、`AMAZON.CancelIntent`、`AMAZON.HelpIntent`

**モデルを保存** → **モデルをビルド** をクリックし、ビルド完了を待つ。

---

## ③ Worker のデプロイと Alexa との接続

### リポジトリをクローンして依存パッケージをインストールする

```bash
git clone https://github.com/YOUR_USERNAME/alexa-claude.git
cd alexa-claude/worker/alexa-claude-worker
npm install
```

> `npm install` で Wrangler CLI（Cloudflare Workers のデプロイツール）等がインストールされます。

### Cloudflare にログインする

```bash
npx wrangler login
```

> ブラウザが自動で開き、OAuth 認証画面が表示されます。承認後、ターミナルに戻ってください。

### スキル ID を設定する

`worker/alexa-claude-worker/wrangler.jsonc` を編集し、② で控えたスキル ID を設定します：

```jsonc
"vars": { "ALEXA_APP_ID": "amzn1.ask.skill.YOUR_SKILL_ID_HERE" }
```

### Anthropic API キーを登録する

[platform.claude.com](https://platform.claude.com) の **API Keys** ページで API キーを取得し、以下を実行します：

```bash
npx wrangler secret put ANTHROPIC_API_KEY
```

> プロンプトに従って API キーを貼り付けます。キーは暗号化されて Cloudflare に保存され、コードやログには一切表示されません。

### デプロイする

```bash
npx wrangler deploy
```

成功すると Worker の URL が表示されます。次の手順で使用するのでコピーしておいてください：

```plaintext
https://alexa-claude-worker.YOUR_SUBDOMAIN.workers.dev
```

### Alexa にエンドポイントを設定する

Alexa Developer Console でスキルと Worker を接続します。

1. **ビルド → エンドポイント** を開く
2. **HTTPS** を選択
3. **デフォルトの地域** にデプロイで表示された Worker の URL を貼り付ける
4. 証明書の種類：**開発用エンドポイントは、認証機関からのワイルドカード証明書を持つドメインのサブドメインです** を選択
5. **エンドポイントを保存** → **インタラクションモデル** に戻って **モデルをビルド** を再度クリックする

---

## 動作確認

### Alexa シミュレーターで試す

デプロイ後、実機がなくてもブラウザ上でテストできます。

1. Alexa Developer Console の **テスト** タブを開く
2. ドロップダウンを **開発中** に設定する
3. 呼び出しフレーズ（例：`クロードを開いて`）を入力して Enter
4. 質問を入力または発話する

### ログをリアルタイムで確認する

デプロイ中の Worker のログをターミナルで確認できます：

```bash
npx wrangler tail
```

ログマーカー：`[REQUEST]`、`[CLAUDE OK]`、`[CLAUDE TIMEOUT]`、`[CLAUDE ERROR]`、`[STOP]`

### ローカルで開発・テストする

実際にデプロイせずにローカルで動作確認する場合は、まず `worker/alexa-claude-worker/.dev.vars` を作成します（このファイルは `.gitignore` で除外済みです）：

```ini
ANTHROPIC_API_KEY=sk-ant-...
```

その後、ローカルサーバーを起動します：

```bash
npx wrangler dev
```

`http://localhost:8787` で動作します。Alexa 形式の JSON を POST してテストできます。

---

## カスタマイズ

### 設定値の変更

`src/index.ts` 冒頭の定数を変更することで動作を調整できます。変更後は `npx wrangler deploy` で再デプロイしてください。

| 定数 | 場所 | デフォルト | 説明 |
| --- | --- | --- | --- |
| `CLAUDE_MODEL` | `src/index.ts` 10行目 | `claude-haiku-4-5-20251001` | 使用する Claude モデル |
| `MAX_HISTORY_MESSAGES` | `src/index.ts` 14行目 | `10`（5往復） | 会話履歴の保持件数 |
| `max_tokens` | `src/index.ts` 187行目 | `300` | 回答の最大トークン数（音声向けに短めに制限） |

最新のモデル ID は [Anthropic モデル一覧](https://docs.anthropic.com/en/docs/about-claude/models) で確認してください。

### エディターで編集する場合

VSCode 等の TypeScript Language Server を使用するエディターで構文チェックを行っている場合、以下を実行すると警告が解消されます（デプロイのみ行う場合は不要です）：

```bash
npx wrangler types
```

> `worker-configuration.d.ts` が生成され、Cloudflare Workers のグローバル型（`Request`、`Response` 等）がエディターに認識されます。

---

## 参考資料

### Alexa Skills Kit

- [カスタムスキルの概要](https://developer.amazon.com/ja/docs/alexa/custom-skills/understanding-custom-skills.html)
- [リクエスト・レスポンス JSON リファレンス](https://developer.amazon.com/ja/docs/alexa/custom-skills/request-and-response-json-reference.html)
- [カスタムスロットタイプ](https://developer.amazon.com/ja/docs/alexa/custom-skills/create-and-edit-custom-slot-types.html)
- [セキュリティ — タイムスタンプ・アプリ ID 検証](https://developer.amazon.com/ja/docs/alexa/custom-skills/handle-requests-sent-by-alexa.html)

### Cloudflare Workers

- [Workers ドキュメント](https://developers.cloudflare.com/workers/)
- [Wrangler CLI リファレンス](https://developers.cloudflare.com/workers/wrangler/)
- [Workers 無料枠の制限](https://developers.cloudflare.com/workers/platform/limits/)
- [環境変数とシークレット](https://developers.cloudflare.com/workers/configuration/secrets/)

### Anthropic API

- [Messages API リファレンス](https://docs.anthropic.com/en/api/messages)
- [Claude モデル一覧](https://docs.anthropic.com/ja/docs/about-claude/models)
- [はじめに — API キーの取得](https://docs.anthropic.com/ja/docs/initial-setup)

---

## ライセンス

MIT
