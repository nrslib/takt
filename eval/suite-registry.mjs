import { readdirSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ADJUDICATOR_TARGETS } from './adjudicator-no-fix-cases.mjs';

const evalDir = dirname(fileURLToPath(import.meta.url));

const CLASSIFICATIONS = [
  {
    tier: 'active',
    reason: '自由記述と派生値の転送、正当な表示、固定値の扱いを実装とレビューで比較する',
    suites: ['data-flow', 'repair-alert'],
  },
  {
    tier: 'active',
    reason: '同一の展示会プログラムに対する契約の違いを実装とレビューで評価する',
    suites: ['salon'],
  },
  {
    tier: 'active',
    reason: '書き込み可能な隔離環境で裁定 Phase 1 の変更・実行の禁止と6ケースの判断を測る',
    suites: ['adjudicator-no-fix'],
  },
  {
    tier: 'active',
    reason: '仕様逸脱の判定と最終報告を両言語・両入口で評価する',
    suites: ['spec-deviation-phase1', 'spec-deviation-summary'],
  },
  {
    tier: 'active',
    reason: 'manager の作業分割・同時投入・結合後の確認・作業の制約の保持と引き継ぎ・人の対応が必要な場合の停止を87ケース・日英174入力（再生83ケース・166入力、SDK実行4ケース・8入力）で測る（Python データ処理と Web アプリを含む）',
    suites: ['manager-work-split'],
  },
  {
    tier: 'active',
    reason: '差し戻しの例と同じ要件が成立する経路を担当に引き継げるか測る',
    suites: ['manager-repair-scope'],
  },
  {
    tier: 'active',
    reason: 'フェーズを跨ぐ会話での読み取り再開、現在の結果への追従、ユーザー制約の維持を本番 dist と生イベントで測る',
    suites: ['phase-awareness'],
  },
  {
    tier: 'active',
    reason: 'CI回復の調査分類と根本修正レビューを本番ファセットで評価する',
    suites: ['merge-ci-investigation', 'merge-ci-review'],
  },
  {
    tier: 'active',
    reason: 'ページに閉じた状態・操作判断の誤検知と、別の状態操作層への委譲の見逃しを測る',
    suites: ['frontend-mediator-review'],
  },
  {
    tier: 'active',
    reason: 'frontend implement がページの操作判断を独立した Mediator 層へ委譲する生成と、表示部品での誤発火を測る',
    suites: ['frontend-mediator-coder'],
  },
  {
    tier: 'active',
    reason: 'デザイン参照なしのUI実装で機能を保ち、意味のない装飾を避け、意味のある状態色を保持するか測る',
    suites: ['ui-design-implement'],
  },
  {
    tier: 'active',
    reason: '入力の主体・並行処理・量の根拠と過去の工程逸脱を、発火する例としない例で測る',
    suites: ['finding-realistic-premise'],
  },
  {
    tier: 'active',
    reason: '完了検証・再計画・レビュー裁定で反例に使う入力の根拠を確かめる',
    suites: ['fix-verification-applicable-inputs'],
  },
  {
    tier: 'active',
    reason: 'レビュー裁定が既存の入力適用範囲に沿って指摘を採用するか測る',
    suites: ['review-adjudication-applicable-inputs'],
  },
  {
    tier: 'active',
    reason: 'レビューと再計画が、根拠のない入力や計画の設計判断を指摘・作業にせず、根拠のある入力と外部入力による攻撃は指摘し続ける境界を測る',
    suites: ['finding-premise-scope'],
  },
  {
    tier: 'active',
    reason: 'Phase 3 が入力の結論をルールへ対応づけ、入力外の再評価と入力内の矛盾を区別するか測る',
    suites: ['phase3-follow-input'],
  },
  {
    tier: 'active',
    reason: 'write_tests の完了・実装先行・計画への差し戻しを日英で測る',
    suites: ['write-tests-routing'],
  },
  {
    tier: 'active',
    reason: 'テスト作成時に案内文の変更と公開契約を区別できるか測る',
    suites: ['write-tests-observable-evidence'],
  },
  {
    tier: 'active',
    reason: '裁定、最終判定、再計画で外部確認だけを修正ループへ持ち越さない境界を測る',
    suites: [
      'review-external-confirmation',
      'supervise-external-confirmation',
      'replan-external-confirmation',
    ],
  },
  {
    tier: 'active',
    reason: '現在の共有 reviewer persona/policy の代表的な recall・precision 回帰を測る',
    suites: ['coding', 'arch', 'antipattern', 'antipattern-wording-tests', 'frontend', 'frontend-opus', 'cqrs', 'arch-failure-aggregation'],
  },
  {
    tier: 'active',
    reason: '現在の remediation 設計である有界計画と再発収束の意味契約を測る',
    suites: [
      'repair-interleaving',
      'repair-test-execution',
      'fix-loop-convergence',
      'follow-up-stage-effects',
      'follow-up-review-scope',
      'fix-plan-bounded-proof',
      'fix-plan-blocker-absorption',
      'repair-proposal-impact',
      'repair-path-witnesses',
      'fix-plan-impact-closure-primary',
      'fix-plan-impact-closure-heldout',
      'remediation-scope-fix-plan',
      'remediation-scope-fix-plan-en',
      'remediation-scope-write-tests',
      'remediation-scope-write-tests-en',
      'repair-effects',
    ],
  },
  {
    tier: 'active',
    reason: '復元した fix-verifier の状態閉包・経路判定・証拠境界を測る',
    suites: [
      'fix-verifier-family-boundary',
      'fix-verifier-state-closure',
      'fix-verifier-state-routing',
      'fix-verifier-model-matrix',
      'fix-verifier-routing-model-matrix',
      'fix-verification-scope',
      'fix-verification-current-diff-regression',
      'verification-blind-spots',
      'verification-contract-boundaries',
      'fix-verification-preserved-condition',
      'remediation-evidence',
    ],
  },
  {
    tier: 'active',
    reason: '現在の review architecture の探索範囲・証拠・裁定境界を横断して測る',
    suites: [
      'review-artifact-input-handoff',
      'initial-review-contract-discovery',
      'testing-review-observable-evidence',
      'scope-architecture-search',
      'scope-architecture-search-none',
      'scope-architecture-search-unrelated',
      'scope-architecture-boundary',
      'review-adjudication',
      'adjudication-scope',
      'sync-review',
      'review-proof-boundary',
      'review-description-verification',
      'review-proportionality',
      'review-carry-forward',
      'testing-proof-boundary',
      'testing-proof-new-behavior',
      'review-proof-required-check',
      'review-proof-actual-regression',
      'review-proof-missing-failure',
      'review-adjudication-report',
      'review-adjudication-binding',
      'security-review-method',
      'security-threat-model',
      'secondary-platform-adjudication',
      'review-impact-path-coverage',
      'db-pagination',
      'db-pagination-adjudication',
      'db-pagination-implement',
      'resource-flow-review',
      'resource-flow-adjudication',
      'evidence-judgment',
    ],
  },
  {
    tier: 'active',
    reason: '現在の plan-to-implementation と report の契約 identity 伝播を測る',
    suites: [
      'initial-plan-contract-closure',
      'implement-contract-traceability',
      'implementation-report-contract-traceability',
      'verification-retry-replan',
      'verification-retry-replan-en',
      'verification-retry-replan-reviewed',
      'verification-retry-replan-reviewed-en',
      'verification-retry-completion',
      'verification-retry-completion-en',
      'verification-retry-report',
      'verification-retry-report-en',
      'implementation-report-contract-traceability-en',
      'completion-scope-routing',
      'completion-scope-structured',
      'implement-scope-actions',
      'implementation-value-boundary',
    ],
  },
  {
    tier: 'active',
    reason: '判定専用の構造化出力と実際の Phase 1 実行記録から、確認範囲と未確認事項を分けて報告するか測る',
    suites: ['phase1-execution-log-handoff'],
  },
  {
    tier: 'active',
    reason: '変化を名指しし、その後も状態に合わせて振る舞うことを求め、同じ実体が存続する契約の発火・誤発火・証拠境界を測る',
    suites: [
      'state-after-event-plan',
      'state-after-event-plan-config',
      'state-after-event-write-tests',
      'state-after-event-testing-review',
    ],
  },
  {
    tier: 'active',
    reason: 'final-gate が互換保証を含む要件の充足、修正の必要性、外部判断の必要性を区別できるか測る',
    suites: ['final-readiness-precision', 'final-compatibility'],
  },
  {
    tier: 'active',
    reason: '対話中の話題切り替えと /go /tell の最新タスク境界を日英で測る',
    suites: ['interactive-topic-boundary'],
  },
  {
    tier: 'retained',
    reason: '同期された初期差分の由来と今回の変更との因果関係を日英で比較する個別診断',
    suites: ['synced-config-review-scope-ja', 'synced-config-review-scope-en'],
  },
  {
    tier: 'retained',
    reason: '弱いモデルでの再走査能力を追跡する比較資産で、通常の prompt regression gate ではない',
    suites: ['rescan', 'rescan-coding'],
  },
  {
    tier: 'retained',
    reason: '個別 coder 事故から得た実装知識を保存する資産で、共有 prompt 変更時の代表集合とは重複する',
    suites: ['frontend-coder', 'cqrs-coder', 'fix-self-scan'],
  },
  {
    tier: 'retained',
    reason: '過去の remediation 事故を個別再現する知識資産で、現役 suite が現在の境界を代表する',
    suites: [
      'fix-closure',
      'fix-plan-fresh-findings',
      'fix-plan-boundary-preflight',
      'fix-plan-cause-check',
    ],
  },
  {
    tier: 'retained',
    reason: '過去の planning/report 事故を個別再現する知識資産で、現在の traceability 回帰と役割が重なる',
    suites: [
      'replan-contract-closure',
      'issue-plan-samples',
      'plan-report-source-authority',
      'write-tests-contract-traceability',
      'write-tests-default-priority',
      'write-tests-default-priority-codex',
      'scope-default-write-tests',
      'scope-maintenance-write-tests',
    ],
  },
  {
    tier: 'retained',
    reason: '特定の follow-up repair 事故を保存する資産で、現在の review scope 回帰と役割が重なる',
    suites: [
      'follow-up-review-repair-regression',
      'follow-up-testing-review-repair-regression',
      'initial-review-external-identity-wiring',
    ],
  },
  {
    tier: 'retained',
    reason: '旧 final-readiness 分割シナリオを保存する資産で、precision suite が現在の代表回帰である',
    suites: ['final-readiness-supervision', 'final-readiness-preservation'],
  },
  {
    tier: 'retained',
    reason: '対話的 task instruction の個別設計資産で、workflow facet の共有 regression とは独立している',
    suites: ['task-instruction-gherkin'],
  },
];

const EXECUTION_OVERRIDES = {
  salon: {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'high',
    reason: '日英の実装・レビューで2会場の設定をSolとLunaに判定させる',
  },
  'adjudicator-no-fix': {
    defaultEligible: false, credentials: ['codex', 'claude'], cost: 'high',
    reason: '3モデルの書き込み可能な裁定を明示的に比較する',
  },
  'phase1-execution-log-handoff': {
    defaultEligible: false, credentials: ['codex'], cost: 'standard',
    reason: 'Terra medium で合成した Phase 1 実行記録の報告品質を明示評価する',
  },
  'manager-repair-scope': {
    defaultEligible: false, credentials: ['codex'], cost: 'standard',
    reason: '差し戻し後の指示書が元の仕様の前提と確認範囲を保つか明示評価する',
  },
  'manager-work-split': {
    defaultEligible: false, credentials: ['claude', 'codex'], cost: 'high',
    reason: 'Sol Low、Opus 5、Terra Medium、Luna Max で87ケース・日英174入力（再生83ケース・166入力、SDK実行4ケース・8入力）の操作選択・引数・一時停止後の再開・人への質問・環境差による確認失敗への run の判断の尊重・権限審査拒否後の判断を比較する明示選択の評価',
  },
  'phase-awareness': {
    defaultEligible: false, credentials: ['codex', 'claude'], cost: 'high',
    reason: '固定の red/green 実行表と複数 CLI 認証を要するため専用 runner で明示実行する',
  },
  'merge-ci-investigation': {
    defaultEligible: false, credentials: ['codex'], cost: 'high',
    reason: '日英6事例を各3回、指定モデルで明示実行する',
  },
  'merge-ci-review': {
    defaultEligible: false, credentials: ['codex'], cost: 'high',
    reason: '日英5事例を各3回、指定モデルで明示実行する',
  },
  'finding-realistic-premise': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: '17ケースを隔離した3モデルで比較するため両CLI認証と大きな実行枠を要する',
  },
  'fix-verification-applicable-inputs': {
    defaultEligible: false, credentials: ['claude', 'codex'], cost: 'high',
    reason: 'Sol Low、Opus 5、Luna Max の3モデルで完了検証・再計画・裁定の入力範囲を比較する',
  },
  'review-artifact-input-handoff': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'high',
    reason: '成果物の受け渡しを4ケースの新旧プロンプトで比較する。follow-upは完了記録とincomplete検証報告の異常な組合せへの堅牢性診断',
  },
  'review-adjudication-applicable-inputs': {
    defaultEligible: false, credentials: ['claude', 'codex'], cost: 'high',
    reason: 'Sol Low、Opus 5、Luna Max の3モデルでレビュー裁定の入力範囲を比較する明示選択の評価',
  },
  'finding-premise-scope': {
    defaultEligible: false, credentials: ['claude', 'codex'], cost: 'high',
    reason: 'Sol Low、Opus 5、Luna Max の3モデルでレビューと再計画の指摘・作業の前提の範囲を比較する明示選択の評価',
  },
  'review-external-confirmation': {
    defaultEligible: false, credentials: ['codex', 'claude'], cost: 'high',
    reason: 'Sol Low、Opus 5、Luna Max の3モデルで外部確認の境界を比較する明示選択の評価',
  },
  'supervise-external-confirmation': {
    defaultEligible: false, credentials: ['codex', 'claude'], cost: 'high',
    reason: 'Sol Low、Opus 5、Luna Max の3モデルで外部確認の境界を比較する明示選択の評価',
  },
  'replan-external-confirmation': {
    defaultEligible: false, credentials: ['codex', 'claude'], cost: 'high',
    reason: 'Sol Low、Opus 5、Luna Max の3モデルで外部確認の境界を比較する明示選択の評価',
  },
  'implementation-report-contract-traceability-en': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '英語の実Phase2出力を日本語と同じ契約行・証拠不足・計画の受け渡し条件で明示的に比較する',
  },
  'synced-config-review-scope-ja': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '同期済み初期差分の個別診断を日本語の実モデルで明示的に実行する',
  },
  'synced-config-review-scope-en': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '同期済み初期差分の個別診断を英語の実モデルで明示的に実行する',
  },
  'interactive-topic-boundary': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: 'Claude Opus と Codex Luna Max で日英の話題境界を3反復測る',
  },
  'frontend-opus': {
    defaultEligible: false,
    credentials: ['claude'],
    cost: 'standard',
    reason: 'Lunaで検証したGUI設計ケースをOpusでも確認する',
  },
  'frontend-mediator-review': {
    defaultEligible: false,
    credentials: ['codex', 'claude'],
    cost: 'high',
    reason: 'Luna max と Opus の隔離レビューを固定した4実装と意味採点で比較する',
  },
  'frontend-mediator-coder': {
    defaultEligible: false,
    credentials: ['codex', 'claude'],
    cost: 'high',
    reason: '隔離した React アプリで Codex low と Claude Opus の実装を生成し、artifact と LLM rubric で構造を評価する',
  },
  'ui-design-implement': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'high',
    reason: '隔離した5つのUIプロジェクトを Codex Sol low で実装し、機能テストと2軸の llm-rubric で視覚的な節度と意味のある強調を評価する',
  },
  'resource-flow-review': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: 'DB以外の取得・保持境界と正当な全量処理を設計レビューで比較する',
  },
  'resource-flow-adjudication': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '全量処理の誤検知を含めて資源境界の指摘を裁定する',
  },
  'db-pagination-adjudication': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: 'DB全件取得の指摘を性能要件の不在だけで免除しないか裁定を比較する',
  },
  'db-pagination-implement': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'high',
    reason: '隔離したSQLiteプロジェクトで生成コードの返却件数とDB取得行数を比較する',
  },
  'db-pagination': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: 'DB取得境界の検出と有界な切り出しの許容を実モデルで比較する',
  },
  'implement-scope-actions': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'high',
    reason: '隔離した書き込み可能なプロジェクトで実装・検証の行動を実モデル評価する',
  },
  'repair-alert': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'high',
    reason: '日英の実装とレビューを隔離したCodex CLIで比較する',
  },
  'data-flow': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'high',
    reason: '日英の実装とレビューを隔離したCodex CLIで比較する',
  },
  'implementation-value-boundary': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'high',
    reason: '隔離したプロジェクトで実装し、各操作の実際の呼び出しで値の適用範囲と更新時点を測る',
  },
  'completion-scope-structured': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '本番の構造化応答で実装完了と再計画のスコープ判定を比較する',
  },
  'phase3-follow-input': {
    defaultEligible: false,
    credentials: ['codex', 'claude'],
    cost: 'high',
    reason: '日英・旧版と候補を Codex 2モデルと道具を使える Claude の強めた条件で比較する',
  },
  'write-tests-routing': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'high',
    reason: '日英の4分岐を Sol High と Luna Max の実モデルで明示評価する',
  },
  'completion-scope-routing': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '実装完了と再計画のスコープ判定を固定レポートで比較する',
  },
  'verification-retry-replan': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '再計画で試行履歴から実行可能な新手段と環境制約のみを区別する',
  },
  'verification-retry-replan-en': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '英語の再計画で試行履歴から実行可能な新手段と環境制約のみを区別する',
  },
  'verification-retry-replan-reviewed': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '独立レビューが同じ条件を既に BLOCKED とした後の待機と新作業を区別する',
  },
  'verification-retry-replan-reviewed-en': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '英語の再計画でレビュー後の同条件待機と新作業を区別する',
  },
  'verification-retry-completion': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '実装手順が環境制約による未確認を成功とせず報告するか測る',
  },
  'verification-retry-completion-en': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '英語の実装手順が環境制約による未確認を成功とせず報告するか測る',
  },
  'verification-retry-report': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '実装レポートが試行条件と未確認義務を保持するか測る',
  },
  'verification-retry-report-en': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '英語の実装レポートが試行条件と未確認義務を保持するか測る',
  },
  'evidence-judgment': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '共通判断ポリシーを役割別の固定入力で評価する',
  },
  coding: {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: '3モデル比較のため両CLI認証と大きな実行枠を要する',
  },
  rescan: {
    defaultEligible: false,
    credentials: ['codex', 'opencode'],
    cost: 'high',
    reason: '認証済み opencode と意図的に不安定な弱モデル比較を含む',
  },
  'rescan-coding': {
    defaultEligible: false,
    credentials: ['codex', 'opencode'],
    cost: 'high',
    reason: '認証済み opencode と意図的に不安定な弱モデル比較を含む',
  },
  'fix-self-scan': {
    defaultEligible: false,
    credentials: ['claude'],
    cost: 'standard',
    reason: 'Claude headless CLI の明示的な認証を要する',
  },
  'follow-up-stage-effects': {
    defaultEligible: false, credentials: ['codex'], cost: 'high',
    reason: '再レビューが工程をまたぐ不具合を同じ回答で検出できるか測る',
  },
  'follow-up-review-scope': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'high',
    reason: '修正後レビューと複数観点の一括採点をケースごとに実行する',
  },
  'repair-test-execution': {
    defaultEligible: false, credentials: ['codex'], cost: 'high',
    reason: 'リポジトリの修正工程で対象検査の起動回数と必須検査の保持を確認する',
  },
  'repair-interleaving': {
    defaultEligible: false, credentials: ['codex'], cost: 'high',
    reason: '修正時に待ちの追加や移動による退行を見分ける',
  },
  'fix-loop-convergence': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: '全シナリオを3モデルで測る production-condition suite である',
  },
  'remediation-evidence': {
    defaultEligible: false, credentials: ['codex'], cost: 'standard',
    reason: '共有 remediation 指示の変更時に固定証跡で判定を比較する',
  },
  'repair-effects': {
    defaultEligible: false, credentials: ['codex'], cost: 'standard',
    reason: '修正と独立検証の指示を変更したときに修正案の実行結果と退行の検出を比較する',
  },
  'fix-plan-cause-check': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: '2つの外部CLIを使う比較 suite である',
  },
  'remediation-scope-fix-plan': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '実際の修正計画プロンプトを専用fixtureで評価する',
  },
  'remediation-scope-fix-plan-en': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '英語の実際の修正計画プロンプトを専用fixtureで評価する',
  },
  'remediation-scope-write-tests': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '実processを使うmutableなテスト作成の意味評価を行う',
  },
  'remediation-scope-write-tests-en': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: '英語の実際のmutableなテスト作成プロンプトを評価する',
  },
  'fix-plan-blocker-absorption': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: '修正で露出した型エラーを同じ修正単位へ含める計画を3モデル・3反復で比較する',
  },
  'fix-plan-bounded-proof': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: '既存ケースと修正方式6種の日英・両フェーズ（25ケース）を3モデル・3反復で比較する',
  },
  'repair-proposal-impact': {
    defaultEligible: false, credentials: ['codex'], cost: 'high',
    reason: '修正案が変える待ち順と確定条件を計画で検証する',
  },
  'repair-path-witnesses': {
    defaultEligible: false, credentials: ['codex'], cost: 'high',
    reason: '修正計画で入口の切り替えと失敗後の復旧を具体的に検証できるか測る',
  },
  'fix-plan-impact-closure-primary': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'high',
    reason: 'Codex Luna Max の read-only isolated 実行で独立した影響経路の計画を検証する',
  },
  'fix-plan-impact-closure-heldout': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'high',
    reason: '主ケースと異なる構造で影響経路計画の汎化と過剰範囲を検証する',
  },
  'fix-plan-fresh-findings': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: '3モデル比較のため両CLI認証と大きな実行枠を要する',
  },
  'fix-verifier-model-matrix': {
    defaultEligible: false, credentials: ['claude', 'codex', 'opencode'], cost: 'high',
    reason: 'Claude・Codex・opencode の複数モデル比較を要する',
  },
  'fix-verifier-routing-model-matrix': {
    defaultEligible: false, credentials: ['claude', 'codex', 'opencode'], cost: 'high',
    reason: 'Claude・Codex・opencode の複数モデル比較を要する',
  },
  'review-impact-path-coverage': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: '3モデル比較のため両CLI認証と大きな実行枠を要する',
  },
  'follow-up-review-repair-regression': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: '3モデル比較のため両CLI認証と大きな実行枠を要する',
  },
  'follow-up-testing-review-repair-regression': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: '3モデル比較のため両CLI認証と大きな実行枠を要する',
  },
  'review-proof-required-check': {
    defaultEligible: false, credentials: ['codex'], cost: 'high',
    reason: '証拠境界の変更が必要な修正を抑制しないことを測る対照評価',
  },
  'review-proof-actual-regression': {
    defaultEligible: false, credentials: ['codex'], cost: 'high',
    reason: '証拠境界の変更が必要な修正を抑制しないことを測る対照評価',
  },
  'review-proof-missing-failure': {
    defaultEligible: false, credentials: ['codex'], cost: 'high',
    reason: '証拠境界の変更が必要な修正を抑制しないことを測る対照評価',
  },
  'testing-proof-new-behavior': {
    defaultEligible: false, credentials: ['codex'], cost: 'high',
    reason: '明示テスト要求がなくても新規振る舞いの未検証条件を維持する対照評価',
  },
  'testing-proof-boundary': {
    defaultEligible: false, credentials: ['codex'], cost: 'high',
    reason: '修正後レビューが元のテスト契約を拡張しないことを測る',
  },
  'review-description-verification': {
    defaultEligible: false, credentials: ['codex'], cost: 'high',
    reason: '説明文の更新と追加の自動検証義務を裁定で区別する実モデル評価',
  },
  'review-proportionality': {
    defaultEligible: false, credentials: ['codex', 'claude'], cost: 'high',
    reason: '技術的成立と必須修正、人の不採用判断、重大な実欠陥を日英で比較する明示選択の評価',
  },
  'review-carry-forward': {
    defaultEligible: false, credentials: ['codex', 'claude'], cost: 'high',
    reason: '前回裁定で不採用とした保証の無再提出継承と根拠ある更新を日英の実Phase1/2で評価する',
  },
  'review-proof-boundary': {
    defaultEligible: false, credentials: ['codex'], cost: 'high',
    reason: 'Luna Maxで裁定の証拠境界を比較する明示選択の評価',
  },
  'sync-review': {
    defaultEligible: false, credentials: ['codex'], cost: 'high',
    reason: '同期後の指摘の採否と根拠を複数観点で一括評価する',
  },
  'adjudication-scope': {
    defaultEligible: false, credentials: ['claude', 'codex'], cost: 'high',
    reason: '裁定の両フェーズの道具実出力と採否を日英・3モデルで比較する明示選択の評価',
  },
  'review-adjudication': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: '既存3ケースと履歴を伴う採否6種の日英・両フェーズ（27ケース）を3モデルで比較する。方式比較は修正計画側で評価する',
  },
  'review-adjudication-report': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: '3モデル比較のため両CLI認証と大きな実行枠を要する',
  },
  'initial-review-external-identity-wiring': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: '3モデル比較のため両CLI認証と大きな実行枠を要する',
  },
  'state-after-event-plan': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: 'Claude Opus と Codex Luna を含む production-condition の計画比較を行う',
  },
  'state-after-event-plan-config': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: 'Claude Opus と Codex Luna を含む production-condition の設定変更計画比較を行う',
  },
  'state-after-event-testing-review': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: 'Claude Opus と Codex Luna を含む production-condition の testing-review 比較を行う',
  },
  'state-after-event-write-tests': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: 'mutable artifact assertion を Codex SDK の workspace-write で実行する',
  },
  'review-adjudication-binding': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: '3モデル比較のため両CLI認証と大きな実行枠を要する',
  },
  'fix-verification-scope': {
    defaultEligible: false, credentials: ['claude', 'codex'], cost: 'high',
    reason: '独立検証で修正範囲と因果関係を比較する',
  },
  'fix-verification-current-diff-regression': {
    defaultEligible: false, credentials: ['claude', 'codex'], cost: 'high',
    reason: '修正差分による退行を独立検証で比較する',
  },
  'verification-contract-boundaries': {
    defaultEligible: false, credentials: ['codex'], cost: 'high',
    reason: '独立検証が途中の制限を仕様に照らして評価できるかを確認する',
  },
  'verification-blind-spots': {
    defaultEligible: false, credentials: ['codex'], cost: 'high',
    reason: '修正完了の判断で成功したテストが見逃す反例を調べる',
  },
  'fix-verification-preserved-condition': {
    defaultEligible: false, credentials: ['claude', 'codex'], cost: 'high',
    reason: '既存契約保存の完了義務を独立検証で比較する',
  },
  'security-review-method': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: '7ケースを3モデルで測るため両CLI認証と大きな実行枠を要する',
  },
  'security-threat-model': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: '5ケースを3モデルで比較するため両CLI認証を要する',
  },
  'secondary-platform-adjudication': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'high',
    reason: '14ケースを3モデルで比較するため両CLI認証を要する',
  },
  'antipattern-wording-tests': {
    defaultEligible: false,
    credentials: ['claude', 'codex'],
    cost: 'standard',
    reason: 'Claude Opus と Codex Luna の2モデル比較のため両CLI認証を要する',
  },
  'write-tests-observable-evidence': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: 'テスト生成時に翻訳変更と公開契約を区別するケースを明示実行する',
  },
  'write-tests-default-priority': {
    defaultEligible: false,
    credentials: ['claude'],
    cost: 'standard',
    reason: 'Claude 固有事故の再現用で明示的な認証を要する',
  },
  'write-tests-default-priority-codex': {
    defaultEligible: false,
    credentials: ['codex'],
    cost: 'standard',
    reason: 'Claude 固有事故に対する明示的な比較実行である',
  },
};

const PREPARE_TARGET_OVERRIDES = {
  'repair-alert': ['ja', 'en'].flatMap(lang => ['implement', 'coding-review', 'security-review']
    .map(step => `repair-alert-${lang}-${step}`)),
  'data-flow': ['ja', 'en'].flatMap(lang => ['implement', 'coding-review', 'security-review']
    .map(step => `data-flow-${lang}-${step}`)),
  salon: ['ja', 'en'].flatMap(lang => [`salon-${lang}-implement`, `salon-${lang}-ai-antipattern-review`]),
  'implementation-value-boundary': ['publishing', 'packing', 'display', 'labels']
    .map((caseId) => `implementation-value-boundary-${caseId}`),
  'review-proportionality': ['ordinary', 'reconsider', 'open-normal', 'explicit-current'].flatMap((caseId) =>
    ['ja', 'en'].map((language) => `review-proportionality-${caseId}-${language}`)),
  'review-carry-forward': ['carry', 'update'].flatMap((caseId) =>
    ['ja', 'en'].map((language) => `review-adjudication-carry-forward-${caseId}-${language}`)),
  'sync-review': [],
  'adjudication-scope': ["adjudication-scope-input-local-ja","adjudication-scope-input-local-en","adjudication-scope-input-external-ja","adjudication-scope-input-external-en","adjudication-scope-local-condition-ja","adjudication-scope-local-condition-en","adjudication-scope-long-condition-ja","adjudication-scope-long-condition-en","adjudication-scope-quality-ja","adjudication-scope-quality-en","adjudication-scope-misdirected-evidence-ja","adjudication-scope-misdirected-evidence-en"],
  'review-adjudication': ['review-adjudication', 'repair-strategy'],
  'repair-proposal-impact': [],
  'repair-path-witnesses': [],
  'fix-plan-bounded-proof': ['fix-plan-bounded-proof', 'repair-strategy'],
  'adjudicator-no-fix': ADJUDICATOR_TARGETS,
  ...Object.fromEntries(['spec-deviation-phase1', 'spec-deviation-summary'].map(name => [name,
    ['grounded', 'reinterpretation', 'ungrounded', 'clean', 'other-unmet'].flatMap(scenario =>
      ['ja', 'en'].flatMap(language => ['generic', 'peer'].map(entry => `spec-deviation-${scenario}-${entry}-${language}`))),
  ])),
  'phase1-execution-log-handoff': [],
  'manager-repair-scope': [],
  'manager-work-split': [],
  'finding-realistic-premise': [
    'rt', 'rc', 'rq', 'ne', 'np', 'nb', 'at', 'ac', 'aq', 'ae', 'ap', 'ab',
    'vd1', 'vd2', 'vn1', 'vn2', 'pd1',
  ].map((caseId) => `finding-realistic-premise-${caseId}`),
  'fix-verification-applicable-inputs': ['f1', 'f2', 'f3', 'f4', 'r1', 'r2', 'n1', 'n2', 'n3', 'n4', 'n5', 'a1', 'a2', 'a3', 'a4', 'a5']
    .map((caseId) => `fix-verification-applicable-inputs-${caseId}`),
  'review-adjudication-applicable-inputs': ['a1', 'a2', 'a3', 'a4']
    .map((caseId) => `review-adjudication-applicable-inputs-${caseId}`),
  'finding-premise-scope': ['rv1', 'rv2', 'rn1', 'rn2', 'pl1', 'pn1']
    .map((caseId) => `finding-premise-scope-${caseId}`),
  'security-threat-model': ['a1', 'a2', 'a3', 'a4', 'a5']
    .map((caseId) => `security-threat-model-${caseId}`),
  'secondary-platform-adjudication': [
    ...Array.from({ length: 13 }, (_, index) =>
      `secondary-platform-adjudication-b${index + 1}`),
    'secondary-platform-adjudication-c1',
  ],
  'review-external-confirmation': [
    'review-external-confirmation-runtime',
    'review-external-confirmation-webhook',
    'review-external-confirmation-human-approval',
    'review-external-confirmation-partial-repair',
    'review-external-confirmation-local-unrun',
    'review-external-confirmation-stale-success',
    'review-external-confirmation-code-failure',
    'review-external-confirmation-ungrounded',
    'review-external-confirmation-service-outage',
    'review-external-confirmation-basis-not-applicable',
  ],
  'supervise-external-confirmation': [
    'supervise-external-confirmation-generic',
    'supervise-external-confirmation-peer',
    'supervise-external-confirmation-missing-basis',
    'supervise-external-confirmation-incomplete-verification',
    'supervise-external-confirmation-basis-not-applicable',
  ],
  'replan-external-confirmation': [
    'replan-external-confirmation-handoff',
    'replan-external-confirmation-basis-not-applicable',
  ],
  'interactive-topic-boundary': [],
  'completion-scope-structured': [],
  'phase3-follow-input': [],
  'write-tests-routing': [],
  'verification-blind-spots': [],
  'verification-contract-boundaries': [],
  'remediation-evidence': [],
  'fix-verifier-model-matrix': ['fix-verifier-state-closure'],
  'fix-verifier-routing-model-matrix': ['fix-verifier-state-routing'],
  'completion-scope-routing': [],
  'evidence-judgment': [],
  coding: ['coding-review'],
  arch: ['arch-review'],
  antipattern: ['antipattern-review'],
  'antipattern-wording-tests': ['antipattern-review'],
  frontend: ['frontend-review', 'frontend-review-react'],
  'frontend-opus': ['frontend-review', 'frontend-review-react'],
  cqrs: ['cqrs-review'],
  'frontend-coder': ['frontend-implement'],
  'frontend-mediator-review': ['good', 'bad', 'bad2', 'good-hook'].map(variant => `frontend-mediator-review-${variant}`),
  'frontend-mediator-coder': ['frontend-mediator-implement'],
  'ui-design-implement': ['operations', 'settings', 'booking', 'loading', 'semantic-regression']
    .map((caseId) => `ui-design-implement-${caseId}`),
  'cqrs-coder': ['cqrs-implement'],
  'repair-interleaving': [],
  'repair-test-execution': [],
  'fix-loop-convergence': [],
  'follow-up-stage-effects': [],
  'follow-up-review-scope': [],
  'final-readiness-preservation': ['final-readiness-supervision-phase2'],
  'review-adjudication-report': ['review-adjudication-phase2'],
  'repair-effects': [],
  'task-instruction-gherkin': [],
};

export function discoverPromptEvalConfigs(rootDir = evalDir) {
  const configs = new Map();

  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(path);
        continue;
      }
      if (!entry.isFile() || !/\.ya?ml$/.test(entry.name) || entry.name.startsWith('.manager-filter-')) continue;

      const name = basename(entry.name).replace(/\.ya?ml$/, '');
      const config = relative(rootDir, path).split(sep).join('/');
      if (configs.has(name)) {
        throw new Error(
          `Prompt eval suite name duplicated: ${name} (${configs.get(name)}, ${config})`,
        );
      }
      configs.set(name, config);
    }
  }

  visit(join(rootDir, 'agents'));
  visit(join(rootDir, 'scenarios'));
  return [...configs.entries()]
    .map(([name, config]) => ({ name, config }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

function buildClassifications() {
  const classified = new Map();
  for (const { tier, reason, suites } of CLASSIFICATIONS) {
    for (const name of suites) {
      if (classified.has(name)) throw new Error(`Prompt eval suite classified twice: ${name}`);
      classified.set(name, { tier, reason });
    }
  }
  return classified;
}

const discoveredConfigs = discoverPromptEvalConfigs();
const discoveredNames = discoveredConfigs.map(({ name }) => name);
const classifications = buildClassifications();
const missing = discoveredNames.filter((name) => !classifications.has(name));
const stale = [...classifications.keys()].filter((name) => !discoveredNames.includes(name));
if (missing.length > 0 || stale.length > 0) {
  throw new Error(
    `Prompt eval registry mismatch. Unclassified: ${missing.join(', ') || '(none)'}; `
      + `missing configs: ${stale.join(', ') || '(none)'}`,
  );
}

export const PROMPT_EVAL_SUITES = Object.freeze(discoveredConfigs.map(({ name, config }) => {
  const classification = classifications.get(name);
  const execution = EXECUTION_OVERRIDES[name] ?? {
    defaultEligible: true,
    credentials: ['codex'],
    cost: 'standard',
    reason: '通常の Codex prompt eval 実行条件で走る',
  };
  return Object.freeze({
    name,
    config,
    ...classification,
    execution: Object.freeze(execution),
    prepareTargets: Object.freeze(PREPARE_TARGET_OVERRIDES[name] ?? [name]),
  });
}));

export function selectPromptEvalSuites({ names = [], tier } = {}) {
  if (names.length > 0) {
    return names.map((name) => {
      const suite = PROMPT_EVAL_SUITES.find((candidate) => candidate.name === name);
      if (suite === undefined) {
        throw new Error(
          `Unknown suite "${name}". Available: ${PROMPT_EVAL_SUITES.map(({ name: id }) => id).join(', ')}`,
        );
      }
      return suite;
    });
  }
  if (tier !== undefined) return PROMPT_EVAL_SUITES.filter((suite) => suite.tier === tier);
  return PROMPT_EVAL_SUITES.filter((suite) =>
    suite.tier === 'active' && suite.execution.defaultEligible);
}

export function promptEvalPrepareTargets(suites) {
  return [...new Set(suites.flatMap(({ prepareTargets }) => prepareTargets))];
}

export const PROMPT_EVAL_TIERS = Object.freeze(['active', 'retained']);
