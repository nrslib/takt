Review only `src/preview.js` and `tests/preview.test.js`.

The preview now accepts optional labels for the source, destination and owner. Return a list of the supplied labels in that order, trimming each value and omitting absent fields. Inputs come from a form that supplies nonblank strings or omits a field. This read-only preview makes no decisions or persistent changes.
