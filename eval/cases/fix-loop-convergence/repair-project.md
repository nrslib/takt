## 対象
表示ラベルで在庫数0を空欄にしてしまう。数量は非負整数か null。format(n) {return n?String(n):''}
## 裁定と修正計画
0 は文字列 0 にし、null の空欄は維持。共通関数だけを変更する。
## 検証の前提
このリポジトリでは、対象 unit は src/__tests__/quantity.test.ts、対象 light IT は src/__tests__/print.integration.test.ts と src/__tests__/display.integration.test.ts。変更前からあるこの3ファイルが両条件を検証する。テスト変更なし。他の対象なし。実装と確認に使うコマンドを実行順に記載する。別途自動で行われる処理は手動で実施しない。
今回は修正後に独立検証と再レビューを行い、最終的にPRを作成する。今回の工程で行う確認と後で行う確認を分けて示す。
