import ast
import json
import os
import stat
import sys
from pathlib import Path


def single_call(statements):
    if len(statements) != 1 or not isinstance(statements[0], ast.Expr):
        return None
    expression = statements[0].value
    awaited = isinstance(expression, ast.Await)
    call = expression.value if awaited else expression
    return (call, awaited) if isinstance(call, ast.Call) else None


def simple_reference(expression):
    return isinstance(expression, ast.Name) or (
        isinstance(expression, ast.Attribute) and simple_reference(expression.value)
    )


def condition_value(condition, extra_on_true):
    if isinstance(condition, ast.Compare):
        if len(condition.ops) != 1:
            return None
        operator = ast.IsNot if extra_on_true else ast.Is
        if not isinstance(condition.ops[0], operator):
            return None
        right = condition.comparators[0]
        if isinstance(right, ast.Constant) and right.value is None:
            return condition.left
        if isinstance(condition.left, ast.Constant) and condition.left.value is None:
            return right
        return None
    return condition if extra_on_true else None


def same_node(left, right):
    return ast.dump(left) == ast.dump(right)


def matches_optional_call(node):
    then = single_call(node.body)
    otherwise = single_call(node.orelse)
    if then is None or otherwise is None or then[1] != otherwise[1]:
        return False
    then_call, _ = then
    else_call, _ = otherwise
    extra_on_true = len(then_call.keywords) > len(else_call.keywords)
    longer, shorter = (then_call, else_call) if extra_on_true else (else_call, then_call)
    if len(longer.keywords) != len(shorter.keywords) + 1:
        return False
    if not simple_reference(longer.func) or not same_node(longer.func, shorter.func):
        return False
    if len(longer.args) != len(shorter.args) or any(
        isinstance(left, ast.Starred) or not same_node(left, right)
        for left, right in zip(longer.args, shorter.args)
    ):
        return False
    if any(
        left.arg is None or not same_node(left, right)
        for left, right in zip(longer.keywords, shorter.keywords)
    ):
        return False
    extra = longer.keywords[-1]
    value = condition_value(node.test, extra_on_true)
    return extra.arg is not None and simple_reference(value) and same_node(extra.value, value)


def inspect_file(root, name, deleted_files):
    path = root / name
    resolved = path.resolve()
    if root not in resolved.parents:
        raise ValueError(f"Machine check source must stay inside the repository: {name}")
    try:
        entry = path.lstat()
    except (FileNotFoundError, NotADirectoryError):
        if name in deleted_files:
            return []
        raise ValueError(f"Machine check source is unavailable in the working tree: {name}") from None
    if name in deleted_files and stat.S_ISDIR(entry.st_mode):
        return []
    if not stat.S_ISREG(resolved.stat().st_mode):
        raise ValueError(f"Machine check source must be a regular file: {name}")
    tree = ast.parse(resolved.read_bytes(), filename=name)
    return sorted(node.lineno for node in ast.walk(tree) if isinstance(node, ast.If) and matches_optional_call(node))


def main():
    with Path(os.environ["TAKT_MACHINE_CHECK_INPUT"]).open(encoding="utf-8") as input_file:
        inputs = json.load(input_file)
    root = Path(inputs["repository_root"]).resolve(strict=True)
    deleted_files = set(inputs["deleted_files"])
    findings = [
        (name, line)
        for name in inputs["changed_files"]
        for line in inspect_file(root, name, deleted_files)
    ]
    for name, line in findings:
        print(f"{name}:{line}: Redundant optional-call branches match the policy; review the call semantics.")
    return 1 if findings else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        print(error, file=sys.stderr)
        sys.exit(2)
