import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

function assertInsideWorkspace(root, candidate) {
  const resolved = path.resolve(root, candidate);
  const relative = path.relative(root, resolved);
  if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
    const firstSegment = relative.split(path.sep)[0]?.toLowerCase();
    if (firstSegment === ".git") throw new Error("Refusing to patch protected .git metadata.");
    return resolved;
  }
  throw new Error(`Patch path escapes the workspace: ${candidate}`);
}

function parseOperations(patchText) {
  const normalized = String(patchText ?? "").replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");
  if (lines[0] !== "*** Begin Patch") throw new Error("Patch must start with *** Begin Patch.");

  const operations = [];
  let index = 1;
  while (index < lines.length) {
    const line = lines[index];
    if (line === "*** End Patch") return operations;
    if (!line) {
      index += 1;
      continue;
    }

    const header = line.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/);
    if (!header) throw new Error(`Unexpected patch line: ${line}`);
    const operation = { type: header[1].toLowerCase(), file: header[2].trim(), lines: [] };
    index += 1;
    while (
      index < lines.length &&
      lines[index] !== "*** End Patch" &&
      !/^\*\*\* (?:Add|Update|Delete) File: /.test(lines[index])
    ) {
      const move = lines[index].match(/^\*\*\* Move to: (.+)$/);
      if (move) operation.moveTo = move[1].trim();
      else operation.lines.push(lines[index]);
      index += 1;
    }
    while (operation.lines.at(-1) === "") operation.lines.pop();
    operations.push(operation);
  }
  throw new Error("Patch must end with *** End Patch.");
}

function splitText(text) {
  const normalized = text.replaceAll("\r\n", "\n");
  const finalNewline = normalized.endsWith("\n");
  return {
    lines: (finalNewline ? normalized.slice(0, -1) : normalized).split("\n"),
    finalNewline,
    newline: text.includes("\r\n") ? "\r\n" : "\n",
  };
}

function findSubsequence(lines, expected, startAt) {
  if (expected.length === 0) return lines.length;
  for (let start = Math.max(0, startAt); start <= lines.length - expected.length; start += 1) {
    if (expected.every((line, offset) => lines[start + offset] === line)) return start;
  }
  return -1;
}

function applyUpdate(original, patchLines, file) {
  const split = splitText(original);
  let lines = split.lines;
  const hunks = [];
  let current = [];
  for (const line of patchLines) {
    if (line.startsWith("@@")) {
      if (current.length > 0) hunks.push(current);
      current = [];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) hunks.push(current);
  if (hunks.length === 0) throw new Error(`Update for ${file} does not contain a hunk.`);

  let cursor = 0;
  for (const hunk of hunks) {
    const decoded = hunk.map((line) => {
      const prefix = line[0];
      if (![" ", "+", "-"].includes(prefix)) {
        throw new Error(`Invalid hunk line for ${file}: ${line}`);
      }
      return { prefix, text: line.slice(1) };
    });
    const before = decoded.filter(({ prefix }) => prefix !== "+").map(({ text }) => text);
    const after = decoded.filter(({ prefix }) => prefix !== "-").map(({ text }) => text);
    const at = findSubsequence(lines, before, cursor);
    if (at < 0) {
      throw new Error(`Failed to find expected lines in ${file}:\n${before.join("\n")}`);
    }
    lines = [...lines.slice(0, at), ...after, ...lines.slice(at + before.length)];
    cursor = at + after.length;
  }

  const joined = lines.join(split.newline);
  return joined + (split.finalNewline ? split.newline : "");
}

export async function applyPatchText(patchText, { cwd = process.cwd() } = {}) {
  const root = path.resolve(cwd);
  const operations = parseOperations(patchText);
  if (operations.length === 0) throw new Error("Patch does not contain any file operations.");
  const virtual = new Map();

  const load = async (absolutePath) => {
    if (virtual.has(absolutePath)) return virtual.get(absolutePath);
    try {
      const text = await readFile(absolutePath, "utf8");
      virtual.set(absolutePath, text);
      return text;
    } catch (error) {
      if (error?.code === "ENOENT") {
        virtual.set(absolutePath, null);
        return null;
      }
      throw error;
    }
  };

  for (const operation of operations) {
    const target = assertInsideWorkspace(root, operation.file);
    const current = await load(target);
    if (operation.type === "add") {
      if (current !== null) throw new Error(`Cannot add existing file: ${operation.file}`);
      const invalid = operation.lines.find((line) => !line.startsWith("+"));
      if (invalid !== undefined) throw new Error(`Invalid add-file line: ${invalid}`);
      const content = operation.lines.map((line) => line.slice(1)).join("\n") + "\n";
      virtual.set(target, content);
    } else if (operation.type === "delete") {
      if (current === null) throw new Error(`Cannot delete missing file: ${operation.file}`);
      virtual.set(target, null);
    } else {
      if (current === null) throw new Error(`Cannot update missing file: ${operation.file}`);
      const updated = applyUpdate(current, operation.lines, operation.file);
      if (operation.moveTo) {
        const destination = assertInsideWorkspace(root, operation.moveTo);
        if ((await load(destination)) !== null) {
          throw new Error(`Cannot move over existing file: ${operation.moveTo}`);
        }
        virtual.set(target, null);
        virtual.set(destination, updated);
      } else {
        virtual.set(target, updated);
      }
    }
  }

  for (const [absolutePath, content] of virtual) {
    if (content === null) {
      await unlink(absolutePath).catch((error) => {
        if (error?.code !== "ENOENT") throw error;
      });
    }
  }
  for (const [absolutePath, content] of virtual) {
    if (content === null) continue;
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, content, "utf8");
  }

  return {
    ok: true,
    files: operations.map((operation) => operation.moveTo ?? operation.file),
  };
}

async function main() {
  const flagIndex = process.argv.indexOf("--base64");
  if (flagIndex < 0 || !process.argv[flagIndex + 1]) {
    throw new Error("Usage: node apply-patch-fallback.mjs --base64 <patch-base64>");
  }
  const patchText = Buffer.from(process.argv[flagIndex + 1], "base64").toString("utf8");
  const result = await applyPatchText(patchText);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`PATCH_FALLBACK_ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
