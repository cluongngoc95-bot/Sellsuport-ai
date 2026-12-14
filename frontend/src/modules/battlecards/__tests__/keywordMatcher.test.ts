import { describe, expect, it } from 'vitest';
import type { Battlecard } from '../../../types/contract';
import {
  BattlecardTrigger,
  CARD_COOLDOWN_MS,
  compileMatcher,
  matchKeywords,
  normalizeVi,
} from '../keywordMatcher';

const cards: Battlecard[] = [
  { id: 'need', title: 'Không nhu cầu', color: 'blue', keywords: ['không có nhu cầu'], bullet_points: [], next_question: '' },
  { id: 'busy', title: 'Đang bận', color: 'amber', keywords: ['đang bận'], bullet_points: [], next_question: '' },
];

describe('keywordMatcher', () => {
  it('normalizes Vietnamese accents and đ', () => {
    expect(normalizeVi('ĐẮT quá!')).toBe('đắt quá');
    expect(matchKeywords('khong co nhu cau', compileMatcher(cards))?.card.id).toBe('need');
  });

  it('does not match a different accented word after accent removal', () => {
    expect(matchKeywords('đang bàn', compileMatcher(cards))).toBeNull();
  });

  it('applies a 20 second cooldown to the same card and permits manual activation', () => {
    expect(CARD_COOLDOWN_MS).toBe(20_000);
    const trigger = new BattlecardTrigger();
    expect(trigger.evaluate('need', 100).fired).toBe(true);
    expect(trigger.evaluate('need', 19_999).reason).toBe('cooldown');
    expect(trigger.evaluate('need', 20_100).fired).toBe(true);
    expect(trigger.manual('need', 20_101).reason).toBe('manual');
  });
});
