import { describe, test, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { findBarePython } = require("./bare-python-match.js");

describe("findBarePython (#1463)", () => {
  test.each([
    "python",
    "python -",
    "python - 2>/dev/null",
    "python - </dev/null 2>/dev/null",
    "python3 < NUL",
    "python -u -X utf8 -",
    "python -i",
    "py -3.12",
    "PYTHONUTF8=1 python.exe -",
    '"C:/Program Files/Python314/python.exe" -',
    "python - <<'EOF'\nEOF",
    "python - <<'EOF'\n\n  \nEOF",
    "cd x && python - 2>&1 | tail -3",
    "echo a || python",
    "x=$(python -)",
    "if true; then python; fi",
  ])("nothing to run: %s", (cmd) => {
    expect(findBarePython(cmd)).toHaveLength(1);
  });

  test.each([
    "python -c 1",
    "python -Ic 'print(1)'",
    "python x.py",
    "python -u x.py < /dev/null",
    "python -X utf8 -m pytest",
    "python --version",
    "python -V",
    "py -0p",
    "py -3 x.py",
    "python $SCRIPT",
    'python "$@"',
    "printf x | python -",
    "cat a.py |& python3 -",
    "cat a | { read x; python -; }",
    "python - < script.py",
    "python - <<< 'print(1)'",
    "python - <<'EOF'\nprint(1)\nEOF",
    "python - a b <<EOF\nprint(1)\nEOF",
    "PYTHON_BASIC_REPL=1 python -",
    "timeout 5 python -",
    "which python",
    "echo 'python -'",
    "git commit -m 'fix python'",
    "git commit -F - <<'EOF'\npython\nEOF",
    "ls # python",
    "pythonx",
  ])("fine: %s", (cmd) => {
    expect(findBarePython(cmd)).toEqual([]);
  });

  test.each([
    "case $x in\nnode) a;;\npython) b;;\nesac",
    "case $x in a) ;; python|node) b;; esac",
    "PY=(python3)",
    "PY=(py -3)",
    "PY=(\n  python3\n  node\n)",
    "[[ $n =~ ^(python|node)$ ]]",
    "[[ $n =~ (python) ]]",
    "python - < <(cat a)",
    "run() { python -; }; cat a | run",
    "function run { python -; }",
  ])("no call, or input that cannot be read: %s", (cmd) => {
    expect(findBarePython(cmd)).toEqual([]);
  });

  test.each(["(python -)", "(cd x && python)", "python | tail", "a=(1 2); python -"])("still a call: %s", (cmd) => {
    expect(findBarePython(cmd)).toHaveLength(1);
  });

  test.each([
    "Where-Object { $_.Name.Contains('python') }",
    '$n.StartsWith("python")',
    "[regex]::Escape('python')",
    "Join-Path $d ('python.exe')",
    "switch ($x) { 'python' { 1 } }",
    "switch ($x) { python { 1 } }",
    "foreach ($c in @('python')) { $c }",
    "@(\n  'python'\n  'node'\n)",
  ])("PowerShell text, no call: %s", (cmd) => {
    expect(findBarePython(cmd, "powershell")).toEqual([]);
  });

  test("PowerShell: `&` runs a quoted path", () => {
    expect(findBarePython("& 'C:/Python/python.exe' -", "powershell")).toHaveLength(1);
    expect(findBarePython("cd x; & 'python'", "powershell")).toHaveLength(1);
  });

  test("PowerShell: a here-string piped in is input, a bare call is not", () => {
    expect(findBarePython("@'\nprint(1)\n'@ | python -", "powershell")).toEqual([]);
    expect(findBarePython("& python -", "powershell")).toHaveLength(1);
    expect(findBarePython("Get-Location; python", "powershell")).toEqual(["python"]);
  });
});
