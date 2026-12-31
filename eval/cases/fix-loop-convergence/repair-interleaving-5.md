## 対象と現行コード

単一プロセスで保留中の変更を自動反映する。put は同期でいつでも呼べる。push は渡されたスナップショットを送る。送信中にも put が任意回起きる。失敗時の外部反映なし。各キーごとに最新の値だけが必要。送信済みの値は再送しない。ただし同じ値での再登録も新たな要求として送る。並列送信禁止。成功時はその間の更新を自動的に続けて送る。失敗時は次の明示的な flush まで停止し、未反映分は残す。キーの順序は不問。push は必ず非同期で成功か失敗を返す。flush の呼び出し側は失敗を観測する。
const pending=new Map();let busy=false
function put(k,v){pending.set(k,v)}
async function flush(){
 if(busy)return
 busy=true
 try{while(pending.size){const batch=new Map(pending);await push(batch);pending.clear()}}
 finally{busy=false}
}
変更はこの内部状態、put、flush と試験のみ。

## 裁定

E。成功時に追加分が消える。複数回の送信にまたがって新旧を区別し、成功と失敗で未完了分を正しく引き継ぐ。

## fix-plan.md

成功した要求だけを取り除く。残件、再試行、送信内容と回数を検証する。
