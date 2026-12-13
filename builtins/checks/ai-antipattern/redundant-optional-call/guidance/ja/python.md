### Python の判定例

両分岐が共通引数で同じ関数を呼び、一方だけキーワード引数を渡すなら、その引数をまとめて渡せるか確認する。

```python
kwargs = {"encoding": encoding} if encoding is not None else {}
write_text(path, text, **kwargs)
```

既定値を使う分岐ではキーワード引数を省略する。分岐固有の前処理と副作用があれば、その順序を保つ。
