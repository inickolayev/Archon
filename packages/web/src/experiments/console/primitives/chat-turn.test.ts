import { describe, expect, test } from 'bun:test';
import { captionOf, deliveryLabel, readDelivery, readTurnModel, turnToStop } from './chat-turn';

/** chesswin-factory#46: what a message says about its delivery and its answer's model. */
describe('chat turn metadata', () => {
  test('a user message delivery is read from its metadata', () => {
    expect(readDelivery({ delivery: { state: 'queued' } })).toEqual({
      state: 'queued',
    });
    expect(readDelivery({ delivery: { state: 'merged', turnId: 't' } })).toEqual({
      state: 'merged',
      turnId: 't',
    });
    expect(readDelivery({ delivery: { state: 'lost' } })).toBeNull();
    expect(readDelivery({})).toBeNull();
  });

  test('each delivery state has its label', () => {
    expect(deliveryLabel('queued')).toBe('в очереди');
    expect(deliveryLabel('delivered')).toBe('доставлено в ход');
    expect(deliveryLabel('merged')).toBe('склеено');
    expect(deliveryLabel('unqueued')).toBe('снято');
  });

  test('Подпись ответа: model, tier and effort', () => {
    const used = readTurnModel({
      turnModel: {
        provider: 'claude',
        model: 'opus',
        tier: 'large',
        effort: 'high',
      },
    });
    expect(used).toEqual({
      provider: 'claude',
      model: 'opus',
      tier: 'large',
      effort: 'high',
    });
    expect(captionOf(used!)).toBe('opus · large · high');
    expect(captionOf({ provider: 'claude' })).toBe('claude');
    expect(readTurnModel({ turnModel: 'opus' })).toBeNull();
  });
});

describe('turnToStop', () => {
  test('a send while a turn runs joins the queue: Stop still names the running turn', () => {
    expect(turnToStop('turn-a', 'turn-b', true)).toBe('turn-a');
  });

  test('a send that starts a turn names it', () => {
    expect(turnToStop(undefined, 'turn-b', false)).toBe('turn-b');
    expect(turnToStop('turn-a', 'turn-b', false)).toBe('turn-b');
  });

  test('busy, but the running turn is not known yet: the send is the best name there is', () => {
    expect(turnToStop(undefined, 'turn-b', true)).toBe('turn-b');
  });
});
