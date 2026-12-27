import crypto from "node:crypto";
import type {
  EpisodeCastConfig,
  ScriptSegment,
  SpeakerProfile,
  SpeakerVariant,
} from "../types.js";
import {
  compileSpeechForIrodori,
  normalizeSpeechDirection,
  type SpeechDirection,
} from "./presets.js";

export interface ResolvedSpeechForSynthesis {
  baseSpeaker: SpeakerProfile;
  /** aliasOf リンクを辿った先の正規話者（リンク無しなら baseSpeaker と同一） */
  canonicalSpeaker: SpeakerProfile;
  activeVariant?: SpeakerVariant;
  voiceFile: string;
  text: string;
  instructions?: string;
  effectiveDirection?: SpeechDirection;
  effectiveCustomInstructions?: string;
  synthesizedSig: string;
}

/**
 * aliasOf リンクを循環検知付きで辿り、最終的な正規話者（声モデルの持ち主）を返す。
 */
export function resolveCanonicalSpeaker(
  speaker: SpeakerProfile,
  speakers: SpeakerProfile[],
): SpeakerProfile {
  const byId = new Map(speakers.map((s) => [s.id, s]));
  const visited = new Set<string>([speaker.id]);
  let current = speaker;
  while (current.aliasOf) {
    if (visited.has(current.aliasOf)) {
      // 循環参照時は訪問済み集合から決定的（voiceFileを持つ最小ID優先）に代表を選ぶ
      const cycleCandidates = [...visited]
        .map((id) => byId.get(id))
        .filter((s): s is SpeakerProfile => Boolean(s))
        .sort((a, b) => {
          const aHasVoice = a.voiceFile?.trim() ? 0 : 1;
          const bHasVoice = b.voiceFile?.trim() ? 0 : 1;
          return aHasVoice - bHasVoice || a.id.localeCompare(b.id);
        });
      return cycleCandidates[0] ?? current;
    }
    const next = byId.get(current.aliasOf);
    if (!next) break;
    visited.add(next.id);
    current = next;
  }
  return current;
}

/**
 * セグメント・話者台帳・エピソード別キャスト設定から、
 * 音声合成時に Irodori-TTS へ渡す実効声ファイル・テキスト・演出を動的に解決する。
 *
 * 演出の優先順位:
 *   1. セグメント個別の自由記述上書き (customInstructions)
 *   2. セグメント個別の構造化演出 (direction)
 *   3. エピソード設定のシーン既定演出 (episodeCast.defaultDirection)
 *   4. アクティブなバリアントの既定演出 (activeVariant.defaultDirection)
 *   5. いずれも無ければ演出未指定（基本形の .voice.gguf に完全委任し --instructions 省略）
 */
export function resolveEffectiveSpeechForSynthesis(params: {
  segment: ScriptSegment;
  speakers: SpeakerProfile[];
  episodeCast?: EpisodeCastConfig | null;
}): ResolvedSpeechForSynthesis {
  const baseSpeaker = params.speakers.find((s) => s.id === params.segment.speakerId);
  if (!baseSpeaker) {
    throw new Error(
      `未登録の speakerId="${params.segment.speakerId}" (segment #${params.segment.id})。先に話者を登録してください。`,
    );
  }

  const canonicalSpeaker = resolveCanonicalSpeaker(baseSpeaker, params.speakers);

  const baseEpEntry = params.episodeCast?.speakers.find((s) => s.speakerId === baseSpeaker.id);
  const canonicalEpEntry =
    canonicalSpeaker.id !== baseSpeaker.id
      ? params.episodeCast?.speakers.find((s) => s.speakerId === canonicalSpeaker.id)
      : undefined;
  const activeVariantId =
    params.segment.variantId ?? baseEpEntry?.variantId ?? canonicalEpEntry?.variantId;
  const activeVariant = activeVariantId
    ? (canonicalSpeaker.variants?.find((v) => v.id === activeVariantId) ??
        baseSpeaker.variants?.find((v) => v.id === activeVariantId))
    : undefined;

  const voiceFile = (
    activeVariant?.kind === "evolution" && activeVariant.voiceFile?.trim()
      ? activeVariant.voiceFile
      : canonicalSpeaker.voiceFile
  )?.trim();

  if (!voiceFile) {
    throw new Error(
      `話者 "${canonicalSpeaker.name}" (${canonicalSpeaker.id}) の声モデルファイル (voiceFile) が未設定です。声モデルを再生成してください。`,
    );
  }

  const segCustom = params.segment.customInstructions?.trim() || undefined;
  const segDirection = normalizeSpeechDirection(params.segment.direction);
  const epDirection =
    normalizeSpeechDirection(baseEpEntry?.defaultDirection) ??
    normalizeSpeechDirection(canonicalEpEntry?.defaultDirection);
  const variantDirection = normalizeSpeechDirection(activeVariant?.defaultDirection);

  let effectiveDirection: SpeechDirection | undefined;
  let effectiveCustomInstructions: string | undefined;

  if (segCustom) {
    effectiveCustomInstructions = segCustom;
    effectiveDirection = segDirection;
  } else if (segDirection) {
    effectiveDirection = segDirection;
  } else if (epDirection) {
    effectiveDirection = epDirection;
  } else if (variantDirection) {
    effectiveDirection = variantDirection;
  }

  const compiled = compileSpeechForIrodori({
    ttsText: params.segment.ttsText,
    direction: effectiveDirection,
    customInstructions: effectiveCustomInstructions,
  });

  const sigPayload = `${voiceFile}\0${compiled.text}\0${compiled.instructions ?? ""}`;
  const synthesizedSig = crypto
    .createHash("sha1")
    .update(sigPayload)
    .digest("hex")
    .slice(0, 16);

  return {
    baseSpeaker,
    canonicalSpeaker,
    activeVariant,
    voiceFile,
    text: compiled.text,
    instructions: compiled.instructions,
    effectiveDirection,
    effectiveCustomInstructions,
    synthesizedSig,
  };
}
