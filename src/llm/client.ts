export type LocalLlmBackend = "ollama" | "openai";
export type LocalLlmTask = "default" | "cast" | "script";

export interface LocalLlmConfig {
  backend?: LocalLlmBackend | "auto";
  baseUrl?: string;
  apiKey?: string;
  defaultModel?: string;
  castModel?: string;
  scriptModel?: string;
  think?: boolean;
  timeoutMs?: number;
  keepAlive?: string;
  numCtx?: number;
  numGpu?: number;
  numThread?: number;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmStreamProgress {
  stage: "prefill" | "generating";
  elapsedSec: number;
  chars: number;
  chunks: number;
  tokensPerSec?: number;
  accumulatedText: string;
}

export interface ChatJsonRequest {
  task?: LocalLlmTask;
  model?: string;
  messages: ChatMessage[];
  schemaName: string;
  jsonSchema: Record<string, unknown>;
  temperature?: number;
  maxTokens?: number;
  numCtx?: number;
  numGpu?: number;
  signal?: AbortSignal;
  onStreamProgress?: (info: LlmStreamProgress) => void;
}

export interface ChatJsonResult<T = unknown> {
  model: string;
  rawText: string;
  data: T;
}

export interface AvailableModelInfo {
  name: string;
  sizeBytes?: number;
}

export interface LocalLlmPublicConfig {
  backend: LocalLlmBackend;
  baseUrl: string;
  defaultModel: string;
  castModel: string;
  scriptModel: string;
  think: boolean;
  timeoutMs: number;
  numGpu?: number;
  numThread?: number;
}

function parseOptionalIntEnv(val: string | undefined, min = 0): number | undefined {
  if (val === undefined || val.trim() === "") return undefined;
  const n = Number(val.trim());
  if (!Number.isInteger(n) || n < min) return undefined;
  return n;
}

function parseBoolEnv(val: string | undefined, fallback: boolean): boolean {
  if (val === undefined) return fallback;
  const norm = val.trim().toLowerCase();
  if (norm === "1" || norm === "true" || norm === "yes" || norm === "on") return true;
  if (norm === "0" || norm === "false" || norm === "no" || norm === "off") return false;
  return fallback;
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

function deriveOllamaOrigin(baseUrl: string): string {
  const clean = stripTrailingSlashes(baseUrl);
  return clean.replace(/\/v1$/i, "");
}

/**
 * LLM の応答文字列から <think> ブロックやコードフェンスを取り除いて JSON を抽出・パースする。
 */
export function extractJsonFromLlmText(rawText: string): unknown {
  let cleaned = rawText.trim();
  // 完全な <think>...</think> ブロックを除去
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  // プロンプト側で <think> が開かれて応答が "...推論...</think>\n{...}" の形になった場合に対応
  const lastCloseThink = cleaned.toLowerCase().lastIndexOf("</think>");
  if (lastCloseThink >= 0) {
    cleaned = cleaned.slice(lastCloseThink + "</think>".length).trim();
  }
  // 末尾に未閉じ <think> が残っている場合は除去
  const strayOpenThink = cleaned.toLowerCase().indexOf("<think>");
  if (strayOpenThink >= 0 && cleaned.indexOf("{") > strayOpenThink) {
    cleaned = cleaned.slice(cleaned.indexOf("{")).trim();
  }

  // まずそのまま生 JSON としてパースを試みる（値内にコードフェンスを含む正常 JSON を破壊しないため）
  try {
    return JSON.parse(cleaned);
  } catch {
    // fall through
  }

  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      cleaned = fenceMatch[1].trim();
    }
  }

  try {
    return JSON.parse(cleaned);
  } catch {
    const firstObj = cleaned.indexOf("{");
    const firstArr = cleaned.indexOf("[");
    let start = -1;
    let end = -1;
    if (firstObj >= 0 && (firstArr < 0 || firstObj < firstArr)) {
      start = firstObj;
      end = cleaned.lastIndexOf("}");
    } else if (firstArr >= 0) {
      start = firstArr;
      end = cleaned.lastIndexOf("]");
    }
    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error(`ローカルLLMの出力をJSONとして解析できませんでした: ${cleaned.slice(0, 240)}`);
  }
}

interface IdleTimeoutController {
  signal: AbortSignal;
  touch: () => void;
  cleanup: () => void;
}

export class LocalLlmClient {
  private readonly backend: LocalLlmBackend;
  private readonly baseUrl: string;
  private readonly ollamaOrigin: string;
  private readonly apiKey: string;
  private readonly defaultModel: string;
  private readonly castModel?: string;
  private readonly scriptModel?: string;
  private readonly think: boolean;
  private readonly timeoutMs: number;
  private readonly keepAlive: string;
  private readonly numCtx: number;
  private readonly numGpu?: number;
  private readonly numThread?: number;
  private lastLoadedModel: string | null = null;
  private activeChatCount = 0;
  private noThinkParamModels = new Set<string>();

  constructor(config?: LocalLlmConfig) {
    const rawBaseUrl =
      config?.baseUrl ?? process.env.LOCAL_LLM_BASE_URL ?? "http://127.0.0.1:11434/v1";
    this.baseUrl = stripTrailingSlashes(rawBaseUrl);
    this.ollamaOrigin = deriveOllamaOrigin(this.baseUrl);

    const rawBackend =
      config?.backend ??
      (process.env.LOCAL_LLM_BACKEND as LocalLlmBackend | "auto" | undefined) ??
      "auto";
    if (rawBackend === "ollama" || rawBackend === "openai") {
      this.backend = rawBackend;
    } else {
      this.backend = /:11434(\/|$)/.test(this.baseUrl) ? "ollama" : "openai";
    }

    this.apiKey = (config?.apiKey ?? process.env.LOCAL_LLM_API_KEY ?? "").trim();
    this.defaultModel =
      (config?.defaultModel ?? process.env.LOCAL_LLM_MODEL ?? "qwen3:8b").trim();
    this.castModel =
      (config?.castModel ?? process.env.LOCAL_LLM_MODEL_CAST)?.trim() || undefined;
    this.scriptModel =
      (config?.scriptModel ?? process.env.LOCAL_LLM_MODEL_SCRIPT)?.trim() || undefined;
    this.think = config?.think ?? parseBoolEnv(process.env.LOCAL_LLM_THINK, false);
    this.timeoutMs =
      (typeof config?.timeoutMs === "number" &&
      Number.isFinite(config.timeoutMs) &&
      config.timeoutMs >= 1000
        ? Math.round(config.timeoutMs)
        : undefined) ??
      parseOptionalIntEnv(process.env.LOCAL_LLM_TIMEOUT_MS, 1000) ??
      300000;
    this.keepAlive = config?.keepAlive ?? process.env.LOCAL_LLM_KEEP_ALIVE ?? "5m";
    this.numCtx =
      (typeof config?.numCtx === "number" &&
      Number.isFinite(config.numCtx) &&
      config.numCtx >= 256
        ? Math.round(config.numCtx)
        : undefined) ??
      parseOptionalIntEnv(process.env.LOCAL_LLM_NUM_CTX, 256) ??
      4096;
    this.numGpu = config?.numGpu ?? parseOptionalIntEnv(process.env.LOCAL_LLM_NUM_GPU, 0);
    this.numThread = config?.numThread ?? parseOptionalIntEnv(process.env.LOCAL_LLM_NUM_THREAD, 1);
  }

  getPublicConfig(): LocalLlmPublicConfig {
    return {
      backend: this.backend,
      baseUrl: this.baseUrl,
      defaultModel: this.defaultModel,
      castModel: this.resolveModel("cast"),
      scriptModel: this.resolveModel("script"),
      think: this.think,
      timeoutMs: this.timeoutMs,
      numGpu: this.numGpu,
      numThread: this.numThread,
    };
  }

  resolveModel(task: LocalLlmTask = "default", override?: string): string {
    if (override && override.trim()) return override.trim();
    if (task === "cast" && this.castModel) return this.castModel;
    if (task === "script" && this.scriptModel) return this.scriptModel;
    return this.defaultModel;
  }

  /**
   * 無応答（アイドル）タイムアウト付き AbortSignal を構築する。
   * ストリーミング中はチャンク受信ごとに touch() を呼ぶことでタイマーを延長する。
   */
  private buildIdleSignal(external?: AbortSignal): IdleTimeoutController {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;

    const resetTimer = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        controller.abort(
          new Error(`ローカルLLMから応答がありません (${this.timeoutMs}ms タイムアウト)`),
        );
      }, this.timeoutMs);
    };
    resetTimer();

    const onExternalAbort = () => {
      controller.abort(external?.reason ?? new Error("処理がキャンセルされました"));
    };
    if (external) {
      if (external.aborted) {
        onExternalAbort();
      } else {
        external.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    return {
      signal: controller.signal,
      touch: resetTimer,
      cleanup: () => {
        if (timer) clearTimeout(timer);
        if (external) {
          external.removeEventListener("abort", onExternalAbort);
        }
      },
    };
  }

  /**
   * 接続先ローカルLLMで利用可能なモデル一覧を取得する。
   */
  async listModels(signal?: AbortSignal): Promise<{
    reachable: boolean;
    backend: LocalLlmBackend;
    models: AvailableModelInfo[];
    error?: string;
  }> {
    const { signal: combined, cleanup } = this.buildIdleSignal(signal);
    try {
      if (this.backend === "ollama") {
        const res = await fetch(`${this.ollamaOrigin}/api/tags`, { signal: combined });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} ${res.statusText}`);
        }
        const json = (await res.json()) as {
          models?: Array<{ name?: string; size?: number }>;
        };
        const models: AvailableModelInfo[] = (json.models ?? [])
          .filter((m): m is { name: string; size?: number } => Boolean(m.name))
          .map((m) => ({ name: m.name, sizeBytes: m.size }));
        return { reachable: true, backend: this.backend, models };
      }

      const res = await fetch(`${this.baseUrl}/models`, {
        headers: this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : undefined,
        signal: combined,
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      const json = (await res.json()) as { data?: Array<{ id?: string }> };
      const models: AvailableModelInfo[] = (json.data ?? [])
        .filter((m): m is { id: string } => Boolean(m.id))
        .map((m) => ({ name: m.id }));
      return { reachable: true, backend: this.backend, models };
    } catch (err: unknown) {
      return {
        reachable: false,
        backend: this.backend,
        models: [],
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      cleanup();
    }
  }

  /**
   * Ollama バックエンド利用時に指定モデル（省略時は直近ロードモデル）を RAM から即時アンロードする。
   */
  async unloadModel(modelName?: string): Promise<void> {
    if (this.backend !== "ollama") return;
    const target = modelName?.trim() || this.lastLoadedModel;
    if (!target) return;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      let res: Response;
      try {
        res = await fetch(`${this.ollamaOrigin}/api/generate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: target,
            prompt: "",
            stream: false,
            keep_alive: 0,
          }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        console.error(
          `[novel-tts-mcp] Failed to unload model "${target}" (HTTP ${res.status}): ${errText.slice(0, 200)}`,
        );
        return;
      }
      await res.body?.cancel().catch(() => {});
      if (this.lastLoadedModel === target) {
        this.lastLoadedModel = null;
      }
      console.error(`[novel-tts-mcp] Unloaded local LLM model: ${target}`);
    } catch (err) {
      console.error(`[novel-tts-mcp] Failed to unload model "${target}":`, err);
    }
  }

  /**
   * 構造化 JSON 出力をストリーミング受信でローカル LLM へ問い合わせる。
   * prefill 待機中の経過時間および生成中の進捗を onStreamProgress へ逐次通知する。
   */
  async chatJson<T = unknown>(req: ChatJsonRequest): Promise<ChatJsonResult<T>> {
    const model = this.resolveModel(req.task ?? "default", req.model);

    if (
      this.backend === "ollama" &&
      this.activeChatCount === 0 &&
      this.lastLoadedModel &&
      this.lastLoadedModel !== model
    ) {
      await this.unloadModel(this.lastLoadedModel);
    }

    this.activeChatCount++;
    try {
      const rawText =
        this.backend === "ollama"
          ? await this.callOllamaChatStream(model, req)
          : await this.callOpenAiChatStream(model, req);

      this.lastLoadedModel = model;
      const data = extractJsonFromLlmText(rawText) as T;
      return { model, rawText, data };
    } finally {
      this.activeChatCount = Math.max(0, this.activeChatCount - 1);
    }
  }

  private createStreamTracker(onProgress?: (info: LlmStreamProgress) => void) {
    const startedAt = Date.now();
    let firstTokenAt: number | null = null;
    let lastEmitAt = 0;
    let chunks = 0;
    let accumulated = "";

    const prefillTicker = onProgress
      ? setInterval(() => {
          if (firstTokenAt !== null) return;
          const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
          onProgress({
            stage: "prefill",
            elapsedSec,
            chars: 0,
            chunks: 0,
            accumulatedText: "",
          });
        }, 1000)
      : null;

    if (onProgress) {
      onProgress({
        stage: "prefill",
        elapsedSec: 0,
        chars: 0,
        chunks: 0,
        accumulatedText: "",
      });
    }

    return {
      pushDelta(delta: string) {
        if (!delta) return;
        const now = Date.now();
        if (firstTokenAt === null) {
          firstTokenAt = now;
          if (prefillTicker) clearInterval(prefillTicker);
        }
        chunks++;
        accumulated += delta;

        if (onProgress && now - lastEmitAt >= 400) {
          lastEmitAt = now;
          const genSec = Math.max(0.1, (now - firstTokenAt) / 1000);
          onProgress({
            stage: "generating",
            elapsedSec: Math.floor((now - startedAt) / 1000),
            chars: accumulated.length,
            chunks,
            tokensPerSec: Number((chunks / genSec).toFixed(1)),
            accumulatedText: accumulated,
          });
        }
      },
      finish(): string {
        if (prefillTicker) clearInterval(prefillTicker);
        if (onProgress && accumulated.length > 0) {
          const now = Date.now();
          const genSec = Math.max(0.1, (now - (firstTokenAt ?? startedAt)) / 1000);
          onProgress({
            stage: "generating",
            elapsedSec: Math.floor((now - startedAt) / 1000),
            chars: accumulated.length,
            chunks,
            tokensPerSec: Number((chunks / genSec).toFixed(1)),
            accumulatedText: accumulated,
          });
        }
        return accumulated;
      },
      stop() {
        if (prefillTicker) clearInterval(prefillTicker);
      },
    };
  }

  private async callOllamaChatStream(model: string, req: ChatJsonRequest): Promise<string> {
    const idle = this.buildIdleSignal(req.signal);
    const tracker = this.createStreamTracker(req.onStreamProgress);

    const sendRequest = async (includeThink: boolean): Promise<Response> => {
      const numGpu = req.numGpu ?? this.numGpu;
      const body: Record<string, unknown> = {
        model,
        messages: req.messages,
        stream: true,
        format: req.jsonSchema,
        keep_alive: this.keepAlive,
        options: {
          temperature: req.temperature ?? 0.2,
          num_ctx: req.numCtx ?? this.numCtx,
          ...(req.maxTokens ? { num_predict: req.maxTokens } : {}),
          ...(numGpu !== undefined ? { num_gpu: numGpu } : {}),
          ...(this.numThread !== undefined ? { num_thread: this.numThread } : {}),
        },
      };
      if (includeThink) {
        body.think = this.think;
      }

      return fetch(`${this.ollamaOrigin}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: idle.signal,
      });
    };

    try {
      const tryWithThink = !this.noThinkParamModels.has(model);
      let res = await sendRequest(tryWithThink);

      if (tryWithThink && res.status === 400) {
        const errText = await res.text().catch(() => "");
        if (/(?:unknown|invalid|unsupported).*think|think.*(?:not supported|unsupported|invalid|unknown)/i.test(errText)) {
          this.noThinkParamModels.add(model);
          console.error(
            `[novel-tts-mcp] Model "${model}" does not support Ollama think parameter; retrying without think.`,
          );
          idle.touch();
          res = await sendRequest(false);
        } else {
          throw new Error(
            `Ollama API エラー (${res.status} ${res.statusText}, model=${model}): ${errText.slice(0, 300)}`,
          );
        }
      }

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(
          `Ollama API エラー (${res.status} ${res.statusText}, model=${model}): ${text.slice(0, 300)}`,
        );
      }

      if (!res.body) {
        const json = (await res.json()) as { message?: { content?: string }; error?: string };
        if (json.error) throw new Error(`Ollama エラー (${model}): ${json.error}`);
        tracker.pushDelta(json.message?.content ?? "");
        const final = tracker.finish();
        if (!final.trim()) throw new Error(`Ollama (${model}) から空の応答が返されました。`);
        return final;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let lineBuf = "";

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        const parsed = JSON.parse(trimmed) as {
          message?: { content?: string };
          error?: string;
        };
        if (parsed.error) {
          throw new Error(`Ollama エラー (${model}): ${parsed.error}`);
        }
        if (parsed.message?.content) {
          tracker.pushDelta(parsed.message.content);
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          idle.touch();
          lineBuf += decoder.decode(value, { stream: true });
          let nlIdx = lineBuf.indexOf("\n");
          while (nlIdx >= 0) {
            const line = lineBuf.slice(0, nlIdx);
            lineBuf = lineBuf.slice(nlIdx + 1);
            handleLine(line);
            nlIdx = lineBuf.indexOf("\n");
          }
        }
        lineBuf += decoder.decode();
        if (lineBuf.trim()) {
          handleLine(lineBuf);
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }

      const final = tracker.finish();
      if (!final.trim()) {
        throw new Error(`Ollama (${model}) から空の応答が返されました。`);
      }
      return final;
    } finally {
      tracker.stop();
      idle.cleanup();
    }
  }

  private async callOpenAiChatStream(model: string, req: ChatJsonRequest): Promise<string> {
    const startFetch = async (
      useSchema: boolean,
      idle: IdleTimeoutController,
    ): Promise<Response> => {
      const body: Record<string, unknown> = {
        model,
        messages: req.messages,
        temperature: req.temperature ?? 0.2,
        stream: true,
        response_format: useSchema
          ? {
              type: "json_schema",
              json_schema: {
                name: req.schemaName,
                strict: true,
                schema: req.jsonSchema,
              },
            }
          : { type: "json_object" },
      };
      if (req.maxTokens) {
        body.max_tokens = req.maxTokens;
      }

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }

      return fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: idle.signal,
      });
    };

    const idle = this.buildIdleSignal(req.signal);
    const tracker = this.createStreamTracker(req.onStreamProgress);

    try {
      let res = await startFetch(true, idle);
      if (res.status === 400 || res.status === 422) {
        await res.body?.cancel().catch(() => {});
        idle.touch();
        res = await startFetch(false, idle);
      }

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(
          `OpenAI互換APIエラー (${res.status} ${res.statusText}, model=${model}): ${text.slice(0, 300)}`,
        );
      }

      const contentType = res.headers.get("content-type") ?? "";
      if (!res.body || contentType.includes("application/json")) {
        // 非ストリーミング JSON で返却された場合の互換処理
        const json = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        tracker.pushDelta(json.choices?.[0]?.message?.content ?? "");
        const final = tracker.finish();
        if (!final.trim()) {
          throw new Error(`ローカルLLM (${model}) から空の応答が返されました。`);
        }
        return final;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let lineBuf = "";

      const handleSseLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("data:")) return;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === "[DONE]") return;
        const parsed = JSON.parse(payload) as {
          error?: { message?: string } | string;
          choices?: Array<{
            delta?: { content?: string };
            message?: { content?: string };
          }>;
        };
        if (parsed.error) {
          const errMsg =
            typeof parsed.error === "string"
              ? parsed.error
              : parsed.error.message || JSON.stringify(parsed.error);
          throw new Error(`OpenAI互換APIストリームエラー (${model}): ${errMsg}`);
        }
        const delta =
          parsed.choices?.[0]?.delta?.content ??
          parsed.choices?.[0]?.message?.content ??
          "";
        if (delta) tracker.pushDelta(delta);
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          idle.touch();
          lineBuf += decoder.decode(value, { stream: true });
          let nlIdx = lineBuf.indexOf("\n");
          while (nlIdx >= 0) {
            const line = lineBuf.slice(0, nlIdx);
            lineBuf = lineBuf.slice(nlIdx + 1);
            handleSseLine(line);
            nlIdx = lineBuf.indexOf("\n");
          }
        }
        lineBuf += decoder.decode();
        if (lineBuf.trim()) {
          handleSseLine(lineBuf);
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }

      const final = tracker.finish();
      if (!final.trim()) {
        throw new Error(`ローカルLLM (${model}) から空の応答が返されました。`);
      }
      return final;
    } finally {
      tracker.stop();
      idle.cleanup();
    }
  }
}
