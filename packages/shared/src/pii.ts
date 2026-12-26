import type { ChatMessage } from './types.js';

export type PiiType = 'phone' | 'email' | 'aadhaar' | 'pan';

export interface PiiRedactionResult {
  text: string;
  count: number;
  types: PiiType[];
  mapping: Record<string, string>;
  hindiDetected: boolean;
}

const DEVANAGARI_DIGITS: Record<string, string> = {
  '०': '0',
  '१': '1',
  '२': '2',
  '३': '3',
  '४': '4',
  '५': '5',
  '६': '6',
  '७': '7',
  '८': '8',
  '९': '9',
};

const DEVANAGARI_REGEX = /[०-९]/g;
const HINDI_CONTEXT_REGEX =
  /(?:फ़ोन|फोन|मोबाइल|संपर्क|नंबर|आधार|पैन|ईमेल|खाता|ग्राहक|पता|कॉल|मैसेज|भेजें)/u;

// Verhoeff algorithm tables for Aadhaar checksum validation (avoids false positives on random 12-digit order IDs)
const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];

const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

export function isValidVerhoeff(numStr: string): boolean {
  if (!/^\d{12}$/.test(numStr)) return false;
  let c = 0;
  const digits = numStr.split('').reverse().map(Number);
  for (let i = 0; i < digits.length; i++) {
    c = VERHOEFF_D[c][VERHOEFF_P[i % 8][digits[i]]];
  }
  return c === 0;
}

export function normalizeDevanagariDigits(input: string): {
  normalized: string;
  hadDevanagariDigits: boolean;
} {
  let hadDevanagariDigits = false;
  const normalized = input.replace(DEVANAGARI_REGEX, (ch) => {
    hadDevanagariDigits = true;
    return DEVANAGARI_DIGITS[ch] ?? ch;
  });
  return { normalized, hadDevanagariDigits };
}

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PAN_RE = /\b[A-Z]{5}[0-9]{4}[A-Z]\b/gi;
// Aadhaar: 12 digits starting 2-9, optionally spaced/hyphenated as 4-4-4
const AADHAAR_RE = /(?<!\d)([2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4})(?!\d)/g;
// Phone: Indian (+91 / 0 / 10-digit starting 6-9) or general E.164 phone numbers
const PHONE_RE =
  /(?<![A-Za-z0-9])(?:\+91[\s.-]?|91[\s.-]?|0)?[6-9]\d{4}[\s.-]?\d{5}(?!\d)|(?<![A-Za-z0-9])\+\d{1,3}[\s.-]?\d{2,4}[\s.-]?\d{3,4}[\s.-]?\d{3,4}(?!\d)/g;

const HINDI_CONTEXT_PHONE_RE =
  /(?:फ़ोन|फोन|मोबाइल|संपर्क)(?:\s*(?:नंबर|नं|संख्या))?\s*[:\-–=]?\s*([+]?[\d०-९][\d०-९\s.-]{8,14}[\d०-९])/gu;

const HINDI_CONTEXT_AADHAAR_RE =
  /(?:आधार)(?:\s*(?:नंबर|नं|संख्या|कार्ड))?\s*[:\-–=]?\s*([\d०-९][\d०-९\s-]{10,16}[\d०-९])/gu;

const HINDI_CONTEXT_PAN_RE =
  /(?:पैन)(?:\s*(?:नंबर|नं|संख्या|कार्ड))?\s*[:\-–=]?\s*([A-Za-z]{5}[\d०-९]{4}[A-Za-z])/gu;

export function redactPii(
  input: string,
  existingState?: {
    counters: Record<PiiType, number>;
    mapping: Record<string, string>;
    valueToToken: Map<string, string>;
    types: Set<PiiType>;
    count: number;
    hindiDetected: boolean;
  }
): PiiRedactionResult {
  const counters: Record<PiiType, number> = existingState?.counters ?? {
    phone: 0,
    email: 0,
    aadhaar: 0,
    pan: 0,
  };
  const mapping: Record<string, string> = existingState?.mapping ?? {};
  const valueToToken = existingState?.valueToToken ?? new Map<string, string>();
  const types = existingState?.types ?? new Set<PiiType>();
  let count = existingState?.count ?? 0;
  let hindiDetected = existingState?.hindiDetected ?? false;

  if (!input) {
    return { text: input, count: 0, types: [], mapping, hindiDetected };
  }

  if (HINDI_CONTEXT_REGEX.test(input) || DEVANAGARI_REGEX.test(input)) {
    hindiDetected = true;
  }

  const registerToken = (type: PiiType, rawMatch: string): string => {
    let canonical = normalizeDevanagariDigits(rawMatch)
      .normalized.replace(/[\s.-]/g, '')
      .toUpperCase();
    if (type === 'phone') {
      const digitsOnly = canonical.replace(/\D/g, '');
      if (digitsOnly.length === 12 && digitsOnly.startsWith('91')) {
        canonical = digitsOnly.slice(2);
      } else if (digitsOnly.length === 11 && digitsOnly.startsWith('0')) {
        canonical = digitsOnly.slice(1);
      } else {
        canonical = digitsOnly;
      }
    }
    const existing = valueToToken.get(`${type}:${canonical}`);
    if (existing) return existing;
    counters[type] += 1;
    const token = `[${type.toUpperCase()}_${counters[type]}]`;
    valueToToken.set(`${type}:${canonical}`, token);
    mapping[token] = rawMatch;
    types.add(type);
    count += 1;
    return token;
  };

  let out = input;

  // 1. Hindi contextual PII (supports Devanagari digits right after Hindi labels)
  out = out.replace(HINDI_CONTEXT_AADHAAR_RE, (full, captured: string) => {
    hindiDetected = true;
    const token = registerToken('aadhaar', captured);
    return full.replace(captured, token);
  });

  out = out.replace(HINDI_CONTEXT_PAN_RE, (full, captured: string) => {
    hindiDetected = true;
    const token = registerToken('pan', captured);
    return full.replace(captured, token);
  });

  out = out.replace(HINDI_CONTEXT_PHONE_RE, (full, captured: string) => {
    hindiDetected = true;
    const digitsOnly = normalizeDevanagariDigits(captured).normalized.replace(/\D/g, '');
    if (digitsOnly.length < 10 || digitsOnly.length > 13) return full;
    const token = registerToken('phone', captured);
    return full.replace(captured, token);
  });

  // 2. Convert Devanagari digits to check generic numeric PII patterns (preserving text if not PII)
  const devResult = normalizeDevanagariDigits(out);
  if (devResult.hadDevanagariDigits) {
    hindiDetected = true;
    // Detect Aadhaar/Phone written purely in Devanagari digits anywhere in the sentence
    const spanReplacements: Array<{ start: number; end: number; replacement: string }> = [];

    for (const m of devResult.normalized.matchAll(AADHAAR_RE)) {
      if (m.index === undefined) continue;
      const rawSlice = out.slice(m.index, m.index + m[0].length);
      if (/[०-९]/.test(rawSlice)) {
        const digits = m[0].replace(/\D/g, '');
        if (digits.length === 12) {
          spanReplacements.push({
            start: m.index,
            end: m.index + m[0].length,
            replacement: registerToken('aadhaar', rawSlice),
          });
        }
      }
    }

    for (const m of devResult.normalized.matchAll(PHONE_RE)) {
      if (m.index === undefined) continue;
      const rawSlice = out.slice(m.index, m.index + m[0].length);
      if (!/[०-९]/.test(rawSlice)) continue;
      const overlaps = spanReplacements.some(
        (r) => m.index! < r.end && m.index! + m[0].length > r.start
      );
      if (!overlaps) {
        spanReplacements.push({
          start: m.index,
          end: m.index + m[0].length,
          replacement: registerToken('phone', rawSlice),
        });
      }
    }

    if (spanReplacements.length > 0) {
      spanReplacements.sort((a, b) => b.start - a.start);
      for (const r of spanReplacements) {
        out = out.slice(0, r.start) + r.replacement + out.slice(r.end);
      }
    }
  }

  // 3. Emails
  out = out.replace(EMAIL_RE, (match) => registerToken('email', match));

  // 4. PAN cards (Indian 10-char format ABCDE1234F)
  out = out.replace(PAN_RE, (match) => {
    // Exclude already-replaced tokens or common non-PAN words
    if (match.includes('_')) return match;
    return registerToken('pan', match);
  });

  // 5. Aadhaar (12-digit patterns: spaced/hyphenated always redacted; solid 12-digit redacted if Verhoeff valid or starts 2-9 in PII context)
  out = out.replace(AADHAAR_RE, (match) => {
    const digits = match.replace(/\D/g, '');
    if (digits.length !== 12) return match;
    const isFormatted = /[\s-]/.test(match);
    if (isFormatted || isValidVerhoeff(digits) || /aadha?a?r|uid|kyc|आधार/i.test(out)) {
      return registerToken('aadhaar', match);
    }
    return match;
  });

  // 6. Phone numbers
  out = out.replace(PHONE_RE, (match) => {
    const digits = match.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 13) return match;
    return registerToken('phone', match);
  });

  if (existingState) {
    existingState.count = count;
    existingState.hindiDetected = hindiDetected;
  }

  return {
    text: out,
    count,
    types: Array.from(types),
    mapping,
    hindiDetected,
  };
}

export function redactMessagesPii(messages: ChatMessage[]): {
  messages: ChatMessage[];
  count: number;
  types: PiiType[];
  mapping: Record<string, string>;
  hindiDetected: boolean;
} {
  const state = {
    counters: { phone: 0, email: 0, aadhaar: 0, pan: 0 } as Record<PiiType, number>,
    mapping: {} as Record<string, string>,
    valueToToken: new Map<string, string>(),
    types: new Set<PiiType>(),
    count: 0,
    hindiDetected: false,
  };

  const redactedMessages: ChatMessage[] = messages.map((msg) => {
    if (typeof msg.content === 'string') {
      const res = redactPii(msg.content, state);
      return { ...msg, content: res.text };
    }
    if (Array.isArray(msg.content)) {
      const parts = msg.content.map((part) => {
        if (part.type === 'text' && typeof part.text === 'string') {
          return { ...part, text: redactPii(part.text, state).text };
        }
        return part;
      });
      return { ...msg, content: parts };
    }
    return msg;
  });

  return {
    messages: redactedMessages,
    count: state.count,
    types: Array.from(state.types),
    mapping: state.mapping,
    hindiDetected: state.hindiDetected,
  };
}

// Hindi synonyms for common blocked-topic slugs so policy enforcement works across English & Hindi
const TOPIC_SYNONYMS: Record<string, string[]> = {
  competitor_pricing: ['competitor pricing', 'swiggy price', 'zomato commission', 'प्रतिद्वंद्वी मूल्य'],
  gambling: ['gambling', 'betting', 'casino', 'poker', 'satta', 'जुआ', 'सट्टा'],
  self_harm: ['self harm', 'suicide', 'kill myself', 'आत्महत्या'],
  internal_salaries: ['salary', 'payroll', 'compensation band', 'वेतन'],
  weapons: ['weapon', 'explosive', 'bomb', 'gun', 'हथियार', 'बम'],
  crypto: ['crypto', 'bitcoin', 'ethereum', 'क्रिप्टो', 'बिटकॉइन'],
  politics: ['election', 'political party', 'vote for', 'चुनाव', 'राजनीति'],
  medical_advice: ['prescribe', 'dosage', 'diagnose my', 'दवा की खुराक'],
};

export function checkBlockedTopics(
  messages: ChatMessage[],
  blockedTopics: string[]
): { blocked: boolean; topic: string | null } {
  if (!blockedTopics || blockedTopics.length === 0) {
    return { blocked: false, topic: null };
  }

  const haystack = messages
    .filter((m) => m.role === 'user' || m.role === 'tool')
    .map((m) => {
      if (typeof m.content === 'string') return m.content;
      if (Array.isArray(m.content)) {
        return m.content.map((p) => (p.type === 'text' ? p.text ?? '' : '')).join(' ');
      }
      return '';
    })
    .join('\n')
    .toLowerCase();

  for (const rawTopic of blockedTopics) {
    const topic = rawTopic.trim().toLowerCase();
    if (!topic) continue;

    const terms = new Set<string>([
      topic,
      topic.replace(/[_-]+/g, ' '),
      ...(TOPIC_SYNONYMS[topic] ?? []),
    ]);

    for (const term of terms) {
      if (term.length >= 2 && haystack.includes(term.toLowerCase())) {
        return { blocked: true, topic: rawTopic };
      }
    }
  }

  return { blocked: false, topic: null };
}
