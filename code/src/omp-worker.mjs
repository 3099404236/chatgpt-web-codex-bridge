import { spawn } from "node:child_process";

function compactWorkerPrompt({ objective, files, testCommand, forbiddenPaths = [] }) {
  return [
    "You are an implementation worker for exactly one small coding task.",
    `Objective: ${objective}`,
    `Allowed files (edit no others): ${files.join(", ")}`,
    `Forbidden paths: ${forbiddenPaths.length ? forbiddenPaths.join(", ") : "everything outside the workspace and the allowed files"}`,
    `Required verification command: ${testCommand}`,
    "Constraints: do not redesign architecture; inspect before editing; keep the diff under 150 lines unless purely mechanical; run the exact verification command; report files changed, test result, and any limitation.",
  ].join("\n");
}

export function runOmpWorker({
  cwd,
  objective,
  files,
  forbiddenPaths = [],
  testCommand,
  model = "opencode-go/deepseek-v4-flash:max",
  onEvent = () => {},
  signal,
}) {
  const args = [
    "--mode", "rpc",
    "--cwd", cwd,
    "--model", model,
    "--profile", "codex-web",
    "--no-extensions",
    "--no-skills",
    "--no-title",
    "--auto-approve",
    "--max-time", "15m",
    "--tools", "read,bash,edit,write,grep,glob,lsp,todo",
  ];
  const child = spawn("omp", args, {
    cwd,
    windowsHide: true,
    shell: process.platform === "win32",
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env },
  });
  let stdoutBuffer = "";
  let stderr = "";
  let finalText = "";
  let settled = false;

  const completion = new Promise((resolve, reject) => {
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(result);
    };
    const abort = () => {
      child.kill();
      finish(new Error("OMP worker was cancelled."));
    };
    signal?.addEventListener("abort", abort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk;
      let newline;
      while ((newline = stdoutBuffer.indexOf("\n")) >= 0) {
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (!line) continue;
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          onEvent({ type: "worker.stdout", text: line });
          continue;
        }
        onEvent(frame);
        const delta = frame?.assistantMessageEvent?.delta;
        if (typeof delta === "string") finalText += delta;
        if (frame.type === "agent_end" && frame.isTerminal !== false) {
          child.stdin.end();
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      onEvent({ type: "worker.stderr", text: chunk });
    });
    child.once("error", (error) => finish(error));
    child.once("exit", (code) => {
      if (code === 0) finish(null, { text: finalText.trim(), stderr: stderr.trim(), exitCode: code });
      else finish(new Error(`OMP worker exited with code ${code}: ${stderr.trim()}`));
    });

    const prompt = compactWorkerPrompt({ objective, files, forbiddenPaths, testCommand });
    child.stdin.write(`${JSON.stringify({ id: "prompt-1", type: "prompt", message: prompt })}\n`);
  });

  return { child, completion };
}

