/**
 * Irodori-TTS v5 向け声質ビルダー（Voice Caption Builder）のマスタ定義。
 * Aratako/Irodori-TTS 公式ガイドの記述順（性別・年齢 → 音域 → 響き → 質感）に沿って
 * 自然な日本語の voiceCaption を組み立てる。
 */

export interface VoiceBuilderOption {
  id: string;
  label: string;
  phrase: string;
}

export const VOICE_BUILDER_GENDERS: VoiceBuilderOption[] = [
  { id: "female", label: "女性", phrase: "女性" },
  { id: "male", label: "男性", phrase: "男性" },
  { id: "neutral", label: "中性的", phrase: "中性的な人物" },
];

export const VOICE_BUILDER_AGES: VoiceBuilderOption[] = [
  { id: "child", label: "子ども（10歳前後）", phrase: "幼い" },
  { id: "teen", label: "10代（少年・少女）", phrase: "10代の若い" },
  { id: "young_adult", label: "20代（若い大人）", phrase: "20代の" },
  { id: "adult", label: "30〜40代（落ち着いた大人）", phrase: "落ち着いた大人の" },
  { id: "elderly", label: "高齢（年配）", phrase: "年配の" },
];

export const VOICE_BUILDER_PITCHES: VoiceBuilderOption[] = [
  { id: "high", label: "高い", phrase: "高めの音域" },
  { id: "mid_high", label: "やや高め", phrase: "やや高めの音域" },
  { id: "mid", label: "中音域", phrase: "落ち着いた中音域" },
  { id: "low_mid", label: "やや低め", phrase: "やや低めの音域" },
  { id: "low", label: "低い・重厚", phrase: "深く低い音域" },
];

export const VOICE_BUILDER_RESONANCES: VoiceBuilderOption[] = [
  { id: "clear", label: "澄んで透明感がある", phrase: "澄んで透明感のある響き" },
  { id: "bright", label: "明るく軽やか", phrase: "明るく軽やかな響き" },
  { id: "warm", label: "温かく豊か", phrase: "温かみのある豊かな響き" },
  { id: "airy", label: "柔らかくエアリー", phrase: "柔らかくエアリーな響き" },
  { id: "deep", label: "深く胸に響く", phrase: "深く胸に響く重厚な響き" },
  { id: "calm", label: "落ち着いた控えめな響き", phrase: "落ち着いた控えめな響き" },
];

export const VOICE_BUILDER_TEXTURES: VoiceBuilderOption[] = [
  { id: "smooth", label: "クリアで滑らか", phrase: "濁りのない滑らかな質感" },
  { id: "soft", label: "柔らかく優しい", phrase: "柔らかく優しい質感" },
  { id: "breathy", label: "わずかに息漏れ（ブレッシー）", phrase: "かすかに息が混じる質感" },
  { id: "husky", label: "ハスキー・かすれ気味", phrase: "わずかなかすれのあるハスキーな質感" },
  { id: "strong", label: "張りがあり力強い", phrase: "張りと芯のある力強い質感" },
  { id: "delicate", label: "繊細で儚げ", phrase: "繊細で儚げな質感" },
  { id: "crisp", label: "知的で凛とした", phrase: "明瞭で凛とした質感" },
];

export function getVoiceBuilderCatalog() {
  return {
    maxTextures: 2,
    genders: VOICE_BUILDER_GENDERS,
    ages: VOICE_BUILDER_AGES,
    pitches: VOICE_BUILDER_PITCHES,
    resonances: VOICE_BUILDER_RESONANCES,
    textures: VOICE_BUILDER_TEXTURES,
  };
}
