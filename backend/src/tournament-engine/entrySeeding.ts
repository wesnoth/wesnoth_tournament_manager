/** One eligible player or team, with the strength that decides its initial seed. */
export interface SeedCandidate {
  source_id: string;
  /** Player ELO, or the combined ELO of a team's counted members. */
  elo: number | string | null;
  created_at: Date | string;
}

/**
 * Order entries from the strongest (initial seed 1) to the weakest.
 *
 * Teams use the sum of their members' ELO; every eligible team has exactly two
 * counted members, so sum and average give the same order. Equal strength goes
 * to the earlier registration. Creation dates have one-second precision, so the
 * id settles the remaining ties: without it, the order of tied entries would
 * depend on how the database happens to return the rows.
 */
export function orderBySeed<T extends SeedCandidate>(candidates: T[]): T[] {
  // MariaDB returns SUM() as a decimal string, so the value is converted first.
  const elo = (candidate: SeedCandidate) => Number(candidate.elo ?? 0);
  return [...candidates].sort((left, right) =>
    elo(right) - elo(left)
    || new Date(left.created_at).getTime() - new Date(right.created_at).getTime()
    || (left.source_id < right.source_id ? -1 : left.source_id > right.source_id ? 1 : 0));
}
