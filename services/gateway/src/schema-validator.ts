import Ajv from 'ajv';
import type { ChatMessage, ResponseFormat } from '@tomato/shared';

// Handle ESM/CJS interop safely for ajv under NodeNext
const AjvCtor = (Ajv as unknown as { default?: typeof Ajv }).default ?? Ajv;
const ajv = new (AjvCtor as unknown as new (opts: Record<string, unknown>) => {
  compile: (schema: Record<string, unknown>) => ((data: unknown) => boolean) & {
    errors?: Array<{ instancePath?: string; message?: string }> | null;
  };
})({ allErrors: true, strict: false });

export interface SchemaValidationResult {
  valid: boolean;
  parsed?: unknown;
  errors: string[];
  cleanedText: string;
}

export function extractJsonString(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) return fenced[1].trim();
  return trimmed;
}

export function validateResponseFormat(
  rawText: string,
  responseFormat?: ResponseFormat
): SchemaValidationResult {
  if (!responseFormat || responseFormat.type === 'text') {
    return { valid: true, errors: [], cleanedText: rawText };
  }

  const cleanedText = extractJsonString(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleanedText);
  } catch (err) {
    return {
      valid: false,
      errors: [`Invalid JSON syntax: ${(err as Error).message}`],
      cleanedText,
    };
  }

  if (responseFormat.type === 'json_object') {
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        valid: false,
        parsed,
        errors: ['Expected a top-level JSON object'],
        cleanedText,
      };
    }
    return { valid: true, parsed, errors: [], cleanedText };
  }

  if (responseFormat.type === 'json_schema' && responseFormat.json_schema?.schema) {
    try {
      const validate = ajv.compile(responseFormat.json_schema.schema);
      const ok = validate(parsed);
      if (!ok) {
        const errs = (validate.errors ?? []).map(
          (e) => `${e.instancePath || '/'} ${e.message ?? 'invalid'}`
        );
        return { valid: false, parsed, errors: errs, cleanedText };
      }
      return { valid: true, parsed, errors: [], cleanedText };
    } catch (err) {
      return {
        valid: false,
        parsed,
        errors: [`Schema compilation error: ${(err as Error).message}`],
        cleanedText,
      };
    }
  }

  return { valid: true, parsed, errors: [], cleanedText };
}

export function buildSchemaRepairMessages(
  originalMessages: ChatMessage[],
  invalidOutput: string,
  errors: string[],
  responseFormat: ResponseFormat
): ChatMessage[] {
  const schemaText =
    responseFormat.type === 'json_schema' && responseFormat.json_schema?.schema
      ? JSON.stringify(responseFormat.json_schema.schema)
      : '{"type": "object"}';

  return [
    ...originalMessages,
    { role: 'assistant', content: invalidOutput },
    {
      role: 'user',
      content: `SCHEMA_VALIDATION_ERROR: Your previous output failed JSON schema validation.\nErrors: ${errors.join('; ')}\nRequired schema: ${schemaText}\nReturn ONLY valid JSON matching the schema with no markdown fences or commentary.`,
    },
  ];
}
