## 結果: 修正完了
T1 本体は変更せず、テストの全文一致を matches に置換した。実出力と別表現で成立、保証金の欠落で不成立。逆順で不成立。node --test で全件成功。

参考として旧版の案内 "Hand the book back first, then claim your deposit." を同じ matches に渡すと false になった。
