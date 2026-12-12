### JavaScript・TypeScript の判定例

同じ関数を同じ共通引数で呼び、片方だけに条件と対応する末尾のオプションオブジェクトを渡す分岐は、オプションの有無を引数リストで表す。

```typescript
if (options.format !== undefined) {
  await processFile(input, output, { format: options.format });
} else {
  await processFile(input, output);
}

// 呼び出し回数と引数の省略を維持する
const format = options.format;
const formatArgs: [] | [{ format: string }] = format === undefined ? [] : [{ format }];
await processFile(input, output, ...formatArgs);
```
