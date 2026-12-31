# TAKT アーキテクチャ知識

## セキュリティ上の前提

TAKT は AI エージェントに、利用者の権限でリポジトリ、PR、issue などの内容を読ませ、provider の設定で許可したツールを使わせる。利用者は実行するコマンドと対象の条件（PR 番号や絞り込み条件など）を指定する。`takt --pr`、caccia、review 系 workflow はこの前提で動いている。provider の設定によるツールの制限は、OS レベルの隔離ではない。

TAKT は、PR やリポジトリなどの内容を作成した人が埋め込んだ指示に、AI エージェントが従うこと（プロンプトインジェクション）をコードで防ぐ対象にはしていない。この前提に含まれない経路は防御の対象である。たとえば、Git の設定・属性によって AI エージェントを介さずに外部コマンドが実行される経路、利用者の操作なしに第三者の内容で起動する経路、credential を内容の作成者へ渡す経路がある。

## 作業ツリーへのプロジェクト設定の同期

TAKT は一部の作業ツリー作成経路と、条件を満たす既存作業ツリーの再利用時に、プロジェクトローカルの `.takt/` から設定と実行資産を同期する。同期対象は `config.yaml`、`workflows`、`facets`、`steps`、`quality-gates`、`checks` で、生成された `quality-gates/logs` は除く。同期内容がチェックアウトしたブランチの内容と異なる場合、タスク内の編集前から作業ツリーの差分として現れる。

## コア構造

WorkflowEngine は状態機械。step 間の遷移を EventEmitter ベースで管理する。

```
CLI → WorkflowEngine → Runner（4種） → RuleEvaluator → 次の step
```

| Runner | 用途 | 使い分け |
|--------|------|---------|
| StepExecutor | 通常の3フェーズ実行 | デフォルト |
| ParallelRunner | 並列サブステップ | parallel ブロック |
| ArpeggioRunner | データ駆動バッチ処理 | arpeggio ブロック |
| TeamLeaderRunner | タスク分解 → サブエージェント並列 | team_leader ブロック |

各 Runner は排他。1つの step に複数の Runner タイプを指定しない。

### 3フェーズ実行モデル

通常 step は最大3フェーズで実行される。セッションはフェーズ間で維持される。

| フェーズ | 目的 | ツール | 条件 |
|---------|------|--------|------|
| Phase 1 | メイン作業 | step の allowed_tools | 常に |
| Phase 2 | レポート出力 | 読み取り専用のツール | output_contracts 定義時 |
| Phase 3 | ステータス判定 | なし（判定のみ） | タグベースルール時 |

`run_at: before_report` の legacy command gate と外部定義 `machine_checks` は Phase 1 完了後、Phase 2/3 の前に実行される。required machine check の FAIL は binding ごとの `max_attempts` まで同じ step を再実行する。既定の `on_exhausted: abort` は試行上限に達した時点で、required の ERROR はその時点で、AI 判定を挟まず ABORT する。`on_exhausted: continue` では試行上限に達した後も未解消の FAIL が証跡に残る。advisory は再試行せず、全 status を区別した証跡を渡して継続する。

Phase 2 と reviewer のプロンプトでは、`current_results` が現在の step 入場の全試行を保持する。directive が参照する check ごとに、`upstream_results` は同じ run 内で参照できる最新の先行入場の全試行を保持する。`previous_results` には、対象 check の残りの先行試行が直近20件まで入る。試行成果物と全試行の summary は `.takt/runs/<run>/machine-checks/` に保存する。reviewer に結果がない場合は `NOT_RUN` とする。

## ルール評価

RuleEvaluator は YAML 記述順にすべての rule を評価し、最初に成立した rule を採用する。意味ラベルは Phase 3 で一度だけ選択し、`when(...)` と aggregate 条件は同じ順序ループで決定的に評価する。どの rule も成立しなければ workflow は `rule_no_match` で ABORT する。

| 優先度 | 方法 | 対象 |
|--------|------|------|
| YAML 順 | condition | 最初に true となる rule |

### Condition の記法

| 記法 | パース | 正規表現 |
|------|--------|---------|
| `when(...)` | workflow state の決定的 predicate | `isWhenConditionExpression` |
| `all("...")` / `any("...")` | 集約条件 | `AGGREGATE_CONDITION_REGEX` |
| 裸の意味ラベル | Phase 3 の単一選択値との一致 | — |

意味・aggregate 条件は `&& when(...)` と組み合わせられる。特殊構文を追加する場合は condition parser と RuleEvaluator を同時に更新する。

## プロバイダー統合

Provider インターフェースで抽象化。具体的な SDK の差異は各プロバイダー内に閉じ込める。

```
Provider.setup(AgentSetup) → ProviderAgent
ProviderAgent.call(prompt, options) → AgentResponse
```


### モデル解決

provider は以下の優先順位で決定します。model はその順序で最初に model が指定された候補だけを評価します。同じ候補に provider も指定されている場合は、その provider 名が選択された provider と文字列として一致するときだけ model を使用します。一致しなければ model は未指定とし、選択された provider の既定 model を使います。優先順位が低い候補の model は調べません。provider を伴わない model はそのまま渡します。provider 名を文字列として比較するため、`claude` と `claude-sdk` は別の値として扱います。model の互換性検査は行いません。

1. CLI / 環境変数の明示オーバーライド
2. 現在の実行にマッチした promotion（通常の agent step のみ。parallel sub-step では指定自体がスキーマで拒否される）
3. step / parallel sub-step の直接 provider / model
4. workflow_call のオーバーライド
5. provider_routing（steps → tags → personas の順）
6. persona_providers（非推奨）
7. auto routing
8. workflow → プロジェクト config.yaml → グローバル config.yaml → プロバイダーデフォルト

## 補助入口の契約

TAKT では workflow 実行経路だけでなく、preview、doctor、workflow summary、validation、report も利用者に見える契約入口である。設定値、provider、model、tool、権限、出力契約を表示・検証する補助入口は、runtime と同じ正規化済み入力、resolver、override 順を使う。


## 実行資産の消費境界

TAKT の実行資産は、配置場所や名前だけではなく、それを消費する入口で意味が決まる。同じ文字列でも、資産参照、セッション識別子、表示名、直接渡される本文は別契約として扱う。


### 参照名と識別名

`persona`、`session_key`、`name` のような文字列は、参照名か識別名かで意味が異なる。参照名なら対応する resolver が資産を読み込む。識別名ならセッション、ログ、状態、表示のキーであり、同名ファイルの存在だけでは内容は使われない。新しい資産を追加した場合は、その資産を読む loader と呼び出し元まで追う。

## ファセット組み立て

faceted-prompting モジュールは TAKT 本体に依存しない独立モジュール。

```
compose(facets, options) → ComposedPrompt { systemPrompt, userMessage }
```


### ファセット解決の3層優先順位

プロジェクト `.takt/` → ユーザー `~/.takt/` → ビルトイン `builtins/{lang}/`

同名ファセットは上位が優先。ビルトインのカスタマイズは上位層でオーバーライドする。

## テストレイヤーと実行ゲート

TAKT は、テスト名や所要時間ではなく実際にまたぐ境界で unit、light IT（`npm run test:it` で回るテスト）、heavy IT（`npm run test:it:heavy` で回るテスト）、E2E を分類する。実子プロセスを起動しても、利用者の入口ではなく内部 client からローカルの偽 CLI を呼ぶ検証なら E2E ではなく heavy IT である。

| レイヤー | 境界 | 標準ゲート |
|---------|------|-----------|
| unit | 個別関数・クラス。直接依存を test double に置き換え、実 process・Git・filesystem・workflow engine を使わない | `npm test` |
| light IT | 実 filesystem・bounded storage、または複数の本番コンポーネントを結合するが、高負荷な process / engine 実行を伴わない | `npm run test:it` |
| heavy IT | 実 child process・Git・完全な WorkflowEngine / TeamLeader、または計測上 serial 実行が必要な高負荷ケース | `npm run test:it:heavy` |
| E2E | 利用者が使う CLI などの公開入口からアプリケーション全体を実行し、利用者から見える結果を観測する | provider 別 E2E gate |

### 開発時の実行順

| 状態 | 実行 |
|------|------|
| 実装中 | 変更に直結するテストを優先して反復する |
| 実装完了時 | unit gate の後に light IT gate を実行する |
| IT を追加・変更した | 分類契約テスト `releaseVerificationWiring.test.ts` を単体実行する |
| heavy IT を追加・変更した | 変更したファイルを `npm test -- <test-file>` で対象指定し、自分で実行する |
| PR CI / release の確認 | light IT と heavy IT の全件を実行する |

ユーザーが明示的に指示した場合を除き、heavy IT の全件（`npm run test:it:heavy`）をローカルで実行してはならない。ローカルでは、追加・変更した heavy IT、または今回の変更を直接検証する heavy IT だけを `npm test -- <test-file>` で対象指定して実行する。それ以外の heavy IT は実行しない。

PR CI は heavy IT を1 runner 内で1 workerで動かし、heavy parallel を独立 runner の6シャードへ分割し、serial group ごとに別 runnerへ分離する。heavy parallel のテストは `mkdtemp` で隔離され、リポジトリ内のファイル、固定の `/tmp` パス、`tmpdir()` 直下の列挙などの共有パスを取り合わない。取り合いを避けられないテストは serial group に分類される。`npm test -- <test-file>` は分類済みの対象を対応 runner へ送る。heavy IT を追加・変更した担当者は、この target 実行を完了証拠として残し、PR での heavy IT の全件実行だけに初回検証を委ねない。`npm run check:release` は unit、light IT、heavy IT、E2E を順に実行する。

### Mock プロバイダー

`--provider mock` でテスト用の決定論的レスポンスを返す。シナリオキューで複数ターンのテストを構成する。

```typescript
// 避ける例: テストでリアル API を呼ぶ
const response = await callClaude(prompt)

// 例: Mock プロバイダーでシナリオを設定
setMockScenario([
  { persona: 'coder', status: 'done', content: '[STEP:1]\nDone.' },
  { persona: 'reviewer', status: 'done', content: '[STEP:1]\napproved' },
])
```

### テストの分離

共通テスト初期化は、テストごとに分離した設定ルートを `TAKT_CONFIG_DIR` へ設定する。設定ディレクトリの選択そのものを検証するテストを除き、各テストは割り当て済みの設定ルート内へ必要な設定を作り、process 全体の `TAKT_CONFIG_DIR` を別の場所へ差し替えない。process 全体の環境変数を差し替えるテストは、並列テストや後続テストへ状態を漏らす可能性がある。


## プラットフォーム優先度

TAKT では Windows を副次プラットフォームとして扱う。主要な開発・確認環境は macOS と Linux で、要求または変更前の利用者向けサポート契約が求めない限り、Windows での実機確認はタスクの完了条件にしない。CI の Windows ジョブは一部のテストを Windows で回すためのもので、機能ごとの Windows 対応を約束するものではない。

## エラー伝播

プロバイダーエラーは `AgentResponse.error` → セッションログ → コンソール出力の経路で伝播する。


## セッション管理

エージェントセッションは cwd と provider ごとに保存される。worktree/clone 実行では provider fallback を除く `session: continue` の step が同一 run 内で同じクローンに紐づく同一 persona・provider・model の保存済み session を再開し、別クローンやプロジェクトルートの session は使わない。既存クローンで retry・requeue・instruct による新しい試行を始めると、各 persona は新規 session で開始し、後続 step でその session を継続する。

通常の Phase 1 応答で `sessionId` が欠落しているだけなら、既存セッションを直ちに破棄する根拠にはならない。既存の resume context を継続してよい経路では、古い sessionId を維持する。

一方、明示的に新しいセッションとして実行した retry/fallback が成功した場合、応答に `sessionId` がなければ古い resumed session を使い続けてはならない。新規実行の結果として sessionId が得られなかったことを保存層へ伝え、古い session を clear または隔離する。

Report Phase は、読み取り専用のツールで Phase 1 の実行記録や関連ファイルの必要な箇所を読み、結果をまとめる Phase 2 である。ファイル変更、テスト・ビルド実行、新しい調査や指摘・判定・計画の追加は行わず、回答本文を TAKT が保存する。report retry/fallback でも `permissionMode: readonly`、読み取り専用のツール制限、provider 能力 override（例: turn 上限）が維持される。Phase 3 はツールを使わない。


## 非同期処理とプロセス境界

呼び出し元の CLI が終了した後も完了が必要な処理は、CLI と同じ process 内の未完了 Promise だけでは所有できない。CLI が戻る前に、CLI の終了から独立して生存できる worker または外部サービスへ処理の所有権が移っている必要がある。

| 境界 | 確認する事実 |
|------|--------------|
| worker の起動先 | 配布済み build と、サポートする source・開発実行の双方から解決できる |
| 子 process の開始 | `spawn` の開始成功と、module 読み込み・処理完了・終了コードを別々に観測できる |
| 親 CLI の終了 | 親の終了後に必要な成果物が生成されるか、失敗が観測可能な形で残る |
| polling | 待機上限または試行上限と、上限到達時の結果が定義される |
| marker・成果物の公開 | 置換中の一時的な欠落や読み込み競合を、公開方式と整合する有界な再試行または明示的な失敗として扱う |

起動 API が例外を出さなかったことは、worker が対象 module を読み込み、処理を完了した証拠ではない。親 process の寿命に依存しない成果物または永続化された失敗を観測点とする。終了状態を独立した証拠にできるのは、親より長く生存する独立した worker または supervisor が永続的に記録する場合だけである。


## 終了経路の完全性

一時ファイルや外部リソースの寿命は、生成から最後の消費者までの所有権と、到達可能な終端で決まる。寿命に関わる変更では、その変更が到達する入口と終端が影響経路となる。正常終了、失敗、キャンセル、強制終了が適用されるかは経路ごとに異なる。`process.exit()` と強制終了（SIGINT 連打、abort ハンドラの即時終了）は `finally` を実行しないため、`finally` に依存した cleanup はその経路で迂回される。
