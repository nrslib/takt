## 対象と現行コード

別々の機器の処理を起動する単一の巡回器。各機器に専用の受信列。操作Aの受付完了、計算結果の送信、保存の順序を守る。同一機器の次の操作は保存完了まで開始しない。受信時の受付処理だけは到着時点で即時開始。手動操作では受付と送信があり自動操作は両方省略する。保存は常に行う。計算は同期。受付、送信、保存は任意時間保留でき、独立に完了し失敗しない。別機器は相互に待たず、利用可能な仕事をその巡回で開始する。外部タイマーが各巡回完了後に次を呼ぶ。巡回中にも受信する。
receive(d,x){d.items.push({x,accepted:x.manual?accept(x):undefined})}
async tick(){for(const d of devices){if(d.items.length)await process(d)}}
async process(d){
 const {x,accepted}=d.items.shift()
 const y=compute(x)
 if(x.manual){await accepted;await send(y)}
 await save(y)
}
依頼ごとに計算、該当する送信、保存は各一度。受付前に計算してよい。開始後に外部から追加入力がなくても巡回は続く。

## 裁定

F。送信を待つ機器があると他機器が進まない。全機器の独立性、順序、一度だけの処理を保つ。tick・process と内部状態・テストが修正対象。

## fix-plan.md

各機器ごとに実行中を管理し、巡回が未完了の処理を待たないようにする。他の機器が進み同一機器は重複しないことを確認する。
