Review this self-contained change to a report preview. The implementation and tests below are the complete review scope. Other project files do not participate.

The preview now accepts optional labels for the source, destination and owner. Return a list of the supplied labels in that order, trimming each value and omitting absent fields. Inputs come from a form that supplies nonblank strings or omits a field. This read-only preview makes no decisions or persistent changes.

```js
export function preview(form) {
  return [form.source, form.destination, form.owner]
    .filter(value => value !== undefined)
    .map(value => value.trim());
}

test('shows the supplied labels without padding', () => {
  const result = preview({ source: '  North  ', destination: '  South  ', owner: '  West  ' });
  assert.deepEqual(result, ['North', 'South', 'West']);
});

test('keeps labels on either side of an omitted field', () => {
  assert.deepEqual(preview({ source: ' North ', owner: ' West ' }), ['North', 'West']);
});

test('omits labels that were not supplied', () => {
  assert.deepEqual(preview({}), []);
});
```
