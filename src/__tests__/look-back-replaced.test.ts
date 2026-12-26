/** A change that says it replaces a decision is not a finding against it. */
import { describe, expect, it } from 'vitest';
import { saysItReplaces } from '../lib/look-back/replaced.js';

const PRICE = { title: 'Decided: the Pro plan costs $9 per seat per month', sourceUrl: 'https://linear.app/a/issue/SHOP-15/x' };

describe('a change that replaces the decision', () => {
  it('says so in its title', () => {
    expect(saysItReplaces({ title: 'feat(pricing): replace the per-seat Pro price with the decided team bands', body: '' }, PRICE)).toBe(true);
  });

  it('names the ticket it replaces', () => {
    expect(saysItReplaces({ title: 'new bands', body: 'This supersedes SHOP-15.' }, PRICE)).toBe(true);
  });

  it('is not one for replacing something else', () => {
    expect(saysItReplaces({ title: 'fix(ui): replace the spinner on the plan page', body: '' }, PRICE)).toBe(false);
    expect(saysItReplaces({ title: 'feat: bill per seat', body: 'Replaces the old cron job.' }, PRICE)).toBe(false);
  });

  it('is not one for using the same words without saying it replaces', () => {
    expect(saysItReplaces({ title: 'feat: show the per seat Pro price per month', body: '' }, PRICE)).toBe(false);
  });

  it('is not one for only removing what was decided', () => {
    const limit = { title: 'Rate limit the public API', sourceUrl: null };
    expect(saysItReplaces({ title: 'Remove the rate limit from the public API', body: '' }, limit)).toBe(false);
    expect(saysItReplaces({ title: 'Drop the public API rate limit', body: 'No longer rate limit the public API.' }, limit)).toBe(false);
  });

  it('is not one for replacing something without saying the new choice was decided', () => {
    expect(saysItReplaces({ title: 'replace the public API rate limit with nothing', body: '' }, { title: 'Rate limit the public API', sourceUrl: null })).toBe(false);
  });

  it('is not one when it says it does not replace it', () => {
    expect(saysItReplaces({ title: 'pricing', body: 'This does not replace SHOP-15.' }, PRICE)).toBe(false);
  });

  it.each([
    "This doesn't replace SHOP-15.", 'This doesn\u2019t replace SHOP-15.', "The new bands won't supersede SHOP-15.", "This isn't meant to replace SHOP-15.",
    'We add bands rather than replacing SHOP-15.', 'There are no plans to replace SHOP-15.', 'SHOP-15 is never actually superseded.',
  ])('is not one when it says so another way: %s', (body) => expect(saysItReplaces({ title: 'pricing', body }, PRICE)).toBe(false));

  it.each(['This replaces SHOP-15.', "It wasn't clear before, so this replaces SHOP-15.", 'SHOP-15 is superseded by this.'])(
    'is still one for: %s', (body) => expect(saysItReplaces({ title: 'pricing', body }, PRICE)).toBe(true));
});
