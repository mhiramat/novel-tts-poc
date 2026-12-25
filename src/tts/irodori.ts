import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import { sanitizeIrodoriText } from "./irodori_tags.js";

const execFileAsync = promisify(execFile);

export interface IrodoriConfig {
  bin?: string;
  model?: string;
  codecDecoder?: string;
  precision?: string;
  threads?: string;
  mode?: "worker" | "say";
}

interface RegisteredVoice {
  name: string;
  filePath: string;
  signature: string;
}

interface WorkerMessage {
  type?: string;
  id?: string;
  pcm?: string;
  model?: {
    sample_rate?: number;
  };
  error?: {
    code?: string;
    option?: string;
    message?: string;
  };
}

interface ActiveWorker {
  proc: ChildProcessByStdio<Writable, Readable, Readable>;
  rl: readline.Interface;
  sampleRate: number;
  loadedVoices: Map<string, string>;
  pendingRequest: {
    id: string;
    chunks: Buffer[];
    resolve: (pcm: Buffer) => void;
    reject: (err: Error) => void;
  } | null;
  exited: boolean;
}

function voiceNameForPath(absPath: string): string {
  const hash = crypto.createHash("sha1").update(absPath).digest("hex").slice(0, 12);
  return `v_${hash}`;
}

function encodePcm16MonoToWav(pcm: Buffer, sampleRate: number): Buffer {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = pcm.length;

  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcm]);
}

async function writeFileAtomic(filePath: string, data: Buffer): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, data);
  await fs.rename(tmpPath, filePath);
}

export class IrodoriClient {
  private readonly bin: string;
  private readonly model: string;
  private readonly codecDecoder?: string;
  private readonly precision?: string;
  private readonly threads?: string;
  private readonly mode: "worker" | "say";

  private queue: Promise<unknown> = Promise.resolve();
  private worker: ActiveWorker | null = null;
  private knownVoices = new Map<string, RegisteredVoice>();
  private nextRequestId = 1;

  constructor(config?: IrodoriConfig) {
    this.bin = config?.bin ?? process.env.IRODORI_BIN ?? "irodori-cpu";
    this.model = config?.model ?? process.env.IRODORI_MODEL ?? "irodori-tts-v5-pdd4";

    const rawCodecDecoder =
      config?.codecDecoder !== undefined
        ? config.codecDecoder
        : process.env.IRODORI_CODEC_DECODER;
    if (rawCodecDecoder !== undefined) {
      this.codecDecoder = rawCodecDecoder.trim() || undefined;
    } else if (/pdd/i.test(this.model)) {
      this.codecDecoder = "w768-48k";
    }

    this.precision = config?.precision ?? process.env.IRODORI_PRECISION;
    this.threads = config?.threads ?? process.env.IRODORI_THREADS;
    this.mode =
      config?.mode ?? (process.env.IRODORI_MODE === "say" ? "say" : "worker");
  }

  /**
   * CPU負荷競合を避けるため、生成リクエストを直列化する
   */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => {});
    return next;
  }

  private commonRuntimeFlags(): string[] {
    const flags: string[] = [];
    if (this.codecDecoder) {
      flags.push("--codec-decoder", this.codecDecoder);
    }
    if (this.precision) {
      flags.push("--precision", this.precision);
    }
    if (this.threads) {
      flags.push("--threads", this.threads);
    }
    return flags;
  }

  private formatBinaryNotFoundError(): Error {
    return new Error(
      `irodori-cpu バイナリが見つかりません ("${this.bin}")。環境変数 IRODORI_BIN でフルパスを指定してください。`,
    );
  }

  private async runIrodori(args: string[]): Promise<void> {
    try {
      const { stderr } = await execFileAsync(this.bin, args, {
        maxBuffer: 10 * 1024 * 1024,
      });
      if (stderr.trim()) {
        console.error(`[irodori-cpu] ${stderr.trim()}`);
      }
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException & { stderr?: string };
      if (e.code === "ENOENT") {
        throw this.formatBinaryNotFoundError();
      }
      const detail = e.stderr?.trim() || e.message || String(err);
      throw new Error(`irodori-cpu 実行エラー: ${detail}`);
    }
  }

  private async registerVoiceFile(voicePath: string): Promise<RegisteredVoice> {
    const absPath = path.resolve(voicePath);
    const stat = await fs.stat(absPath);
    const name = voiceNameForPath(absPath);
    const entry: RegisteredVoice = {
      name,
      filePath: absPath,
      signature: `${stat.size}:${Math.trunc(stat.mtimeMs)}`,
    };
    this.knownVoices.set(name, entry);
    return entry;
  }

  private async pruneMissingVoices(): Promise<void> {
    for (const [name, entry] of [...this.knownVoices.entries()]) {
      try {
        const stat = await fs.stat(entry.filePath);
        entry.signature = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
      } catch {
        this.knownVoices.delete(name);
      }
    }
  }

  private stopWorker(): void {
    const current = this.worker;
    this.worker = null;
    if (!current) return;

    current.exited = true;
    try {
      current.rl.close();
    } catch {
      // ignore
    }
    try {
      current.proc.stdin.end();
    } catch {
      // ignore
    }
    if (current.proc.exitCode === null && !current.proc.killed) {
      current.proc.kill("SIGTERM");
    }
  }

  /**
   * 常駐 worker のプロセスを終了する
   */
  dispose(): void {
    this.stopWorker();
  }

  private async ensureWorkerReady(requiredVoices: RegisteredVoice[]): Promise<ActiveWorker> {
    if (this.worker && !this.worker.exited) {
      const allLoaded = requiredVoices.every(
        (v) => this.worker?.loadedVoices.get(v.name) === v.signature,
      );
      if (allLoaded) {
        return this.worker;
      }
      console.error(
        "[novel-tts-mcp] Restarting irodori-cpu worker to load updated voice files...",
      );
      this.stopWorker();
    }

    await this.pruneMissingVoices();
    for (const v of requiredVoices) {
      this.knownVoices.set(v.name, v);
    }

    const args: string[] = ["worker", this.model, ...this.commonRuntimeFlags()];
    const loadedVoices = new Map<string, string>();
    for (const entry of this.knownVoices.values()) {
      args.push("--add-voice", `${entry.name}=${entry.filePath}`);
      loadedVoices.set(entry.name, entry.signature);
    }

    console.error(
      `[novel-tts-mcp] Starting irodori-cpu worker (model=${this.model}, voices=${loadedVoices.size})`,
    );

    const proc = spawn(this.bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    proc.stdin.on("error", () => {
      // 子プロセス終了直後の書き込みによる EPIPE で未処理例外にしない
    });
    const rl = readline.createInterface({
      input: proc.stdout,
      crlfDelay: Infinity,
    });

    const active: ActiveWorker = {
      proc,
      rl,
      sampleRate: 48000,
      loadedVoices,
      pendingRequest: null,
      exited: false,
    };

    const stderrChunks: string[] = [];
    proc.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf-8").trim();
      if (text) {
        stderrChunks.push(text);
        if (stderrChunks.length > 20) stderrChunks.shift();
        console.error(`[irodori-cpu] ${text}`);
      }
    });

    await new Promise<void>((resolveReady, rejectReady) => {
      let settled = false;

      const failStartup = (err: Error) => {
        if (!settled) {
          settled = true;
          rejectReady(err);
        }
      };

      const failActive = (err: Error) => {
        active.exited = true;
        if (this.worker === active) {
          this.worker = null;
        }
        try {
          rl.close();
        } catch {
          // ignore
        }
        failStartup(err);
        if (active.pendingRequest) {
          const req = active.pendingRequest;
          active.pendingRequest = null;
          req.reject(err);
        }
      };

      proc.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") {
          failActive(this.formatBinaryNotFoundError());
        } else {
          failActive(new Error(`irodori-cpu worker 起動エラー: ${err.message}`));
        }
      });

      proc.on("close", (code, signal) => {
        const detail = stderrChunks.slice(-5).join(" | ");
        const suffix = detail ? `: ${detail}` : "";
        failActive(
          new Error(
            `irodori-cpu worker が終了しました (code=${code ?? "null"}, signal=${signal ?? "null"})${suffix}`,
          ),
        );
      });

      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;

        let msg: WorkerMessage;
        try {
          msg = JSON.parse(trimmed) as WorkerMessage;
        } catch {
          console.error(`[irodori-cpu] Non-JSON stdout: ${trimmed}`);
          return;
        }

        if (!settled) {
          if (msg.type === "ready") {
            if (typeof msg.model?.sample_rate === "number" && msg.model.sample_rate > 0) {
              active.sampleRate = msg.model.sample_rate;
            }
            settled = true;
            this.worker = active;
            resolveReady();
            return;
          }
          if (msg.type === "fatal" || msg.type === "error") {
            const errText = msg.error?.message || trimmed;
            failStartup(new Error(`irodori-cpu worker 初期化エラー: ${errText}`));
            active.exited = true;
            try {
              rl.close();
            } catch {
              // ignore
            }
            if (proc.exitCode === null && !proc.killed) {
              proc.kill("SIGTERM");
            }
            return;
          }
        }

        const req = active.pendingRequest;
        if (!req) return;

        if (msg.type === "chunk" && msg.id === req.id && typeof msg.pcm === "string") {
          req.chunks.push(Buffer.from(msg.pcm, "base64"));
          return;
        }

        if (msg.type === "end" && msg.id === req.id) {
          active.pendingRequest = null;
          req.resolve(Buffer.concat(req.chunks));
          return;
        }

        if (
          (msg.type === "error" || msg.type === "fatal") &&
          (msg.id === undefined || msg.id === req.id)
        ) {
          active.pendingRequest = null;
          const optionPart = msg.error?.option ? ` (${msg.error.option})` : "";
          const codePart = msg.error?.code ? `[${msg.error.code}${optionPart}] ` : "";
          req.reject(
            new Error(`irodori-cpu worker 合成エラー: ${codePart}${msg.error?.message ?? trimmed}`),
          );
        }
      });
    });

    return active;
  }

  private async synthesizeViaWorker(params: {
    voice: string;
    requiredVoices: RegisteredVoice[];
    text: string;
    voiceCaption?: string;
    instructions?: string;
    seed?: number;
    outputWavPath: string;
  }): Promise<void> {
    const worker = await this.ensureWorkerReady(params.requiredVoices);
    const id = String(this.nextRequestId++);

    const safeText = sanitizeIrodoriText(params.text) || params.text.trim();
    const payload: Record<string, unknown> = {
      type: "synthesize",
      id,
      text: safeText,
      voice: params.voice,
    };
    if (params.voiceCaption && params.voiceCaption.trim()) {
      payload.voice_caption = params.voiceCaption.trim();
    }
    if (params.instructions && params.instructions.trim()) {
      payload.instructions = params.instructions.trim();
    }
    if (typeof params.seed === "number" && Number.isInteger(params.seed) && params.seed >= 0) {
      payload.seed = params.seed;
    }

    const pcm = await new Promise<Buffer>((resolve, reject) => {
      worker.pendingRequest = {
        id,
        chunks: [],
        resolve,
        reject,
      };
      worker.proc.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (err && worker.pendingRequest?.id === id) {
          worker.pendingRequest = null;
          reject(new Error(`irodori-cpu worker への書き込みに失敗しました: ${err.message}`));
        }
      });
    });

    const wav = encodePcm16MonoToWav(pcm, worker.sampleRate);
    await writeFileAtomic(params.outputWavPath, wav);
  }

  /**
   * 複数話者の .voice.gguf をまとめて登録し、連続合成時の worker 再起動を1回に抑える
   */
  async prepareVoices(voiceGgufPaths: string[]): Promise<void> {
    if (this.mode !== "worker" || voiceGgufPaths.length === 0) return;

    return this.enqueue(async () => {
      const uniquePaths = [...new Set(voiceGgufPaths.map((p) => path.resolve(p)))];
      const entries: RegisteredVoice[] = [];
      for (const p of uniquePaths) {
        entries.push(await this.registerVoiceFile(p));
      }
      await this.ensureWorkerReady(entries);
    });
  }

  /**
   * voice-caption ＋ 任意シードから試聴用の候補サンプル音声(WAV)のみを生成する（聴き比べ用）。
   */
  async generateVoiceSampleCandidate(params: {
    voiceCaption: string;
    defaultInstructions?: string;
    sampleText: string;
    seed?: number;
    outputWavPath: string;
  }): Promise<void> {
    return this.enqueue(async () => {
      await fs.mkdir(path.dirname(params.outputWavPath), { recursive: true });
      const safeSampleText =
        sanitizeIrodoriText(params.sampleText) || params.sampleText.trim();
      const instructions = params.defaultInstructions?.trim() || undefined;

      if (this.mode === "worker") {
        await this.synthesizeViaWorker({
          voice: "none",
          requiredVoices: [],
          text: safeSampleText,
          voiceCaption: params.voiceCaption,
          instructions,
          seed: params.seed,
          outputWavPath: params.outputWavPath,
        });
        return;
      }

      const sayArgs = [
        "say",
        this.model,
        "--voice",
        "none",
        "--voice-caption",
        params.voiceCaption,
        ...(instructions ? ["--instructions", instructions] : []),
        ...(typeof params.seed === "number" && Number.isInteger(params.seed) && params.seed >= 0
          ? ["--seed", String(params.seed)]
          : []),
        ...this.commonRuntimeFlags(),
        "--text",
        safeSampleText,
        "-o",
        params.outputWavPath,
      ];
      await this.runIrodori(sayArgs);
    });
  }

  /**
   * 既存の親 .voice.gguf と演じ分け指示 (instructions) ＋ 任意シードから、
   * 派生キャスト試聴用の候補サンプル音声(WAV)を生成する（方法A: 同一声質ベースの演じ分け）。
   */
  async generateDerivedVoiceCandidate(params: {
    baseVoiceGgufPath: string;
    instructions: string;
    sampleText: string;
    seed?: number;
    outputWavPath: string;
  }): Promise<void> {
    return this.enqueue(async () => {
      await fs.mkdir(path.dirname(params.outputWavPath), { recursive: true });
      const safeSampleText =
        sanitizeIrodoriText(params.sampleText) || params.sampleText.trim();
      const instructions = params.instructions.trim() || undefined;

      if (this.mode === "worker") {
        const voiceEntry = await this.registerVoiceFile(params.baseVoiceGgufPath);
        await this.synthesizeViaWorker({
          voice: voiceEntry.name,
          requiredVoices: [voiceEntry],
          text: safeSampleText,
          instructions,
          seed: params.seed,
          outputWavPath: params.outputWavPath,
        });
        return;
      }

      const sayArgs = [
        "say",
        this.model,
        "--voice",
        params.baseVoiceGgufPath,
        ...(instructions ? ["--instructions", instructions] : []),
        ...(typeof params.seed === "number" && Number.isInteger(params.seed) && params.seed >= 0
          ? ["--seed", String(params.seed)]
          : []),
        ...this.commonRuntimeFlags(),
        "--text",
        safeSampleText,
        "-o",
        params.outputWavPath,
      ];
      await this.runIrodori(sayArgs);
    });
  }

  /**
   * 既存の親 .voice.gguf をベースに演じ分けサンプル音声(WAV)を生成し、
   * それを新たな派生 .voice.gguf へ焼き直す（2段焼き演じ分けバリアント生成）。
   */
  async createDerivedVoiceFromBase(params: {
    baseVoiceGgufPath: string;
    instructions: string;
    sampleText: string;
    seed?: number;
    sampleWavPath: string;
    voiceGgufPath: string;
  }): Promise<void> {
    return this.enqueue(async () => {
      await fs.mkdir(path.dirname(params.sampleWavPath), { recursive: true });
      await fs.mkdir(path.dirname(params.voiceGgufPath), { recursive: true });

      const safeSampleText =
        sanitizeIrodoriText(params.sampleText) || params.sampleText.trim();
      const instructions = params.instructions.trim() || undefined;

      if (this.mode === "worker") {
        const voiceEntry = await this.registerVoiceFile(params.baseVoiceGgufPath);
        await this.synthesizeViaWorker({
          voice: voiceEntry.name,
          requiredVoices: [voiceEntry],
          text: safeSampleText,
          instructions,
          seed: params.seed,
          outputWavPath: params.sampleWavPath,
        });
      } else {
        const sayArgs = [
          "say",
          this.model,
          "--voice",
          params.baseVoiceGgufPath,
          ...(instructions ? ["--instructions", instructions] : []),
          ...(typeof params.seed === "number" && Number.isInteger(params.seed) && params.seed >= 0
            ? ["--seed", String(params.seed)]
            : []),
          ...this.commonRuntimeFlags(),
          "--text",
          safeSampleText,
          "-o",
          params.sampleWavPath,
        ];
        await this.runIrodori(sayArgs);
      }

      await this.runIrodori([
        "voice",
        "--model",
        this.model,
        params.sampleWavPath,
        params.voiceGgufPath,
      ]);

      await this.registerVoiceFile(params.voiceGgufPath);
    });
  }

  /**
   * 既存のサンプルWAVファイルを .voice.gguf へ変換して登録する（聴き比べ候補の採用用）。
   */
  async convertSampleWavToVoiceGguf(params: {
    sampleWavPath: string;
    voiceGgufPath: string;
  }): Promise<void> {
    return this.enqueue(async () => {
      await fs.mkdir(path.dirname(params.voiceGgufPath), { recursive: true });
      await this.runIrodori([
        "voice",
        "--model",
        this.model,
        params.sampleWavPath,
        params.voiceGgufPath,
      ]);
      await this.registerVoiceFile(params.voiceGgufPath);
    });
  }

  /**
   * 1. voice-caption からサンプル音声(WAV)を生成
   * 2. 声質固定のため .voice.gguf ファイルへ変換（--model 明示で不要なモデルDLを防止）
   */
  async createVoiceFromCaption(params: {
    voiceCaption: string;
    defaultInstructions: string;
    sampleText: string;
    seed?: number;
    sampleWavPath: string;
    voiceGgufPath: string;
  }): Promise<void> {
    return this.enqueue(async () => {
      await fs.mkdir(path.dirname(params.sampleWavPath), { recursive: true });
      await fs.mkdir(path.dirname(params.voiceGgufPath), { recursive: true });

      const safeSampleText =
        sanitizeIrodoriText(params.sampleText) || params.sampleText.trim();

      if (this.mode === "worker") {
        await this.synthesizeViaWorker({
          voice: "none",
          requiredVoices: [],
          text: safeSampleText,
          voiceCaption: params.voiceCaption,
          instructions: params.defaultInstructions,
          seed: params.seed,
          outputWavPath: params.sampleWavPath,
        });
      } else {
        const sayArgs = [
          "say",
          this.model,
          "--voice",
          "none",
          "--voice-caption",
          params.voiceCaption,
          ...(params.defaultInstructions.trim()
            ? ["--instructions", params.defaultInstructions.trim()]
            : []),
          ...(typeof params.seed === "number" && Number.isInteger(params.seed) && params.seed >= 0
            ? ["--seed", String(params.seed)]
            : []),
          ...this.commonRuntimeFlags(),
          "--text",
          safeSampleText,
          "-o",
          params.sampleWavPath,
        ];
        await this.runIrodori(sayArgs);
      }

      await this.runIrodori([
        "voice",
        "--model",
        this.model,
        params.sampleWavPath,
        params.voiceGgufPath,
      ]);

      // 新規/更新された .voice.gguf の署名を記録（次回合成時に変更を検知させる）
      await this.registerVoiceFile(params.voiceGgufPath);
    });
  }

  /**
   * 登録済み .voice.gguf を使って台本セグメントをWAV化
   */
  async synthesizeSegment(params: {
    voiceGgufPath: string;
    text: string;
    instructions?: string;
    outputWavPath: string;
  }): Promise<void> {
    return this.enqueue(async () => {
      await fs.mkdir(path.dirname(params.outputWavPath), { recursive: true });

      const safeText = sanitizeIrodoriText(params.text) || params.text.trim();

      if (this.mode === "worker") {
        const voiceEntry = await this.registerVoiceFile(params.voiceGgufPath);
        await this.synthesizeViaWorker({
          voice: voiceEntry.name,
          requiredVoices: [voiceEntry],
          text: safeText,
          instructions: params.instructions,
          outputWavPath: params.outputWavPath,
        });
        return;
      }

      const args = [
        "say",
        this.model,
        "--voice",
        params.voiceGgufPath,
        ...this.commonRuntimeFlags(),
        "--text",
        safeText,
        "-o",
        params.outputWavPath,
      ];

      if (params.instructions && params.instructions.trim()) {
        args.push("--instructions", params.instructions.trim());
      }

      await this.runIrodori(args);
    });
  }
}
