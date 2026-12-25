/** The bracket endpoint fields needed to explain an unresolved slot. */
interface BracketSlot {
  slot_number: number;
  resolved_entry_id?: string | null;
  resolved_entry_name?: string | null;
  /** Set for a single player; a team has no user of its own. */
  resolved_entry_user_id?: string | null;
  source_group_seed?: number | null;
  source_series_id?: string | null;
  source_outcome?: 'winner' | 'loser' | null;
}

interface BracketSeries {
  series_id: string;
  status: string;
  winner_entry_id?: string | null;
  slots: BracketSlot[];
}

export type BracketSlotContent =
  | { kind: 'entry'; name: string }
  | { kind: 'winner_of'; entry1: string; entry2: string }
  | { kind: 'semifinal_loser' }
  | { kind: 'seed'; seed: number }
  | { kind: 'tbd' }
  | { kind: 'no_opponent' }
  | { kind: 'vacant' };

/** Drop the trailing "(member, member)" that the backend appends to a team name. */
export function stripTeamMembers(name: string): string {
  return name.replace(/\s\([^()]*(?:\([^()]*\)[^()]*)*\)$/, '');
}

/** Short feeder name. Player names are kept whole: their parentheses are not a member list. */
function shortEntryName(slot: BracketSlot): string | null {
  if (!slot.resolved_entry_name) return null;
  return slot.resolved_entry_user_id ? slot.resolved_entry_name : stripTeamMembers(slot.resolved_entry_name);
}

const isClosed = (status: string | undefined): boolean => status === 'completed' || status === 'cancelled';

/**
 * Explain what a bracket slot holds, or why it holds nothing.
 *
 * An empty slot is permanent once its own series or its feeder is closed: the
 * backend fills the next slot in the same transaction that closes a feeder, so
 * a closed feeder with an empty target (a bye has no loser, a cancelled series
 * has no winner) will never fill it. Any other empty slot is still waiting.
 */
export function describeBracketSlot(
  slot: BracketSlot, series: BracketSeries, allSeries: BracketSeries[],
): BracketSlotContent {
  // The planned preview supplies names without entry ids, so test the name.
  if (slot.resolved_entry_name) return { kind: 'entry', name: slot.resolved_entry_name };
  if (series.status === 'cancelled') return { kind: 'vacant' };

  const feeder = slot.source_series_id
    ? allSeries.find(candidate => candidate.series_id === slot.source_series_id)
    : undefined;
  if (series.status === 'completed' || isClosed(feeder?.status)) return { kind: 'no_opponent' };
  if (slot.source_outcome === 'loser') return { kind: 'semifinal_loser' };
  if (feeder) {
    const [entry1, entry2] = [...feeder.slots]
      .sort((a, b) => a.slot_number - b.slot_number)
      .map(shortEntryName);
    // Do not nest unknown feeders ("Winner of winner of ..."): it is unreadable.
    return entry1 && entry2 ? { kind: 'winner_of', entry1, entry2 } : { kind: 'tbd' };
  }
  return slot.source_group_seed ? { kind: 'seed', seed: slot.source_group_seed } : { kind: 'tbd' };
}

/** An undecided series and an empty slot are both null, which must not match as a winner. */
export function isBracketSlotWinner(slot: BracketSlot, series: BracketSeries): boolean {
  return Boolean(slot.resolved_entry_id && slot.resolved_entry_id === series.winner_entry_id);
}

interface BracketRow {
  series_id: string;
  group_id: string;
  round_number: number;
  status: string;
  source_series_id?: string | null;
}

/**
 * Remove the cancelled series that a direct pass made unreachable, given one
 * row per slot. The pass takes the slot they would have fed, so nothing in the
 * bracket refers to them and showing them would suggest matches that never
 * existed. A series cancelled for lack of entries is still referenced by the
 * next round (or belongs to the last one) and is kept: it explains the bye.
 */
export function withoutBypassedSeries<T extends BracketRow>(rows: T[]): T[] {
  const lastRound = new Map<string, number>();
  for (const row of rows) {
    lastRound.set(row.group_id, Math.max(lastRound.get(row.group_id) ?? 0, Number(row.round_number)));
  }
  // Walk back from the last round, so a feeder of a bypassed series is itself
  // found to be bypassed.
  const reachable = new Set<string>();
  for (const row of [...rows].sort((a, b) => Number(b.round_number) - Number(a.round_number))) {
    if (Number(row.round_number) === lastRound.get(row.group_id)) reachable.add(row.series_id);
    if (reachable.has(row.series_id) && row.source_series_id) reachable.add(row.source_series_id);
  }
  return rows.filter(row => row.status !== 'cancelled' || reachable.has(row.series_id));
}
