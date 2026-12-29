# 同梱する機械検査の候補評価

タスクの差分から判定根拠を得られる候補を評価した。既定検査には JavaScript・TypeScript の空 `catch` を採用する。対応する拡張子、結果の見方、明示設定の優先関係はワークフローのガイドを参照。[外部定義の機械検査](../workflows.ja.md#外部定義の機械検査machine_checks)

## 同梱レビュー基準と採否

| 候補 | 同梱レビュー基準 | 判定に使える根拠と誤検出しやすい例 | 評価した言語と採否 |
|---|---|---|---|
| 到達不能な処理 | AI アンチパターンの「デッドコード検出 / Dead Code Detection」にある到達不能コードと論理的に到達不能な防御コード | 無条件の終了やループの出口は構文から解析できる。全分岐を網羅した後の型検査や防御のための例外も到達不能として報告される。呼び出し先の検証条件によって到達不能になる分岐には、構文だけでは見つからないものがある。 | TypeScript で実測し、同じ診断を出せる JavaScript も候補とした。正当な防御との区別が必要なので、既定検査への採用は見送る。Python には別の制御フロー解析が必要。 |
| 空の例外処理 | AI アンチパターンの「空の例外処理 / Empty Exception Handlers」とバックエンド基準のエラー処理 | パーサーで `catch` を特定し、ブロックの文とコメントの両方がないことを判定する。文字列中の例示や理由をコメントで記したブロックを除外する。検出後はレビューで、処理の追加と意図の明記のどちらが必要か判断する。 | JavaScript・TypeScript を `advisory` で採用する。Python の `except` には文が必要で、`pass` や理由のコメントを独立に評価する定義が必要なため対象外。 |
| 未使用のローカル宣言 | AI アンチパターンの「デッドコード検出 / Dead Code Detection」にある未使用の関数、変数、定数 | 束縛ごとの参照解析で、同じ分割代入の中でも未使用の名前だけを識別できる。内側の関数から参照される名前や、使われない束縛でも評価時に副作用がある初期化式には注意が必要。 | TypeScript で実測した。JavaScript と Python にも参照解析は適用できるが、言語や既存の lint 設定に沿った除外条件が必要。既定検査への採用は見送る。 |
| 未使用の import | AI アンチパターンの「デッドコード検出 / Dead Code Detection」にある未使用のインポート・依存 | 名前付き import は値参照と型参照を追って調べられる。ローカル名がない副作用 import もモジュール初期化に使われる。 | TypeScript で実測した。JavaScript ではモジュールの副作用、Python ではパッケージ初期化や公開用の再エクスポートを考慮する必要がある。既定検査への採用は見送る。 |

基準の出典は [日本語の AI アンチパターン](../../builtins/ja/facets/policies/ai-antipattern.md)、[英語の AI アンチパターン](../../builtins/en/facets/policies/ai-antipattern.md)、[日本語のバックエンド基準](../../builtins/ja/facets/policies/backend.md)、[英語のバックエンド基準](../../builtins/en/facets/policies/backend.md)。

## 実コードでの観測

| 候補 | 対象の版と箇所 | 観測結果 |
|---|---|---|
| 到達不能な処理 | `39d89cea17c4` の `src/infra/codex/client.ts:871` | TypeScript 5.9.3 の `allowUnreachableCode: false` で、リトライループの外側にある `throw` に `TS7027`（`Unreachable code detected.`）が1件出た。 |
| 到達不能を機械的に削除すると失う保護 | 同版の `src/features/exec/facetEditor.ts:57` | `never` への代入と直後の `throw` にも `TS7027` が出た。代入は書き込み先の種類が増えた際に未処理の分岐を型検査で検出するために役立つ。 |
| 呼び出し条件に依存する到達不能 | 同版の `src/features/exec/assistantSession.ts:50` と `src/features/exec/configValidation.ts:73` | 最後の防御用 `throw` に `TS7027` は出なかった。実際の検証関数に `codex/high`、`mock/high`、`mock/undefined` を渡すと、順に受理、`provider "mock" does not support effort "high"`、受理となった。`effort` が未指定の場合、呼び出し元はそこで `undefined` を返す。 |
| 空の例外処理 | 同版の `src/infra/claude/readonly-artifact-access.ts:96` | モジュールが生成した JavaScript に既存の `inspectSource()` を適用すると、18行目に `Empty catch block has no statements or comments.` が1件出た。元の TypeScript ファイルを同じ検査器に渡すと0件だった。検査対象は解析するファイルの構文で、文字列として埋め込まれたコードは生成した後に解析できる。 |
| 理由が記された例外処理 | 同版の `src/features/web-ui/director-view-data.ts:327` | 同じ検査器で0件。PR URL と解釈できないときに元の文面を残す意図がコメントに記されている。 |
| Python の例外処理の構造 | 同版の `builtins/checks/ai-antipattern/redundant-optional-call/scripts/python/check.py:79` と `:109` | Python 3.11.11 の `ast.parse()` で、二つのハンドラーの本体はそれぞれ `[If, Raise]` と `[Expr, Expr]` だった。同梱の空 `catch` 検査の対象言語には Python が含まれず、Python のみのタスク差分で `NOT_APPLICABLE` が記録されることは CLI E2E で検証する。 |
| 未使用のローカル宣言 | `1b168e6b2^` の `src/features/workflowSelection/index.ts:146` と `:316` | `noUnusedLocals: true` で関数 `countWorkflowsInTree` と分割代入の `name` に `TS6133` が出た。直後の条件で読む同じ分割代入の `source` には出なかった。修正コミット `1b168e6b2` の同じファイルでは該当診断が0件だった。 |
| 未使用 import と副作用 import | `1b168e6b2^` の `src/core/models/global-config.ts:5` と `39d89cea17c4` の `src/app/cli/index.ts:8` | 前者では型 import `WorkflowCategoryConfigNode` に `TS6133` が出て、修正後は0件だった。後者の `import '../environment.js'` には未使用の診断が出なかった。この import は CLI 起動時に React のビルド選択を初期化する。 |

## 再現方法

- TypeScript の観測ではリポジトリが固定する `typescript` の `createProgram()` を使った。履歴のファイルは `git show <revision>:<path>` の内容をコンパイラホストから渡し、`noResolve: true`、`noLib: true`、`types: []`、`target: ESNext`、`module: ESNext`、`allowUnreachableCode: false`、`noUnusedLocals: true` を設定した。対象ファイルの `getSemanticDiagnostics()` から `7027`、`6133`、`6192` を抽出した。表の0件はこの診断範囲での結果を指す。
- 空 `catch` は既存の `builtins/checks/ai-antipattern/empty-catch/scripts/js/check.mjs` の `inspectSource(path, contents)` へ対象ファイルを渡して確認した。生成された JavaScript には `createClaudeCliReadonlyArtifactHook([], '.')` が返す `hooks[0].args[1]` を `Buffer.from()` で渡した。ハンドラーは実行せず構文を解析した。検出器を導入した版は `4d4527737`。束縛付き TypeScript、入れ子の JavaScript、文字列・コメント・空文の非検出は `src/__tests__/empty-catch.test.ts` で検証する。
- Python では同梱スクリプトの実ファイルを `ast.parse()` に渡し、`ast.walk()` で `ast.ExceptHandler` を抽出して本体のノード型を確認した。
