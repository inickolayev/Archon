import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { DeliveryLabel, TurnModelCaption, TurnModelPicker } from './ChatTurnBits';

const noop = (): void => undefined;

/** chesswin-factory#46: the bits of the chat that show the queue and the model. */
describe('chat turn bits', () => {
  test('a queued message says so and can be taken back', () => {
    const html = renderToStaticMarkup(
      <DeliveryLabel delivery={{ state: 'queued' }} onUnqueue={noop} />
    );
    expect(html).toContain('в очереди');
    expect(html).toContain('Убрать');
  });

  test('a delivered message cannot be taken back', () => {
    const html = renderToStaticMarkup(
      <DeliveryLabel delivery={{ state: 'delivered', turnId: 't' }} onUnqueue={noop} />
    );
    expect(html).toContain('доставлено в ход');
    expect(html).not.toContain('Убрать');
  });

  test('an answer shows what it was obtained with', () => {
    const html = renderToStaticMarkup(
      <TurnModelCaption
        turnModel={{
          provider: 'claude',
          model: 'opus',
          tier: 'large',
          effort: 'high',
        }}
      />
    );
    expect(html).toContain('opus · large · high');
  });

  test('the pickers show the chat choice', () => {
    const html = renderToStaticMarkup(
      <TurnModelPicker value={{ tier: 'medium', effort: 'high' }} onChange={noop} />
    );
    expect(html).toContain('aria-label="Model tier"');
    expect(html).toContain('aria-label="Effort"');
    expect(html).toMatch(/<option value="medium" selected="">/);
    expect(html).toMatch(/<option value="high" selected="">/);
  });

  test('nothing chosen: the pickers say default', () => {
    const html = renderToStaticMarkup(<TurnModelPicker value={{}} onChange={noop} />);
    expect(html).toMatch(/<option value="" selected="">/);
  });
});
