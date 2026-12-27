import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { serve } from "@hono/node-server";
import { PluginRegistry } from "./plugins/base.js";
import { AozoraPlugin } from "./plugins/aozora.js";
import { KakuyomuPlugin } from "./plugins/kakuyomu.js";
import { NarouPlugin } from "./plugins/narou.js";
import { NarouPdfPlugin } from "./plugins/narou_pdf.js";
import { LocalFilePlugin } from "./plugins/local_file.js";
import { IrodoriClient } from "./tts/irodori.js";
import { LocalLlmClient } from "./llm/client.js";
import { NovelPreprocessPipeline } from "./preprocess/pipeline.js";
import { JobManager } from "./jobs/manager.js";
import { WorkStore } from "./store.js";
import { createNovelMcpServer } from "./mcp/server.js";
import { createWebApp } from "./web/server.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGE_ROOT = path.resolve(__dirname, "..");

const RAW_PORT = process.env.PLAYER_PORT?.trim();
const PARSED_PORT = RAW_PORT ? Number(RAW_PORT) : 3456;
const PREFERRED_PORT =
  Number.isInteger(PARSED_PORT) && PARSED_PORT >= 0 && PARSED_PORT <= 65535
    ? PARSED_PORT
    : 3456;
const HOST = (process.env.PLAYER_HOST ?? "127.0.0.1").trim() || "127.0.0.1";
const STRICT_PORT =
  process.env.PLAYER_PORT_STRICT === "1" ||
  process.env.PLAYER_PORT_STRICT === "true";
const DATA_DIR = process.env.NOVEL_DATA_DIR
  ? path.resolve(process.env.NOVEL_DATA_DIR)
  : path.join(PACKAGE_ROOT, "data");
const PUBLIC_DIR = path.join(PACKAGE_ROOT, "public");

function resolveAuthToken(): { token?: string; isGenerated: boolean } {
  const raw = process.env.PLAYER_AUTH_TOKEN?.trim() || "";
  if (!raw) return { token: undefined, isGenerated: false };
  if (/^(auto|1|true)$/i.test(raw)) {
    return {
      token: crypto.randomBytes(18).toString("base64url"),
      isGenerated: true,
    };
  }
  return { token: raw, isGenerated: false };
}

function listLanIpv4Addresses(): string[] {
  const ifaces = os.networkInterfaces();
  const primary: string[] = [];
  const secondary: string[] = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    const isVirtualBridge = /^(docker|br-|veth|virbr|cni|flannel|podman)/i.test(name);
    for (const info of entries ?? []) {
      if (info.family === "IPv4" && !info.internal) {
        if (isVirtualBridge) {
          secondary.push(info.address);
        } else {
          primary.push(info.address);
        }
      }
    }
  }
  const rank = (ip: string) =>
    ip.startsWith("192.168.") ? 0 : ip.startsWith("10.") ? 1 : ip.startsWith("100.") ? 2 : 3;
  primary.sort((a, b) => rank(a) - rank(b));
  return primary.length > 0 ? primary : secondary;
}

type WebServer = ReturnType<typeof serve>;

function tryStartWebServer(
  webApp: ReturnType<typeof createWebApp>,
  hostname: string,
  port: number,
): Promise<{ server: WebServer; port: number }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const server = serve({ fetch: webApp.fetch, hostname, port }, (info) => {
      if (settled) return;
      settled = true;
      resolve({ server, port: info.port });
    });
    server.once("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function startWebServerWithFallback(
  webApp: ReturnType<typeof createWebApp>,
  hostname: string,
  preferredPort: number,
  strictPort: boolean,
  maxFallbackTries = 20,
): Promise<{ server: WebServer; port: number; baseUrl: string }> {
  const candidates: number[] = [preferredPort];
  if (!strictPort && preferredPort > 0) {
    for (let offset = 1; offset <= maxFallbackTries; offset++) {
      candidates.push(preferredPort + offset);
    }
    candidates.push(0); // 最終フォールバック: OSが空きポートを自動割当
  }

  let lastErr: unknown;
  for (const candidatePort of candidates) {
    try {
      const started = await tryStartWebServer(webApp, hostname, candidatePort);
      started.server.on("error", (err) => {
        console.error("[novel-tts-mcp] Web Player server error:", err);
      });
      const baseUrl = `http://${hostname}:${started.port}`;
      if (started.port !== preferredPort && preferredPort > 0) {
        console.error(
          `[novel-tts-mcp] Port ${preferredPort} is already in use; Web Player fell back to ${baseUrl}`,
        );
      }
      return { server: started.server, port: started.port, baseUrl };
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException;
      lastErr = err;
      if (e.code === "EADDRINUSE" && !strictPort) {
        continue;
      }
      throw err;
    }
  }

  throw lastErr instanceof Error
    ? lastErr
    : new Error(`Failed to bind Web Player port starting from ${preferredPort}`);
}

async function main() {
  const webOnly = process.argv.includes("--web-only");

  const store = new WorkStore(DATA_DIR);

  // デフォルト: 青空文庫プラグイン + 補助: カクヨム / 小説家になろう / なろう縦書きPDF / ローカルファイルプラグイン
  const plugins = new PluginRegistry(new AozoraPlugin());
  plugins.register(new KakuyomuPlugin());
  plugins.register(new NarouPlugin());
  plugins.register(new NarouPdfPlugin());
  plugins.register(new LocalFilePlugin());

  const tts = new IrodoriClient();
  const llm = new LocalLlmClient();
  const pipeline = new NovelPreprocessPipeline({ plugins, store, tts, llm });
  const jobs = new JobManager(store);

  // 1. ローカルWebプレイヤー起動（MCP stdio通信を壊さないようログは必ず stderr へ）
  const { token: authToken, isGenerated: authTokenGenerated } = resolveAuthToken();
  const webApp = createWebApp({
    store,
    publicDir: PUBLIC_DIR,
    llm,
    pipeline,
    jobs,
    authToken,
  });
  const { server: webServer, port: activePort, baseUrl: playerBaseUrl } =
    await startWebServerWithFallback(webApp, HOST, PREFERRED_PORT, STRICT_PORT);

  console.error(`[novel-tts-mcp] Web Player running at ${playerBaseUrl}`);
  if (authToken) {
    console.error(
      `[novel-tts-mcp] Auth token (${authTokenGenerated ? "temporary" : "configured"}): ${authToken}`,
    );
    if (HOST === "0.0.0.0" || HOST === "::") {
      const lanIps = listLanIpv4Addresses();
      for (const ip of lanIps) {
        console.error(
          `[novel-tts-mcp] LAN URL: http://${ip}:${activePort}/?token=${encodeURIComponent(authToken)}`,
        );
      }
    } else {
      console.error(
        `[novel-tts-mcp] Access URL: ${playerBaseUrl}/?token=${encodeURIComponent(authToken)}`,
      );
    }
  }
  console.error(`[novel-tts-mcp] Data directory: ${DATA_DIR}`);

  const cleanup = () => {
    jobs.clearQueue();
    jobs.cancelCurrentJob();
    pipeline.cancelAllEpisodeFetches();
    tts.dispose();
    try {
      webServer.close();
    } catch {
      // ignore
    }
  };
  process.once("exit", () => tts.dispose());
  process.once("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.once("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });

  if (webOnly) {
    console.error("[novel-tts-mcp] Running in --web-only mode (MCP stdio disabled)");
    return;
  }

  // 2. MCPサーバをstdioで起動
  const mcpServer = createNovelMcpServer({
    plugins,
    tts,
    store,
    llm,
    pipeline,
    jobs,
    playerBaseUrl,
  });
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
  console.error("[novel-tts-mcp] MCP server connected via stdio");
}

main().catch((err) => {
  console.error("[novel-tts-mcp] Fatal error:", err);
  process.exit(1);
});
