import type { SpeechDirection } from "./direction/presets.js";

export type {
  DeliveryState,
  EmotionIntensity,
  EmotionType,
  SpeechDirection,
} from "./direction/presets.js";

export type AnnotationMode = "speaker_only" | "expressive";

export interface RubyEntry {
  surface: string;
  reading: string;
}

export type ReadingDictScope = "work" | "author" | "global";

export interface ReadingDictEntry {
  surface: string;
  reading: string;
  note?: string;
  updatedAt?: string;
}

export interface ResolvedReadingDictEntry extends ReadingDictEntry {
  scope: ReadingDictScope;
}

export interface ReadingDictSuggestion {
  surface: string;
  reading: string;
  suggestedScope: ReadingDictScope;
  note?: string;
  episodeId?: string;
  segmentIds: number[];
  createdAt: string;
}

export type JobPhase =
  | "idle"
  | "fetch"
  | "cast"
  | "script"
  | "synthesize"
  | "speaker_regenerate"
  | "done"
  | "cancelled"
  | "error";

export interface JobStatus {
  id: string;
  kind: string;
  workKey?: string;
  episodeId?: string;
  phase: JobPhase;
  message: string;
  completed: number;
  total: number;
  running: boolean;
  startedAt: string;
  updatedAt: string;
  error?: string;
}

export interface QueuedJobInfo {
  id: string;
  kind: string;
  workKey?: string;
  episodeId?: string;
  label: string;
  enqueuedAt: string;
}

export interface EpisodeChunk {
  episodeId: string;
  title: string;
  rawHtml: string;
  plainText: string;
  sourceEpisodeId?: string;
  sourceUrl?: string;
}

export interface NormalizedWork {
  workKey: string;
  sourceId: string;
  sourceUrl: string;
  title: string;
  author: string;
  fetchedAt: string;
  totalRemoteEpisodes?: number;
  rubyDict: RubyEntry[];
  episodes: EpisodeChunk[];
}

export interface EpisodeFetchStatus {
  workKey: string;
  running: boolean;
  phase: "fetching" | "done" | "cancelled" | "error";
  completed: number;
  total: number;
  addedCount: number;
  totalEpisodes: number;
  totalRemoteEpisodes?: number;
  message: string;
  startedAt: string;
  updatedAt: string;
  error?: string;
}

export type SpeakerVariantKind = "persona" | "evolution";

export type CastLibraryLinkMode = "copy" | "link";

export interface CastLibrarySourceInfo {
  workKey?: string;
  workTitle?: string;
  speakerId?: string;
  speakerName?: string;
  variantId?: string;
  variantLabel?: string;
}

/**
 * 作品横断で再利用したいキャストのみを明示的に保存する「キャストライブラリ」エントリ。
 * 固定済み .voice.gguf 本体＋試聴音声＋生成パラメタ一式を保持する。
 */
export interface CastLibraryEntry {
  id: string;
  name: string;
  tags?: string[];
  description?: string;
  /** 親キャストの .voice.gguf から演じ分け派生生成した場合の親キャストID */
  parentCastId?: string;
  /** 演じ分け派生生成時に指定した演技・口調指示 (instructions) */
  actingInstructions?: string;
  voiceCaption: string;
  defaultInstructions: string;
  seed?: number;
  sampleText?: string;
  voiceFile: string;
  sampleAudioUrl: string;
  source?: CastLibrarySourceInfo;
  createdAt: string;
  updatedAt: string;
}

export interface CastLibraryBundleItem {
  id: string;
  name: string;
  tags?: string[];
  description?: string;
  parentCastId?: string;
  actingInstructions?: string;
  voiceCaption: string;
  defaultInstructions: string;
  seed?: number;
  sampleText?: string;
  source?: CastLibrarySourceInfo;
  voiceGgufBase64: string;
  sampleAudioBase64?: string;
  sampleAudioExt?: "opus" | "wav";
  createdAt?: string;
  updatedAt?: string;
}

export interface CastLibraryBundleV1 {
  format: "novel-tts-cast-library-v1";
  exportedAt: string;
  entries: CastLibraryBundleItem[];
}

/**
 * 同一人物（基本形 SpeakerProfile）に紐づく多面性・発展形バリアント。
 * - persona: 対応相手や場面による態度変化（基本形の .voice.gguf を共有し、既定の喋り方パターンを変える）
 * - evolution: 成長・変身・二重人格などで声質自体も変わる形態（専用 .voice.gguf を保持可能）
 */
export interface SpeakerVariant {
  id: string;
  label: string;
  kind: SpeakerVariantKind;
  aliases?: string[];
  attributes: string;
  defaultDirection?: SpeechDirection;
  voiceCaption?: string;
  defaultInstructions?: string;
  voiceSeed?: number;
  sampleText?: string;
  voiceFile?: string;
  sampleAudioUrl?: string;
  /** キャストライブラリから適用した場合の出典ID */
  libraryCastId?: string;
  /** キャストライブラリ参照方式（copy=作品側へ独立コピー / link=ライブラリ直参照） */
  libraryLinkMode?: CastLibraryLinkMode;
  updatedAt: string;
}

export interface SpeakerProfile {
  id: string;
  name: string;
  aliases?: string[];
  /** 別の既存話者(speakerId)の別名として非破壊リンクしている場合の参照先ID */
  aliasOf?: string;
  attributes: string;
  voiceCaption: string;
  defaultInstructions: string;
  voiceSeed?: number;
  sampleText?: string;
  voiceFile: string;
  sampleAudioUrl: string;
  /** キャストライブラリから適用した場合の出典ID */
  libraryCastId?: string;
  /** キャストライブラリ参照方式（copy=作品側へ独立コピー / link=ライブラリ直参照） */
  libraryLinkMode?: CastLibraryLinkMode;
  variants?: SpeakerVariant[];
  updatedAt: string;
}

/**
 * 1エピソード（＝1シーン）における各話者の使用バリアントおよび既定演出の上書き設定。
 */
export interface EpisodeSpeakerDefault {
  speakerId: string;
  variantId?: string;
  defaultDirection?: SpeechDirection;
  note?: string;
}

export interface EpisodeCastConfig {
  episodeId: string;
  speakers: EpisodeSpeakerDefault[];
  updatedAt: string;
}

export interface ScriptSegment {
  id: number;
  type: "narration" | "dialogue";
  speakerId: string;
  variantId?: string;
  displayText: string;
  ttsText: string;
  /** 話者非依存の構造化演出パターン（未指定＝話者／エピソードデフォルトをIrodoriに委任） */
  direction?: SpeechDirection;
  /** Web UI等から人間が自由記述で上書きした演出指示（未指定が通常） */
  customInstructions?: string;
  /** @deprecated 旧データ互換用。読み込み時に正規化される */
  instructions?: string;
  pauseAfterMs: number;
  audioUrl?: string;
  /** 合成時の実効（声ファイル＋テキスト＋演出）署名ハッシュ */
  synthesizedSig?: string;
}

export type PlayerEvent =
  | { type: "work_updated"; workKey: string; title: string }
  | { type: "speaker_updated"; workKey: string; speakerId: string }
  | { type: "speakers_updated"; workKey: string }
  | { type: "cast_library_updated"; castId?: string; count: number }
  | { type: "episode_cast_updated"; workKey: string; episodeId: string }
  | { type: "script_updated"; workKey: string; episodeId: string; count: number }
  | {
      type: "reading_dict_updated";
      scope: ReadingDictScope;
      workKey?: string;
      author?: string;
      count: number;
    }
  | {
      type: "reading_suggestions_updated";
      workKey: string;
      count: number;
    }
  | {
      type: "job_updated";
      job: JobStatus;
      queue?: QueuedJobInfo[];
    }
  | {
      type: "job_queue_updated";
      queue: QueuedJobInfo[];
    }
  | {
      type: "episode_fetch_updated";
      status: EpisodeFetchStatus;
    }
  | {
      type: "segment_ready";
      workKey: string;
      episodeId: string;
      segmentId: number;
      audioUrl: string;
    };
