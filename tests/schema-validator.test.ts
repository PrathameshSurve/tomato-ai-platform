import { describe, expect, it } from 'vitest';
import {
  buildSchemaRepairMessages,
  extractJsonString,
  validateResponseFormat,
} from '../services/gateway/src/schema-validator.js';

describe('JSON schema validator & repair', () => {
  const format = {
    type: 'json_schema' as const,
    json_schema: {
      name: 'refund_decision',
      strict: true,
      schema: {
        type: 'object',
        properties: {
          decision: { type: 'string', enum: ['approve', 'escalate'] },
          amount_inr: { type: 'number' },
        },
        required: ['decision', 'amount_inr'],
      },
    },
  };

  it('extracts fenced JSON blocks cleanly', () => {
    expect(extractJsonString('```json\n{"a":1}\n```')).toBe('{"a":1}');
  });

  it('validates conforming JSON output', () => {
    const res = validateResponseFormat('{"decision":"approve","amount_inr":180}', format);
    expect(res.valid).toBe(true);
    expect(res.errors).toHaveLength(0);
  });

  it('catches invalid JSON and missing required fields', () => {
    const badSyntax = validateResponseFormat('{broken json}', format);
    expect(badSyntax.valid).toBe(false);

    const missingField = validateResponseFormat('{"decision":"approve"}', format);
    expect(missingField.valid).toBe(false);
    expect(missingField.errors.join(' ')).toContain('amount_inr');
  });

  it('builds a repair retry prompt containing the validation error', () => {
    const repairedMsgs = buildSchemaRepairMessages(
      [{ role: 'user', content: 'Return JSON' }],
      '{bad}',
      ['Invalid JSON syntax'],
      format
    );
    expect(repairedMsgs).toHaveLength(3);
    expect(String(repairedMsgs[2].content)).toContain('SCHEMA_VALIDATION_ERROR');
  });
});
