/**
 * Pure rules of tournament withdrawals: who can withdraw and who may take the
 * place of a withdrawn qualifier. Kept free of database access for unit tests.
 */

/** Latest competition position of an entry, as needed to decide a withdrawal. */
export interface EntryPosition {
  entryStatus: string;
  /** Latest compiled phase the entry takes part in; null before a later-phase direct pass. */
  latest: {
    phaseStatus: string;
    groupStatus: string;
    format: string;
    /** Lost a main bracket series (a third-place loss follows such a loss). */
    lostBracketSeries: boolean;
    /** Holds a slot of a series that is not resolved yet. */
    hasOpenSeries: boolean;
    /** Its group rank maps to a phase that has not been compiled yet. */
    holdsPendingQualification: boolean;
  } | null;
  /** Placed by a direct pass into a phase that has not been compiled yet. */
  hasPendingDirectPass: boolean;
}

/**
 * Whether the entry can still influence the competition. An eliminated entry
 * cannot withdraw, because the withdrawal would change nothing; the exception
 * is a semifinal loser that still has the third-place series ahead.
 */
export function isEntryInPlay(position: EntryPosition): boolean {
  if (position.entryStatus !== 'active') return false;
  if (position.hasPendingDirectPass) return true;
  const latest = position.latest;
  if (!latest) return false;
  if (latest.hasOpenSeries) return true;
  if (['completed', 'cancelled'].includes(latest.groupStatus) || latest.phaseStatus === 'completed') {
    return latest.holdsPendingQualification;
  }
  return latest.format !== 'single_elimination' || !latest.lostBracketSeries;
}

/** Entry of the source group considered as a substitute. */
export interface SubstituteCandidateRow {
  entry_id: string;
  entry_status: string;
  rank_position: number | null;
  in_later_phase: boolean;
}

/**
 * Substitutes for a withdrawn qualifier, best first; the first one is the
 * default. Only the qualifier's own source group is eligible: an entry from
 * another group did not compete for that place. Entries that withdrew or
 * already take part in a later phase are left out.
 */
export function selectSubstituteCandidates<T extends SubstituteCandidateRow>(rows: T[]): T[] {
  return rows
    .filter(row => row.entry_status === 'active' && !row.in_later_phase)
    .sort((left, right) => Number(left.rank_position ?? Infinity) - Number(right.rank_position ?? Infinity));
}
