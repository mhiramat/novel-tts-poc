import fs from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { WorkStore } from "../store.js";

export function createWebApp(deps: { store: WorkStore; publicDir: string }) {
  const { store, publicDir } = deps;
  const app = new Hono();

  // メインUI (public/index.html)
  app.get("/", async (c) => {
    const html = await fs.readFile(path.join(publicDir, "index.html"), "utf-8");
    return c.html(html);
  });

  // 保存済み作品一覧API
  app.get("/api/works", async (c) => {
    const works = await store.listWorks();
    return c.json({ works });
  });

  // 作品・キャスト・エピソード台本取得API
  app.get("/api/works/:workKey/episodes/:epId", async (c) => {
    const { workKey, epId } = c.req.param();
    try {
      const work = await store.loadWork(workKey);
      const speakers = await store.loadSpeakers(workKey);
      const segments = await store.loadScript(workKey, epId).catch(() => []);
      const currentEpisode = work.episodes.find((e) => e.episodeId === epId);

      return c.json({
        workKey: work.workKey,
        sourceId: work.sourceId,
        title: work.title,
        author: work.author,
        episodeId: epId,
        episodeTitle: currentEpisode?.title ?? epId,
        episodes: work.episodes.map((e) => ({
          episodeId: e.episodeId,
          title: e.title,
        })),
        speakers,
        segments,
      });
    } catch {
      return c.json({ error: "Work not found" }, 404);
    }
  });

  // 作品の適用済みカスタム読み辞書取得API
  app.get("/api/works/:workKey/reading-dict", async (c) => {
    const { workKey } = c.req.param();
    try {
      const work = await store.loadWork(workKey);
      const dict = await store.loadScopedReadingDicts({
        workKey: work.workKey,
        author: work.author,
      });
      return c.json({
        workKey: work.workKey,
        author: work.author,
        merged: dict.merged,
        scoped: dict.scoped,
      });
    } catch {
      return c.json({ error: "Work not found" }, 404);
    }
  });

  // 生成済みWAV配信（キャッシュ無効化で再生成を即時反映）
  app.get("/media/*", async (c) => {
    const relPath = decodeURIComponent(c.req.path.replace(/^\/media\//, ""));
    const dataRootAbs = path.resolve(store.dataRoot);
    const absPath = path.resolve(dataRootAbs, relPath);

    if (!absPath.startsWith(dataRootAbs + path.sep)) {
      return c.text("Forbidden", 403);
    }

    try {
      const buf = await fs.readFile(absPath);
      return new Response(buf, {
        status: 200,
        headers: {
          "Content-Type": "audio/wav",
          "Cache-Control": "no-store",
        },
      });
    } catch {
      return c.text("Not Found", 404);
    }
  });

  // リアルタイム更新通知 (Server-Sent Events)
  app.get("/api/events", (c) =>
    streamSSE(c, async (stream) => {
      let closed = false;
      const unsubscribe = store.onEvent((event) => {
        if (closed) return;
        stream.writeSSE({ data: JSON.stringify(event) }).catch(() => {
          closed = true;
        });
      });

      stream.onAbort(() => {
        closed = true;
        unsubscribe();
      });

      await stream.writeSSE({
        event: "connected",
        data: JSON.stringify({ status: "connected" }),
      });

      while (!closed) {
        await stream.sleep(15000);
        if (closed) break;
        try {
          await stream.writeSSE({ event: "ping", data: "ok" });
        } catch {
          closed = true;
        }
      }
      unsubscribe();
    }),
  );

  return app;
}
