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
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatJsonRequest {
  task?: LocalLlmTask;
  model?: string;
  messages: ChatMessage[];
  schemaName: string;
  jsonSchema: Record<string, unknown>;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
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
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();

  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  try {
    return JSON.parse(cleaned);
  } catch {
    // 先頭の { または [ から末尾の対応括弧までを切り出して再試行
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
  private lastLoadedModel: string | null = null;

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

    this.apiKey = config?.apiKey ?? process.env.LOCAL_LLM_API_KEY ?? "ollama";
    this.defaultModel =
      (config?.defaultModel ?? process.env.LOCAL_LLM_MODEL ?? "qwen3:8b").trim();
    this.castModel =
      (config?.castModel ?? process.env.LOCAL_LLM_MODEL_CAST)?.trim() || undefined;
    this.scriptModel =
      (config?.scriptModel ?? process.env.LOCAL_LLM_MODEL_SCRIPT)?.trim() || undefined;
    this.think = config?.think ?? parseBoolEnv(process.env.LOCAL_LLM_THINK, false);
    this.timeoutMs =
      config?.timeoutMs ?? Number(process.env.LOCAL_LLM_TIMEOUT_MS ?? 300000);
    this.keepAlive = config?.keepAlive ?? process.env.LOCAL_LLM_KEEP_ALIVE ?? "5m";
    this.numCtx = config?.numCtx ?? Number(process.env.LOCAL_LLM_NUM_CTX ?? 8192);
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
    };
  }

  resolveModel(task: LocalLlmTask = "default", override?: string): string {
    if (override && override.trim()) return override.trim();
    if (task === "cast" && this.castModel) return this.castModel;
    if (task === "script" && this.scriptModel) return this.scriptModel;
    return this.defaultModel;
  }

  private buildSignal(external?: AbortSignal): {
    signal: AbortSignal;
    cleanup: () => void;
  } {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`ローカルLLMリクエストがタイムアウトしました (${this.timeoutMs}ms)`));
    }, this.timeoutMs);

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
      cleanup: () => {
        clearTimeout(timer);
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
    const { signal: combined, cleanup } = this.buildSignal(signal);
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
   * irodori-cpu とのメモリ競合を避けるために使用する。
   */
  async unloadModel(modelName?: string): Promise<void> {
    if (this.backend !== "ollama") return;
    const target = modelName?.trim() || this.lastLoadedModel;
    if (!target) return;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        await fetch(`${this.ollamaOrigin}/api/generate`, {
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
      if (this.lastLoadedModel === target) {
        this.lastLoadedModel = null;
      }
      console.error(`[novel-tts-mcp] Unloaded local LLM model: ${target}`);
    } catch (err) {
      console.error(`[novel-tts-mcp] Failed to unload model "${target}":`, err);
    }
  }

  /**
   * 構造化 JSON 出力を要求してローカル LLM へ問い合わせる。
   * タスク間でモデルが変わる場合は前の Ollama モデルを先にアンロードして RAM を節約する。
   */
  async chatJson<T = unknown>(req: ChatJsonRequest): Promise<ChatJsonResult<T>> {
    const model = this.resolveModel(req.task ?? "default", req.model);

    if (this.backend === "ollama" && this.lastLoadedModel && this.lastLoadedModel !== model) {
      await this.unloadModel(this.lastLoadedModel);
    }

    const rawText =
      this.backend === "ollama"
        ? await this.callOllamaChat(model, req)
        : await this.callOpenAiChat(model, req);

    this.lastLoadedModel = model;
    const data = extractJsonFromLlmText(rawText) as T;
    return { model, rawText, data };
  }

  private async callOllamaChat(model: string, req: ChatJsonRequest): Promise<string> {
    const { signal, cleanup } = this.buildSignal(req.signal);
    try {
      const body: Record<string, unknown> = {
        model,
        messages: req.messages,
        stream: false,
        format: req.jsonSchema,
        think: this.think,
        keep_alive: this.keepAlive,
        options: {
          temperature: req.temperature ?? 0.2,
          num_ctx: this.numCtx,
          ...(req.maxTokens ? { num_predict: req.maxTokens } : {}),
        },
      };

      const res = await fetch(`${this.ollamaOrigin}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(
          `Ollama API エラー (${res.status} ${res.statusText}, model=${model}): ${text.slice(0, 300)}`,
        );
      }

      const json = (await res.json()) as {
        message?: { content?: string };
        error?: string;
      };
      if (json.error) {
        throw new Error(`Ollama エラー (${model}): ${json.error}`);
      }
      const content = json.message?.content ?? "";
      if (!content.trim()) {
        throw new Error(`Ollama (${model}) から空の応答が返されました。`);
      }
      return content;
    } finally {
      cleanup();
    }
  }

  private async callOpenAiChat(model: string, req: ChatJsonRequest): Promise<string> {
    const makeRequest = async (useSchema: boolean): Promise<Response> => {
      const { signal, cleanup } = this.buildSignal(req.signal);
      try {
        const body: Record<string, unknown> = {
          model,
          messages: req.messages,
          temperature: req.temperature ?? 0.2,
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

        return await fetch(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal,
        });
      } finally {
        cleanup();
      }
    };

    let res = await makeRequest(true);
    if (res.status === 400 || res.status === 422) {
      // json_schema 非対応の OpenAI 互換サーバ向けフォールバック
      res = await makeRequest(false);
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `OpenAI互換APIエラー (${res.status} ${res.statusText}, model=${model}): ${text.slice(0, 300)}`,
      );
    }

    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content ?? "";
    if (!content.trim()) {
      throw new Error(`ローカルLLM (${model}) から空の応答が返されました。`);
    }
    return content;
  }
}
