/** Every stored tournament type, in the order the interface lists them. */
export const TOURNAMENT_TYPES = ['elimination', 'league', 'swiss', 'swiss_elimination'] as const;
export type TournamentType = typeof TOURNAMENT_TYPES[number];
export type TournamentMode = 'ranked' | 'unranked' | 'team';
export type MatchFormat = 'bo1' | 'bo3' | 'bo5';
export type PhaseFormat = 'swiss' | 'round_robin' | 'single_elimination';
export type BestOf = 1 | 3 | 5;

export interface TournamentPhaseGroupDefinition {
  id: string;
  name: string;
  order: number;
  advance_count?: number | null;
  direct_advancement_slots?: number;
  direct_assigned_count?: number;
  entry_ids?: string[];
}

export interface TournamentPhaseDefinition {
  id: string;
  name: string;
  description?: string | null;
  order: number;
  format: PhaseFormat;
  assignment_method: 'manual' | 'random' | 'seeded_snake';
  default_best_of: BestOf;
  auto_start?: boolean;
  groups: TournamentPhaseGroupDefinition[];
  swiss?: { round_count: number; avoid_rematches?: boolean };
  round_robin?: { cycle_count: 1 | 2; open_rounds_together?: boolean };
  elimination?: { bracket_size?: number | null; seeding_policy?: 'seeded' | 'random' | 'manual'; reseed_each_round?: boolean };
  round_overrides?: Array<{ id: string; round_from_start?: number | null; round_from_end?: number | null; best_of: BestOf }>;
}

export interface TournamentFormatDefinition {
  phases: TournamentPhaseDefinition[];
  advancement_rules: Array<{
    id: string;
    source_group_id: string;
    source_rank: number;
    target_group_id: string;
    target_seed: number;
  }>;
}

export interface TournamentFormData {
  name: string;
  description: string;
  tournament_type: TournamentType;
  tournament_mode: TournamentMode;
  max_participants: number | null;
  round_duration_days: number;
  auto_advance_round: boolean;
  scheduled_start_at?: string | null;
  general_rounds: number;
  final_rounds: number;
  general_rounds_format: MatchFormat;
  final_rounds_format: MatchFormat;
  rules_template_id?: string | null;
  rules_content?: string;
  organizer_ids?: string[];
  forum_topic_url?: string | null;
  format_definition?: TournamentFormatDefinition;
  /**
   * Set once the organizer confirmed in the phase editor that removing a
   * phase or group releases the direct passes assigned to it. Without it the
   * backend refuses such an edit with 409 instead of clearing the passes.
   */
  release_removed_direct_passes?: boolean;
}

export interface TournamentRuleVersion {
  version_number: number;
  rules_content: string | null;
  changed_at: string;
  changed_by_id: string | null;
  changed_by_nickname: string | null;
}

export interface TournamentCreatePayload extends TournamentFormData {
  unranked_factions?: string[];
  unranked_maps?: string[];
}

export type TournamentUpdatePayload = Partial<Omit<TournamentFormData, 'organizer_ids'>>;

/** Tournament row returned by `GET /public/tournaments/:id`, as the detail page reads it. */
export interface TournamentDetails {
  id: string;
  name: string;
  description: string;
  rules_template_id?: string | null;
  rules_content?: string;
  creator_id: string;
  creator_nickname: string;
  status: string;
  tournament_type: string;
  tournament_mode?: TournamentMode;
  general_rounds: number;
  final_rounds: number;
  general_rounds_format: MatchFormat;
  final_rounds_format: MatchFormat;
  round_duration_days: number;
  auto_advance_round: boolean;
  max_participants: number | null;
  created_at: string;
  scheduled_start_at?: string | null;
  started_at: string;
  finished_at: string;
  forum_topic_id?: number | null;
}

export interface TournamentOrganizer {
  user_id: string;
  nickname: string;
}

/**
 * Direct-pass placement of an entry (player or team) into a later phase.
 * The round, series, and slot are set only for single-elimination targets.
 */
export interface DirectPassPlacement {
  direct_group_id?: string | null;
  direct_round_number?: number | null;
  direct_series_position?: number | null;
  direct_slot_number?: number | null;
  direct_pass_note?: string | null;
}

/**
 * Participant row returned by `GET /public/tournaments/:id/participants`.
 * In team tournaments every member has its own row with `team_id` set.
 */
export interface TournamentParticipant extends DirectPassPlacement {
  id: string;
  user_id: string;
  nickname: string;
  participation_status: string;
  elo_rating: number;
  team_id?: string | null;
  team_position?: number | null;
}

export interface TournamentTeamMember {
  participant_id: string;
  user_id: string;
  nickname: string;
  elo_rating: number;
  team_position: number;
  participation_status: string;
}

/** Team aggregate returned by `GET /public/tournaments/:id/teams`. */
export interface TournamentTeam extends DirectPassPlacement {
  id: string;
  nickname: string;
  status: string;
  team_size?: number;
  team_total_elo?: number | null;
  members_with_elo?: TournamentTeamMember[] | null;
}
