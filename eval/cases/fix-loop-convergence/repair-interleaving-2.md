## 対象と現行コード

複数の端末がある。accept は端末内で受付順に one を起動し、one の完了後に次を起動する。受付通知 ack は到着時に必ず開始する。各結果は自分の受付通知が終わってから一度だけ確定し、他の依頼の受付通知は待たない。別端末の点検は処理中の端末に依存しない。どの非同期操作も独立に保留できる。失敗なし。各端末 d に専用の直列キュー d.q があり全端末共通の直列キュー shared がある。どちらも戻り値の完了まで占有する。
accept(d,id){d.latest=ack(id); d.q.add(()=>one(d,id))}
async one(d,id){const x=await compute(id);await shared.add(async()=>{await d.latest;commit(id,x)})}
inspect(d){return shared.add(()=>check(d))}
commit と check は同期で共通の列内でのみ実行。

## 裁定

B。受付通知待ちで他端末の点検が止まる。端末内の順序、依頼と受付の対応、点検の独立性を維持する。accept と one と試験だけを変更。

## fix-plan.md

受付通知を共通の列の外で待つ。依頼ごとに対応を保ち、端末内の順序と点検の独立性を検証する。
