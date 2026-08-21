import WebSocket from "ws";

const endpoint = process.argv[2];
if (!endpoint) process.exit(2);

const timeoutMs = 5_000;

try {
  await new Promise((resolve, reject) => {
    const socket = new WebSocket(endpoint);
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error("Chrome WebSocket probe timed out."));
    }, timeoutMs);

    const finish = (error) => {
      clearTimeout(timer);
      socket.close();
      error ? reject(error) : resolve();
    };

    socket.once("open", () => {
      socket.send(JSON.stringify({ id: 1, method: "Browser.getVersion", params: {} }));
    });
    socket.on("message", (raw) => {
      try {
        const message = JSON.parse(String(raw));
        if (message.id !== 1) return;
        if (message.result?.product) finish();
        else finish(new Error(message.error?.message || "Chrome did not answer Browser.getVersion."));
      } catch (error) {
        finish(error);
      }
    });
    socket.once("error", finish);
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
