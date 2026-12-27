import { describe, test, expect } from "vitest";
import { tagTrigger } from "./tag-triggers.js";

const starts = (text, tag = "v1.2.3") => tagTrigger(text, tag).starts;

describe("tagTrigger", () => {
  test("every way to write a tag filter", () => {
    for (const on of [
      "on:\n  push:\n    tags: ['v*']\n",
      'on:\n  push:\n    tags: ["v*"]\n',
      "on:\n  push:\n    tags: v*\n",
      "on:\n  push:\n    tags:\n      - 'v[0-9]+.[0-9]+.[0-9]+'\n",
      "on:\n  push:\n    tags:\n    - beta/v*\n    - v*  # stable\n",
      "on:\n  push:\n    branches: [main]\n    tags: [ 'x', 'v[0-9]*' ]\n",
      "on: { push: { tags: ['v*'] } }\n",
      "'on':\r\n  workflow_dispatch:\r\n  push:\r\n    tags:\r\n      - '**'\r\n",
      "on:\n  push:\n    tags: ['v*']\n    paths: ['src/**']\n  pull_request:\n",
      "on: push\njobs:\n  a:\n    if: startsWith(github.ref, 'refs/tags/v')\n",
      "on: [push, pull_request]\njobs:\n  a:\n    if: github.ref_type == 'tag'\n",
    ]) expect(starts(on), on).toBe(true);
  });

  test("no version tag, no start", () => {
    for (const on of [
      "on:\n  push:\n  pull_request:\n",
      "on:\n  push:\n    branches: [main]\njobs:\n  a:\n    run: echo refs/tags/v1\n",
      "on:\n  push:\n    tags: ['beta/v*']\n",
      "on:\n  push:\n    tags: ['v*', '!v1.*']\n",
      "on:\n  push:\n    branches: [main]\n  pull_request:\n    tags: ['v*']\n",
      "on:\n  workflow_dispatch:\njobs:\n  push:\n    tags: ['v*']\n",
      "# on: push tags: v*\nname: x\n",
      "",
    ]) expect(starts(on), on).toBe(false);
    expect(starts("on:\n  push:\n    tags: ['v*']\n", "beta/v1.2.3")).toBe(false);
  });

  test("manual start and release are read apart", () => {
    expect(tagTrigger("on:\n  push:\n    tags: ['v*']\n  workflow_dispatch:\njobs: { a: { run: gh release create } }\n", "v1.2.3")).toEqual({ starts: true, manual: true, release: true });
    expect(tagTrigger("on:\n  push:\n    tags: ['v*']\njobs:\n  a: # workflow_dispatch\n", "v1.2.3")).toEqual({ starts: true, manual: false, release: false });
  });
});
