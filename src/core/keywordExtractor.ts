import { normalizeText } from "./normalizer";
import type {
  ExtractedKeyword,
  IndexedDocument,
  KeywordExtractionResult,
} from "./types";

export interface KeywordExtractionOptions {
  /** 抽出する最大キーワード数（既定: 8） */
  maxKeywords?: number;
  /** Vault内のドキュメント群を渡すと、実際に存在する語・IDFが高い語を優先する */
  documents?: readonly IndexedDocument[];
}

interface RawSegment {
  text: string;
  start: number;
  end: number;
  isWordLike: boolean;
}

interface MergedToken {
  text: string;
  parts: string[];
  start: number;
  end: number;
}

const DEFAULT_MAX_KEYWORDS = 8;

const PURE_HIRAGANA_RE = /^[\u3040-\u309Fー]+$/;
const PURE_KATAKANA_RE = /^[\u30A0-\u30FFー・]+$/;
const PURE_KANJI_RE = /^[\u3400-\u4DBF\u4E00-\u9FFF々ヶ]+$/;
const HAS_KANJI_RE = /[\u3400-\u4DBF\u4E00-\u9FFF]/;
const HAS_KATAKANA_RE = /[\u30A0-\u30FF]/;
const HAS_LATIN_RE = /[A-Za-z]/;
const PURE_ASCII_ALNUM_RE = /^[A-Za-z0-9]+$/;
const PURE_DIGITS_RE = /^[0-9]+$/;
const HAS_LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;

/** 名詞の直後に付いて境界を作る代表的な格助詞・係助詞・副助詞 */
const NOUN_BOUNDARY_PARTICLES: ReadonlySet<string> = new Set([
  "の",
  "は",
  "が",
  "を",
  "に",
  "で",
  "と",
  "へ",
  "も",
  "や",
  "から",
  "まで",
  "より",
  "など",
  "だけ",
  "しか",
  "ほど",
  "くらい",
  "ぐらい",
  "こそ",
  "さえ",
  "でも",
  "って",
  "とか",
  "やら",
  "なり",
  "だの",
  "について",
  "に関して",
  "における",
  "による",
  "に対して",
  "として",
  "という",
  "といった",
  "みたいに",
  "みたいな",
  "みたいなの",
]);

/** 1漢字語幹の直後に付いて動詞・形容詞の活用語尾になりやすいひらがな列 */
const VERB_INFLECTION_FRAGMENTS: ReadonlySet<string> = new Set([
  "い",
  "う",
  "く",
  "ぐ",
  "す",
  "つ",
  "ぬ",
  "ぶ",
  "む",
  "る",
  "き",
  "ぎ",
  "し",
  "ち",
  "び",
  "み",
  "り",
  "え",
  "け",
  "げ",
  "せ",
  "て",
  "ね",
  "べ",
  "め",
  "れ",
  "わ",
  "た",
  "だ",
  "っ",
  "ん",
  "いた",
  "いて",
  "いだ",
  "いで",
  "った",
  "って",
  "んだ",
  "んで",
  "した",
  "して",
  "しない",
  "したい",
  "します",
  "する",
  "され",
  "れる",
  "られ",
  "られる",
  "せる",
  "させる",
  "ない",
  "なく",
  "なかっ",
  "たい",
  "たく",
  "ます",
  "まし",
  "ませ",
  "よう",
  "ず",
  "ながら",
  "つけ",
  "かけ",
  "おい",
  "あっ",
  "いる",
  "いた",
  "ほしい",
  "ちゃう",
  "ちゃっ",
]);

/** 直前の名詞に結合しやすい1文字の漢字接尾辞 */
const NOUN_KANJI_SUFFIXES: ReadonlySet<string> = new Set([
  "欄",
  "点",
  "化",
  "性",
  "的",
  "用",
  "法",
  "版",
  "値",
  "順",
  "別",
  "数",
  "量",
  "率",
  "度",
  "群",
  "類",
  "層",
  "部",
  "先",
  "元",
  "側",
  "面",
  "名",
  "系",
  "型",
  "式",
  "書",
  "表",
  "図",
  "集",
  "録",
  "覧",
  "枠",
  "線",
  "機",
  "器",
  "剤",
  "料",
  "費",
  "額",
  "時",
  "日",
  "月",
  "年",
]);

/** 完全に除外する日本語ストップワード（助詞・助動詞・指示語・会話フィラー・検索メタ動詞） */
const JA_HARD_STOPWORDS: ReadonlySet<string> = new Set([
  // 助詞・接続詞・フィラー
  "の",
  "は",
  "が",
  "を",
  "に",
  "で",
  "と",
  "へ",
  "も",
  "や",
  "か",
  "ね",
  "よ",
  "わ",
  "さ",
  "な",
  "だ",
  "です",
  "ます",
  "でした",
  "ました",
  "から",
  "まで",
  "より",
  "など",
  "とか",
  "って",
  "っていう",
  "という",
  "といった",
  "について",
  "に関して",
  "について知りたい",
  "について教えて",
  "における",
  "による",
  "に対して",
  "として",
  "ため",
  "よう",
  "ように",
  "みたい",
  "みたいな",
  "みたいに",
  "らしい",
  "っぽい",
  "くらい",
  "ぐらい",
  "ほど",
  "だけ",
  "しか",
  "ばかり",
  "こそ",
  "さえ",
  "でも",
  "けど",
  "けれど",
  "けれども",
  "しかし",
  "ただ",
  "また",
  "さらに",
  "そして",
  "それで",
  "だから",
  "なので",
  "ので",
  "のに",
  "ながら",
  "すると",
  "すれば",
  "なら",
  "たら",
  "れば",
  "ても",
  "ちゃ",
  "じゃ",
  "っけ",
  "だっけ",
  "かな",
  "かも",
  "えーと",
  "えっと",
  "あの",
  "あのー",
  "その",
  "そのー",
  "なんか",
  "ちょっと",
  "まあ",
  "まぁ",
  "やっぱり",
  "やはり",
  "一応",
  "とりあえず",
  // 指示語・疑問詞・形式名詞
  "これ",
  "それ",
  "あれ",
  "どれ",
  "この",
  "その",
  "あの",
  "どの",
  "ここ",
  "そこ",
  "あそこ",
  "どこ",
  "こちら",
  "そちら",
  "あちら",
  "どちら",
  "こんな",
  "そんな",
  "あんな",
  "どんな",
  "こう",
  "そう",
  "ああ",
  "どう",
  "それに",
  "これに",
  "あれに",
  "それで",
  "これで",
  "いつ",
  "なに",
  "なん",
  "何",
  "誰",
  "だれ",
  "なぜ",
  "どうして",
  "こと",
  "もの",
  "ところ",
  "とき",
  "ときの",
  "とき",
  "やつ",
  "ほう",
  "わけ",
  "はず",
  "つもり",
  "まま",
  "とおり",
  "うち",
  "あと",
  "まえ",
  "ほか",
  "すべて",
  "みんな",
  "いろいろ",
  "さまざま",
  "たくさん",
  "すこし",
  "少し",
  "かなり",
  "とても",
  "すごく",
  "めっちゃ",
  "すごく",
  "ちゃんと",
  "しっかり",
  "すぐ",
  "もう",
  "まだ",
  "また",
  "ずっと",
  "よく",
  "あまり",
  "あんまり",
  "ほとんど",
  "ぜひ",
  "是非",
  // 相対時間表現（検索語になりにくい会話表現）
  "この前",
  "こないだ",
  "さっき",
  "きのう",
  "昨日",
  "きょう",
  "今日",
  "あした",
  "明日",
  "先週",
  "今週",
  "来週",
  "先月",
  "今月",
  "最近",
  "以前",
  "昔",
  "今",
  // 汎用動詞・検索依頼表現
  "する",
  "した",
  "して",
  "され",
  "される",
  "された",
  "されて",
  "できる",
  "できた",
  "できて",
  "ある",
  "あった",
  "あって",
  "ない",
  "なかった",
  "いる",
  "いた",
  "いて",
  "なる",
  "なった",
  "なって",
  "くる",
  "きた",
  "きて",
  "いく",
  "いった",
  "いって",
  "おく",
  "おいた",
  "おいて",
  "みる",
  "みた",
  "みて",
  "もらう",
  "くれる",
  "あげる",
  "ほしい",
  "たい",
  "ください",
  "お願い",
  "お願いします",
  "思う",
  "思った",
  "思って",
  "言う",
  "言った",
  "言って",
  "書く",
  "書いた",
  "書いて",
  "書いてある",
  "書いてあった",
  "書かれて",
  "書かれた",
  "話す",
  "話した",
  "話して",
  "聞く",
  "聞いた",
  "聞いて",
  "見る",
  "見た",
  "見て",
  "知る",
  "知った",
  "知りたい",
  "知って",
  "探す",
  "探した",
  "探して",
  "探したい",
  "探せる",
  "調べる",
  "調べた",
  "調べて",
  "調べたい",
  "見つける",
  "見つけた",
  "見つけて",
  "見つけたい",
  "教える",
  "教えて",
  "教えてほしい",
  "使う",
  "使った",
  "使って",
  "使いたい",
  "作る",
  "作った",
  "作って",
  "作りたい",
  "やる",
  "やった",
  "やって",
  "やりたい",
  "出る",
  "出た",
  "出て",
  "入る",
  "入った",
  "入って",
  "行く",
  "行った",
  "来る",
  "来た",
  "持つ",
  "持った",
  "取る",
  "取った",
  "置く",
  "置いた",
  "忘れる",
  "忘れた",
  "忘れて",
  "思い出す",
  "思い出した",
  "思い出したい",
  "まとめる",
  "まとめた",
  "まとめて",
  "まとめたい",
  "メモした",
  "メモして",
  "メモしておいた",
  // 汎用1文字漢字
  "事",
  "物",
  "所",
  "時",
  "方",
  "中",
  "上",
  "下",
  "前",
  "後",
  "私",
  "僕",
  "俺",
  "人",
  "他",
  "全",
  "各",
  "別",
  "同",
  "新",
  "旧",
  "大",
  "小",
  "高",
  "低",
  "多",
  "少",
  "良",
  "悪",
  "近",
  "遠",
  "今",
]);

/** 単独では曖昧だが文脈次第で残す弱い語（スコアを下げる） */
const JA_SOFT_GENERIC_WORDS: ReadonlySet<string> = new Set([
  "文章",
  "内容",
  "近い",
  "関連",
  "関係",
  "感じ",
  "場合",
  "方法",
  "やり方",
  "仕方",
  "ところ",
  "メモ",
  "ノート",
  "記事",
  "ページ",
  "話",
  "件",
  "点",
  "部分",
  "箇所",
  "あたり",
  "周辺",
  "みたい",
  "必要",
  "可能",
  "基本",
  "一般",
  "通常",
  "具体",
  "詳細",
  "概要",
  "整理",
  "確認",
  "意味",
  "理由",
]);

/** 英語ストップワード（小文字正規化後） */
const EN_STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "if",
  "then",
  "else",
  "for",
  "of",
  "in",
  "on",
  "at",
  "to",
  "from",
  "by",
  "with",
  "about",
  "as",
  "into",
  "like",
  "through",
  "after",
  "over",
  "between",
  "out",
  "against",
  "during",
  "without",
  "before",
  "under",
  "around",
  "among",
  "is",
  "am",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "have",
  "has",
  "had",
  "do",
  "does",
  "did",
  "will",
  "would",
  "shall",
  "should",
  "can",
  "could",
  "may",
  "might",
  "must",
  "i",
  "me",
  "my",
  "mine",
  "we",
  "us",
  "our",
  "you",
  "your",
  "he",
  "him",
  "his",
  "she",
  "her",
  "it",
  "its",
  "they",
  "them",
  "their",
  "this",
  "that",
  "these",
  "those",
  "what",
  "which",
  "who",
  "whom",
  "whose",
  "where",
  "when",
  "why",
  "how",
  "there",
  "here",
  "all",
  "any",
  "both",
  "each",
  "few",
  "more",
  "most",
  "other",
  "some",
  "such",
  "no",
  "nor",
  "not",
  "only",
  "own",
  "same",
  "so",
  "than",
  "too",
  "very",
  "just",
  "also",
  "now",
  "well",
  "um",
  "uh",
  "find",
  "search",
  "look",
  "want",
  "need",
  "know",
  "tell",
  "show",
  "get",
  "make",
  "use",
  "wrote",
  "written",
  "note",
  "notes",
  "something",
  "anything",
  "please",
]);

/** 検索クエリ構文として誤解釈されやすい先頭・末尾記号を取り除く */
function sanitizeKeywordText(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`「」『』()（）[\]【】<>〈〉《》\-ー・、。,.!！?？:：;；]+/, "")
    .replace(/["'`「」『』()（）[\]【】<>〈〉《》・、。,.!！?？:：;；]+$/, "")
    .replace(/"/g, "")
    .trim();
}

function segmentWithIntl(text: string): RawSegment[] {
  const SegmenterCtor = (
    Intl as unknown as {
      Segmenter?: new (
        locale: string,
        options: { granularity: "word" }
      ) => {
        segment(input: string): Iterable<{
          segment: string;
          index: number;
          isWordLike?: boolean;
        }>;
      };
    }
  ).Segmenter;

  if (typeof SegmenterCtor === "function") {
    const segmenter = new SegmenterCtor("ja", { granularity: "word" });
    const out: RawSegment[] = [];
    for (const part of segmenter.segment(text)) {
      out.push({
        text: part.segment,
        start: part.index,
        end: part.index + part.segment.length,
        isWordLike: Boolean(part.isWordLike),
      });
    }
    return out;
  }

  // Intl.Segmenter 非対応環境向けの安全なフォールバック（文字種ラン分割）
  const out: RawSegment[] = [];
  const pattern =
    /[A-Za-z0-9]+|[\u30A0-\u30FFー]+|[\u3400-\u4DBF\u4E00-\u9FFF々ヶ]+|[\u3040-\u309F]+|[^\s]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const seg = match[0];
    out.push({
      text: seg,
      start: match.index,
      end: match.index + seg.length,
      isWordLike: HAS_LETTER_OR_DIGIT_RE.test(seg),
    });
  }
  return out;
}

function isTechnicalJoiner(ch: string): boolean {
  return ch === "." || ch === "-" || ch === "_" || ch === "/";
}

function isVerbStemWithInflection(
  curr: RawSegment,
  next: RawSegment | undefined,
  next2: RawSegment | undefined
): boolean {
  if (!next || !next.isWordLike || next.start !== curr.end) {
    return false;
  }
  if (!PURE_HIRAGANA_RE.test(next.text)) {
    return false;
  }

  // 1文字漢字の直後に助詞が来る場合は名詞（例: 木が、本を）として扱う。
  // ただし「動かなく」の「か」+「なく」のように直後に活用語尾が続く場合は動詞扱い。
  const isSingleKanji = PURE_KANJI_RE.test(curr.text) && curr.text.length === 1;
  const isKanjiPlusHiraganaStem =
    HAS_KANJI_RE.test(curr.text) &&
    !PURE_KANJI_RE.test(curr.text) &&
    curr.text.length <= 4;

  if (!isSingleKanji && !isKanjiPlusHiraganaStem) {
    return false;
  }

  if (NOUN_BOUNDARY_PARTICLES.has(next.text)) {
    return false;
  }

  if (next.text === "か") {
    return Boolean(
      next2 &&
        next2.isWordLike &&
        next2.start === next.end &&
        PURE_HIRAGANA_RE.test(next2.text) &&
        VERB_INFLECTION_FRAGMENTS.has(next2.text)
    );
  }

  return VERB_INFLECTION_FRAGMENTS.has(next.text);
}

/**
 * Intl.Segmenter の細切れになった日本語・技術トークンを意味のある単位に再結合する。
 * 例: プラグ+イン -> プラグイン、書+い+た -> 書いた、注意+点 -> 注意点、Node+.+js -> Node.js
 */
function mergeSegments(segments: readonly RawSegment[]): MergedToken[] {
  const tokens: MergedToken[] = [];
  let i = 0;

  while (i < segments.length) {
    const seg = segments[i]!;
    if (!seg.isWordLike) {
      i++;
      continue;
    }

    // 1. 技術識別子 (Node.js, UTF-8, C++, C#, gpt-4o, CI/CD など)
    if (PURE_ASCII_ALNUM_RE.test(seg.text)) {
      let text = seg.text;
      let end = seg.end;
      const parts = [seg.text];
      let j = i + 1;

      while (j < segments.length) {
        const sep = segments[j]!;
        if (sep.start !== end) {
          break;
        }
        // C++, C#
        if (!sep.isWordLike && (sep.text === "+" || sep.text === "#")) {
          if (sep.text === "+") {
            const sep2 = segments[j + 1];
            if (sep2 && !sep2.isWordLike && sep2.text === "+" && sep2.start === sep.end) {
              text += "++";
              end = sep2.end;
              parts.push("++");
              j += 2;
              continue;
            }
          } else {
            text += "#";
            end = sep.end;
            parts.push("#");
            j += 1;
            continue;
          }
        }
        const rhs = segments[j + 1];
        if (
          !sep.isWordLike &&
          isTechnicalJoiner(sep.text) &&
          rhs &&
          rhs.isWordLike &&
          rhs.start === sep.end &&
          PURE_ASCII_ALNUM_RE.test(rhs.text)
        ) {
          text += sep.text + rhs.text;
          end = rhs.end;
          parts.push(rhs.text);
          j += 2;
          continue;
        }
        break;
      }

      tokens.push({ text, parts, start: seg.start, end });
      i = j;
      continue;
    }

    // 2. 隣接する純カタカナ語の結合 (プラグ + イン -> プラグイン, スペース + キー -> スペースキー)
    if (PURE_KATAKANA_RE.test(seg.text)) {
      let text = seg.text;
      let end = seg.end;
      const parts = [seg.text];
      let j = i + 1;

      while (j < segments.length) {
        const next = segments[j]!;
        if (next.isWordLike && next.start === end && PURE_KATAKANA_RE.test(next.text)) {
          text += next.text;
          end = next.end;
          parts.push(next.text);
          j++;
          continue;
        }
        break;
      }

      tokens.push({ text, parts, start: seg.start, end });
      i = j;
      continue;
    }

    // 3. 動詞・形容詞語幹 + 活用語尾の再結合（1文字漢字語幹の漏出を防ぐ）
    if (isVerbStemWithInflection(seg, segments[i + 1], segments[i + 2])) {
      let text = seg.text;
      let end = seg.end;
      const parts = [seg.text];
      let j = i + 1;

      while (j < segments.length) {
        const next = segments[j]!;
        if (
          !next.isWordLike ||
          next.start !== end ||
          !PURE_HIRAGANA_RE.test(next.text) ||
          NOUN_BOUNDARY_PARTICLES.has(next.text)
        ) {
          break;
        }
        if (
          !VERB_INFLECTION_FRAGMENTS.has(next.text) &&
          !(next.text === "か" && segments[j + 1] && VERB_INFLECTION_FRAGMENTS.has(segments[j + 1]!.text))
        ) {
          break;
        }
        text += next.text;
        end = next.end;
        parts.push(next.text);
        j++;
      }

      tokens.push({ text, parts, start: seg.start, end });
      i = j;
      continue;
    }

    // 4. 名詞 + 1文字漢字接尾辞の結合（検索+欄 -> 検索欄, 注意+点 -> 注意点, 正規+化 -> 正規化）
    const next = segments[i + 1];
    if (
      (HAS_KANJI_RE.test(seg.text) || HAS_KATAKANA_RE.test(seg.text)) &&
      seg.text.length >= 2 &&
      next &&
      next.isWordLike &&
      next.start === seg.end &&
      next.text.length === 1 &&
      NOUN_KANJI_SUFFIXES.has(next.text)
    ) {
      // 次が動詞語尾になる場合は結合しない（例: 検索+書+いた）
      if (!isVerbStemWithInflection(next, segments[i + 2], segments[i + 3])) {
        tokens.push({
          text: seg.text + next.text,
          parts: [seg.text, next.text],
          start: seg.start,
          end: next.end,
        });
        i += 2;
        continue;
      }
    }

    tokens.push({
      text: seg.text,
      parts: [seg.text],
      start: seg.start,
      end: seg.end,
    });
    i++;
  }

  return tokens;
}

function isStopword(raw: string, normalized: string): boolean {
  if (normalized.length === 0) {
    return true;
  }
  if (!HAS_LETTER_OR_DIGIT_RE.test(normalized)) {
    return true;
  }
  if (JA_HARD_STOPWORDS.has(raw) || JA_HARD_STOPWORDS.has(normalized)) {
    return true;
  }
  if (EN_STOPWORDS.has(normalized)) {
    return true;
  }
  // 1文字のひらがな・1文字のASCII英数字（C++等は2文字以上なので維持される）は除外
  if (normalized.length === 1 && (PURE_HIRAGANA_RE.test(normalized) || PURE_ASCII_ALNUM_RE.test(normalized))) {
    return true;
  }
  // 単独1桁の数字は除外（404, 2026 等の2桁以上は維持）
  if (PURE_DIGITS_RE.test(normalized) && normalized.length < 2) {
    return true;
  }
  // 「〜したい」「〜して」「〜した」等で終わる検索メタ表現を除去
  if (
    raw.endsWith("知りたい") ||
    raw.endsWith("探したい") ||
    raw.endsWith("調べたい") ||
    raw.endsWith("見つけたい") ||
    raw.endsWith("教えて")
  ) {
    return true;
  }
  return false;
}

function computeBaseWeight(raw: string, normalized: string): number {
  let weight = 1.0;

  if (HAS_LATIN_RE.test(raw)) {
    // 英語・技術識別子は特徴量として強い
    weight += 0.35;
    if (/[A-Z]/.test(raw) && /[a-z]/.test(raw)) {
      // キャメルケース / 固有名詞 (Obsidian, useEffect, PostgreSQL)
      weight += 0.25;
    }
  } else if (HAS_KATAKANA_RE.test(raw)) {
    // カタカナ専門語・外来語
    weight += 0.3;
  } else if (PURE_KANJI_RE.test(raw)) {
    weight += raw.length >= 2 ? 0.3 : 0.05;
  } else if (PURE_HIRAGANA_RE.test(raw)) {
    // 純ひらがな語はやや控えめ
    weight -= 0.25;
  }

  // 長さボーナス（2〜6文字の語を優先）
  if (normalized.length >= 2) {
    weight += Math.min(normalized.length, 8) * 0.05;
  }

  // 汎用的な弱語は減点（他に強い語がなければ残る）
  if (JA_SOFT_GENERIC_WORDS.has(raw) || JA_SOFT_GENERIC_WORDS.has(normalized)) {
    weight *= 0.4;
  }

  return Math.max(0.1, weight);
}

interface CorpusStats {
  totalParagraphs: number;
  countMatches(term: string): number;
}

function createCorpusStats(documents?: readonly IndexedDocument[]): CorpusStats | null {
  if (!documents || documents.length === 0) {
    return null;
  }
  let totalParagraphs = 0;
  const headingNormCache = new Map<string, string>();
  const fileNameNorms: string[] = [];

  for (const doc of documents) {
    totalParagraphs += doc.paragraphs.length;
    fileNameNorms.push(normalizeText(doc.fileName).normalized);
    for (const p of doc.paragraphs) {
      if (p.heading && !headingNormCache.has(p.heading)) {
        headingNormCache.set(p.heading, normalizeText(p.heading).normalized);
      }
    }
  }

  if (totalParagraphs === 0) {
    return null;
  }

  const dfCache = new Map<string, number>();

  return {
    totalParagraphs,
    countMatches(term: string): number {
      const cached = dfCache.get(term);
      if (cached !== undefined) {
        return cached;
      }
      let df = 0;
      for (let d = 0; d < documents.length; d++) {
        const doc = documents[d]!;
        const fileHit = fileNameNorms[d]!.includes(term);
        for (const p of doc.paragraphs) {
          const headingNorm = p.heading ? headingNormCache.get(p.heading) ?? "" : "";
          if (
            p.normalized.normalized.includes(term) ||
            p.displayNormalized.normalized.includes(term) ||
            (headingNorm.length > 0 && headingNorm.includes(term))
          ) {
            df++;
          }
        }
        if (df === 0 && fileHit) {
          df = 1;
        }
      }
      dfCache.set(term, df);
      return df;
    },
  };
}

/**
 * 音声認識テキストから検索に適した重要キーワードを抽出する。
 * Vault のドキュメント群が渡された場合は、Vault内に存在する語および希少性(IDF)の高い語を優先する。
 */
export function extractKeywordsFromSpeech(
  transcript: string,
  options?: KeywordExtractionOptions
): KeywordExtractionResult {
  const cleanedTranscript = transcript.replace(/\s+/g, " ").trim();
  if (cleanedTranscript.length === 0) {
    return {
      rawTranscript: "",
      keywords: [],
      queryString: "",
    };
  }

  const maxKeywords = Math.max(1, options?.maxKeywords ?? DEFAULT_MAX_KEYWORDS);
  const rawSegments = segmentWithIntl(cleanedTranscript);
  const mergedTokens = mergeSegments(rawSegments);
  const corpus = createCorpusStats(options?.documents);

  interface Candidate {
    text: string;
    normalized: string;
    weight: number;
    inVault: boolean;
    firstIndex: number;
    count: number;
  }

  const candidateMap = new Map<string, Candidate>();

  const registerCandidate = (rawText: string, index: number, weightScale = 1): void => {
    const cleaned = sanitizeKeywordText(rawText);
    if (cleaned.length === 0) {
      return;
    }
    const normalized = normalizeText(cleaned).normalized.trim();
    if (isStopword(cleaned, normalized)) {
      return;
    }

    const existing = candidateMap.get(normalized);
    if (existing) {
      existing.count += 1;
      // 同一語の繰り返し出現は穏やかに加点
      existing.weight += 0.15 * weightScale;
      return;
    }

    let weight = computeBaseWeight(cleaned, normalized) * weightScale;
    let inVault = false;

    if (corpus) {
      const df = corpus.countMatches(normalized);
      if (df > 0) {
        inVault = true;
        const idf = Math.log(
          1 + (corpus.totalParagraphs - df + 0.5) / (df + 0.5)
        );
        // Vault に存在する語を明確に優遇し、かつ高頻度語より希少語を高く評価する
        weight *= 1.35 + Math.min(idf, 4.0) * 0.25;
      } else {
        // Vault に完全一致がなくても、部分一致/類似度検索の候補になりうるため控えめに残す
        weight *= 0.85;
      }
    }

    candidateMap.set(normalized, {
      text: cleaned,
      normalized,
      weight,
      inVault,
      firstIndex: index,
      count: 1,
    });
  };

  for (let idx = 0; idx < mergedTokens.length; idx++) {
    const token = mergedTokens[idx]!;
    const cleaned = sanitizeKeywordText(token.text);
    const normalized = normalizeText(cleaned).normalized.trim();

    // 結合された複合語（例: スペースキー, 注意点, プラグイン）が Vault に無い場合、
    // 元の構成要素（例: スペース, 注意）が Vault に存在すればそちらも候補として補完する
    if (corpus && token.parts.length >= 2 && !isStopword(cleaned, normalized)) {
      const compoundDf = corpus.countMatches(normalized);
      if (compoundDf === 0) {
        let foundComponentInVault = false;
        for (const part of token.parts) {
          const cleanPart = sanitizeKeywordText(part);
          const normPart = normalizeText(cleanPart).normalized.trim();
          if (
            normPart.length >= 2 &&
            !isStopword(cleanPart, normPart) &&
            corpus.countMatches(normPart) > 0
          ) {
            registerCandidate(cleanPart, idx, 1.0);
            foundComponentInVault = true;
          }
        }
        if (foundComponentInVault) {
          // 元の複合語自体は構成要素が Vault に見つかった場合、重複ノイズを避けるため登録しない
          continue;
        }
      }
    }

    registerCandidate(token.text, idx, 1.0);
  }

  let candidates = Array.from(candidateMap.values());

  // すべてフィルタされてしまった場合のフォールバック（極短発話向け）
  if (candidates.length === 0) {
    for (let idx = 0; idx < mergedTokens.length; idx++) {
      const cleaned = sanitizeKeywordText(mergedTokens[idx]!.text);
      const normalized = normalizeText(cleaned).normalized.trim();
      if (
        normalized.length >= 2 &&
        HAS_LETTER_OR_DIGIT_RE.test(normalized) &&
        !NOUN_BOUNDARY_PARTICLES.has(normalized) &&
        !EN_STOPWORDS.has(normalized)
      ) {
        candidates.push({
          text: cleaned,
          normalized,
          weight: 0.5,
          inVault: corpus ? corpus.countMatches(normalized) > 0 : false,
          firstIndex: idx,
          count: 1,
        });
      }
    }
  }

  // スコア降順 -> 元の出現順でソートし上位 maxKeywords を選択
  candidates.sort((a, b) => {
    if (Math.abs(b.weight - a.weight) > 1e-6) {
      return b.weight - a.weight;
    }
    return a.firstIndex - b.firstIndex;
  });

  const selected = candidates.slice(0, maxKeywords);
  // 表示・検索欄挿入時は発話の自然な語順（元の出現順）に戻すとユーザーが読みやすく編集しやすい
  selected.sort((a, b) => a.firstIndex - b.firstIndex);

  const keywords: ExtractedKeyword[] = selected.map((c) => ({
    text: c.text,
    normalized: c.normalized,
    weight: Number(c.weight.toFixed(3)),
    inVault: c.inVault,
  }));

  const queryString = keywords
    .map((k) => (/\s/.test(k.text) ? `"${k.text}"` : k.text))
    .join(" ");

  return {
    rawTranscript: cleanedTranscript,
    keywords,
    queryString,
  };
}
