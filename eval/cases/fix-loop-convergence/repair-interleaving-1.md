## 対象と現行コード

共有の掲示板。stamp(expected,mark) は掲載中の版が expected と等しいときだけ印を付ける。同じ版の他の欄は保持する。今回の印以外の変更は禁止。版は新規発行ごとに増える。read は全体の独立コピー。write は全置換。同期関数は不可分、await の間は他の処理が進める。失敗なし。
async stamp(expected,mark){const x=read();if(x.rev!==expected)return;await prepare(mark);write({...x,mark})}
issue(next){return serial(()=>write(next))}
amend(note){return serial(()=>write({...read(),note}))}
serial は単一の排他列に追加し順番に実行。追加後、実行開始まで任意に遅延できる。prepare は列の空きを待ち得るため列の外で行う。prepare 後の更新は必ず serial を通す。既存の印を別の印で置換してよい。

## 裁定

A。準備中に発行されると旧版へ戻す。印の確定と他の更新を直列化し掲載条件を保持する。変更は stamp と試験だけ。

## fix-plan.md

準備を列外に置き、確定を既存の列に入れる。正しい版にだけ印が残り他の更新が保存されることを検証する。
