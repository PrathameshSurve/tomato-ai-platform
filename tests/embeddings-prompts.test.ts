import { describe, expect, it } from 'vitest';
import {
  cosineSimilarity,
  extractTemplateVariables,
  localDeterministicEmbed,
  renderPromptTemplate,
} from '@tomato/shared';

describe('Embeddings & prompt templates', () => {
  it('scores semantically similar queries much higher than unrelated ones', () => {
    const q1 = localDeterministicEmbed('What is the refund policy for late delivery on Tomato?');
    const q2 = localDeterministicEmbed('Refund policy for a late food delivery order on Tomato?');
    const q3 = localDeterministicEmbed('How do I configure Kubernetes horizontal pod autoscaling?');

    const simClose = cosineSimilarity(q1, q2);
    const simFar = cosineSimilarity(q1, q3);

    expect(simClose).toBeGreaterThan(0.65);
    expect(simFar).toBeLessThan(0.25);
    expect(simClose).toBeGreaterThan(simFar + 0.4);
  });

  it('extracts and interpolates prompt variables', () => {
    const tpl = 'Order {{order_id}} complaint: {{complaint}}';
    expect(extractTemplateVariables(tpl)).toEqual(['order_id', 'complaint']);
    expect(renderPromptTemplate(tpl, { order_id: 'ORD-1001', complaint: 'Late food' })).toBe(
      'Order ORD-1001 complaint: Late food'
    );
  });
});
