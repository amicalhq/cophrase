// SPDX-License-Identifier: AGPL-3.0-only

// The user's own words in a sent message: quoted history and forwarded sections removed, so what
// is left is what the user typed. Style extraction reads nothing else. A cut is made at the first
// marker of quoted or forwarded text, so everything after it (the rest of a thread, a forwarded
// mail with its headers) is dropped, never kept for being unmarked.
//
// Markers are recognized in English, German, French, Spanish, Italian, Dutch, Portuguese,
// Swedish, Polish, Russian, Japanese and Chinese: top-posted replies from Outlook and similar
// clients carry a localized header block (From/Sent/To/Subject) with no `>` quote marks, and
// Gmail and other mail clients write a localized "<date>, <name> wrote:" line.
import { htmlToText } from '../runtime/budget.ts';

const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const alternation = (words: readonly string[]) => words.map(escape).join('|');

const FROM_LABELS = [
  'from',
  'von',
  'absender',
  'de',
  'expéditeur',
  'expediteur',
  'remitente',
  'da',
  'mittente',
  'van',
  'afzender',
  'remetente',
  'från',
  'avsändare',
  'fra',
  'od',
  'nadawca',
  'от',
  'от кого',
  '发件人',
  '發件人',
  '寄件者',
  '差出人',
  '送信者',
];

const OTHER_HEADER_LABELS = [
  // Sent / date
  'sent',
  'date',
  'sent on',
  'gesendet',
  'datum',
  'envoyé',
  'envoye',
  'enviado',
  'enviada',
  'enviado em',
  'enviada em',
  'fecha',
  'inviato',
  'data',
  'verzonden',
  'skickat',
  'wysłano',
  'дата',
  'отправлено',
  '发送时间',
  '日期',
  '發送時間',
  '寄件日期',
  '送信日時',
  '日付',
  // To / cc
  'to',
  'an',
  'à',
  'a',
  'para',
  'aan',
  'till',
  'do',
  'кому',
  '收件人',
  '宛先',
  'cc',
  'kopie',
  'copie',
  'копия',
  '抄送',
  // Subject
  'subject',
  'betreff',
  'objet',
  'asunto',
  'oggetto',
  'onderwerp',
  'assunto',
  'ämne',
  'temat',
  'тема',
  '主题',
  '主題',
  '件名',
];

const HEADER_LINE = new RegExp(
  `^[\\s*_]*(?:${alternation([...FROM_LABELS, ...OTHER_HEADER_LABELS])})\\s*[:：]`,
  'iu',
);
const FROM_LINE = new RegExp(`^[\\s*_]*(?:${alternation(FROM_LABELS)})\\s*[:：]`, 'iu');

/** Headers needed after a From line, within `HEADER_WINDOW` lines, to call it a quoted mail. */
const HEADER_LINES_NEEDED = 2;
const HEADER_WINDOW = 5;

const WROTE_VERBS = [
  'wrote',
  'schrieb',
  'geschrieben',
  'a écrit',
  'a ecrit',
  'escribió',
  'escribio',
  'ha scritto',
  'schreef',
  'escreveu',
  'skrev',
  'napisał',
  'napisała',
  'написал',
  'написала',
  '書きました',
  '写道',
  '寫道',
];

const START_WORDS = /^(on|am|le|el|il|op|em|den|w dniu|dnia|в|\d)/iu;
const WROTE_LINE = new RegExp(`(?:${alternation(WROTE_VERBS)}).{0,200}[:：]\\s*$`, 'iu');
const ANGLE_EMAIL = /<[^<>\s]+@[^<>\s]+>/;

/** "On <date>, <name> wrote:" in any of the languages (also a date line ending at a colon). */
function isAttribution(text: string): boolean {
  const line = text.trim();
  if (line.length === 0 || line.length > 400) return false;
  if (START_WORDS.test(line) && WROTE_LINE.test(line)) return true;
  // Gmail's Japanese and Chinese lines: the date, then the sender's address in angle brackets.
  return ANGLE_EMAIL.test(line) && /[:：]\s*$/.test(line) && line.length <= 300;
}

const SEPARATOR_WORDS = [
  'forwarded message',
  'begin forwarded message',
  'original message',
  'original appointment',
  'weitergeleitete nachricht',
  'ursprüngliche nachricht',
  'message transféré',
  "message d'origine",
  'message original',
  'mensaje reenviado',
  'mensaje original',
  'messaggio inoltrato',
  'messaggio originale',
  'doorgestuurd bericht',
  'oorspronkelijk bericht',
  'mensagem encaminhada',
  'mensagem original',
  'vidarebefordrat meddelande',
  'ursprungligt meddelande',
  'przekazana wiadomość',
  'oryginalna wiadomość',
  'пересылаемое сообщение',
  'исходное сообщение',
  '转发的邮件',
  '原始邮件',
  '転送メッセージ',
  '元のメッセージ',
];
const SEPARATOR_LINE = new RegExp(
  `^[-_=*\\s]*(?:${alternation(SEPARATOR_WORDS)})[-_=*\\s]*:?\\s*$`,
  'iu',
);

/** Lines that start quoted history or a forwarded message: the text from here on is not the user's. */
const CUT_LINES: readonly RegExp[] = [
  SEPARATOR_LINE,
  /^[_]{10,}\s*$/,
  // A signature delimiter: what follows is boilerplate, not style.
  /^--\s?$/,
];

/** Plain text reduced to the user's own words. */
export function ownWordsFromText(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (CUT_LINES.some((pattern) => pattern.test(line))) break;
    // The attribution may wrap over up to three lines.
    if (
      START_WORDS.test(line) &&
      [1, 2, 3].some((count) => isAttribution(lines.slice(i, i + count).join(' ')))
    ) {
      break;
    }
    if (ANGLE_EMAIL.test(line) && isAttribution(line)) break;
    // A pasted header block (From/Sent/To/Subject in any of the languages) starts a quoted or
    // forwarded mail, with or without quote marks.
    if (
      FROM_LINE.test(line) &&
      lines.slice(i + 1, i + 1 + HEADER_WINDOW).filter((next) => HEADER_LINE.test(next)).length >=
        HEADER_LINES_NEEDED
    ) {
      break;
    }
    if (line.startsWith('>')) continue;
    kept.push(lines[i]!);
  }
  return kept
    .join('\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Where quoted or forwarded HTML starts in the common clients; everything after is dropped. */
const HTML_CUTS: readonly RegExp[] = [
  /<div[^>]+class="[^"]*\bgmail_(quote|attr)\b/i,
  /<div[^>]+class="[^"]*\byahoo_quoted\b/i,
  /<div[^>]+class="[^"]*\bmoz-(cite-prefix|forward-container)\b/i,
  /<div[^>]+id="(divRplyFwdMsg|appendonsend|mail-editor-reference-message-container)"/i,
  /<div[^>]+class="[^"]*\bOutlookMessageHeader\b/i,
  /<blockquote\b/i,
  /<hr\b[^>]*>\s*<(div|p|b|font)\b/i,
];

/** HTML reduced to the user's own words (as text). */
export function ownWordsFromHtml(html: string): string {
  let cut = html.length;
  for (const pattern of HTML_CUTS) {
    const at = html.search(pattern);
    if (at >= 0 && at < cut) cut = at;
  }
  return ownWordsFromText(htmlToText(html.slice(0, cut)));
}

/** The user's own words in a stored body (the plain part when present, else the HTML part). */
export function ownWords(body: { text?: string | null; html?: string | null }): string {
  if (body.text?.trim()) return ownWordsFromText(body.text);
  return body.html ? ownWordsFromHtml(body.html) : '';
}

/** Text without control characters (each replaced); tab and newline stay when `keepLayout`. */
export function withoutControl(text: string, replacement: string, keepLayout = false): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0)!;
    const control = code < 32 || code === 127;
    out += control && !(keepLayout && (code === 9 || code === 10)) ? replacement : char;
  }
  return out;
}
