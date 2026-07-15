import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyPatchText } from "../scripts/apply-patch-fallback.mjs";

test("applies update, add, move, and delete operations inside the workspace", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "patch-fallback-"));
  try {
    await writeFile(path.join(cwd, "update.txt"), "before\nkeep\n", "utf8");
    await writeFile(path.join(cwd, "move.txt"), "move me\n", "utf8");
    await writeFile(path.join(cwd, "delete.txt"), "delete me\n", "utf8");
    const result = await applyPatchText(
      [
        "*** Begin Patch",
        "*** Update File: update.txt",
        "@@",
        "-before",
        "+after",
        " keep",
        "*** Add File: added.txt",
        "+new file",
        "*** Update File: move.txt",
        "*** Move to: moved.txt",
        "@@",
        "-move me",
        "+moved",
        "*** Delete File: delete.txt",
        "*** End Patch",
      ].join("\n"),
      { cwd },
    );
    assert.equal(result.ok, true);
    assert.equal(await readFile(path.join(cwd, "update.txt"), "utf8"), "after\nkeep\n");
    assert.equal(await readFile(path.join(cwd, "added.txt"), "utf8"), "new file\n");
    assert.equal(await readFile(path.join(cwd, "moved.txt"), "utf8"), "moved\n");
    await assert.rejects(readFile(path.join(cwd, "move.txt"), "utf8"), /ENOENT/);
    await assert.rejects(readFile(path.join(cwd, "delete.txt"), "utf8"), /ENOENT/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("rejects patch paths outside the workspace", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "patch-fallback-"));
  try {
    await assert.rejects(
      applyPatchText(
        "*** Begin Patch\n*** Add File: ../escape.txt\n+no\n*** End Patch",
        { cwd },
      ),
      /escapes the workspace/,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
