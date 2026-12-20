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

export interface SpeakerProfile {
  id: string;
  name: string;
  attributes: string;
  voiceCaption: string;
  defaultInstructions: string;
  voiceFile: string;
  sampleAudioUrl: string;
  updatedAt: string;
}

export interface ScriptSegment {
  id: number;
  type: "narration" | "dialogue";
  speakerId: string;
  displayText: string;
  ttsText: string;
  instructions?: string;
  pauseAfterMs: number;
  audioUrl?: string;
}

export type PlayerEvent =
  | { type: "work_updated"; workKey: string; title: string }
  | { type: "speaker_updated"; workKey: string; speakerId: string }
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
