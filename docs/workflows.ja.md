# Workflow ガイド

[English](./workflows.md) | [日本語](./workflows.ja.md) | [简体中文](./workflows.zh-CN.md)

このガイドでは TAKT の workflow を作成・カスタマイズする方法を説明します。

## workflow の基本

workflow は AI エージェントが実行する step の並びを定義した YAML ファイルです。各 step は次を指定します。

- どの persona を使うか
- どのような指示を与えるか
- 次の step へのルーティングルール

## ファイルの配置

- ビルトイン workflow は npm パッケージの `builtins/` に同梱されています
- ユーザー workflow は `~/.takt/workflows/` に置きます。同名のビルトインを上書きします
- `takt eject <workflow>` でビルトインをプロジェクトの `.takt/workflows/` にコピーしてカスタマイズできます。`--global` を付けると `~/.takt/workflows/` にコピーします

## workflow カテゴリ

workflow 選択 UI をカテゴリ単位で整理するには `workflow_categories` を設定します。詳細は [Configuration Guide](./configuration.ja.md#workflow-カテゴリ) を参照してください。

## workflow ファイルの作成

`takt workflow init <name>` で `.takt/workflows/` (または `--global` 指定で `~/.takt/workflows/`) に新規 workflow の雛形を作成できます。

- `--template minimal`: 汎用的なルーティングを持つ単体雛形を生成
- `--template faceted`: workflow とローカルの persona / instruction facet ファイルをセットで生成

雛形を編集したら `takt workflow doctor <name or path>` で参照・ルーティング先・到達不能 step を検証してから実行してください。

## workflow スキーマ

```yaml
name: my-workflow
description: 任意の説明
max_steps: 10
initial_step: first-step          # 省略可、デフォルトは最初の step

all_steps:
  rules:
    - findings-handling
    - ref: careful-findings
      position: before_instruction

# セクションマップ（キー → workflow YAML からの相対パス）
personas:
  planner: ../facets/personas/planner.md
  coder: ../facets/personas/coder.md
  reviewer: ../facets/personas/architecture-reviewer.md
policies:
  coding: ../facets/policies/coding.md
  review: ../facets/policies/review.md
knowledge:
  architecture: ../facets/knowledge/architecture.md
instructions:
  plan: ../facets/instructions/plan.md
  implement: ../facets/instructions/implement.md
report_formats:
  plan: ../facets/output-contracts/plan.md

steps:
  - name: step-name
    session_key: shared-coder        # 任意の明示セッションキー
    persona: coder                   # persona キー（personas マップを参照）
    persona_name: coder              # 表示名（省略可、provider_routing.personas には影響しない）
    tags: [implementation, edit]     # provider routing 用 tag（省略可）
    policy: coding                   # policy キー（単一またはキー配列）
    knowledge: architecture          # knowledge キー（単一またはキー配列）
    instruction: implement           # instruction キー（instructions マップを参照）
    edit: true                       # step がファイルを編集できるか
    required_permission_mode: edit   # 最低限の権限: readonly, edit, full
    capabilities: edit               # runtime.yaml の capability preset
    rules:
      - condition: "Implementation complete"
        next: next-step
      - condition: "Cannot proceed"
        next: ABORT
    output_contracts:                # レポートファイル設定
      report:
        - name: 00-plan.md
          format: plan               # report_formats マップを参照
    quality_gates:                   # agent step 完了時の品質 gate
      - "レビュー前に実装を確認する" # AI への指示
      - type: command                # 機械的に実行される command gate
        name: quality-check
        run_at: before_report        # 作業完了後、レポート生成前に実行
        command: "./.takt/quality-gates/check.sh"
        covers: ["npm test -- fixtures.test.ts"]
        guidance: "失敗した場合は生成したフィクスチャを確認する"
        cwd: "."
        timeout_ms: 300000
```

step に指示を直接書く場合は、上の `instruction: implement` を次の形に置き換えます。

```yaml
    instruction: |
      ここに {variables} を含む指示を書きます
```

section map を参照する場合、step にはファイルパスではなくキー名を指定します (例: `persona: coder`)。section map 内のパスは、workflow YAML ファイルのディレクトリを基準に相対パスとして解決されます。

section map は任意です。facet は bare name で直接参照できます（`personas` マップの項目がなくても `persona: coder` と書けます）。bare name は project `.takt/facets/<type>/` → global `~/.takt/facets/<type>/` → 同梱の `builtins/{lang}/facets/<type>/` の優先順で解決されます。section map が必要になるのはカスタムエイリアスや明示的なファイルパスを使いたい場合だけです。

`instruction` は従来の scalar 形式に加えて空でない順序付き配列を受け付けます。各要素には facet のキー・パスまたはインライン文字列を指定でき、記述順に解決したうえで `\n\n---\n\n` で区切って結合します。callable workflow では`instruction` の `facet_ref` / `facet_ref[]` parameter を配列要素の `{ $param: name }` で参照できます。`facet_ref[]` の値はその位置へ平坦化され、前後の順序は変わりません。scalar 形式の挙動は変わりません。

`policy` と `knowledge` は、`$param` 展開後、さらに `include` / `extends` を展開した後の内容が同じファセットについて、最初の指定だけを残し、出現順を保ちます。参照名やパス、ファイル・インライン定義の違いにかかわらず、展開後の内容が同じなら1回だけ組み込みます。同じ実パスを参照していても、参照元の層によって `include` / `extends` の解決結果が異なる場合は両方を保持します。`instruction` の繰り返しと、ファセット内部の `{{include:...}}` の繰り返しは保持します。

policy ファイルでは、常に残すルール本文とは別に、独立した1行の `{{machine_check:<namespace>/<name>}}` で検査を関連付けられます。ディレクティブは検査 ID を検証し、その結果への参照を登録します。

参照可能な先行試行にガイダンスがある場合、Phase 1 のプロンプトにはその試行で使った検査定義のガイダンスが表示されます。現在のステップに設定した検査のガイダンスは、そのステップで解決した定義に由来し、検査の実行前にも表示されます。`ai-antipattern/redundant-optional-call` などの検査では、ディレクティブだけでも `policy_reference` としてガイダンスが表示されます。読み取り専用レビューで `ai-antipattern/empty-catch` を参照し、その ID の参照可能な先行試行も現在の検査設定もない場合、`current_results` には `NOT_RUN` と空の試行一覧が表示されます。この場合、その検査のガイダンスは表示されません。

読み取り専用レビューで必須検査の証跡と現在のソースが一致した範囲には `Machine Checked（id: <namespace>/<name>）` を表示します。結果の読み方はレビュープロンプトの `Machine check results` にまとめて表示します。同梱 check の ID は同梱定義で検証します。カスタム check の directive と実行用 binding は global / project 定義も検証します。未知 ID や、文章中に `{{machine_check:custom/check}}` を埋め込むような記述は facet 解決エラーです。`verified_current_source: true` が付いた required PASS の同一構文だけ重複指摘を避け、対象外構文、NOT RUN、NOT_APPLICABLE、UNKNOWN、advisory FAIL/ERROR、exhausted 後の continue で未解消の FAIL は通常レビューします。実際の構造化結果は facet へ埋め込まず、Phase 1 / Phase 2 instruction の `Machine check results` に result/log/summary への参照とともに渡します。テストの fixture など、section map に直接渡したインライン policy 文字列では、directive の例示は文字列のまま保持します。policy 以外の facet にある directive 形式の文字列もそのまま保持します。

### ワークフロー横断ルール（`all_steps.rules`）

すべての agent step に適用するルールは `all_steps.rules` に宣言します。各要素はルール参照文字列、または `ref` と任意の `position: before_instruction` を持つ object です。`position` を省略すると自動実行ルールの後に配置され、`before_instruction` は step の `Instructions` セクション直前に配置されます。

ルールファイルは `workflows/rules/<ref>.md` です。project `.takt/workflows/rules/` → global `~/.takt/workflows/rules/` → 同梱 builtin ディレクトリの順で解決します。適用通知とルール見出しは prompt ごとに1回だけ出力されます。対象は Phase 1 の agent 指示だけで、レポート出力、ステータスルーティング、companion reviewer には適用されません。`workflow_call` 先は親のルールを先に継承し、自身の `all_steps.rules` を後ろに追加します。親子で `ref`・`position`・解決済み内容がすべて一致するルールは、親側を残して1回だけ適用します。同じ `ref` でも位置または内容が異なるルールは重複除去しません。

ルールファイルに必須出力見出しまたは `{report:...}` 参照を含めることはできません。違反時は参照されたファイルを示して workflow の読み込みに失敗します。`all_steps` を省略した場合、既存の prompt は維持されます。将来の workflow 横断宣言は `all_steps` 配下に追加し、未知のトップレベルキーは引き続き拒否されます。

### 再利用可能な step fragment

`steps/` 直下の `<name>.yaml` または `<name>.yml` に step object をちょうど1つ定義し、`uses` で参照できます。`uses` は top-level の agent / `workflow_call` step、parallel parent、parallel sub-step で利用できます。loader が workflow schema 検証前に展開するため、runtime、doctor、preview は同じ通常 step として扱います。

```yaml
steps:
  - name: final-gate
    uses: final-gate
    rules:
      - condition: COMPLETE
        next: COMPLETE
```

例えば `.takt/steps/final-gate.yaml` は次のように定義できます。

```yaml
kind: workflow_call
call: supervisor-final-gate
```

`uses` で fragment を呼び出す workflow step には、遷移先を決める `rules` を指定します。parallel step を呼び出す場合は後述の rule tree を使います。fragment 側には `rules` を置けません。

step fragment は root の `params` に必須パラメータを宣言し、呼び出し側の `with` で値を渡します。ファセット参照には `facet_ref` または `facet_ref[]` と `facet_kind`（`policy`、`knowledge`、`instruction`、`persona`、`report_format`）を指定します。workflow の呼び出し先には `workflow_ref`、動的ファセットの pool 名には `facet_pool_ref` を使います。step fragment のパラメータには既定値や省略可能な値を指定できません。companion のパラメータは callable workflow で使います。

宣言したパラメータは `{ $param: name }` で参照します。step fragment では `policy`、`knowledge`、`persona`、`instruction`、`output_contracts.report[].format`、`workflow_call.call`、`dynamic_facets.pool` に置けます。callable workflow では通常の agent step と Team Leader step の `companion` にも置けます。`facet_ref[]` は固定のファセット参照と同じ配列に並べられ、指定順に展開されます。`facet_pool_ref` には呼び出し先 workflow の `facet_pools` に定義した名前を渡します。

fragment から別の fragment を呼ぶ場合は、外側のパラメータを `with: { child_param: { $param: outer_param } }` のように明示的に渡します。必要な値の不足、型の不一致、未知の参照は読み込み時にエラーになります。callable workflow の `companion_ref[]` に空配列を渡すと、その companion 指定は省略されます。

parallel step の fragment を呼ぶ場合は、`self` に親の `rules`、`parallel` にすべての子 step の名前とそれぞれの `rules` を指定します。子 step は過不足なく一度ずつ列挙してください。

例えば callable workflow はstep 定義を複製せず、fragment が使う実装 pool を child-local に差し替えられます。

```yaml
subworkflow:
  callable: true
  params:
    implementation_pool:
      type: facet_pool_ref
      default: coding-facets

facet_pools:
  coding-facets:
    candidates:
      - id: backend
        description: バックエンド変更を扱う
        knowledge: backend

steps:
  - name: implement
    uses: implementation-step
    with:
      implementation_pool:
        $param: implementation_pool
    dynamic_facets:
      pool:
        $param: implementation_pool
```

`facet_pool_ref` の引数と default はcallable child が宣言した pool 名の scalar でなければなりません。必須引数の未設定、配列値、未知の pool 名、`dynamic_facets.pool` の未解決・未宣言 `$param` は agent や selector の起動前にロードエラーになります。別 pool や全候補への暗黙 fallback はありません。

```yaml
steps:
  - name: reviewers
    uses: reviewers
    rules:
      self:
        - condition: all("approved")
          next: COMPLETE
      parallel:
        architecture:
          - condition: approved
          - condition: needs_fix
        security:
          - condition: approved
          - condition: needs_fix
```

呼び出し側のフィールドが fragment を上書きします。object は deep merge、`parallel` などの配列は呼び出し側の配列全体で置換します。例外として `machine_checks` は fragment 側の後に呼び出し側を連結する additive merge です。呼び出し側の rule tree は参照解決時にルーティングだけを上書きするもので、fragment に定義された parallel 構造は置換しません。名前は呼び出し側の `name`、fragment の `name`、`uses` の末尾名の順に決まります。YAML key の記述順は runtime の動作に影響しませんが、例では可読性のため `name`、`uses`、その他の field、`rules` の順に記述します。

fragment から別 fragment を参照できますが、循環参照は設定エラーです。bare name は project、global、選択言語の builtin `steps/` を順に検索し、package workflow では package-local `steps/` が最優先です。各候補層では `.yaml` を `.yml` より先に最初の一致として採用し、nested bare 参照は親 fragment の解決元以降の候補層を検索します。

workflow 全体で nested 展開は64段、参照は512個までで、各 fragment は1 MiB以下の読み取り可能な通常ファイルでなければなりません。不明な参照、不正な scoped 参照、object 以外のfragment、読み取り不能なファイル、循環参照、上限超過、絶対 path、traversal、ネストしたpath、symlink の `steps/` root、`steps/` root 外を指す symlink、解決後の `system` step は設定エラーになります。project trust の workflow はproject 外の fragment から `workflow_call` または `allow_git_commit: true` を受け取れません。fragment 由来の `allow_git_commit` は呼び出し側で明示的に `false` を指定して上書きできます。

`persona_name` は表示名専用です。config の `provider_routing.personas` は raw `persona` キーに一致し、`provider_routing.tags` は step の任意の `tags` 配列に書かれた順で一致します。同じ provider / model / provider_options leaf では後ろの tag が前の tag を上書きします。

`session_key` は通常の agent step と parallel sub-step で指定できます。system step、workflow-call step、loop-monitor judge、parallel parent step は再開可能な agent session を持たないため指定できません。同じ persona を使う複数の agent step のセッションを分離したい場合、または別の agent step で意図的に同じセッションを共有したい場合に使います。実行時の有効キーは `session_key` と解決済み provider を JSON 配列で表します。例えば `["shared-coder","claude-sdk"]` です。別名 `claude` も同じ SDK キーを使います。`session_key` を省略した場合は persona キー、persona が無い場合は step 名が使われます。空文字列と空白のみの値は workflow 検証で拒否されます。

`quality_gates` の文字列は従来どおり agent step の AI への完了条件としてプロンプトに含まれ、機械検査ではありません。`type: command` の gate は後方互換のために残す legacy な機械検査で、agent step 完了後に worktree 内で実行され、終了コード `0` の場合のみ成功します。新しい機械検査には `machine_checks` を使ってください。workflow YAML の command gate を使うには config 側で `workflow_command_gates.custom_scripts: true` を有効にする必要があります。失敗時は command のメタデータ、cwd、終了コードまたは timeout / output limit 情報、非公開 output log path が同じ agent step の差し戻し入力に含まれます。サニタイズ済み stdout / stderr はローカルの非公開ログだけに保存され、agent feedback には挿入されません。`system` と `workflow_call` step では `quality_gates` を指定できません。

`run_at: before_report` を指定すると、作業フェーズ（Phase 1）の完了後、レポート生成と判定の前にコマンドを実行します。失敗時はレポートを生成せず、終了コードなどの診断情報と利用可能なログの参照を同じステップの次の作業に渡します。成功時は今回の実行記録を保存し、レポート生成の入力に含めます。並列ステップでは各サブステップに指定してください。並列の親ステップと arpeggio ステップでは指定できません。共通設定の `workflow_overrides.quality_gates` に置いた報告前ゲートは、並列の子などの対応するエージェントステップだけが継承します。

Phase 1 では TAKT が担当する完了確認を AI に案内します。ゲートが直接実行するのは `command` です。`run_at: before_report` のゲートでは、ラッパーの内部などで同じ完了確認を行うコマンドを任意の `covers` に指定できます。各項目には空白以外の文字が必要です。AI は `command` または `covers` のコマンドと実行ディレクトリの両方が一致する完了確認を TAKT に任せます。プロンプトには `cwd` をワークツリーのルートからの相対パスで表示します。`cwd` を省略すると `.`（ルート）になります。ラッパーが別のディレクトリを検証する場合は、ゲートの `cwd` を起点に対象を特定できるコマンドを `covers` に指定します。たとえば、ルートから `packages/api` を検証するには `npm --prefix packages/api test` を指定します。AI はほかの必須の検証を実施します。`guidance` に書いたコマンドにはこの扱いを適用しません。作業中に必要な対象テストや失敗の再現は実行できます。

任意の `guidance` は空白以外の文字を含む補足です。事前案内に含まれ、失敗時は該当ゲートの診断とともに渡されます。`covers` と `guidance` の波括弧は文字として扱います。同じゲートが重複した場合は一度だけ実行します。`covers` と `guidance` は項目ごとに、グローバル設定、プロジェクト設定、workflow YAML の順で最初に指定された値を使います。`covers` の一覧を結合することはなく、空の一覧を明示すると追加の対象コマンドはありません。

### 外部定義の機械検査（`machine_checks`）

新しい決定論的検査には `machine_checks` を使います。通常 agent step、Team Leader step、parallel agent sub-step で指定できます。parallel 親、arpeggio、system、workflow-call step では拒否されます。

TAKT は対応する編集ステップの作業フェーズが終わると、個別設定がなくても `ai-antipattern/empty-catch` を実行します。並列の子ステップも対象です。編集は `edit: true` で宣言するか、`edit` を省略して `required_permission_mode: edit` を指定します。Team Leader ではパートの作業後に親ステップで検査します。親の `edit: true` で対象になるほか、パートの `team_leader.part_edit` と `team_leader.part_permission_mode` でも判定します。パートで省略した値は、それぞれ親の `edit` と `required_permission_mode` を引き継ぎます。

JavaScript（`.js`、`.jsx`、`.mjs`、`.cjs`）と TypeScript（`.ts`、`.tsx`、`.mts`、`.cts`）で、タスク差分が追加・変更した文もコメントもない `catch` を検出します。無関係な変更で行番号だけがずれた既存の空 `catch` は対象外です。対応するファイルに変更がなければ `NOT_APPLICABLE` を記録します。既定は `advisory` なので、検出時は `FAIL` を記録して再試行せずに次へ進みます。

`.takt/runs/<run>/machine-checks/summary.json` で検査 ID を探し、参照先の結果ファイルでパス、行番号、検出理由を確認できます。`edit: false` を指定するか、`edit` を省略して `required_permission_mode: readonly` を指定したレビューでは、参照できる最新の先行入場で既定適用されたこの検査の `PASS` または `FAIL` が `upstream_results` に入ります。同梱検査を `required` で実行した `PASS` は、検査したソースと比較元が両方一致する間、現ソースの検証済み結果になります。同梱ポリシー `empty-catch-review` はこの検査を明示的に参照します。同梱ステップ定義 `simple-coding-review` はこのポリシーを使います。カスタムポリシーから明示的に参照する場合は、独立した行に `{{machine_check:ai-antipattern/empty-catch}}` を書いてください。

同じ ID の明示指定が適用されるステップでは、その指定を優先します。レビューには実行した定義の検査結果と、その定義にガイダンスがあればガイダンスも渡ります。明示指定でカスタム定義を使った場合の `FAIL` は、その検査が返した理由で報告されます。指定方法と候補の評価は以下を参照してください。[設定](configuration.ja.md)・[機械検査候補の評価](testing/machine-check-candidates.md)

```yaml
machine_checks:
  - uses: ai-antipattern/redundant-optional-call
    enforcement: required       # required | advisory。省略時は定義の default を継承
    max_attempts: 3             # FAIL 時の停止しきい値。総実行回数の上限ではなく、省略時は定義の default を継承
    on_exhausted: abort         # abort | continue。省略時は定義の default（abort）を継承
```

同梱の `ai-antipattern/redundant-optional-call` は構文に一致する呼び出しを検出し、呼び出しの意味は呼び出し先に依存するため、既定は `advisory` です。上の例では `required` を明示的に選んでいます。既定では再試行や遷移の阻止をせず、検出結果を Phase 2 と reviewer に渡します。

`uses` は、同梱の `builtins/checks/`、グローバルの `~/.takt/checks/`、プロジェクトの `.takt/checks/` 配下を再帰的に読んだ定義から ID を解決します。ID は名前空間付きの小文字名です。`<ID>/check.yaml` または単一ファイルの `<ID>.yaml` / `<ID>.yml` と一致する必要があります。未知の ID、パスと名前の不一致、全 override 適用後の指定の重複、無効な条件、シンボリックリンクによる外部参照はワークフローの読み込みエラーになります。ステップ断片にも `machine_checks` を書けます。参照とコマンドの実行許可は断片の展開後に検証します。

`uses: ai-antipattern/empty-catch` を明示し、プロジェクトまたはグローバルに同名の定義が1件だけある場合はその定義を使います。カスタムコマンドの実行には許可が必要です。同じ ID の明示指定が適用されない編集ステップでは同梱の `advisory` 検査を使います。この例外以外の同名定義は読み込みエラーになります。たとえば、別々のプロジェクトとグローバルの検査ディレクトリに `ai-antipattern/empty-catch` がある場合はエラーです。

project の `.takt` は別の実ディレクトリへの symlink にできます。`checks/` とその配下には実ディレクトリと実ファイルを置いてください。global と project が同じ checks ディレクトリを共有する場合は一度だけ読み込みます。

### 言語別の検査を定義する

`project/redundant-calls` を追加する場合は `.takt/checks/project/redundant-calls/check.yaml` に定義を置きます。言語の対象拡張子は `checks/languages.yaml` に `python: [.py, .pyi]` の形式で書けます。同梱の言語定義に global と project の定義を順に追加し、同じ言語名や拡張子の再定義はエラーにします。

```yaml
name: project/redundant-calls
implementations:
  - languages: [javascript, typescript]
    executor: {type: builtin, check: redundant_optional_call}
  - languages: [python]
    executor: {type: command, interpreter: bash, script: scripts/python/check.sh}
guidance:
  ja:
    common: guidance/ja/common.md
    languages: {python: guidance/ja/python.md}
defaults: {scope: task_diff, enforcement: advisory}
```

Phase 1 のプロンプトにガイダンスを表示するときは、選択された定義の共通ガイダンスに、現在のタスク差分に含まれる言語のガイダンスを加えます。実行先のない言語も説明を登録できます。読み取り専用レビューで必須の組み込み検査の証跡と現在のソースの一致を確認できた場合は、その範囲だけ `Machine Checked` を表示します。共通の注意事項と検査対象外の言語の説明は引き続き渡します。

相対参照の起点は `check.yaml` のディレクトリです。スクリプトと説明はディレクトリ内の実ファイルを指定します。スクリプトは `interpreter` の引数として渡し、作業ディレクトリを実行時の ProjectRoot にします。実行バンドルに同梱するのは指定したスクリプト本体です。発行元のファイルを更新・削除した後も保存した実行バンドルを使えます。対象リポジトリのファイルは作業ディレクトリから参照します。Node の `.js` と拡張子なしのスクリプトは発行元のモジュール形式を引き継ぎます。YAML を `script` に指定すると実行用の資産として扱い、そのファイルを検査定義として読み込みません。指定した interpreter を起動できない場合は ERROR になります。カスタムの外部コマンドには `workflow_machine_checks.custom_scripts: true` が必要です。

同じ実装に割り当てた言語はまとめて一度だけ検査します。各実装には担当ファイルだけを `input-N.json` で渡し、`result.json` の `implementations` に各実行結果と入力を記録します。試行回数・停止方針はチェック全体で共有します。いずれかの実装が ERROR を返せば ERROR、ERROR がなく FAIL があれば FAIL、ひとつ以上合格すれば PASS、対象の言語がなければ NOT_APPLICABLE です。

同梱の `ai-antipattern/redundant-optional-call` は `scripts/js/` の JavaScript・TypeScript 実装と `scripts/python/` の Python 実装を使います。Python ファイルが差分に含まれる場合は実行環境の PATH に `python3` が必要です。Python の検査結果は証跡に残り、レビューには Python 向けの説明も渡します。Git で削除を確認したファイルは読み飛ばします。ファイルが取得できない場合や構文解析に失敗した場合は ERROR になり、必須の検査では実行を停止します。

### 単一ファイルの検査を定義する

外部 YAML は strict schema です。`executor.type: builtin` を使う場合は `executor.check` に `redundant_optional_call` または `empty_catch` を指定します。ワークフローの `uses: ai-antipattern/empty-catch` は検査 ID の指定です。プロジェクトまたはグローバルに同名定義が1件あればその定義を使い、なければ同梱定義を使います。カスタムコマンドの実行には許可が必要です。この ID の明示指定が適用されない編集ステップでは同梱の `advisory` 検査を使います。

```yaml
name: project/existing-script
executor:
  type: command
  command: ./.takt/quality-gates/check.sh
  cwd: .                      # 任意。相対パスは実行時の ProjectRoot を基準に解決
  timeout_ms: 300000           # 任意。1..2147483647（Node.js timer 上限）
applicability:
  changed_files:
    any: ['**/*.ts', '**/*.tsx']
  project_files:
    any: [package.json]
  tools:
    all: [node]
defaults:
  scope: task_diff
  enforcement: required
  max_attempts: 3
  on_exhausted: abort
```

`applicability` と `defaults` は必須で、無条件なら `applicability: {}` と書きます。指定した条件群は AND です。`changed_files.any` と `project_files.any` は大文字と小文字を区別するリポジトリ相対の glob で、ドットで始まるファイルやディレクトリにも一致します。波括弧を展開した各候補も含め、絶対パス（UNC パスを含む）、Windows のドライブ相対パス、`..` セグメントは拒否されます。`changed_files.any` はタスク差分を対象とします。`project_files.any` はリポジトリを走査し、階層を問わず `node_modules` ディレクトリを除外します。ルートの `.git` と `.takt/runs`、別途指定された実行成果物の保存ルートも除外します。`tools.all` は、指定した実行可能ファイルがすべて `PATH` 上にあることを要求します。ファイル条件を満たさない場合は executor を実行せず NOT_APPLICABLE を記録します。対象のチェックでツールを解決できない場合は、理由を添えて ERROR を記録します。

`scope: task_diff` は TAKT の task review scope を再利用し、コミット済み・staged・unstaged・untracked を含みます。現在の run の `machine-checks/` 成果物は applicability の照合と script への入力から除外します。削除済み path は applicability の照合に残り、組み込みのソース検査では読み飛ばします。sparse checkout などで変更対象のソースが未展開で、Git が削除を記録していない場合、組み込み検査は ERROR を記録し、レビュー時も現在のソースを検証済みとして扱いません。レビューの base を特定できず、コミット済み変更を取得できるローカルの PR 差分もない場合は、実行条件の判定前に理由付きの ERROR を記録します。command は `TAKT_MACHINE_CHECK_REPOSITORY_ROOT` と private JSON 入力パス `TAKT_MACHINE_CHECK_INPUT` を受け取ります。入力には `scope` と、収集したままの `repository_root`、`changed_files` が含まれます。既存 script の出力形式を変える必要はなく、終了コード `0` は PASS、通常の非 0 は FAIL です。起動失敗、timeout、signal による終了、出力上限超過は ERROR です。利用者による中断は、実行中の子プロセスの停止処理が完了してから run の interrupt として伝播し、機械検査の FAIL / ERROR へ変換せず、再試行や `on_exhausted: continue` も実行しません。中断した試行の完了 result や summary 項目は合成しません。

コマンド検査の executor に `quint_replay: true` を指定すると、承認済みトレースのファイルパスを環境変数 `TAKT_MACHINE_CHECK_QUINT_TRACE` から受け取れます。Manager または Director が登録案の「Quint で検証」を実行したときに、固定シードで最大20遷移を含む ITF を一つ生成します。Worker ではプロジェクトの検査スクリプトが ITF の `mbt::actionTaken` と `mbt::nondetPicks` を実際の操作と入力に対応させ、期待値と観測値を比較します。再生の不一致はコマンドの終了コードで報告し、既存の機械検査の再試行規則に従います。再生で確認できる範囲はこのトレースの操作と観測値です。承認済みトレースがないゴールや単体の run では、この検査は適用対象外です。ステージ済みの仕様やトレースが欠けているか変わっている場合は ERROR になります。

required は PASS または NOT_APPLICABLE で継続します。FAIL は finding と正確な result/stdout/stderr path を同じ編集 step へ戻します。`max_attempts` は check ごと・同じ編集入場ごとの FAIL 時の停止しきい値であり、総実行回数の上限ではありません。後続 check の FAIL で同じ step を再実行するときは先行の PASS 済み check も再実行するため、その `attempt` は `max_attempts` を超えることがあります。既定の `on_exhausted: abort` では、`max_attempts` 回目の FAIL 後にレポート生成・rule 判定・loop monitor・AI レビューを行わず ABORT します。最終 `workflow:abort` は専用の `machine_check` kind を使い、check ID・試行回数・成果物参照を含む最終証跡を構造化して保持するため、通常の agent `step_error` と区別できます。同じ kind と sanitize 済み証跡を execution state・terminal payload・`.takt/runs/<run>/meta.json` の `failure` に保持し、再読み込み時にも検証します。`on_exhausted: continue` の場合は、status FAIL、`exhausted: true`、全試行の証跡を保持したまま Phase 2 と後続 reviewer へ進みます。PASS に偽装せず、最初から差し戻さない advisory とも区別します。証跡保存失敗を含む required の ERROR は即 ABORT です。advisory は再試行も transition 阻止もせず、PASS / FAIL / NOT_APPLICABLE / ERROR を区別して記録し、レポート生成へ渡します。advisory binding や advisory の外部定義 default に再試行設定を書いた場合は、黙って無視せず読み込みエラーにします。scope と applicability を中断せずに解決した各試行は、private な `input.json` と、機密情報を秘匿化した private な `stdout.log`、`stderr.log`、`result.json` を `.takt/runs/<run>/machine-checks/steps/<step-slug>-<hash>/<namespace>/<name>/attempts/<NNN>/` に保存します。scope または applicability の解決中に中断した場合は `allocation.json` だけを残し、executor 中断前に保存済みの input は保持します。step 部分はファイル名向けに変換され、12 桁の hash を含みます。TAKT が check ID に秘密値を検出した場合は、成果物ディレクトリとレビュー用プロンプトに同じ安定した別名を使います。正確な保存先は `summary.json` の参照から確認してください。再入場や parallel 実行で上書きしません。再開時、JSON として読み取れてもスキーマに適合しない allocation は診断ログに警告を残して読み飛ばします。そのディレクトリは予約済みのまま扱います。scope・保存失敗は ERROR として記録し、保存できなかった成果物への参照は省略します。既に書かれた result は ERROR へ更新するか、現在の証跡から参照を外します。`result.json` には check ID、status、enforcement、attempt/max_attempts、exhausted、continue 状態、開始・終了時刻、finding、executor、cwd、終了コード/ERROR 詳細、成果物への相対参照を持たせます。保存に成功した試行は `.takt/runs/<run>/machine-checks/summary.json` から全状態・全試行を辿れ、同じ情報を Phase 2 と後続 reviewer instruction で共有します。`summary.json` 自体の保存に失敗した試行は summary から辿れるとは限りませんが、Phase 2 または終端エラーが保持する証跡と、保存済みの `result.json` は失われません。

Phase 1 と Phase 2 の `Machine check results` 節は、ステップに検査が設定されている場合、ポリシーが検査を参照する場合、読み取り専用ステップに既定検査の結果が渡る場合に表示されます。`current_results` は現在の入場の結果を載せ、結果の欠落は `NOT_RUN` と表します。ポリシーが参照する検査 ID ごとに `upstream_results` は同じ run 内で参照できる最新の先行入場を載せます。レビュー自身に同じ検査が設定されている場合も先行入場の結果が入ります。ポリシー参照もステップでの設定もない ID の場合、読み取り専用ステップに結果が渡るのは、参照できる最新の先行入場で既定適用されて `PASS` または `FAIL` だった検査です。全試行は `attempts`、最終結果は `latest_result` に入り、実行元 step と入場番号を確認できます。実行元と検査範囲がレビュー対象に合う場合に判断材料として使ってください。組み込み検査の最新の required PASS が読んだ対象ファイルのパスと内容が現在のタスクのレビュー範囲と一致する場合、結果グループに `verified_current_source: true` が付きます。タスク差分に依存する検査では差分の比較元も一致する必要があります。command の PASS と内容の照合情報を持たない保存済み PASS は実行時点の証跡として参照できます。`previous_results` は設定または参照された ID のその他の先行試行のうち、記録が新しいものを最大20件表示します。全試行の履歴は `summary.json` に残ります。parallel の各分岐の結果は、並列処理が合流した後に共有できます。同じ run を再開できるよう、保存済み試行の `branch_ancestry` に分岐の由来を記録します。由来が不明な先行証跡は、合流するまで分岐内のプロンプトから除きます。

global / project の command executor には `workflow_machine_checks.custom_scripts: true` も必要です。[設定](configuration.ja.md)を参照してください。legacy の `workflow_command_gates.custom_scripts` とは独立しています。`command` は実行ファイルと quote 可能な引数であり、任意の shell program ではありません。shell 演算子や expansion は解釈しません。裸の実行ファイル名は `PATH` から解決します。相対 `PATH` 要素は command の `cwd` を基準とし、検証済みの実体パスを起動に使い、設定で指定された実行ファイル名やパスをそのまま `argv[0]` へ渡します。Windows では shell を使わないため `.cmd` / `.bat` shim は選択せず、`node.exe` などの直接実行可能な binary に script 引数を渡してください。相対指定の実行ファイルパスと `cwd` は、実行時の ProjectRoot（実際の worktree）を基準に解決します。実行ファイルと `cwd` は ProjectRoot 外も指定できます。許可された command は ProjectRoot によるサンドボックス隔離なしで、TAKT と同じ OS 権限で動きます。実行対象は OS が起動できる通常ファイル、`cwd` は子プロセスが使用できる実在のディレクトリである必要があります。不存在・非実行可能な script は起動前に ERROR とし、起動後に script が意図的に返す 126 / 127 は FAIL のままです。定義は各 source ディレクトリに置き、実行成果物は `.takt/runs/<run>/machine-checks/` に分離します。

Windows では UNC パス内や空白の直前も含め、バックスラッシュはそのまま保持します。引用符の外の空白は引数を区切ります。引用を開始または終了できる引用符の直前にバックスラッシュが連続する場合は、2 個ごとに 1 個を引数に含めます。偶数なら引用符で引用を開始または終了し、奇数なら末尾の 1 個で引用符そのものを引数に含めます。単一引用符の内側では、バックスラッシュはすべてそのまま保持します。たとえば `C:\work\ next` は 2 引数に分かれ、`"C:\Program Files\\"` は末尾にバックスラッシュを 1 個持つ 1 引数になります。

## 利用可能な変数

| 変数 | 説明 |
|------|------|
| `{task}` | ユーザーの元のリクエスト（テンプレートに無ければ自動注入） |
| `{iteration}` | workflow 全体の実行回数（実行された step の総数） |
| `{max_steps}` | 上限となる step 数 |
| `{step_iteration}` | この step を実行した回数 |
| `{previous_response}` | 前の step の出力（テンプレートに無ければ自動注入） |
| `{user_inputs}` | workflow 中に追加で得たユーザー入力（テンプレートに無ければ自動注入） |
| `{report_dir}` | レポートディレクトリのパス (例: `.takt/runs/20250126-143052-task-summary/reports`) |
| `{report:filename}` | [レポート参照の探索](#レポート参照の探索)に従って本文を埋め込む |
| `{report_history:filename}` | 宣言した `history: {previous: N}` の固定パスを古い順に示す一覧。過去本文は展開しない |
| `{review_scope}` | TAKT が算出した、このタスクの変更ファイル一覧 |

`{review_scope}` は実行の由来によって対象が変わります。

- 作業ツリー計算（常に行われます）: base コミット以降のコミット済み変更、未コミット変更、未追跡ファイル（ignored を除く）の和集合。タスクの変更が既にブランチへコミット済みで working tree 差分が空になる構成でも一覧に出ます
- PR 由来の実行（`takt --pr N` 等で PR context を持つ実行）: 上の作業ツリー計算に PR の diff range `base...head` を**加えた**和集合になります。`--pr` は PR のレビューコメントを取り込んで修正するフローで、同じ実行の中で作業ツリーが変わるため、両方を対象にします。diff range がローカルに用意されていない場合はその旨を述べ、ローカル変更だけを一覧にします

作業ディレクトリが Git リポジトリでない場合や変更が検出されない場合は、空文字にせず、その旨を示す文を返します。ファイル数が 200 件を超える場合は残件数を明示して打ち切ります。組み込みの汎用レビュアーは共通 workflow rule `findings-handling` 経由でこの変数を自動的に受け取ります。

新しいタスクブランチを clone に作るとき、実際の作成元コミットを `refs/takt/base/<task-branch>` に保存します。同期・非同期の clone 作成は同じ命名規則を使い、メタデータ競合で改名した場合も最終タスク名に対応させます。この基点はタスクのコミット後、ゴールブランチの進行後、同じ clone の再利用後も保持します。既存ブランチを直接 clone する経路では、その時点の HEAD を新たなタスク基点として記録しません。

保存済みの clone 基点がなければ、`refs/takt/pr-base/<branch>` または検出した default branch との merge-base とブランチ reflog の分岐点を候補にします。両方が得られた場合は、merge-base が reflog の分岐点の祖先と確認できるときだけ reflog の分岐点を採り、それ以外は merge-base を採ります。片方だけ得られた場合はその基点を使います。コミット日時ではなく祖先関係で選び、どちらも得られない場合はブランチ作成記録のコミットが現在の HEAD と一致するときだけ作成時点を基点として使います。作業ツリー由来のスコープで基点を特定できない場合も `{review_scope}` の一覧には未コミット変更と未追跡ファイルが含まれます。コミット済み変更は一覧に含まれない旨を表示し、`task_diff` の machine check は ERROR を記録します。clone 記録や作成記録に似たコミット件名だけでは作成時点を基点として使いません。PR 由来の実行は引き続き明示された PR の差分範囲を使います。

> **補足**: `{task}` / `{previous_response}` / `{user_inputs}` は instruction に自動注入されます。テンプレート内の位置を制御したいときだけ明示的なプレースホルダを置いてください。

### レポート参照の探索

step の `input_reports` で選択したレポートは `{report:filename}` に宣言した生成元の完了済み本文を展開します。それ以外の参照は現在のワークフローの名前空間、resume snapshot にある consumer と参照名の exact mapping（利用可能な場合）、直近の親、さらに上位の祖先、run の reports ルートの順に探索します。それ以外の参照では最初に見つかった scope の本文を使い、同名レポートが複数ある場合は参照元に近い scope を優先します。兄弟や子孫のワークフローの名前空間は探索しません。

親・祖先と run ルートのレポートは読み取り専用です。書き込み先は常に現在のワークフロー自身の `reportDir` です。親への参照を解決しても書き込み先は変わりません。どこにもレポートがない場合は明示的な欠落文へ置換します。不正なパス、予約名、symlink、欠落以外の I/O エラーはエラーのまま扱います。

Phase 1 の instruction で参照したレポート本文は、その step の Phase 2 によるレポート作成にも渡されます。Phase 1 で欠落していた参照は欠落文のまま引き継がれ、Phase 2 で読み直して置き換えられることはありません。

`takt workflow doctor` は callable の instruction も検証し、先行 step が生成するレポートと、各呼び出し開始前に利用可能な祖先のレポートを調べます。既知の呼び出し文脈を別々に検証し、まだ生成されていないレポートを参照する step 名、参照名、呼び出し経路を報告します。未特定の呼び出し元や resume snapshot にレポートがあるとは仮定しません。

## ルール

ルールは各 step から次の step へのルーティングを定義します。instruction builder は「どのタグを出力すれば良いか」を AI が理解できるよう、ステータス出力ルールを自動注入します。

```yaml
rules:
  - condition: "Implementation complete"
    next: review
    command_gates: required
  - condition: "Cannot proceed"
    next: ABORT
    command_gates: skip
    appendix: |
      何が進行を妨げているかを説明してください。
```

### ルール条件のタイプ

| タイプ | 構文 | 説明 |
|--------|------|------|
| 意味ラベル | `approved` | status judge が重複排除したラベルを一度だけ選択 |
| 状態 predicate | `when(...)` | workflow state を決定的に評価 |
| 集約 | `all("X")` / `any("X")` | 並列サブ step の結果を集約 |
| 複合 | `approved && when(...)` | 選択ラベルと状態 predicate の両方を要求 |
| 集約 + 状態 | `all("X") && when(...)` / `any("X") && when(...)` | 集約結果と状態 predicate の両方を要求 |

rule は YAML 記述順で評価され、最初に成立した rule を採用します。condition 種別による暗黙の優先順位や fallback 遷移はありません。どの rule も成立しない場合、workflow は `rule_no_match` で ABORT します。

### 特殊な `next` 値

- `COMPLETE`: workflow を成功で終了
- `ABORT`: workflow を失敗で終了

### ルールフィールド: `appendix`

任意の `appendix` フィールドはそのルールにマッチしたときに AI が追加出力するためのテンプレートを与えます。構造化されたエラーレポートや特定情報の要求に便利です。

### ルールフィールド: `interactive_only`

`interactive_only: true` を指定した rule は interactive 実行時にのみ評価対象になります。非 interactive 実行（`--pipeline` や `takt run` など）ではその rule は宣言されていないものとしてスキップされ、残りの rule で評価が続行されます。ユーザー入力を待つ遷移など、人間の介在が必要な遷移に使用します。

### ルールフィールド: `command_gates`

`command_gates` は、`run_at` を省略したコマンド型ゲートを制御します。`required` は rule と transition の解決後にゲートを実行し、成功した場合だけ transition を適用します。`skip` はこの実行を省略します。省略時は `required` です。`run_at: before_report` のゲートは rule の選択前に実行されます。

## Step タイプ

TAKT は Normal / Parallel / Dynamic Parallel / Arpeggio / Team Leader / Workflow Call / System の 7 種類の step をサポートしています。必要な構造に応じて使い分けます。

### Normal Step

1 体のエージェントが step を実行します。これがデフォルトで、前述の例はすべて Normal です。

### Parallel Step

サブ step が並列で実行され、親が `all()` / `any()` でサブ step のマッチを集約します。

```yaml
  - name: reviewers
    parallel:
      - name: arch-review
        session_key: arch-review
        persona: architecture-reviewer
        policy: review
        knowledge: architecture
        edit: false
        rules:
          - condition: approved
          - condition: needs_fix
        instruction: review-arch
      - name: security-review
        session_key: security-review
        persona: security-reviewer
        policy: review
        edit: false
        rules:
          - condition: approved
          - condition: needs_fix
        instruction: review-security
    rules:
      - condition: all("approved")
        next: COMPLETE
      - condition: any("needs_fix")
        next: fix
```

- `all("X")`: すべてのサブ step が条件 X にマッチしたら true
- `any("X")`: いずれかのサブ step が条件 X にマッチしたら true
- サブ step の `rules` は取りうる結果を定義し、`next` は省略可能（親がルーティングを担当）
- サブ step には、その step が何をするかを説明する `description` を任意で指定できます。
- 並列サブ step は `promotion` をサポートしません
- 親 step には任意の `concurrency: <N>`（最小 1）を指定でき、同時実行するサブ step 数を制限できます。未指定時は全サブ step が同時に開始します

### Dynamic Parallel Step

`parallel` には常時実行する `fixed` と selector が選ぶ `pool` を指定するオブジェクト形式も使えます。TAKT は step へ進入した時点で内部 selector を実行します。selector は workflow step ではなく、agent や workflow 定義を生成・変更できません。selector は読み取り専用で実行され、ファイルの変更・書き込みはできません。ツール許可リストを尊重する provider では `Read`・`Glob`・`Grep` のみが許可されます。解決済み runtime profile を fresh session で使い、TAKT が所有する structured output contract を返します。

```yaml
  - name: reviewers
    parallel:
      fixed:
        - name: architecture
          persona: architecture-reviewer
          instruction: Review architecture
          rules: [{ condition: approved }]
      pool:
        - name: frontend
          persona: frontend-reviewer
          description: Review frontend and UI changes
          selection_hint: Select when changes affect user-facing behavior or presentation
          instruction: Review frontend
          rules: [{ condition: approved }]
        - name: backend
          persona: backend-reviewer
          description: Review API and persistence changes
          instruction: Review backend
          rules: [{ condition: approved }]
      selection:
        mode: replace
    rules:
      - condition: all("approved")
        next: COMPLETE
```

- `pool` は 1 件以上必要で、各候補には、その候補の役目を説明する空でない `description` が必要です。
- 役目だけでは選び方が決まらない候補には、選ぶ基準を `selection_hint` に書けます。`selection_hint` は `pool` の候補だけに指定できる任意項目で、指定する場合は空でない文字列が必要です。selector は `description` と `selection_hint` の両方を見て選びます。`selection_hint` がない既存の YAML も、今までどおり `description` だけで選びます。ほかの step やサブ step に `selection_hint` を書くとロード時にエラーになります。
- `fixed` または `pool` の項目で `uses` を宣言する場合、`rules` はその呼び出し箇所に定義します。参照先 fragment には定義できません。
- `fixed` は必ず実行されます。selector は展開後の `pool` step 名だけを選べ、実行順は YAML の定義順です。
- `replace`（既定）は新しい round で以前の pool 選択を置き換えます。`cumulative` は過去の round で選んだ候補を維持します。`replace` でも未解決の報告前ゲートがある再試行では直前の選択を使い、該当する子がゲートを再実行します。
- プロセスの resume は保存済みの選択を復元せず、現在の pool に対して selector を再実行します。
- `all()` と `any()` は当該 round で実行する fixed と選択済み pool だけを集約します。固定位置に依存する aggregate 式は dynamic parallel では使えません。
- 不正な selector 出力や pool 外の ID は fixed/pool agent の起動前に失敗します。全 pool を実行する fallback はありません。
- ロード時には`pool` の未指定・空配列、pool の空 `description`、fragment 展開失敗、展開後の名前重複、agent sub-step 以外の fixed/pool、無効な `selection.mode`、または全候補が定義しない aggregate 結果ラベルを検出して実行前に失敗します。selector の provider 未解決・strict 出力不正、fixed と選択済み pool を結合した実行対象の空集合も reviewer 起動前に失敗します。削除された dynamic selection fields を含む resume point はサポートしません。
- selector にはタスク、Report Directory のパス、対象レポート名（`selection.reports` の指定を含む）、`HEAD` に対する変更ファイルのパス一覧、候補 ID と `description`（役目）および `selection_hint`（指定されていれば選ぶ基準）、`cumulative` の過去の選択、および初回か新しい round かを渡します。selector は既存の report-reference の探索順（現在の workflow scope、exact resume snapshot、親 workflow scope）でレポート参照を解決してからパスを受け取ります。参照先のファイルとレポートを読むために `Read`・`Glob`・`Grep` のツール許可リストが設定され、許可リストを尊重する provider ではそれらの tool のみが許可されます。出力は `selected_ids` と `rationale` だけを持つ完了済み JSON object でなければならず、非配列・非文字列 ID・重複 ID・追加プロパティは拒否します。
- 変更パス一覧には `HEAD` に対する staged・unstaged・削除・未追跡のファイル名が含まれ、`.takt/runs/` 配下は除外します。レポート参照は既存の report-reference ルールで解決されたパスとして渡し、本文の読み取りは selector が必要に応じて行います。
- run 中に commit された変更は `HEAD` との差分ではなくなるため、後続 selector のパス一覧に残ることを保証しません。前段レポートはレポート参照を通じて引き続き利用できます。非 Git directory や Git command の取得失敗は、Git 境界の規則に従って空の変更パス一覧または失敗になります。
- 保存する参加者 manifest のキーには workflow invocation path、workflow-call instance path、parallel step を含めます。report 継承と aggregate 評価はこの manifest を使用するため、`replace` により外れた reviewer の古い report や finding は現在 round に混入しません。

### Dynamic Facet Selection（facet pool）

通常の agent step と `parallel` 配下の agent sub-step は、main agent の起動直前に、検証済み候補 pool から追加の `policy` / `knowledge` facet を動的に選択できます。step が既に宣言している固定 facet は維持したまま、現在の状況が必要とする facet だけを追加します。例えば、レビューで transaction 境界の懸念が指摘された後にだけ transaction-correctness policy を選ぶ、といった運用が可能です。

pool はトップレベルの `facet_pools` map に定義し、step から `dynamic_facets` で参照します。pool は workflow 内に inline で定義するか、外部 resource ファイルとして定義できます。

`dynamic_facets.max_selected` は任意です。指定した場合は選択数の上限として扱い、省略した場合は pool の全候補数まで選択できます。selector の失敗時に全候補へ自動 fallback する挙動ではありません。

`dynamic_facets.pool` にはcallable workflow が `type: facet_pool_ref` で宣言した parameter を `{ $param: implementation_pool }` として指定することもできます。値は通常の dynamic facet 検証前に解決されるため、その callable workflow の `facet_pools` map に存在する pool を指定する必要があります。未設定、scalar 以外、未知、未展開の値は agent や selector の起動前に fail-fast します。

#### inline pool

inline pool は workflow YAML 内に直接記述します。候補の `policy` / `knowledge` 参照は通常の step と同じ workflow-local facet namespace で解決します。workflow の `policies` / `knowledge` section map による alias と、通常の bare facet lookup の両方が使えます。

```yaml
name: backend-fix

policies:
  transaction-correctness: ../facets/policies/transaction-correctness.md
  backward-compatibility: ../facets/policies/backward-compatibility.md

knowledge:
  backend-api: ../facets/knowledge/backend-api.md
  database-transaction: ../facets/knowledge/database-transaction.md

facet_pools:
  fix:
    candidates:
      - id: backend
        description: API、repository、server-side 実装を扱う
        knowledge: backend-api
      - id: transaction
        description: transaction 境界、rollback、排他制御を扱う
        policy: transaction-correctness
        knowledge: database-transaction
      - id: backward-compatibility
        description: 公開 API や schema の互換性を維持する
        policy: backward-compatibility

steps:
  - name: fix
    persona: coder
    policy: [coding, testing]
    knowledge: architecture
    dynamic_facets:
      pool: fix
      max_selected: 4
    instruction: fix
    edit: true
    rules:
      - condition: 修正が完了した
        next: review
```

#### parallel sub-step

`dynamic_facets` は静的 `parallel` の子、および dynamic parallel の `fixed` / `pool` entry にも指定できます。dynamic parallel では participant selector を先に実行し、選ばれた子に対してだけ facet selector を実行します。静的 parallel ではdynamic facet を持つ各子が独立した facet selector を実行します。

```yaml
facet_pools:
  security-review:
    candidates:
      - id: web
        description: HTTP と browser のセキュリティ境界をレビューする
        knowledge: [security-web, security-api]
      - id: cli
        description: CLI とローカルプロセスの境界をレビューする
        knowledge: security-local

steps:
  - name: reviewers
    parallel:
      pool:
        - name: security-review
          description: 選択されたシステムのセキュリティをレビューする
          persona: security-reviewer
          knowledge: security
          dynamic_facets:
            pool: security-review
            max_selected: 1
          instruction: review-security
          rules: [{ condition: approved }]
      selection:
        mode: replace
    rules:
      - condition: all("approved")
        next: COMPLETE
```

選択した knowledge / policy は子の固定 facet に追加されます。空選択なら固定 facet は変わりません。対象の facet selector をすべて完了してから parallel の子を起動します。未知の pool 参照、candidate ID、`max_selected` 超過が1件でもあれば、その子と同じ parallel 親配下の sibling を起動せず workflow を停止します。中断のない同一 run ではparallel 親の frame と occurrence によって子ごとの選択を分離します。プロセスの resume は空の run-local 選択状態から始まり、participant selector と子の facet selector を再実行します。

callable workflow をネストする場合、pool を選ぶのは、その pool を定義するトップレベル workflow です。共有 workflow が任意の `workflow_ref` を受け取る場合、すべての呼び出し先へ pool 引数を追加してはいけません。未宣言の callable 引数は拒否されるためです。トップレベル workflow が専用 adapter を選び、その adapter が pool を使う suite を呼ぶときだけ `facet_pool_ref` に値を渡します。利用する suite に受け付ける外部 pool を宣言するので、無関係な callable の引数定義を増やさずに済み、未知の参照はその呼び出し先の読み込み時に拒否されます。

#### external pool

workflow は inline 定義の代わりに `uses` で名前付き外部 pool を参照できます。候補のファセット参照には pool 自身の `policies` / `knowledge` マッピングを優先します。マッピングや候補に記述した相対パスは pool ファイルのディレクトリを基準に解決します。マッピングのない名前は `facet-pools/` を含むリソースルートの `facets/policies/<name>.md` または `facets/knowledge/<name>.md` を参照します。たとえば `.takt/facet-pools/` 内の pool で policy の名前だけを指定すると `.takt/facets/policies/` を参照します。

該当するファイルが見つからなければ読み込みに失敗します。探索は選択した pool のリソースルート内に限られます。呼び出し元のエイリアスや候補、マッピングは引き継ぎません。ファセットの `{extends:...}` は同じディレクトリの親ファイルを参照します。`{{include:...}}` は同じ pool のリソースルートから部分ファイルを読み込みます。

```yaml
facet_pools:
  fix:
    uses: implementation-fix

steps:
  - name: fix
    persona: coder
    policy: [coding, testing]
    knowledge: architecture
    dynamic_facets:
      pool: fix
      max_selected: 4
    instruction: fix
    edit: true
    rules:
      - condition: 修正が完了した
        next: review
```

参照先 `facet-pools/implementation-fix.yaml` は1つの pool resource を定義します。

```yaml
candidates:
  - id: backend
    description: API、repository、server-side 実装を扱う
    knowledge: backend-api
  - id: transaction
    description: transaction 境界、rollback、排他制御を扱う
    policy: transaction-correctness
    knowledge: database-transaction
  - id: backward-compatibility
    description: 公開 API や schema の互換性を維持する
    policy: backward-compatibility
```

外部 pool ファイルは nested `uses`、`params`、`$param` を受け付けません。1つの pool entry で `uses` と inline の `policies` / `knowledge` / `candidates` を混在させるとロード時に失敗します。

#### 外部 pool の探索

名前付き pool は step fragment と同じ階層で探索します。

1. package-local `facet-pools/`（repertoire package 由来の workflow の場合）
2. project `.takt/facet-pools/`
3. global `$TAKT_CONFIG_DIR/facet-pools/`
4. 言語固有 builtin `builtins/<lang>/facet-pools/`
5. 共有 builtin `builtins/facet-pools/`

bare name は各層で `<name>.yaml` を `<name>.yml` より優先して最初の一致を採用します。`@owner/repo/name` で repertoire package を明示できます。絶対 path、directory traversal、nested path、root 外 symlink、非通常ファイル、読み取り不能、size 上限超過を拒否します。provenance と依存 resource は `doctor`、`preview`、`eject`、`repertoire install` / `remove` で追跡できるように保持します。

#### candidate の定義

pool 内の全候補は同じ形を持ちます。

```yaml
- id: transaction
  description: transaction 境界と rollback を扱う
  policy:
    - transaction-correctness
  knowledge:
    - database-transaction
```

- `id` は pool 内で空でなく一意です。
- `description` は空でない文字列です。
- `policy` と `knowledge` は scalar または空でない配列です。
- `policy` または `knowledge` の少なくとも一方が必須です。
- 候補は単一 facet または小さな facet bundle を表せます。
- selector は複数候補を選択できます。
- 空選択は「追加 facet 不要」として正常です。
- pool の作者は、同じ pool 内の全候補を任意に組み合わせられるように定義する必要があります。`requires`、`conflicts_with`、排他 group は MVP では導入しません。

#### selector の動作

`dynamic_facets` を持つ step へ進入したとき、TAKT は main agent 起動前に内部 selector を実行します。selector は workflow step ではなく、agent や workflow 定義を生成・変更できません。selector は読み取り専用で実行され、ファイルの変更・書き込みはできません。ツール許可リストを尊重する provider では `Read`・`Glob`・`Grep` のみが許可されます。解決済み runtime profile を fresh session で使い、TAKT が所有する structured output contract を返します。

selector には少なくとも次を渡します。

- ユーザー要求
- leaf workflow、workflow-call instance、step の identity
- 初回進入か再進入か、および step iteration
- 現在の workflow-call scope から参照できる Report Directory のパスとレポート名
- selector 呼び出し時点の working tree の変更（`git diff HEAD` 相当）を示す変更ファイルのパス一覧
- 候補 ID と description

候補 facet の本文は個別には selector に渡しません。対象 agent の prompt は本文で渡し、selector は既存の report-reference の探索順（現在の workflow scope、exact resume snapshot、親 workflow scope）でレポート参照を解決してから、参照先のファイルとレポートを読むための `Read`・`Glob`・`Grep` のツール許可リストを使います。許可リストを尊重する provider ではそれらの tool のみが許可されます。厳格な structured output schema（`additionalProperties: false`、`selected_ids` は pool の候補 ID を `enum` とする unique array、加えて必須の `rationale` 文字列）に対して候補 ID と理由だけを返します。pool 外 ID、重複 ID、指定した `max_selected` の超過は拒否します。selector 失敗時は main agent を起動せず fail-fast し、全候補や空選択への暗黙 fallback はありません。selector 自身を dynamic facet selection や auto routing の対象にしません。

selector provider は #1136 の `runtime.yaml` の `provider.targets.internal_agents.selector` で解決します。未指定時は runtime の通常 default を使います。

#### facet 合成

固定 facet は既存の step fields に残します。実効 facet は次の通りです。

```text
effective policy   = fixed policy   + selected dynamic policy
effective knowledge = fixed knowledge + selected dynamic knowledge
```

- 固定 facet を先に、dynamic facet を後に配置します。
- dynamic facet は pool の候補定義順で合成し、selector の返却順は使いません。
- 候補内では facet 記述順を維持します。
- 同じ解決済み facet resource を複数回参照した場合は重複除去し、固定側を優先します。内容が偶然一致する別 resource は同一 facet としては扱いません。
- security、privacy boundary、認可、必須品質条件など、AI 判断で外してはいけない facet は固定側に置きます。
- dynamic facet から persona、instruction、provider、permission、MCP、tool、output contract を変更できません。

#### round、session、resume

同じ step への再進入を新しい round として扱い、毎回 selector を再実行して前回の dynamic 選択を置き換えます。累積 mode はありません。

```text
round 1: frontend を選択
round 2: transaction を選択

round 2 effective facets:
  fixed + transaction
```

round 1 の frontend facet は round 2 に残りません。

- dynamic facet を使う main agent session は round ごとに分離します。
- プロセスの resume は空の run-local 選択状態から始まり、現在の facet pool に対して selector を再実行します。中断のない同一 run のメモリ状態だけを保持します。
- 新しい workflow 遷移として step へ再到達した場合は新しい round として再選択します。
- selector 結果と解決済み実効 facet 集合は main agent 起動前に runtime state へ渡します。
- ロード時に inline/external pool を同じ `ResolvedFacetPool` へ正規化するため、実行層は inline/external を区別しません。外部 pool ファイルを実行中に再読込しません。

MVP では実行途中の facet hot swap を行いません。必要領域が変わった場合は次に同じ step に再到達した時点で再選択します。

#### Fail-fast 条件

ロード時に次のいずれかが成立すると実行前に失敗します。

- `facet_pools` の schema 不整合
- pool が空
- candidate ID の重複
- candidate の description 欠落
- `policy` と `knowledge` 両方がない candidate
- 未知の facet 参照または kind 不一致
- `uses` と inline fields の混在
- 外部 pool から caller workflow facet namespace への暗黙参照
- 外部 pool での nested `uses`、`params`、`$param`
- 外部 resource の探索、trust、file validation 違反
- `dynamic_facets.pool` が未知
- 指定した `max_selected` が不正または候補数を超える
- agent 以外の step または parallel 親への `dynamic_facets` 指定

selector 実行時に次のいずれかが成立すると main agent 起動前に失敗します。

- selector provider を解決できない
- structured output が不成立
- `selected_ids` が配列でない
- 非文字列、重複、未知 ID
- 指定した `max_selected` の超過

暗黙 fallback はありません。

#### selector guidance

両方の selector 形式で、任意の `persona` guidance と必須の `instruction` guidance を指定できます。

```yaml
steps:
  - name: fix
    dynamic_facets:
      pool: implementation
      selector:
        persona: facet-selector
        instruction: select-implement-facets
  - name: reviewers
    parallel:
      fixed: []
      pool:
        - name: backend
          persona: backend-reviewer
          description: backend の変更をレビューする
          instruction: backend をレビューする
          rules: [{ condition: approved }]
      selection:
        mode: replace
        selector:
          persona: reviewer-selector
          instruction: select-reviewers
```

selector を設定した場合、`selector.instruction` は必須で、`persona` は任意です。selector guidance には facet または participant の ID の選択方法だけを記述します。証拠参照、read-only structured 実行とツール、structured output contract、候補検証、selection mode、permission bypass 無効は TAKT が管理します。selector は選択された agent の `persona`、`instruction`、provider、permission、tools、MCP 設定、output contract を変更できません。

selector guidance は workflow 既存の persona と instruction resource を参照します。未知の selector key、空の selector、`instruction` のない selector、解決できない persona/instruction 参照は schema または workflow 検証時に設定 path 付きで失敗します。raw `$param` 参照は callable の引数展開後だけ有効で、callable でない workflow の未展開参照は拒否されます。

#### package、eject、authoring tool

- repertoire package で `facet-pools/` を install/remove でき、package-local / scoped pool は step fragment と同じ探索順で解決します。
- `takt eject <workflow>` は参照している外部 pool と、その pool が依存する facet をコピーします。既存の eject と同じ衝突処理を行い、既存のユーザーファイルを優先します。
- `takt workflow doctor` は pool、candidate、facet 参照を検証します。
- `takt workflow inspect <workflow>` は dynamic pool 名、候補 ID、参照 facet、source を表示します。
- builtin の ja/en pool を提供する場合、候補 ID 集合を一致させます。


### Arpeggio Step（データ駆動バッチ）

CSV / JSON などのデータソースを反復し、同じ step テンプレートを各行に適用します。並列度には上限があります。

```yaml
  - name: batch-process
    persona: coder
    arpeggio:
      source: csv
      source_path: ./data/items.csv
      batch_size: 5
      concurrency: 3
      template: ./templates/process.txt
      max_retries: 2
      retry_delay_ms: 1000
      merge:
        strategy: concat
        separator: "\n---\n"
      output_path: ./output/result.txt
    rules:
      - condition: "Processing complete"
        next: COMPLETE
```

ファイル一覧 / Issue 一覧 / 生成テストケースなど、同じ操作を多数の入力に適用したいときに便利です。

`merge.strategy` は `concat`（デフォルト）または `custom` です。`concat` は各行の結果を任意の `separator` で連結し、`inline_js` と `file` は指定できません。`custom` は `inline_js`（インラインの JavaScript merge 関数）か `file`（merge スクリプトへのパス）のどちらかが必須です。どちらも指定しない `custom`、および `inline_js` / `file` を伴う `concat` は workflow ロード時にエラーになります。

### Team Leader Step（動的タスク分解）

エージェントがリーダー役として、実行時にタスクを独立したサブパートに分解し、各パートを worker エージェントに割り当てます。

```yaml
  - name: implement
    team_leader:
      max_concurrency: 2
      initial_max_parts: 2
      timeout_ms: 600000
      part_tags: [coding]
      part_persona: coder
      part_edit: true
      part_permission_mode: edit
      part_allowed_tools: [Read, Glob, Grep, Edit, Write, Bash]
    instruction: |
      このタスクを独立したサブタスクに分解してください。
    rules:
      - condition: "All parts completed"
        next: review
```

大きなタスクを「事前にユニット境界を決めなくても並列で進められる単位」に分解したいときに便利です。

`team_leader.persona` はリーダー agent 自身の persona を任意で指定します（step の persona と同じ方法で解決され、provider routing の persona キーとしても使われます）。未指定時は step 自身の `persona` が適用されます。

`max_concurrency` は同時に実行する独立した part 数を制御します。`max_concurrency` と互換キーの `max_parts` はどちらも上限 `3` で、超える値は workflow ロード時にエラーになります。どちらも未指定の場合のデフォルトは `3` です。`initial_max_parts` は指定した場合に限り、最初の分解バッチの part 数を制限します。step 全体の part 総数に上限はなく、Team Leader が追加作業不要と判断するか、新しい一意な part を返さなくなるまで batch を追加します。scheduler は現在のバッチの part がすべて完了してから次のバッチを要求するため、同じバッチ内の part は相互に依存してはいけません。実装結果が必要な検証は後続 batch に置きます。`fail_on_part_error: true` の場合、生成された part が失敗した後でも Team Leader は新たな回復 part を計画・実行し得ます。その後、この step は error で終了します。未指定時は通常の回復フローに従います。旧名の `max_parts` は互換性のため `max_concurrency` として扱われます。`refill_threshold` は互換キーであり、省略または `0` のみ指定できます。batch 障壁と両立しないため、非0は workflow ロード時にエラーになります。`part_tags` は生成される part step の provider routing tag です。未指定時は親 step の `tags` を継承します。空文字や空白のみの tag は無効です。`part_tags` は通常の `provider_routing.tags` として解決されるため、`part_persona` による persona routing より優先されます。

`inspect_tools` は親 Team Leader のタスク分解と追加 part 判断のフェーズで read-only inspection tools (`read`, `glob`, `grep`) に制限します。不正な tool 名は workflow ロード時にエラーになります。生成される子 part には影響せず、子 part の tool は引き続き `part_allowed_tools` で別に制御されます。省略時はエンジン既定で `read`, `glob`, `grep` が付与され、明示指定で上書きします。`allowedTools` に対応する provider (Claude 系, OpenCode) では既定または指定値をツール制限として適用します。ツール制限に対応しない provider (Codex 等) では `allowedTools` を未設定のままにし、実行環境が読み取り可能であることを前提として read-only ガイダンスを出します。非対応 provider に空でない `inspect_tools` を明示指定した場合は実行時に明確なエラーになります。

### Workflow Call Step（サブワークフロー）

step が別の workflow を名前で呼び出します。子 workflow は同じ run の中で実行され、結果は親の `rules` でルーティングされます。

```yaml
  - name: peer-review
    kind: workflow_call
    call: peer-review
    args:
      impl_knowledge: cqrs-es
    rules:
      - condition: approved
        next: COMPLETE
      - condition: needs_fix
        next: fix
```

呼ばれる側の workflow は `subworkflow.params` を宣言することで、親から `args` 経由で `impl_knowledge` や `fix_knowledge` などの値を受け取って動作を変えられます。step 定義の重複を避けられます。`subworkflow` の宣言については [Workflow レベルの設定](#workflow-レベルの設定) を参照してください。

既定で `workflow_call` の rules に書けるのは `COMPLETE`、`ABORT`、または子が宣言する semantic return label だけです。子 workflow は `subworkflow.returns` にラベルを列挙し（例: `returns: [approved, needs_fix]`、予約結果の `COMPLETE` / `ABORT` は列挙できません）、子 step の rule は `next:` の代わりに `return:` でラベルを返してサブワークフローを終了します。親の rules は上の例の `approved` / `needs_fix` のように、そのラベルでルーティングします。

呼び出し先によって返せるラベルが異なる場合は、親の該当ルールに `optional_child_result: true` を指定できます。そのラベルを宣言しない子でも読み込めます。子が未宣言のラベルを返すことはできません。

**旧版から取り出した `peer-review` の移行**

`takt eject` で保存した親は自動更新されません。旧版の親から新しい `development-remediation` 系の子を呼ぶと、子が `no_fix` を返した時点で一致するルールがなく停止します。`COMPLETE` のルールでは受け取れません。

プロジェクトまたはグローバルの `peer-review.yaml` で次の箇所を現行の組み込み定義に合わせてください。

1. `remediation` の既存の `rules` に次のルールを追加します。修正後の `COMPLETE` は引き続き `reviewers` に進めます。
2. `final-gate` の `input_reports` に `remediation` の `fix-plan.md` を追加し、初回の直接遷移にも対応するため `optional_if_unrun: true` を指定します。
3. `loop_monitors` に `remediation` と `final-gate` の往復を監視する定義を追加します。

```yaml
- condition: no_fix
  optional_child_result: true
  next: final-gate
```

子 workflow が反復上限、`ABORT` への遷移、`blocked`、実行エラーなどで停止し、親に一致する `ABORT` rule がない場合は、子の停止理由と失敗元 step を保持して親も停止します。反復上限などの停止理由は `rule_no_match` に置き換わりません。その他の子の失敗では、一致する `ABORT` rule があれば、その明示的な分岐に従います。required machine check の ABORT は例外で、親の rule を評価する前に `machine_check` kind と最終の構造化証跡を必ず親へ伝播します。一方、中断は親自身への中断として処理され、停止種別は `interrupt` のまま、記録される step は親の実行中の step になります。中断は `ABORT` rule より優先されます。`uses:` で展開された `workflow_call` や parallel 内の呼び出しにも同じ扱いが適用されます。

`workflow_call` step では provider、model、provider options、routing の override は指定できません。子 workflow は親で解決済みの runtime コンテキストを継承します。provider target、profile、options、routing は `runtime.yaml` で設定してください。

`max_steps` はルート workflow で定義し、すべての子孫で共有する実行回数の上限です。`workflow_call` は制御ノードなので実行回数を消費せず、自身の provider / model も選択しません。ルート workflow と子孫 workflow の実行可能な step が iteration を消費します。たとえば `plan → workflow_call(implement → review) → supervise` は4 iterationを消費するため、`implement` と `review` を callable workflow へ抽出しても `max_steps` を増やす必要はありません。nested call でも同じです。呼び出しの経過は、invocation 番号と完全な call stack を含む session log と trace から引き続き確認できます。

`workflow_call` step にはfacet 参照ではない実行コンテキストを scalar の `vars` として指定することもできます。文字列、有限数、真偽値が nested workflow call の子孫まで継承され、下位の呼び出しが同じ key を宣言した場合はその値で上書きされます。agent の instruction facet では `{var:name}` で参照します。値がない場合は `unspecified` になるため、instruction 側で安全な fallback を明示できます。

```yaml
- name: follow-up-review
  kind: workflow_call
  call: peer-review-suite
  vars:
    review_mode: follow_up
  rules:
    - condition: COMPLETE
      next: COMPLETE
```

### System Step

system step は TAKT エンジン自身が実行する step で、agent は起動しません。`kind: system`（または短縮形の `mode: system`。両方の宣言は設定エラー）で宣言します。system step には `persona`、`instruction`、`provider`、`structured_output`、`output_contracts`、`quality_gates`、`machine_checks` などの agent 用フィールドを宣言できません。完全なスキーマは `src/core/models/workflow-system-schemas.ts` を参照してください。builtin の `auto-improvement-loop` workflow（`builtins/ja/workflows/auto-improvement-loop.yaml`）が参考実装で、system step と planner agent step だけで PR 対応・Issue 駆動計画・新規改善計画の間をルーティングします。

`system_inputs` では、エンジンが提供するコンテキストを読むか固定コマンドを実行し、各エントリに `as` で名前を付けます。利用できる type は `task_context`、`branch_context`、`pr_context`、`issue_context`、`task_queue_context`、`pr_list`、`pr_selection`、`issue_list`、`issue_selection`、`pr_status`、`pr_ci_failure`、`command` です（`pr_list` / `pr_selection` は `where` フィルタを受け取り、両者の `where` は一致している必要があります）。`command` の実行には許可設定が必要です。詳細は[固定コマンドの input](#固定コマンドの-input)を参照してください。名前（binding 名）は step 内で一意でなければなりません。値は `context.<step>.<binding>...` として `when()` rule の条件で評価でき、後続の agent instruction からは `{context:step.binding.field}` で参照できます。

```yaml
  - name: route_context
    mode: system
    system_inputs:
      - type: task_queue_context
        source: current_project
        as: active_queue
        exclude_current_task: true
      - type: pr_selection
        source: current_project
        as: selected_pr
    rules:
      - condition: when(context.route_context.active_queue.pending_count > 0)
        next: wait_before_next_scan
      - condition: when(context.route_context.selected_pr.exists == true)
        next: plan_from_existing_pr
```

#### 固定コマンドの input

`type: command`はworkflowに固定した文字列をshellで実行します。以下の許可設定は既定で無効です。projectの明示値はglobalより優先され、projectで未指定の場合はglobalの値を使います。`workflow_command_gates.custom_scripts`とは独立し、無許可のworkflowは読み込み時に拒否されます。

別cloneでも元のproject設定を使います。各実行で許可を解決し、rootと子workflowへ同じ値を渡します。`wait`では設定を読み直しません。詳細は[設定ガイド](configuration.ja.md)を参照してください。

pipeline または対話モードが現在のディレクトリに PR をチェックアウトする場合は、切り替え前の設定から許可を決めます。対話セッションでは Issue に切り替えた後も同じディレクトリでこの許可を使います。PR が追加した project 設定だけでは許可されません。

```yaml
workflow_system_commands:
  custom_scripts: true
```

```yaml
name: approval-command
steps:
  - name: check
    kind: system
    system_inputs:
      - type: command
        as: approval
        command: node scripts/check-approval.mjs
        timeout_ms: 1000
        output: json
    wait:
      until: when(context.check.approval.json.ready == true)
      interval_ms: 1000
      max_retries: 30
      on_timeout: ABORT
    rules:
      - condition: when(context.approval.json.status == "approved")
        next: consume
      - condition: when(true)
        next: ABORT
  - name: consume
    instruction: "承認結果: {context:check.approval.json.status}"
    rules:
      - condition: when(true)
        next: COMPLETE
```

`timeout_ms` は必須で、1～2147483647 の整数です。既定値や無期限指定はありません。`output: json` は省略できます。`cwd` は指定できず、タスクの実行ディレクトリ（worktree ならクローン）で起動します。pipeline と対話モードで同じ動作をします。command は effects には指定できません。

結果には `exit_code`（終了コードを取得できない場合は `null`）、`timed_out`、`stdout`、`stderr` が入ります。`json` は `output: json` を指定し、タイムアウトせず終了コード 0 で JSON を解析できた場合だけ入ります。非ゼロ終了とタイムアウトは rules へ渡す結果です。stdout と stderr の合計が 65536 バイトを超えた場合、起動できない場合、成功時の JSON が不正な場合はステップが失敗し、effects と rules は実行されません。

TAKT は結果の公開や前回の構造化出力の書き込み前に、登録済みの実行用の秘密値を JSON の文字列値とオブジェクトのキーから秘匿します。変換不要なキーの名前は保持します。秘匿後のキーが衝突する場合は、変換不要なキーをすべて先に予約し、`#1`、`#2` の順に接尾辞を付けて未使用の名前を選ぶことで各値を保持します。例えば `fixture-key-token` が登録済みなら `{"fixture-key-token":1,"[REDACTED]":2}` は `{"[REDACTED]#1":1,"[REDACTED]":2}` になります。`stdout` と `stderr` はテキストとして秘匿し、`json` から再生成しません。そのためキーが衝突すると、秘匿済みの `stdout` を解析した結果が `json` と異なる場合があります。

現在の command binding は条件評価時に `context.approval...` とも書けます。既存のステップ名付き scope が同名ならそちらを優先します。保存する値と後続 instruction の参照は `context.check.approval...` の形式です。

TAKT は command のテンプレート展開や引数の追加をしません。直前の応答本文は `TAKT_PREVIOUS_RESPONSE_FILE`、同じ応答に構造化出力があれば `TAKT_PREVIOUS_STRUCTURED_OUTPUT_FILE` で非公開ファイルのパスを渡します。本文がなければ空ファイルを渡し、構造化出力がなければその環境変数は設定しません。スクリプト側でファイルを読み、値を検証してください。ファイルは run の context 配下に保存し、run の成果物として保持します。環境変数はコマンドゲートと同じ基本許可リストと、この2つのファイルパスに限定します。

無通信タイムアウトは適用しません。POSIX では実行期限または中断時にプロセスグループへ SIGTERM を送り、終了しなければ100ms後に SIGKILL を送ります。Windows では `taskkill /T /F` でプロセスツリーを強制終了し、taskkill の完了を待ちます。`wait` は確認ごとにコマンドを実行し直し、各実行に `timeout_ms` を適用します。各確認は同じ直前応答を参照し、次の system step は直前の system 応答を参照します。前回の JSON は引き継ぎません。`wait.max_retries`、`on_timeout`、ステップの計数、`loop_monitors`、元の agent に戻った際のセッション継続は既存の規則に従います。

`effects` はエンジン側のアクションを実行します: `commit_and_push`、`caccia`、`enqueue_task`、`comment_pr`、`sync_with_root`、`resolve_conflicts_with_ai`、`merge_pr`、`close_pr`。各 effect type は 1 step につき最大 1 回しか書けず、結果は `when(effect.<step>.<type>.<field>)` でルーティングします。

```yaml
  - name: prepare_merge
    mode: system
    effects:
      - type: sync_with_root
        pr: "{context:route_context.selected_pr.number}"
    rules:
      - condition: when(effect.prepare_merge.sync_with_root.success == true)
        next: merge_pr
      - condition: when(effect.prepare_merge.sync_with_root.conflicted == true)
        next: resolve_conflicts
```

`merge_pr` の `head_sha` には確認済みコミットを指すテンプレート参照を指定できます。PR のクローンの HEAD がその SHA と一致した場合に、同じ SHA を指定して GitHub にマージを要求します。

`delay_before_ms` は step 実行前に指定ミリ秒だけ待機します。builtin workflow の `wait_before_next_scan` のようなポーリングループに便利です。

system step は agent step の `structured_output` と組み合わせて使います。agent step は `structured_output: { schema_ref: <name> }` を宣言し、`<name>` はトップレベルの `schemas:` マップを参照します。検証済みの出力は rule から `when(structured.<step>.<field> ...)` で、effect からは `{structured:step.field}` で参照できます。`structured_output` 自体は agent step のフィールドであり、system step には宣言できません。

## Output Contracts（レポートファイル）

step はレポートディレクトリ配下にレポートファイルを生成できます。次の3例は別々の指定方法です。

`report_formats` マップの format を参照する例です。

```yaml
output_contracts:
  report:
    - name: 00-plan.md
      format: plan
```

format をインラインで記述する例です。

```yaml
output_contracts:
  report:
    - name: 00-plan.md
      format: |
        # Plan
        ...
```

複数のレポートを出力する例です。

```yaml
output_contracts:
  report:
    - name: 01-scope.md
      format: scope
    - name: 02-decisions.md
      format: decisions
```

Phase 2 では、provider の既存の読み取り専用の設定を使い、レポートの根拠に必要な箇所だけを読みます。今回の Phase 1 実行記録はマスク済み JSONL として保存され、パスとバイト数が渡されます。長い文字列は複数行に分かれているため、検索して周辺だけを参照できます。Phase 2 ではファイルの変更、テスト・ビルドの実行、新しい調査や指摘・判定・計画の追加をせず、Phase 1 の確認実績と Phase 2 で読んだ内容を区別します。最終回答は TAKT がレポートファイルに保存します。Phase 3 ではツールを使いません。

各レポートエントリには `name` と `format` が必須です。任意フィールドが2つあります。

- `use_judge`（デフォルト `true`）— そのレポートを Phase 3 のステータス判定に入力するかどうか。書き出すだけで判定の根拠にしないレポートには `use_judge: false` を指定します。rules の判定が必要な step では少なくとも 1 件の `use_judge` レポートを残す必要があります。
- `order` — report format facet への参照（`format` と同じ方法で解決）で、その内容が Phase 2 のデフォルトのレポート作成指示を置き換えます。format テンプレートだけでは足りない、レポート作成手順のカスタム指示が必要なときに使います。

agent step、`workflow_call`、parallel の親・子 step は同じ workflow 内の別 step が作成したレポートを入力として宣言できます。

```yaml
- name: follow-up-review
  input_reports:
    from_step: remediation
    reports: [fix-plan.md, fix-report.md]
  persona: reviewer
  instruction: |
    次の計画と結果を使って修正後の内容を確認してください。
    計画: {report:fix-plan.md}
    結果: {report:fix-report.md}
```

`reports: all` は指定した step の完了済み実行から全レポートを選びます。選択された並列レビュアーや入れ子の呼び出しで作成された報告も対象です。ファイル名を列挙した場合は一致する公開レポートだけを選び、必須の報告が欠けている場合や名前が重複する場合は失敗します。`{report:filename}` は選択した本文をその位置に展開します。入力側や祖先に同名のレポートがあっても宣言した生成元の本文を使います。`reports: all` が同名の報告を複数選ぶ場合、その名前の `{report:filename}` は曖昧として失敗します。構文で参照しなかった選択済みの報告は agent の Phase 1 指示の末尾へ追加します。選択名は宣言した生成元をまたいで一意でなければなりません。`reports: all` と任意の未実行生成元も含め、placeholder がなくても doctor とランタイムは曖昧な宣言を拒否します。`workflow_call` は入れ子の呼び出し先まで同じ入力を渡します。parallel の親にある宣言は子にも適用されますが、子自身の宣言があればそちらを使います。報告がない場合や呼び出しが未完了の場合、近隣のディレクトリから探さずに失敗します。実行前の経路から入力側へ進む場合に限り `optional_if_unrun: true` を指定してください。入力元の実行前も出力契約にある報告名は予約され、同名の無関係なローカル・祖先の報告にはフォールバックしません。入力元が開始した後は `optional_if_unrun` を適用しません。

次の例では裁定を必須とし、同じ完了実行で計画を作成したときだけ計画も渡します。計画がない場合も名前を予約し、ローカルや親の同名報告は使いません。実行した工程の報告が欠落した場合や同名の生成元が複数ある場合は失敗します。`reports` に文字列で指定した報告は必須です。任意の報告だけを `name` と `optional: true` で指定します。`previous_only` と `select_latest` では必須の報告名を使います。

```yaml
input_reports:
  from_step: remediation
  reports:
    - review-resolution.md
    - name: fix-plan.md
      optional: true
```

`fallback_from_step` は `from_step` が未実行の場合だけ、同じ報告契約を持つ別の step の完了版を選びます。主生成元が開始した後の未完了や欠落は失敗として扱います。`previous_only: true` と自己 step の `from_step` を組み合わせると、今回の実行前に完了した最新のレポートを選びます。前回版がなければ未供給と表示します。`previous_only` には報告名を列挙し、`fallback_from_step` と `optional_if_unrun` は併用しません。

`select_latest: true` を指定すると、`from_step` と `fallback_from_step` のうち最後に開始したステップのレポートを使います。その実行が未完了ならエラーになります。両ステップが直接出力するレポート名を明示してください。`optional_if_unrun` と `previous_only` は併用できません。 後から実行した `fallback_from_step` のレポートを選んだ場合も、`from_step` の直近の実行が完了していれば、その判断を `生成元名/レポート名` で併記します。

実行順の記録がない旧版のrunは元の定義で再開するか、レポートを生成するステップからやり直してください。

複数の生成元は空でない配列で宣言できます。既存の単一オブジェクト形も使用できます。`optional_if_unrun` と `history` は要素ごとに適用します。

```yaml
input_reports:
  - from_step: remediation
    reports: [fix-plan.md, fix-report.md]
    history: {previous: 2}
  - from_step: adjudicate
    reports: [review-resolution.md]
    optional_if_unrun: true
```

`{report:filename}` は現在のレポートを UTF-16 のコード単位で8,000文字まで展開します。超過時は先頭の本文と省略表示に加え、展開したバージョンを固定した正確なパスを渡します。続きはそのパスから読んでください。完了済み実行の固定版パスと実行識別は本文の長さにかかわらず渡します。自動追加する現在のレポートにも同じコード定数を適用し、YAML では設定できません。

`history: {previous: N}` は、同じ生成元・実行系列から、現在のレポートに対応する実行を除いて完了済みの過去の実行を最大 N 回選びます。N は非負の安全な整数で、0なら過去の実行を選びません。`{report_history:filename}` は本文を含まない一覧を古い順に展開します。各行には実行の識別情報、順序、完了状態、生成元、固定したバージョンのパスを示します。同じ実行の計画と報告には共通の識別情報を使います。

実行記録のない旧runでも完了した公開レポートの本文は渡します。その場合は元の完了実行の固定版と実行IDを未供給と表示します。長文のために作るパスは今回の入力用snapshotと表示し、元の実行で固定した版とは区別します。

選択した全行を渡し、別の件数上限は設けません。履歴不足・未完了・報告欠落を明示し、別の実行や古いバージョンでは補いません。並列・入れ子・再開でも実行の識別情報とバージョンを保持します。実行記録のない旧 run の履歴は取得不能とし、日時から推定しません。参照されなかった宣言済み履歴も自動追加します。

履歴を指定した入力には現在版の実行記録も付けます。開始・完了順序は同じ実行系列で共有する番号です。呼び出し単位の実行識別に加え、個々の報告を作った生成元の開始・完了順序を示すため、修正完了後に検証が始まったかを比較できます。取得できない順序は取得不能と表示します。

`loop_monitors[].judge.input_reports` は同じ形と履歴指定を受け付けます。各 `from_step` は監視対象の `cycle` 内に限定し、範囲外なら doctor とランタイムが拒否します。宣言がある judge には `Report Directory`、現在のレポートの本文、履歴を同じ展開規則で渡します。宣言がない judge の入力は維持します。

## Step レベルのプロバイダープロモーション

workflow の promotion は `runtime.yaml` で選択された target ladder だけを進めます。各エントリは厳密に `{at: N}` でなければならず、provider、model、provider options、condition はロード時に拒否されます。各段階の実行設定は `runtime.yaml` に記述してください。

```yaml
steps:
  - name: review
    persona: reviewer
    promotion:
      - at: 3
      - at: 6
```

一致した回数に応じて runtime target の ladder の次の段階が選択されます。

promotion は並列サブ step ではサポートされません。

## Step オプション

| オプション | デフォルト | 説明 |
|--------|---------|------|
| `description` | - | その step が何をするかを書く自由記述の説明。通常の step、`workflow_call`、静的な `parallel` のサブ step では任意。dynamic parallel の `pool` の候補では必須で、候補の役目として selector に渡す |
| `selection_hint` | - | dynamic parallel の `pool` の候補だけに指定できる任意項目。役目だけでは選び方が決まらない候補に、選ぶ基準を書く。selector は `description` と `selection_hint` の両方を見る。ほかの step やサブ step に書くとロード時にエラーになる |
| `persona` | - | persona キー（section map、または bare 名で project → user → builtin の順に解決）またはファイルパス |
| `persona_name` | - | ログやプロンプト用の表示名。`provider_routing.personas` には影響しない |
| `session_key` | - | 通常の agent step と parallel sub-step の明示セッションキー。実行時キーには解決済み provider が付く。空文字・空白のみは無効 |
| `session` | `continue` | 通常の agent step と parallel sub-step のセッション扱い。`continue` は worktree のクローンでも同一 run 内の同じ persona・provider・model の保存済み session を resume する。別クローンやプロジェクト直下の session は使わない。retry・requeue・instruct などで既存クローンの新しい試行を始める場合は各 persona を新規で開始し、その試行の後続 step では新しい session を継続する。provider fallback では保存済み session を resume しない。`refresh` は resume せず開始し、`compact` は resume 後に Phase 1 前だけ provider へ圧縮を依頼する。report phase / status phase 前には圧縮しない。圧縮 capability がない provider ではそのまま続行し、圧縮失敗時は Phase 1 を実行せず、保存済み session を破棄する |
| `requires_user_input` | `false` | 通常の agent step がユーザー入力待ち可能であることを示す。system step、workflow-call step、parallel parent step では指定不可。`requires_user_input: true` の step は agent 実行前から interactive mode と user input handler が必須で、未設定の場合はその agent を実行せず workflow を abort する。実際の入力待ちは一致した rule 側の `requires_user_input: true` でのみ発生する |
| `tags` | - | config の `provider_routing.tags` に一致させる順序付き routing tag |
| `policy` | - | policy キーまたはキー配列（section map、または bare 名で project → user → builtin の順に解決） |
| `knowledge` | - | knowledge キーまたはキー配列（section map、または bare 名で project → user → builtin の順に解決） |
| `instruction` | - | instruction キー・インライン文字列、またはそれらを並べた空でない配列。facet 参照は section map、または bare 名で project → user → builtin の順に解決 |
| `edit` | - | step がプロジェクトファイルを編集できるか (`true` / `false`)。TAKT が Codex の権限を管理する場合、明示した `false` は Phase 1 の書き込みを禁止し、通信可否は `network_access` で別に制御する |
| `companion` | - | 解決済み runtime profile を使う Companion reviewer を通常 agent step または Team Leader step で実行（[Companion レビュアー](#companion-レビュアー)参照） |
| `completion_retry` | - | 必須の `retry_instruction` facet と任意の再試行上限を持つ object でレビュー網羅性確認を有効化 |
| `pass_previous_response` | `true` | 前の step の出力を `{previous_response}` に渡す |
| `capabilities` | - | provider option preset の名前またはリスト。tool、network、sandbox、skills などの能力だけを指定し、provider / model は選択しない |
| `mcp_servers` | - | step ごとの MCP サーバー設定 (stdio / HTTP / SSE) |
| `allow_git_commit` | `false` | step 指示内での `git add` / `commit` / `push` を許可。デフォルトは禁止（1 PR = 1 タスクを保つため） |
| `required_permission_mode` | - | 最低限の権限モード: `readonly`, `edit`, `full` |
| `output_contracts` | - | レポートファイル設定（name, format） |
| `quality_gates` | - | agent step 完了 gate。文字列は AI 向け指示、`type: command` は互換性のために残す legacy 機械検査 |
| `machine_checks` | - | 外部定義の決定論的検査。required/advisory、実行条件、証跡、上限付き再試行を指定 |

Phase 1 では空応答と provider error に対する既存の回復を維持します。`session_continuation_unsupported` で継続を拒否された場合は保存済みセッションを破棄し、新しいセッションで1回再送します。初回を含む最大3回の上限は変わりません。この再送も失敗した場合は completion retry や companion 修正中でも以前の成功応答へ戻さず、エラーで終了します。`session_verification_failed` と `credential_binding_changed` はこの再送の対象外です。通常 step と並列 sub-step に同じ規則を適用し、成功した兄弟の結果は保持します。

新しいセッションへの回復プロンプトには前回の失敗理由、観測したツール名とイベント種別ごとの回数、進捗メモの有無を添えます。ツールイベントは作業完了の証拠ではなく、観測がないことも未実行の証拠にはなりません。メモや前回のツール結果がなくても現在の状態を確認し、完了済みの作業や副作用を繰り返さずに残作業を続けます。再送開始と引き継ぎ失敗はログに記録します。空でない正常応答の処理は変わりません。

`completion_retry` には object を指定して有効にします。省略すると無効です。object には instruction facet `retry_instruction` が必須で、元の reviewer instruction の scope や権限を変えずにレビューの不足を補う方法を記述します。

`min_retry` は `4` 以下の任意の非負整数、`max_retry` は任意の非負整数で、再試行回数を指定します。`max_retry` を省略した場合の既定値は内部の上限である `4`（`min_retry` は `0`）です。この場合、`min_retry` を満たした後は completion judge が `complete: true` を返すと早期に停止し、不完全な結果が続く間はその上限まで再走査します。`max_retry` を明示した場合はその値が優先され、`4` を超える非負整数も指定できます。`true`、`false`、文字列、空 object、`mode` などの未対応 field は拒否されます。

成功した各 reviewer response は、新しいセッションの completion judge が実際の元 reviewer instruction、task、scope、evidence、report と照合します。judge は解決済みの runtime profile で実行し、reviewer の再試行では同じ reviewer session を継続します。judge が利用不能な場合は `min_retry` に関係なくこの確認処理を直ちに停止し、reviewer の再試行が失敗した場合は、再試行回数が残っている間だけやり直します。

最終的に失敗した場合は最新の有効な reviewer response を保持し、参考情報として Phase 2 専用の診断を出力します。不完全判定のまま再試行上限に達した場合は、`max_retry_reached` 診断に残りの `missingObligations` を保持します。

`review_completion` は deprecated alias として引き続き受理されます。`completion_retry` と同時には指定できません。

workflow YAML では provider と model を指定できません。runtime profile と routing は `runtime.yaml` から解決され、CLI と環境変数による上書きも引き続き利用できます。削除されたフィールドを workflow に書くと、読み込み時に `runtime.yaml` への移行先を示す設定エラーになります。

実効ツール一覧は設定値より狭くなる場合があります。`edit: false` の場合、または step に `output_contracts` があり `edit: true` ではない場合、TAKT は provider 呼び出し前に `provider_options.*.allowed_tools` からファイル編集系 tool を除去します。Claude 系 provider ではカンマ区切り entry を atomic な tool spec に正規化し、`(` より前の canonical tool 名で判定します。`Edit`、`Write`、`Apply_Patch`、`Patch` は除去しますが、`Bash` と `Bash(...)` は残します。OpenCode も `edit`、`write` などの編集系 tool を除去し、`bash` は残します。Pi の `edit: false` と `readonly` mode の既定ツールには `bash` が含まれ、`edit` と `write` は含まれません。同じ read-only フィルタは`part_edit: false` または継承された `edit: false` などにより part の実効 edit 設定が false の場合の `team_leader.part_allowed_tools` にも適用されます。

Pi provider は generic な `Read`、`Glob`、`Grep`、`Edit`、`Write`、`Bash` 名を Pi SDK tool へ変換します。Pi は TAKT の MCP server と structured output に対応しません。step-level の MCP 設定は drop され、session-level の MCP 設定は対応 provider が必要です。`max_turns` は Pi call で無視します。

TAKT が Codex の権限を管理する場合、明示した `edit: false` は解決済みの permission mode にかかわらず Phase 1 の書き込みを禁止します。`network_access: true` なら通信を許可する読み取り専用の権限プロファイルを渡し、それ以外は `read-only` sandbox を使います。`permission_control: codex` では `edit: false` でも書き込み可否と通信可否を Codex 側の設定に委ねます。team leader の part（`part_edit` または `edit` の継承）、parallel の各 sub-step、`workflow_call` の子 workflow の各 step にも、それぞれの実効 `edit` 設定が適用されます。Phase 2 と `strict-readonly` で動く TAKT の内部呼び出し（隔離された構造化呼び出しなど）は権限の委譲時も TAKT が管理します。`readonly_permission_base` の指定が無いときは `read-only` sandbox を使い、指定があるときは継承元を読み取り専用・通信なしにした権限プロファイルを使います。共通の権限解決とほかの provider の動作は変わりません。詳細は [Codex の permission control](./configuration.ja.md#codex-の-permission-control-permission_control) を参照してください。

TAKT が権限を管理する Codex 呼び出しは、書き込み可能な step と新規・再開セッションにも `--ignore-rules` を渡します。利用者・プロジェクトの execpolicy `.rules` によるサンドボックスの制限回避を防ぐためです。権限を Codex に委譲した呼び出しはルールを維持しますが、Phase 2 と `strict-readonly` で動く TAKT の内部呼び出し（隔離された構造化呼び出しなど）は常にルールを無効にして書き込みと通信を禁止します。Phase 2 とこれらの内部呼び出しで選択した `config_profile` は `--ignore-rules` と併せて適用されます。`readonly_permission_base` を指定した場合は、さらに `--sandbox` を渡しません。

## Workflow レベルの設定

workflow のトップレベルフィールドは実行全体の挙動を制御します。

### `max_steps`

run 全体で実行できる回数を制限します。正の整数か、無限ループとして動かす workflow（builtin の `auto-improvement-loop` など）向けの `infinite` を指定します。ルート workflow で定義し、そこから呼ばれるすべての workflow で共有します。callable なサブワークフローは独自の `max_steps` を宣言できません。

```yaml
max_steps: infinite
```

### `schemas`

`structured_output.schema_ref` のキーを structured output スキーマ名に対応づけるマップです。各名前は project `.takt/schemas/`、`~/.takt/schemas/`、同梱の `schemas/` ディレクトリの順で `<name>.json` に解決されます。マップにない `schema_ref` はそのままスキーマ名として使われます。

```yaml
schemas:
  followup-task: followup-task
  pr-followup-task: pr-followup-task
```

### provider routing と自動 routing

`auto_routing`、provider/model の既定値、provider options、routing は `runtime.yaml` で設定します。既存の `config.yaml` legacy mode と CLI・環境変数による上書きも引き続き利用できます。`rate_limit_fallback` は legacy の `config.yaml` 設定として残ります。これらは workflow YAML には書けません。workflow YAML で provider に関係する能力を指定するには `capabilities` だけを使います。

### 削除された workflow 実行設定

`workflow_config.provider`、`workflow_config.model`、`workflow_config.provider_options`、step の `provider` / `model` / `provider_options`、`loop_monitors.judge` の provider 設定、`workflow_call.overrides` は拒否されます。実行設定は `runtime.yaml` へ移してください。`workflow_config.runtime.prepare` の process 準備ブロックは引き続き利用できます。

### `capabilities`

`capabilities` には、step の能力（ツール許可リスト・network access・sandbox・skills）を指定する provider-options プリセットを1つ以上、名前で指定します。`provider_options` の参照専用形で、値にはプリセット名か名前のリストだけを使えます。inline の options block は書けません。受理されるのは能力を指定する項目（`allowed_tools` / `network_access` / `sandbox` / `skills`）だけです。品質やマシン固有の項目（`effort`、`base_url`、`guards` など）を含むプリセットは読み込み時にエラーになるため、これらの設定は `runtime.yaml` に置きます。

このキーは workflow トップレベル（全 step の既定）、step、parallel サブステップの3箇所に書けます。step 自身の `capabilities` は workflow 既定を丸ごと置き換えます。リストは左から右へマージされ、同じ項目を宣言している場合は後のプリセットが優先されます。

```yaml
capabilities: readonly

steps:
  - name: implement
    capabilities: [edit, enable-skills]
```

プリセットの解決は `provider_options.extends` と同一です（project → global → builtins、repertoire package スコープ対応）。同梱プリセットは `readonly`（読み取り・検索・シェル・Web 検索 + network access）、`edit`（`readonly` + ファイルの作成・編集）、`enable-skills`（Codex の repo/user skills）です。未解決の名前は fail fast します。`system` / `workflow_call` step は `capabilities` を拒否します。


### `repository_identity`

`repository_identity: true` は、clone で動くタスク（`worktree: true`）で `gh` と `glab` にプロジェクトのリポジトリを伝えます。clone には読める `origin` リモートがないためです。TAKT はこの workflow のエージェントのステップ、コマンドの品質ゲート、system の `command` 入力に `GH_REPO` または `GITLAB_REPO` を渡します。リモートや認証情報は追加しません。

```yaml
repository_identity: true
```

既定は無効なので、リポジトリを操作しない workflow には何も渡しません。判断は workflow ごとです。呼ばれた workflow は、呼び出し側の宣言を受け継がず、自身の宣言も失いません。プロジェクトルートで動くタスクには渡さず、利用者が自分で設定した変数は上書きしません。変数やホストの規則、GitHub / GitLab の検出は [clone でのリポジトリの指定](configuration.ja.md#clone-でのリポジトリの指定) にあります。


### `workflow_config.runtime`

workflow 実行前に走る prepare スクリプト。ビルトインプリセットの `node` / `gradle` は常に許可されます。カスタムスクリプトパスを使うには config 側で `workflow_runtime_prepare.custom_scripts: true` を有効にする必要があります。

```yaml
workflow_config:
  runtime:
    prepare: [node, gradle, ./custom-script.sh]
```

`node` / `gradle` プリセットはキャッシュと一時ディレクトリを分離しますが、ランタイムのインストールやバージョン選択は行いません。カスタムスクリプトは `KEY=value` または `export KEY=value` を標準出力へ書くことで、`PATH` を含む環境変数を後続の provider 実行へ渡せます。

`runtime.prepare` を設定しても、タスク範囲のコード変更では解消できない環境要因により必須の検証を実行できない場合、組み込みの supervise workflow は `BLOCKED` として中断します。検証不能を実装不具合として修正ループへ戻しません。

### `loop_monitors`

step 間の循環パターン（例: `review` → `fix` → `review` の無限ループ）を検出し、進捗があるかを AI に判定させます。

```yaml
loop_monitors:
  - cycle: [review, fix]
    ignore_steps: [verify]
    threshold: 3
    judge:
      persona: supervisor
      instruction: "fix ループに進捗があるかを評価してください..."
      rules:
        - condition: "進捗あり"
          next: fix
        - condition: "進捗なし"
          next: ABORT
```

`ignore_steps` はサイクル照合から中間 step を除外します。任意回数の検証・再修正 step を含む論理サイクルを監視するときに使用します。`cycle` に含む step と同じ step は指定できません。

`loop_monitors.judge` では provider、model、provider options を指定できません。設定済みの場合は runtime target `provider.targets.internal_agents.loop-judge` を使用し、未設定なら通常の runtime routing とトリガー元 step の fallback を使用します。

loop-monitor judge は常に新しい provider session で実行されます。そのため `loop_monitors.judge` では `session_key` を指定できません。

rate-limit fallback も `runtime.yaml`（または既存の global/project `config.yaml` legacy mode）で設定します。workflow YAML には記述できません。

### `subworkflow`

その workflow を「親 workflow の `workflow_call` からパラメータを受け取るサブワークフロー」として宣言します。サブワークフローは workflow 選択 UI には現れません。

```yaml
subworkflow:
  callable: true
  visibility: internal
  params:
    impl_knowledge:
      type: facet_ref[]
      facet_kind: knowledge
      default: []
    supervisor_persona:
      type: facet_ref
      facet_kind: persona
      default: supervisor
    reviewer_suite:
      type: workflow_ref
      default: peer-review-suite-base
```

builtin callable workflow では、call tree 全体で実行できる回数を root workflow で定めるため `max_steps` を省略します。同じ実装を直接実行できるようにもしたい場合は、standalone の root wrapper に `max_steps` を指定し、callable child は `workflow_call` から呼び出します。

callable workflow の facet parameter は `facet_ref` / `facet_ref[]` と、`policy` / `knowledge` / `instruction` / `persona` / `report_format` の5種の `facet_kind` を使います。呼び出す callable workflow を表す `workflow_ref` parameter には `facet_kind` を指定せず、`call: { $param: reviewer_suite }` の形で利用できます。`facet_pool_ref` parameter も `facet_kind` を指定せず、callable child のトップレベル `facet_pools` map にある pool 名の scalar を表します。`dynamic_facets.pool: { $param: implementation_pool }` の形で使用できます。`companion_ref[]` parameter も `facet_kind` を指定せず、`companion: { $param: implementation_companions }` の形で通常の agent step または Team Leader step の固定 companion 配列を表します。空配列は `companion` を省略し、残存する未引用の `companion.*` state 参照を拒否します。literal な空 companion は許可しません。default は省略可能です。`facet_ref[]` の引数と default には空配列を指定でき、任意の追加 facet を表現できます。`policy` / `knowledge` では固定参照と scalar/list parameter を混在でき、list parameter は field の記載順を保ってその位置へ平坦化されます。`facet_pool_ref` の必須引数未設定、配列などの型不一致、child-local でない pool、未展開 `$param` は実行前に fail-fast し、暗黙の pool fallback はありません。`companion_ref[]` の配列以外の引数、未宣言参照、未知の companion 定義も実行前に fail-fast します。parameter は `workflow_call.args` を通じてさらに下位へ渡すこともできます。

`instruction` も空でない順序付き配列を受け付け、facet 参照とインライン文字列を混在できます。`facet_ref` / `facet_ref[]` parameter は配列要素に指定でき、`facet_ref[]` はその位置へ平坦化した後、解決済み要素を `\n\n---\n\n` で結合します。

## 例

### シンプルな実装 workflow

```yaml
name: simple-impl
max_steps: 5

personas:
  coder: ../facets/personas/coder.md

steps:
  - name: implement
    persona: coder
    edit: true
    required_permission_mode: edit
    capabilities: edit
    rules:
      - condition: Implementation complete
        next: COMPLETE
      - condition: Cannot proceed
        next: ABORT
    instruction: |
      指示された変更を実装してください。
```

### レビュー付きの workflow

```yaml
name: with-review
max_steps: 10

personas:
  coder: ../facets/personas/coder.md
  reviewer: ../facets/personas/architecture-reviewer.md

steps:
  - name: implement
    persona: coder
    edit: true
    required_permission_mode: edit
    capabilities: edit
    rules:
      - condition: Implementation complete
        next: review
      - condition: Cannot proceed
        next: ABORT
    instruction: |
      指示された変更を実装してください。

  - name: review
    persona: reviewer
    edit: false
    capabilities: readonly
    rules:
      - condition: Approved
        next: COMPLETE
      - condition: Needs fix
        next: implement
    instruction: |
      実装をコード品質とベストプラクティスの観点でレビューしてください。
```

### step 間でデータを渡す

```yaml
personas:
  planner: ../facets/personas/planner.md
  coder: ../facets/personas/coder.md

steps:
  - name: analyze
    persona: planner
    edit: false
    capabilities: readonly
    rules:
      - condition: Analysis complete
        next: implement
    instruction: |
      このリクエストを解析し、計画を立ててください。

  - name: implement
    persona: coder
    edit: true
    pass_previous_response: true
    required_permission_mode: edit
    capabilities: edit
    rules:
      - condition: Implementation complete
        next: COMPLETE
    instruction: |
      次の解析結果に基づいて実装してください:
      {previous_response}
```

## Companion レビュアー

agent step または Team Leader step に `companion` を指定すると、読み取り専用のレビュアーを追加できます。名前の配列で固定レビュアーを指定するほか、object 形式では固定レビュアー、候補 pool、moderator を組み合わせられます。同時に実行するレビュアーは最大3名です。利用するには `runtime.yaml` で `companion.enabled: true` を設定します。

```yaml
- name: implement
  persona: coder
  companion:
    fixed: [security-reviewer]
    pool: [design-reviewer, frontend-reviewer]
    moderator: adjudicator
  rules:
    - condition: implementation complete
      next: final-review
```

レビューの時期は `companion.review_mode` で設定します。既定の `completion` は実装エージェントの応答が完了した後、workflow が次へ進む前にレビューします。`live` は実行中の変更や commit を検知し、静穏時間・強制発火・完了時にもレビューします。設定先は global または project の `runtime.yaml` です。

修正の進め方は `companion.fix_policy` で設定します。既定の `single` では採用された指摘を実装エージェントへ渡し、修正の機会を最大1回設けます。修正後の再レビューは行いません。`loop` では新たに採用される指摘がなくなるまでレビューと修正を繰り返します。`loop` にラウンド上限はありません。実装エージェントは指摘の妥当性を判断し、対応しない場合は理由を説明できます。`review_mode` と `fix_policy` は step ごとには設定できません。

Team Leader step では各 part の応答後にレビューし、part の作業を終えた後に Team 全体もレビューします。`single` で Team 全体の指摘が採用された場合は修正作業を最大1回行います。`loop` では Team 全体のレビューと修正を、新たに採用される指摘がなくなるまで繰り返します。

Companion の指摘と失敗は参考情報として扱われます。workflow の遷移は通常の条件と Phase 3 の判定で決まり、ルールから `companion.*` state は参照できません。moderator を指定した場合は、各レビューで提出された指摘の採否を判定します。採用した指摘は `.takt/runs/{run}/companion/{step}/{companion}.jsonl` に記録されます。修正 follow-up が通常のプロバイダエラーで失敗した場合は、最後に成功した実装エージェントの応答で step を続けます。利用者が中断した場合は実行を停止します。

Companion 定義は `.takt/companions/`、`~/.takt/companions/`、`builtins/{language}/companions/` の順に探します。定義には `name`、`description`、facet 参照（`persona`、`policy`、`knowledge`、`instruction`）、正の整数の `interval_ms` を指定できます。`interval_ms` の上限は `2,147,483,647` です。

## ベストプラクティス

1. イテレーション数を妥当に設定します。開発系 workflow では 10〜30 程度が一般的です。
2. レビュー step では `edit: false` を指定し、レビュアーによるコード変更を禁止します。Codex への権限委譲時は Codex 側でも書き込みを禁止します。
3. ログを読みやすくするため、わかりやすい step 名を使います。
4. workflow は単純な構成から始め、複雑にしながら段階的にテストします。
5. `takt eject <workflow>` でビルトイン workflow をコピーし、編集してカスタマイズします。

## PR 状態取得と system step の待機

修正・マージ実行では、待機対象を push 後の head SHA と照合し、マージにもクローンの最新 head SHA を `--match-head-commit` で渡します。CI 確認後に PR の head が変わった場合も別の commit をマージしません。このオプションの仕様は [GitHub CLI の公式マニュアル](https://cli.github.com/manual/gh_pr_merge)を参照してください。

`pr_status` input に `source: current_pr` を指定すると、対象 PR の `number`、`headSha`、`ci.finished`、`ci.passed`、`mergeable`、`mergeStateStatus`、`reviewDecision`、`merged` を取得できます。CI の check と status がすべて決着するまで `ci.finished` は `false` です。CheckRun の SUCCESS・NEUTRAL・SKIPPED と StatusContext の SUCCESS を成功として扱います。チェックがまだない場合も待機します。

PR 状態の取得は1回あたり15秒で期限切れになります。`wait` 中に期限切れになった試行は `max_retries` に数えられ、次の取得を待ちます。CLI が失敗した場合や不正な応答を返した場合はエラーになります。

```yaml
- name: wait_ci
  mode: system
  system_inputs:
    - type: pr_status
      source: current_pr
      as: status
  wait:
    until: 'when(context.wait_ci.status.ci.finished == true)'
    interval_ms: 15000
    max_retries: 120
    on_timeout: comment_timeout
  rules:
    - condition: when(true)
      next: evaluate
```

`wait` は system step に指定します。`until` は `when(...)` 条件、`on_timeout` は期限切れ後の遷移先です。初回はすぐに状態を取得し、その後は既定で15秒ごとに最大120回再取得します。待機間隔の合計は30分で、状態取得にかかる時間が別に加わります。`interval_ms` は `2,147,483,647` 以下の正の整数、`max_retries` は0以上の整数で指定します。条件が成立すると effect を1回実行し、再取得の上限に達すると `on_timeout` へ進みます。CI 以外の system input にも使えます。

`commit_and_push` effect は `pr` を受け取り、対象 PR のクローンで修正を commit して head remote に push します。変更がなければ commit は作りません。失敗時は `success: false` と `error` を返します。`sync_with_root` と `resolve_conflicts_with_ai` も同じクローンで実行します。

fork の脅威検査は merge コマンドが本体 workflow の前に実行します。番号指定と自動起動でも検査し、同一リポジトリの PR では省略します。機械的検出、AI の疑わしい判定、差分上限超過や未判定は理由を PR にコメントして本体を開始しません。Git の取得・push と provider のツールは通常の設定を使用します。

`merge-review` は `review` と Caccia 効果を実行し、CI の結果と評価を PR にコメントします。`merge-review-fix` は同期し、AIで競合を解消した場合は初回・再同期とも `review-fix` を実行します。競合のない同期ではフルレビューを呼ばず、共通の push、Caccia 効果、CI とレビュー状態の確認、マージへ進みます。レビューが失敗した場合は理由をコメントして停止します。CI失敗では後述の回復処理へ進みます。

`takt merge` の既定である `merge-review-fix-simple` は、PR とベースブランチを同期します。競合のない同期ではフルレビューを呼ばずpushへ進み、AIで競合を解消した場合は初回・再同期とも `review-fix-simple` を実行します。情報収集後は1体の読み取り専用レビュアーが変更に応じたファセットで確認します。指摘は別ステップで裁定し、修正計画・修正・完了検証を経て再レビューします。レビュー経路では要件の最終確認まで行い、その後は共通経路で変更を push し、Caccia 効果が返す head の CI と GitHub のレビュー・マージ可能状態を確認してマージします。子 workflow の失敗ではマージせず、結果を PR にコメントします。CI失敗では後述の回復処理へ進みます。並列の専門レビューを使う場合は `merge-review-fix` を選べます。

`merge-prepare` と `merge-review-fix-simple` の同期後レビューはPRの累積差分全体とベース側の追加変更を調べます。競合解消の誤りや両側の変更を組み合わせて生じた不具合は、非競合ファイルも含めて修正します。ゴールの受入条件・制約やPR全体の修正依頼に照らし、PRで生じた退行や実装漏れがあれば、同期前からの問題も同じ修正計画に含めます。同期だけに修正を限定した場合や、ゴールもPR全体の修正依頼もない場合は同期による破損だけを直します。対象外の問題は理由を記録して持ち越します。競合のない同期では引き続きレビューを省略します。

### CI成功済みPRのレビュー

`merge-review-ci` は明示指定時だけ動くworkflowです。先頭のsystem stepで既存 `pr_status` を読み、`merge.ci` に従って `workflow_call` で既存 `merge-review` を呼ぶか判定します。既定の `auto` では初回判定で待機・再試行せず、CI成功または確認済みのCI対象なしの場合にレビューへ進みます。未完了・失敗・不在を確認できていないチェック0件の場合はレビュー・Caccia・評価コメントを実行せず `COMPLETE` になります。CI成功の定義は既存処理と同じで、`SUCCESS`・`NEUTRAL`・`SKIPPED` を含みます。

`merge.ci: wait` ではチェック0件を含む未完了CIを15秒間隔で最大120回再取得します。成功後は既存レビューへ進み、失敗確定時はレビューやコメントを実行せず `COMPLETE` になります。待機上限に達すると `ABORT` で終了します。`merge.ci: skip` ではチェックの有無や結果にかかわらず、事前判定で待機せずレビューへ進みます。

```bash
takt merge 123 --workflow merge-review-ci
takt merge --workflow merge-review-ci
takt merge --workflow merge-review-ci --include-forks
```

コード変更・commit・push・マージを行わずレビューとコメントだけを実行するには、既存の `.takt/config.yaml` に次を設定します。

```yaml
caccia:
  enabled: false
```

事前判定の後は、既存 `merge-review` がレビュー・Caccia・その後のCI確認・評価と `TAKT evaluation: approved={true|false}. {reason}` 形式のコメントを担当し、子の `COMPLETE` または `ABORT` をそのまま返します。workflow開始前のfork選択と脅威検査は変わりません。バッチでは包含指定がないforkを除外し、番号指定では選定条件を省略しても脅威検査を実行します。拒否時の既存停止コメントも維持します。`merge-review`・`merge-review-fix`・`merge-review-fix-simple` の直接実行時の動作と既定値は保持します。

### CI回復の入力と効果

`merge-review-fix` と `merge-review-fix-simple` はCI待ち後に `CONFLICTING` を検出すると、ベースブランチを取り込み直して必要な競合解消を行います。初回・再同期とも、競合のない同期ではフルレビューを呼ばず、push → Caccia → 新しいHEADのCI待ち → マージ判定へ進みます。AIで競合を解消した場合は、毎回レビュー・修正を経てからpushします。`BEHIND` だけなら取り込み直さず、レビューなどの既存条件を確認してマージを試みます。取り込み直しは `max(2, 実行時並列数 - 1)` 回までです。並列数2・3では2回、4では3回となり、初回の同期は数えません。CLIの `--concurrency` を含む実行時並列数をタスクへ保存し、Requeue・Retryでも使います。上限に達しても競合が続く場合は理由をPRへコメントしてABORTで終了し、マージしません。CI修正・再実行の使用済み回数は取り込み直し後も保持します。

再実行直前に現在のPR HEADを取得し、証拠のHEADと異なる場合は再実行を拒否します。受付後にHEADが変わった場合も待機を抜け、元HEADの失敗チェックとログを保持して不一致理由をコメントしてからABORTします。`pr_status`のsystem inputは`rerunHeadChanged`と`rerunHeadChangeReason`を常に返します。通常のpollingでは`false`と空文字列になります。run・repository・attemptの検証は引き続き適用されます。

`comment_pr`には任意の`body_format: plain_text`を指定できます。補間済みの本文全体をコードブロックで囲み、区切りのバッククォートは本文中の最長の連続列より長くします。CI回復の停止・push失敗コメントでこの形式を使い、チェック名・job名・調査要点・エラーを文字として表示します。未指定の場合は従来どおりMarkdown本文を渡します。

回復用の`pr_ci_failure`は`source: current_pr`とHEADの完全なstate参照`head_sha`を受け取ります。`number`、`headSha`、`complete`、run・attempt・jobとログ本文を含む失敗`checks`、取得不能理由`unavailable`、`fixRounds`、`rerunCount`、コメント用の文字列`details`を返します。同じ失敗runで実行途中に取り消され`--log-failed`が空のjobは、当該jobに失敗stepがなく（全stepのconclusionが`success`・`cancelled`・`skipped`・`neutral`のいずれか）、兄弟jobの失敗完了時刻が当該jobの開始から完了までの間にあり、当該jobのCheck Run注釈でfail-fast取消が確認でき、かつその兄弟jobの失敗ログを取得できている場合に限り、`cancelledBySibling: true`を付けて`checks`に残し、証拠の欠落には数えません。それ以外で原因を確認できない取消は引き続き`unavailable`に残ります。commit statusや外部サービスのcheckなど、Actionsのログがない失敗は`external`に並べます。これらは失敗のまま扱いますが、ほかのcheckの証拠を不完全にはしません。`complete`が`false`になるのは、あるはずの証拠が`unavailable`に入った場合と、判断できるActionsのcheckが1つもない場合です。`rerun_ci` effectは`pr`と失敗証拠の完全参照`failure`を受け取り、証拠が揃っていて調査が外部要因と判断した場合だけ失敗runを重複なく1回再実行します。結果の`rerun`にはPR・HEAD・再実行前のattemptを保持します。その完全参照を`pr_status.rerun_from`へ渡すと新attemptを待機します。再実行stepの実行前はこの任意参照が通常のpollingを保持します。回数は同じworkflow実行が所有します。

### Caccia システム効果

GitHub では開始時の head を照合してから、`coderabbitai` が開始した未解決スレッドを確認します。対象スレッドがなければレビューを待たず、`skipReason: no_review_threads` の `skipped` を返します。マージ用 workflow は `wait_ci` へ進み、返された head の CI 完了を待ちます。対象スレッドがある場合は既存の指摘対応を実行します。単独の `takt caccia` と PR 公開後の自動 Caccia は初回レビューを待ちます。

組み込みのマージ・レビュー workflow は `pr_status.recheck_caccia_from` に Caccia のステップ名を指定します。そのステップの結果が `success` または `no_review_threads` で、同じ head の CI が成功して次に進める状態なら、未解決スレッドを再確認します。`hasLateCodeRabbitReviewThreads` が `true` なら Caccia に戻り、Caccia が push した場合は新しい head の CI を待ちます。

再確認の照会が期限切れになった場合は、CI 待機の再試行枠内で取得し直します。スレッドの照会中に head が変わった場合は PR 状態を再取得します。PR 状態に旧 head が残っている間も、CI 待機の再試行枠内で取得し直します。

この効果は `takt merge` または `enqueue_task mode: from_pr` のタスクが持つ、対象 PR と一致した隔離クローンの実行文脈を必要とします。`pr` は正の整数または完全なテンプレート参照です。通常文字列に埋め込んだ参照は受理しません。既存の `caccia.enabled`、`wait_timeout_ms`、`max_iterations`、`workflow` を読みます。無効・未設定なら CodeRabbit のレビューを待たずにスキップします。単独の `takt caccia <PR>` は `enabled` に関係なく利用できます。

GitHub での実行前には PR head と開始時のクローン HEAD を照合します。不一致なら2秒間隔で PR 情報を再取得し、取得時間を含めて最大60秒待ちます。PR 情報の取得中に異なる head を観測した場合も同じ期限内で再取得します。期待 SHA と一致した場合だけ続行し、期限まで不一致なら期待 SHA と最後に観測した SHA を含む `error` を返します。最後の観測が不整合だった場合は食い違った両方の SHA も示します。PR の識別情報変更、認証失敗など他の取得例外、中断は直ちに失敗とします。実行文脈と push 記録先がある場合はスキップ記録前にも同じ照合を行うため、無効・未設定でも GitHub head の反映を待つことがあります。この固定の反映待ちは `wait_timeout_ms` によるレビュー待機とは別です。非 GitHub のスキップ照合と実行終了後の head 検証には、この待機を追加しません。

```yaml
  - name: caccia
    mode: system
    effects:
      - type: caccia
        pr: "{context:identify.pr.number}"
    rules:
      - condition: when(effect.caccia.caccia.success == false)
        next: error_comment
      - condition: when(effect.caccia.caccia.outcome == "limit")
        next: limit_comment
      - condition: when(true)
        next: wait_ci
```

正常結果は `success: true`、`failed: false` と `outcome`（`success` / `skipped` / `limit`）、`headSha`、`unresolvedCount`、`skipReason`、`reason` を含みます。該当しない理由は `null` です。条件では `effect.<step>.caccia.*`、テンプレートでは `{effect:<step>.caccia.<field>}` から参照します。`skipReason` は `config_disabled`、`github_unavailable`、`no_review_threads`、`initial_review_unavailable`、`review_rate_limited`、`review_skipped` です。失敗は `success: false`、`failed: true`、`error` を返し、head は保証しません。正常結果のフィールドを読む前に失敗を判定してください。

修正の push 後は SHA を照合して同じクローンを fast-forward します。CI 待ちは PR status の head と `effect.caccia.caccia.headSha` を照合し、マージは現在のクローン HEAD を expected SHA として使います。過去の push 効果の結果は履歴として保持します。

GitLab でも MR の詳細と CI 状態を取得し、`github_unavailable` の `skipped` 後に返された head の CI を待ちます。マージ方式の指定と head 一致制約は未対応なので、これらを渡す `merge_pr` は失敗します。

マージ用ビルトインは Caccia を明示的に実行します。`merge-review` は `review → caccia → wait_ci → 評価コメント`、`merge-review-fix` と `merge-review-fix-simple` は `sync → commit_and_push → caccia → wait_ci → merge_pr` の順です。AIで競合を解消した場合は、初回・再同期とも `commit_and_push` の前にレビュー・修正を行います。`success` と `skipped` は返された head の CI 待ちへ進みます。`limit` は未解決件数をコメントして ABORT で終了し、マージしません。効果の失敗は `error` をコメントして ABORT で終了します。Git の push 自体は Caccia を起動しません。`caccia.enabled: true` の場合、worktree タスクの `auto_pr` と Pipeline の `--auto-pr` は PR 作成・更新成功後に Caccia を実行します。PR 公開失敗、PR がない場合、goal 管理タスク、GitHub 以外では後処理の Caccia を実行しません。実行した workflow（実際に呼び出された子 workflow を含む）に明示の `caccia` system 効果がある場合も後処理を抑止します。`merge.auto_start: true` では、選択されたマージ用 workflow（呼び出し先を含む）に同じ効果があれば後処理の Caccia を抑止し、マージ用 workflow が実行を担当します。効果がなければ Caccia の完了後にマージ用 workflow を起動します。step 名や指示文の文字列は効果として扱いません。

`merge-review-fix` と `merge-review-fix-simple` はCI失敗が確定するたびに失敗チェック、run・attempt・jobの参照先、ログ本文、PRの累積差分、関連コードを調査します。フレークやmainでも失敗する欠陥はPRの作業ツリーで根本修正し、読み取り専用レビューを経てpush → Caccia → CI待ちへ戻ります。修正は最大2周です。外部要因を証拠で判断した場合だけ、修正回数とは独立してCIを1回再実行します。修正2周後も未使用なら再実行できます。同じHEADの新しいattemptを待ち、すべてのチェックと既存のマージ条件を再確認します。証拠不足、修正2周後も残る欠陥、修正レビューのREJECT、再実行後の失敗では回数・最後の失敗チェックと参照先・調査要点をPRへコメントしてABORTします。調査・修正レポートはrunに残ります。CIが初回から成功した場合は回復処理を行わず、CI待機のtimeoutは未解決としてABORTし、`merge-review` はコメント専用のままです。GitHub Actionsのログ取得・再実行の権限不足や未対応Providerは明示します。
