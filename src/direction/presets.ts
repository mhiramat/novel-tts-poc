import {
  sanitizeIrodoriText,
  type IrodoriScopedTag,
} from "../tts/irodori_tags.js";

/**
 * 話者属性（「誰が喋っているか」）を一切含まない、喋り方専用の構造化演出パターン定義。
 * 基本感情(10種) × 強度(3段階) ＋ 状態・態度表現(最大2個) の組み合わせで数百通りの演技を表現する。
 */

export const EMOTION_TYPES = [
  "neutral",
  "joy",
  "anger",
  "sadness",
  "fear",
  "surprise",
  "disgust",
  "affection",
  "shame",
  "tension",
] as const;

export type EmotionType = (typeof EMOTION_TYPES)[number];

export const EMOTION_INTENSITIES = ["weak", "medium", "strong"] as const;

export type EmotionIntensity = (typeof EMOTION_INTENSITIES)[number];

export const DELIVERY_STATES = [
  // 笑い・表情系（[笑い] タグの代わりに喋り方の演出で補う）
  "laughing",
  "wry_smile",
  "smirk",
  "teasing",
  // 態度・抑制系
  "calm",
  "suppressed",
  "sullen",
  "hesitant",
  "confident",
  "pleading",
  "polite",
  "stern",
  "monotone",
  "soliloquy",
  // 発声・テンポ系
  "whisper",
  "soft_voice",
  "shout",
  "sighing",
  "tearful",
  "breathless",
  "slow",
  "fast",
] as const;

export type DeliveryState = (typeof DELIVERY_STATES)[number];

/**
 * Irodori-TTS 側の既知バグ等により一時的に無効化（ブラックリスト化）している DeliveryState 一覧。
 * 型定義・既存保存データとの後方互換は維持しつつ、UI候補・LLMスキーマ・API検証・正規化・合成から除外する。
 */
export const BLACKLISTED_DELIVERY_STATES: Readonly<Partial<Record<DeliveryState, string>>> = {
  shout: "Irodori-TTS のバグにより現在男性の声にしか正常動作しないため一時無効化",
};

const BLACKLISTED_STATE_SET = new Set<string>(Object.keys(BLACKLISTED_DELIVERY_STATES));

export function isDeliveryStateBlacklisted(state: string): boolean {
  return BLACKLISTED_STATE_SET.has(state);
}

/** ブラックリストを除外した現在有効な DeliveryState 一覧（UI / LLM / API スキーマ用） */
export const ACTIVE_DELIVERY_STATES = DELIVERY_STATES.filter(
  (st) => !BLACKLISTED_STATE_SET.has(st),
) as [DeliveryState, ...DeliveryState[]];

export const MAX_DELIVERY_STATES = 2;

export interface SpeechDirection {
  emotion?: EmotionType;
  intensity?: EmotionIntensity;
  states?: DeliveryState[];
}

export interface EmotionPresetMeta {
  id: EmotionType;
  label: string;
  shortLabels: Record<EmotionIntensity, string>;
  stylePhrases: Record<EmotionIntensity, string>;
  enTags: Record<EmotionIntensity, string[]>;
}

export type DeliveryStateCategory = "laugh" | "attitude" | "vocal";

export interface DeliveryStateMeta {
  id: DeliveryState;
  category: DeliveryStateCategory;
  label: string;
  stylePhrase: string;
  enTags: string[];
  scopedTag?: IrodoriScopedTag;
}

export const EMOTION_PRESETS: Record<EmotionType, EmotionPresetMeta> = {
  neutral: {
    id: "neutral",
    label: "指定なし（通常）",
    shortLabels: { weak: "通常", medium: "通常", strong: "通常" },
    stylePhrases: { weak: "", medium: "", strong: "" },
    enTags: { weak: [], medium: [], strong: [] },
  },
  joy: {
    id: "joy",
    label: "喜び・明るさ",
    shortLabels: {
      weak: "ほのかな喜び",
      medium: "喜び・明るさ",
      strong: "強い喜び",
    },
    stylePhrases: {
      weak: "ほのかな喜びと明るさを滲ませて",
      medium: "喜びと明るい気持ちを込めて",
      strong: "強い喜びと弾むような明るさを込めて",
    },
    enTags: {
      weak: ["pleased", "gentle"],
      medium: ["cheerful", "bright"],
      strong: ["joyful", "animated"],
    },
  },
  anger: {
    id: "anger",
    label: "怒り・苛立ち",
    shortLabels: {
      weak: "わずかな苛立ち",
      medium: "怒り",
      strong: "強い怒り",
    },
    stylePhrases: {
      weak: "わずかな苛立ちと不満を滲ませて",
      medium: "怒りを込めて",
      strong: "強い怒りと憤りを込めて",
    },
    enTags: {
      weak: ["annoyed"],
      medium: ["angry", "stern"],
      strong: ["angry", "forceful"],
    },
  },
  sadness: {
    id: "sadness",
    label: "悲しみ・切なさ",
    shortLabels: {
      weak: "弱い悲しみ",
      medium: "悲しみ",
      strong: "深い悲しみ",
    },
    stylePhrases: {
      weak: "弱い悲しみと切なさをたたえて",
      medium: "悲しみと寂しさを帯びて",
      strong: "深い悲しみと痛切な思いを込めて",
    },
    enTags: {
      weak: ["wistful", "soft"],
      medium: ["sad", "sorrowful"],
      strong: ["anguished", "sorrowful"],
    },
  },
  fear: {
    id: "fear",
    label: "恐れ・不安",
    shortLabels: {
      weak: "わずかな不安",
      medium: "恐れ・不安",
      strong: "強い恐怖",
    },
    stylePhrases: {
      weak: "わずかな不安を滲ませて",
      medium: "恐れと不安を抱えた調子で",
      strong: "強い恐怖と怯えを込めて",
    },
    enTags: {
      weak: ["apprehensive"],
      medium: ["anxious", "fearful"],
      strong: ["panicked", "trembling"],
    },
  },
  surprise: {
    id: "surprise",
    label: "驚き・動揺",
    shortLabels: {
      weak: "軽い驚き",
      medium: "驚き・動揺",
      strong: "強い衝撃・動揺",
    },
    stylePhrases: {
      weak: "少し驚いた様子で",
      medium: "驚きと動揺を込めて",
      strong: "強い衝撃と動揺を露わにして",
    },
    enTags: {
      weak: ["surprised"],
      medium: ["astonished", "flustered"],
      strong: ["shocked", "astounded"],
    },
  },
  disgust: {
    id: "disgust",
    label: "嫌悪・呆れ",
    shortLabels: {
      weak: "軽い呆れ",
      medium: "呆れ・冷淡",
      strong: "強い嫌悪・侮蔑",
    },
    stylePhrases: {
      weak: "少し呆れたニュアンスで",
      medium: "呆れと冷ややかさを込めて",
      strong: "強い嫌悪と冷たい侮蔑を込めて",
    },
    enTags: {
      weak: ["exasperated"],
      medium: ["aloof", "cold"],
      strong: ["bitter", "disdainful"],
    },
  },
  affection: {
    id: "affection",
    label: "優しさ・親愛",
    shortLabels: {
      weak: "穏やかな温かみ",
      medium: "優しさ・親愛",
      strong: "深い慈しみ",
    },
    stylePhrases: {
      weak: "穏やかな温かみを添えて",
      medium: "優しさと親愛の情を込めて",
      strong: "深い慈しみと温かな愛情を込めて",
    },
    enTags: {
      weak: ["warm", "gentle"],
      medium: ["affectionate", "caring"],
      strong: ["affectionate", "tender"],
    },
  },
  shame: {
    id: "shame",
    label: "恥じらい・照れ",
    shortLabels: {
      weak: "わずかな照れ",
      medium: "恥じらい・照れ",
      strong: "強い羞恥・狼狽",
    },
    stylePhrases: {
      weak: "わずかな照れを滲ませて",
      medium: "恥じらいと気まずさを込めて",
      strong: "強い羞恥に狼狽しながら",
    },
    enTags: {
      weak: ["bashful"],
      medium: ["shy", "bashful"],
      strong: ["flustered", "shy"],
    },
  },
  tension: {
    id: "tension",
    label: "緊迫・真剣",
    shortLabels: {
      weak: "引き締まった調子",
      medium: "真剣・緊張感",
      strong: "極度の緊迫・決意",
    },
    stylePhrases: {
      weak: "少し気を引き締めた調子で",
      medium: "真剣で張り詰めた空気をまとって",
      strong: "極度の緊迫感と強い決意を込めて",
    },
    enTags: {
      weak: ["focused"],
      medium: ["serious", "tense"],
      strong: ["urgent", "serious"],
    },
  },
};

export const INTENSITY_LABELS: Record<EmotionIntensity, string> = {
  weak: "弱（わずか）",
  medium: "中（明確）",
  strong: "強（激しい）",
};

export const DELIVERY_STATE_PRESETS: Record<DeliveryState, DeliveryStateMeta> = {
  laughing: {
    id: "laughing",
    category: "laugh",
    label: "笑いを交えて",
    stylePhrase: "笑いを交えた明るい調子で",
    enTags: ["amused", "laughing through speech"],
  },
  wry_smile: {
    id: "wry_smile",
    category: "laugh",
    label: "苦笑まじりに",
    stylePhrase: "苦笑いを滲ませながら",
    enTags: ["wry", "amused"],
  },
  smirk: {
    id: "smirk",
    category: "laugh",
    label: "皮肉・嘲笑を含んで",
    stylePhrase: "皮肉めいた笑みを含んで",
    enTags: ["sarcastic", "teasing"],
  },
  teasing: {
    id: "teasing",
    category: "laugh",
    label: "からかうように",
    stylePhrase: "悪戯っぽく相手をからかうように",
    enTags: ["playful", "teasing"],
  },
  calm: {
    id: "calm",
    category: "attitude",
    label: "冷静に",
    stylePhrase: "冷静で落ち着いた態度を保って",
    enTags: ["calm", "composed"],
  },
  suppressed: {
    id: "suppressed",
    category: "attitude",
    label: "感情を押し殺して",
    stylePhrase: "感情を内側に押し殺して",
    enTags: ["restrained", "hushed"],
  },
  sullen: {
    id: "sullen",
    category: "attitude",
    label: "不機嫌に",
    stylePhrase: "不機嫌でぶっきらぼうな態度で",
    enTags: ["annoyed", "aloof"],
  },
  hesitant: {
    id: "hesitant",
    category: "attitude",
    label: "ためらいがちに",
    stylePhrase: "言葉を濁すようにためらいがちに",
    enTags: ["hesitant", "shy"],
  },
  confident: {
    id: "confident",
    category: "attitude",
    label: "堂々と",
    stylePhrase: "自信に満ちて堂々と",
    enTags: ["assured", "assertive"],
  },
  pleading: {
    id: "pleading",
    category: "attitude",
    label: "懇願するように",
    stylePhrase: "すがるように切実に懇願して",
    enTags: ["pleading", "earnest"],
  },
  polite: {
    id: "polite",
    category: "attitude",
    label: "丁寧・柔和に",
    stylePhrase: "物腰柔らかく丁寧な口調で",
    enTags: ["gentle", "caring"],
  },
  stern: {
    id: "stern",
    category: "attitude",
    label: "厳しく鋭く",
    stylePhrase: "厳しく鋭い口調で",
    enTags: ["stern", "authoritative"],
  },
  monotone: {
    id: "monotone",
    category: "attitude",
    label: "淡々と事務的に",
    stylePhrase: "抑揚を抑えて淡々と事務的に",
    enTags: ["calm", "analytical"],
  },
  soliloquy: {
    id: "soliloquy",
    category: "attitude",
    label: "独白・内省的に",
    stylePhrase: "胸の内で呟くような静かな独白調で",
    enTags: ["calm", "reflective narration"],
  },
  whisper: {
    id: "whisper",
    category: "vocal",
    label: "囁くように",
    stylePhrase: "声を潜めて囁くように",
    enTags: ["hushed", "breathy half-whisper"],
    scopedTag: "whisper",
  },
  soft_voice: {
    id: "soft_voice",
    category: "vocal",
    label: "小声で柔らかく",
    stylePhrase: "音量を落として柔らかく静かに",
    enTags: ["gentle", "breathy"],
    scopedTag: "soft",
  },
  shout: {
    id: "shout",
    category: "vocal",
    label: "声を張り上げて",
    stylePhrase: "声を大きく張り上げて力強く",
    enTags: ["booming", "agitated"],
    scopedTag: "forceful",
  },
  sighing: {
    id: "sighing",
    category: "vocal",
    label: "溜息まじりに",
    stylePhrase: "息を吐くような溜息まじりの調子で",
    enTags: ["breathy sighing tone", "weary"],
  },
  tearful: {
    id: "tearful",
    category: "vocal",
    label: "涙声で震えて",
    stylePhrase: "涙を堪えて声を震わせながら",
    enTags: ["tearful", "trembling"],
  },
  breathless: {
    id: "breathless",
    category: "vocal",
    label: "息を切らして焦って",
    stylePhrase: "息を切らして切迫した調子で",
    enTags: ["breathless", "agitated"],
  },
  slow: {
    id: "slow",
    category: "vocal",
    label: "ゆっくり噛み締めて",
    stylePhrase: "一つ一つの言葉を噛み締めるようにゆっくりと",
    enTags: ["calm", "measured narration"],
    scopedTag: "slow",
  },
  fast: {
    id: "fast",
    category: "vocal",
    label: "早口で勢いよく",
    stylePhrase: "テンポを速めて勢いよく早口で",
    enTags: ["brisk", "animated"],
    scopedTag: "fast",
  },
};

const VALID_EMOTION_SET = new Set<string>(EMOTION_TYPES);
const VALID_INTENSITY_SET = new Set<string>(EMOTION_INTENSITIES);
const VALID_STATE_SET = new Set<string>(DELIVERY_STATES);

/**
 * 入力された SpeechDirection を正規化する。
 * 実質「指定なし（neutral かつ状態なし）」の場合は undefined を返す。
 */
export function normalizeSpeechDirection(
  raw?: SpeechDirection | null,
): SpeechDirection | undefined {
  if (!raw) return undefined;

  const rawEmotion =
    raw.emotion && VALID_EMOTION_SET.has(raw.emotion)
      ? raw.emotion
      : undefined;
  const emotion =
    rawEmotion && rawEmotion !== "neutral" ? rawEmotion : undefined;

  const intensity: EmotionIntensity | undefined = emotion
    ? raw.intensity && VALID_INTENSITY_SET.has(raw.intensity)
      ? raw.intensity
      : "medium"
    : undefined;

  const EXCLUSIVE_STATE_GROUPS: ReadonlyArray<ReadonlySet<DeliveryState>> = [
    new Set<DeliveryState>(["whisper", "soft_voice", "shout"]),
    new Set<DeliveryState>(["slow", "fast"]),
  ];

  const states: DeliveryState[] = [];
  if (Array.isArray(raw.states)) {
    for (const st of raw.states) {
      if (!VALID_STATE_SET.has(st) || BLACKLISTED_STATE_SET.has(st) || states.includes(st)) {
        continue;
      }
      const conflicts = EXCLUSIVE_STATE_GROUPS.some(
        (group) => group.has(st) && states.some((existing) => group.has(existing)),
      );
      if (conflicts) continue;
      states.push(st);
      if (states.length >= MAX_DELIVERY_STATES) break;
    }
  }

  if (!emotion && states.length === 0) {
    return undefined;
  }

  const normalized: SpeechDirection = {};
  if (emotion) {
    normalized.emotion = emotion;
    normalized.intensity = intensity;
  }
  if (states.length > 0) {
    normalized.states = states;
  }
  return normalized;
}

/**
 * 2つの SpeechDirection が同一内容か判定する。
 */
export function isSameDirection(
  a?: SpeechDirection | null,
  b?: SpeechDirection | null,
): boolean {
  const na = normalizeSpeechDirection(a);
  const nb = normalizeSpeechDirection(b);
  if (!na && !nb) return true;
  if (!na || !nb) return false;
  return (
    na.emotion === nb.emotion &&
    na.intensity === nb.intensity &&
    (na.states ?? []).join(",") === (nb.states ?? []).join(",")
  );
}

/**
 * Web UI バッジ等に表示する短い人間向け日本語ラベルを生成する。
 */
export function formatDirectionLabel(
  raw?: SpeechDirection | null,
): string | undefined {
  const dir = normalizeSpeechDirection(raw);
  if (!dir) return undefined;

  const parts: string[] = [];
  if (dir.emotion && dir.emotion !== "neutral") {
    const meta = EMOTION_PRESETS[dir.emotion];
    const level = dir.intensity ?? "medium";
    parts.push(meta.shortLabels[level]);
  }
  if (dir.states && dir.states.length > 0) {
    const stateLabels = dir.states.map((s) => DELIVERY_STATE_PRESETS[s].label);
    parts.push(stateLabels.join("・"));
  }
  return parts.length > 0 ? parts.join(" ＋ ") : undefined;
}

/**
 * SpeechDirection から話者属性を含まない自然な日本語 Style caption 文を生成する。
 */
export function buildStyleCaptionFromDirection(
  raw?: SpeechDirection | null,
): string | undefined {
  const dir = normalizeSpeechDirection(raw);
  if (!dir) return undefined;

  const phrases: string[] = [];
  if (dir.emotion && dir.emotion !== "neutral") {
    const meta = EMOTION_PRESETS[dir.emotion];
    const level = dir.intensity ?? "medium";
    if (meta.stylePhrases[level]) {
      phrases.push(meta.stylePhrases[level]);
    }
  }
  if (dir.states && dir.states.length > 0) {
    for (const st of dir.states) {
      phrases.push(DELIVERY_STATE_PRESETS[st].stylePhrase);
    }
  }

  if (phrases.length === 0) return undefined;
  return `${phrases.join("、")}話す。`;
}

/**
 * セグメントの読みテキスト・構造化演出・自由記述上書きから、
 * Irodori-TTS v5 へ渡す最終的な (text, instructions) ペアを決定論的にコンパイルする。
 *
 * - 演出未指定（デフォルト＝Irodori委任）の場合:
 *   instructions は undefined とし、text には余計なタグを一切付与せずサニタイズのみ行う。
 * - 構造化演出がある場合:
 *   公式 tags.csv の安定した英語 Delivery タグと7種内の Scoped タグ、および話者非依存の Style caption へ展開する。
 */
export function compileSpeechForIrodori(params: {
  ttsText: string;
  direction?: SpeechDirection | null;
  customInstructions?: string | null;
}): {
  text: string;
  instructions?: string;
} {
  const cleanBaseText = sanitizeIrodoriText(params.ttsText);
  if (!cleanBaseText) {
    return {
      text: "",
      instructions: undefined,
    };
  }
  const dir = normalizeSpeechDirection(params.direction);
  const customInst = params.customInstructions?.trim() || undefined;

  if (!dir && !customInst) {
    return {
      text: cleanBaseText,
      instructions: undefined,
    };
  }

  let outText = cleanBaseText;

  if (dir) {
    const enTagList: string[] = [];
    const pushTag = (t: string) => {
      const norm = t.trim().toLowerCase();
      if (norm && !enTagList.includes(norm) && enTagList.length < 4) {
        enTagList.push(norm);
      }
    };

    if (dir.emotion && dir.emotion !== "neutral") {
      const level = dir.intensity ?? "medium";
      for (const t of EMOTION_PRESETS[dir.emotion].enTags[level]) {
        pushTag(t);
      }
    }

    let chosenScopedTag: IrodoriScopedTag | undefined;
    if (dir.states) {
      for (const st of dir.states) {
        const meta = DELIVERY_STATE_PRESETS[st];
        for (const t of meta.enTags) {
          pushTag(t);
        }
        if (!chosenScopedTag && meta.scopedTag) {
          chosenScopedTag = meta.scopedTag;
        }
      }
    }

    // すでに全体が単一の <chosenScopedTag>...</chosenScopedTag> で囲まれているかを判定
    const isFullyWrappedWith = (text: string, tag: IrodoriScopedTag): boolean => {
      const open = `<${tag}>`;
      const close = `</${tag}>`;
      if (!text.startsWith(open) || !text.endsWith(close)) return false;
      const inner = text.slice(open.length, text.length - close.length);
      return !inner.includes(close);
    };

    const alreadyWrapped = chosenScopedTag ? isFullyWrappedWith(outText, chosenScopedTag) : false;

    // すでに先頭（または外側タグ直後）に英語タグ [...] が手動記述されていなければ Delivery タグを付与
    const textForTagCheck = alreadyWrapped && chosenScopedTag
      ? outText.slice(`<${chosenScopedTag}>`.length)
      : outText;
    if (enTagList.length > 0 && !/^\[[a-z]/.test(textForTagCheck)) {
      if (alreadyWrapped && chosenScopedTag) {
        const open = `<${chosenScopedTag}>`;
        outText = `${open}[${enTagList.join(", ")}]${outText.slice(open.length)}`;
      } else {
        outText = `[${enTagList.join(", ")}]${outText}`;
      }
    }

    // 全体を囲む Scoped tag (<whisper> 等) がまだ付いていなければ包む
    if (chosenScopedTag && !alreadyWrapped) {
      outText = `<${chosenScopedTag}>${outText}</${chosenScopedTag}>`;
    }
  }

  const instructions = customInst ?? buildStyleCaptionFromDirection(dir);
  return {
    text: sanitizeIrodoriText(outText),
    instructions,
  };
}

/**
 * Web UI 描画用のプリセット一覧マスタを返す。
 */
export function getDirectionPresetsCatalog() {
  return {
    maxStates: MAX_DELIVERY_STATES,
    emotions: EMOTION_TYPES.map((id) => ({
      id,
      label: EMOTION_PRESETS[id].label,
      shortLabels: EMOTION_PRESETS[id].shortLabels,
    })),
    intensities: EMOTION_INTENSITIES.map((id) => ({
      id,
      label: INTENSITY_LABELS[id],
    })),
    states: ACTIVE_DELIVERY_STATES.map((id) => ({
      id,
      category: DELIVERY_STATE_PRESETS[id].category,
      label: DELIVERY_STATE_PRESETS[id].label,
    })),
    blacklistedStates: Object.entries(BLACKLISTED_DELIVERY_STATES).map(([id, reason]) => ({
      id,
      label: DELIVERY_STATE_PRESETS[id as DeliveryState]?.label ?? id,
      reason,
    })),
  };
}
