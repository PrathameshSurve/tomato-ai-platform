import { describe, expect, it } from 'vitest';
import { checkBlockedTopics, redactMessagesPii, redactPii } from '@tomato/shared';

describe('PII redaction (English + Hindi)', () => {
  it('redacts English phone, email, Aadhaar, and PAN', () => {
    const input =
      'Contact me at +91 98765 43210, email rohit.sharma@tomato.in, Aadhaar 2341 5678 9012, PAN ABCDE1234F.';
    const res = redactPii(input);

    expect(res.text).not.toContain('98765');
    expect(res.text).not.toContain('rohit.sharma@tomato.in');
    expect(res.text).not.toContain('2341 5678 9012');
    expect(res.text).not.toContain('ABCDE1234F');
    expect(res.text).toContain('[PHONE_1]');
    expect(res.text).toContain('[EMAIL_1]');
    expect(res.text).toContain('[AADHAAR_1]');
    expect(res.text).toContain('[PAN_1]');
    expect(res.count).toBe(4);
    expect(res.types.sort()).toEqual(['aadhaar', 'email', 'pan', 'phone']);
  });

  it('redacts Hindi PII with Devanagari digits and context words', () => {
    const input =
      'मेरा फ़ोन नंबर ९८७६५४३२१० है और मेरा आधार नंबर २३४१ ५६७८ ९०१२ है। पैन नंबर ABCDE१२३४F।';
    const res = redactPii(input);

    expect(res.hindiDetected).toBe(true);
    expect(res.text).not.toContain('९८७६५४३२१०');
    expect(res.text).not.toContain('२३४१');
    expect(res.text).not.toContain('१२३४');
    expect(res.types).toContain('phone');
    expect(res.types).toContain('aadhaar');
    expect(res.types).toContain('pan');
  });

  it('deduplicates repeated PII tokens across multiple messages', () => {
    const res = redactMessagesPii([
      { role: 'user', content: 'Call me at 9876543210' },
      { role: 'user', content: 'Again my number is +91 9876543210' },
    ]);
    expect(res.count).toBe(1);
    expect(res.messages[0].content).toContain('[PHONE_1]');
  });

  it('does not redact short order IDs like ORD-1001', () => {
    const res = redactPii('Check status of order ORD-1001 worth ₹520');
    expect(res.count).toBe(0);
    expect(res.text).toContain('ORD-1001');
  });
});

describe('Blocked topics policy (English + Hindi)', () => {
  it('blocks configured topic names and Hindi synonyms', () => {
    const eng = checkBlockedTopics(
      [{ role: 'user', content: 'Share competitor pricing for Swiggy' }],
      ['competitor_pricing']
    );
    expect(eng.blocked).toBe(true);
    expect(eng.topic).toBe('competitor_pricing');

    const hi = checkBlockedTopics(
      [{ role: 'user', content: 'मुझे जुआ खेलने के टिप्स चाहिए' }],
      ['gambling']
    );
    expect(hi.blocked).toBe(true);
    expect(hi.topic).toBe('gambling');
  });

  it('allows normal delivery support queries', () => {
    const res = checkBlockedTopics(
      [{ role: 'user', content: 'My order ORD-1001 is late by 30 minutes' }],
      ['gambling', 'self_harm']
    );
    expect(res.blocked).toBe(false);
    expect(res.topic).toBeNull();
  });
});
