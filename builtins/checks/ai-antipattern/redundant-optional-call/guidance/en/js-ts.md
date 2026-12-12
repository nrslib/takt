### JavaScript and TypeScript example

When both branches call the same function with the same leading arguments and only one passes a trailing options object tied to the condition, express the optional argument in the argument list.

```typescript
if (options.format !== undefined) {
  await processFile(input, output, { format: options.format });
} else {
  await processFile(input, output);
}

// Preserve the call count and argument omission.
const format = options.format;
const formatArgs: [] | [{ format: string }] = format === undefined ? [] : [{ format }];
await processFile(input, output, ...formatArgs);
```
