### Python example

When both branches call the same function with the same leading arguments and only one passes a keyword argument, consider assembling those arguments before the call.

```python
kwargs = {"encoding": encoding} if encoding is not None else {}
write_text(path, text, **kwargs)
```

Omit the keyword argument on the branch that uses its default. Preserve the order of branch-specific preprocessing and side effects.
