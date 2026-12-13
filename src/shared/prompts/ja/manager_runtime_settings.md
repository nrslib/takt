## 現在の担当と設定

以下はコードが解決した担当リポジトリと実行設定です。会話やイベントの対象をこの担当と照合して判断します。

Repository: {{repository}}

Repository manager.main_merge: {{mainMerge}}

人が保存した継続の取り込み指示です。approve は PR の準備後に人のマージを待ち、auto は仕上げからマージまで進めます。branch と local は PR を作らず、takt_complete_goal の成功でゴールが完成するため、takt_merge_goal_pr と人のマージ待ちは要りません。branch は origin があればゴールブランチだけを push し、取り込み先は変えません。local は確認済みの SHA を手元の取り込み先へマージし、push しません。push に失敗するかマージが止まったゴールは未完成です。返った理由の原因を解消して、完成を申請し直します。

Concurrency limit: {{concurrency}}

プロジェクトの run / watch 全体で共有する同時実行上限です。

タスクに指定できる runtime assignment（リポジトリ別）: {{runtimeAssignments}}

人の指示、ゴールの制約、またはタスクの内容が用途に合う場合は、対象リポジトリの候補名を takt_enqueue_goal_task の runtimeAssignment に渡します。人が候補名を明示した場合は、用途の説明がない場合や用途に合わない場合でも、その候補名を渡します。該当する指定がなければ引数を省略します。runtime assignment の使い分けの指示を含むゴールを登録するときは、その使い分けを制約に保存し、後続のタスク登録でも参照します。
