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
  activeVariant?: SpeakerVariant;
  voiceFile: string;
  text: string;
  instructions?: string;
  effectiveDirection?: SpeechDirection;
  effectiveCustomInstructions?: string;
  synthesizedSig: string;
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

  const epEntry = params.episodeCast?.speakers.find(
    (s) => s.speakerId === baseSpeaker.id,
  );
  const activeVariantId = params.segment.variantId ?? epEntry?.variantId;
  const activeVariant = activeVariantId
    ? baseSpeaker.variants?.find((v) => v.id === activeVariantId)
    : undefined;

  const voiceFile =
    activeVariant?.kind === "evolution" && activeVariant.voiceFile
      ? activeVariant.voiceFile
      : baseSpeaker.voiceFile;

  const segCustom = params.segment.customInstructions?.trim() || undefined;
  const segDirection = normalizeSpeechDirection(params.segment.direction);
  const epDirection = normalizeSpeechDirection(epEntry?.defaultDirection);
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
    activeVariant,
    voiceFile,
    text: compiled.text,
    instructions: compiled.instructions,
    effectiveDirection,
    effectiveCustomInstructions,
    synthesizedSig,
  };
}
