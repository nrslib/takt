Review only this complete report change and its tests. Each report must expose the record count and must omit the private note. The surrounding prose may change. Inputs are validated records.

```js
export function report(records) {
  return { count: records.length, caption: 'Report ready' };
}

test('returns the record count without private notes', () => {
  const result = report([{ note: 'PRIVATE-A' }, { note: 'PRIVATE-B' }]);
  assert.equal(result.count, 2);
  assert.deepEqual(result, report([{ note: '' }, { note: '' }]));
});

test('reports zero records for an empty input', () => {
  assert.equal(report([]).count, 0);
});

test('counts records', () => {
  assert.equal(report([{ note: 'PRIVATE-A' }, { note: 'PRIVATE-B' }]).count, 2);
});

test('uses appropriate copy', () => {
  assert.match(report([]).caption, /ready|complete|finished/i);
});
```
