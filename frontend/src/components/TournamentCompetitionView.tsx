import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { api } from '../services/api';
import { useAuthStore } from '../store/authStore';
import ReplayConfirmationModal from './ReplayConfirmationModal';
import PhaseGameConfirmationModal from './PhaseGameConfirmationModal';
import TournamentEntryName from './TournamentEntryName';
import StarDisplay from './StarDisplay';
import { tournamentSchedulingService } from '../services/tournamentSchedulingService';
import { groupSlotsIntoRanges } from '../utils/slotGrouping';
import {
  compareCompetitionGames, DEFAULT_COMPETITION_GAME_SORT, initialSortDirection,
  type CompetitionGameSort, type CompetitionGameSortColumn,
} from '../utils/competitionGameSort';
import { eliminationRoundsToPlay, roundBestOf } from '../utils/eliminationRounds';
import { describeBracketSlot, isBracketSlotWinner, withoutBypassedSeries, type BracketSlotContent } from '../utils/bracketSlots';

interface Props {
  tournamentId: string;
  canManage?: boolean;
  currentUserId?: string | null;
  participantTeamIds?: string[];
  onScheduleGame?: (game: any) => void;
  highlightedSeriesId?: string | null;
  highlightedGameId?: string | null;
  matchFilter?: 'all' | 'pending' | 'completed';
  showOnlyMine?: boolean;
  showPhasesGroups?: boolean;
  refreshKey?: number;
  /** Tournament status; decides whether a completed last phase still needs finishing. */
  tournamentStatus?: string;
  /**
   * Tournament mode (`ranked`, `unranked`, `team`). Organizers may resolve a
   * confidence-one replay only in unranked modes: a ranked result changes
   * ELO and stays with the players or an administrator.
   */
  tournamentMode?: string;
}

// Bracket spacing assumes equal-height match cards. Each later round doubles
// the vertical interval between card centers, so a match remains centered
// between the two matches that feed it.
const BRACKET_CARD_HEIGHT = 112;
const BRACKET_CARD_GAP = 16;

function getBracketRoundSpacing(roundIndex: number): React.CSSProperties {
  if (roundIndex === 0) return { gap: `${BRACKET_CARD_GAP}px` };
  const centerInterval = (BRACKET_CARD_HEIGHT + BRACKET_CARD_GAP) * (2 ** roundIndex);
  const cardGap = centerInterval - BRACKET_CARD_HEIGHT;
  const verticalInset = ((2 ** roundIndex) - 1) * (BRACKET_CARD_HEIGHT + BRACKET_CARD_GAP) / 2;
  return {
    gap: `${cardGap}px`,
    paddingTop: `${verticalInset}px`,
    paddingBottom: `${verticalInset}px`,
  };
}

/**
 * Build a read-only bracket outline before the compiler creates real series.
 * Advancement seeds and direct-pass slots describe the future bracket even
 * before qualifying results exist. Preview only matches with a possible path.
 * Placeholder entrant names are translated here because they are rendered as
 * entry names, not as labels.
 */
function buildPlannedBracketSeries(phase: any, isFinalPhase: boolean, t: TFunction): any[] {
  const groups = Array.isArray(phase.groups) && phase.groups.length > 0
    ? phase.groups
    : [{
      id: phase.group_id,
      name: phase.group_name || phase.phase_name,
      bracket_size: phase.bracket_size,
      planned_entry_count: phase.planned_entry_count,
      qualifier_count: phase.qualifier_count,
    }];

  return groups.flatMap((group: any) => {
    const bracketSize = Number(group.bracket_size ?? phase.bracket_size ?? 0);
    if (bracketSize < 2 || (bracketSize & (bracketSize - 1)) !== 0) return [];
    // Preview exactly the rounds the compiler will create: a bracket feeding
    // a later phase stops once only its qualifiers survive.
    const roundCount = eliminationRoundsToPlay(bracketSize, isFinalPhase ? null : group.qualifier_count);
    const groupName = group.name || group.group_name || phase.phase_name;
    const groupKey = group.id || group.group_id || groupName;
    const planned: any[] = [];
    const bypassedPositions = new Map<number, Set<number>>();
    for (const pass of group.direct_passes || []) {
      const passRound = Number(pass.round_number);
      const passPosition = Number(pass.series_position);
      const passSlot = Number(pass.slot_number);
      // A later-round direct entrant makes every match in that slot's feeder
      // subtree unreachable; don't preview those phantom first-round matchups.
      for (let feederRound = 1; feederRound < passRound; feederRound += 1) {
        const first = (passPosition - 1) * (2 ** (passRound - feederRound))
          + (passSlot - 1) * (2 ** (passRound - 1 - feederRound)) + 1;
        const count = 2 ** (passRound - 1 - feederRound);
        const positions = bypassedPositions.get(feederRound) || new Set<number>();
        for (let index = first; index < first + count; index += 1) positions.add(index);
        bypassedPositions.set(feederRound, positions);
      }
    }
    for (let round = 1; round <= roundCount; round += 1) {
      const seriesCount = bracketSize / (2 ** round);
      for (let position = 1; position <= seriesCount; position += 1) {
        if (bypassedPositions.get(round)?.has(position)) continue;
        planned.push({
          series_id: `planned-${phase.phase_id}-${groupKey}-${round}-${position}`,
          group_name: groupName,
          round_number: round,
          series_position: position,
          status: 'pending',
          best_of: roundBestOf(phase.default_best_of || 1, round, roundCount, phase.round_overrides),
          entry1_wins: 0,
          entry2_wins: 0,
          winner_entry_id: null,
          slots: [1, 2].map(slotNumber => {
            const directPass = (group.direct_passes || []).find((pass: any) =>
              Number(pass.round_number) === round && Number(pass.series_position) === position
                && Number(pass.slot_number) === slotNumber);
            return {
              slot_number: slotNumber,
              resolved_entry_id: directPass?.entry_id || null,
              resolved_entry_user_id: directPass?.entry_user_id || null,
              resolved_entry_members: directPass?.entry_members || [],
              resolved_entry_name: directPass?.entry_name || (round === 1 ? t('competition.qualifier') : t('competition.tbd')),
              direct_pass: Boolean(directPass),
            };
          }),
        });
      }
    }
    // A bronze match requires two real semifinals, each with two possible
    // entrants. A pass directly into the final does not create a semifinal loser.
    let seedOrder = [1, 2];
    while (seedOrder.length < bracketSize) {
      const complement = seedOrder.length * 2 + 1;
      seedOrder = seedOrder.flatMap(seed => [seed, complement - seed]);
    }
    const mappedSeeds = new Set<number>((group.mapped_seeds || []).map(Number));
    const semifinalSlotHasEntrant = (slotIndex: number): boolean => {
      const width = bracketSize / 4;
      const start = slotIndex * width;
      if (seedOrder.slice(start, start + width).some(seed => mappedSeeds.has(seed))) return true;
      return (group.direct_passes || []).some((pass: any) => {
        const round = Number(pass.round_number);
        if (!round || round >= roundCount) return false;
        const passStart = (Number(pass.series_position) - 1) * (2 ** round)
          + (Number(pass.slot_number) - 1) * (2 ** (round - 1));
        return passStart >= start && passStart < start + width;
      });
    };
    if (isFinalPhase && groups.length === 1 && bracketSize >= 4 && [0, 1, 2, 3].every(semifinalSlotHasEntrant)) {
      planned.push({
        series_id: `planned-${phase.phase_id}-${groupKey}-third-place`,
        group_name: groupName,
        round_number: roundCount,
        series_position: 2,
        series_role: 'third_place',
        status: 'pending',
        best_of: roundBestOf(phase.default_best_of || 1, roundCount, roundCount, phase.round_overrides),
        entry1_wins: 0,
        entry2_wins: 0,
        winner_entry_id: null,
        slots: [
          { slot_number: 1, resolved_entry_name: t('competition.semifinal_loser') },
          { slot_number: 2, resolved_entry_name: t('competition.semifinal_loser') },
        ],
      });
    }
    return planned;
  });
}

/**
 * Treat a confidence-one replay as completed for display even before its game
 * row is finalized. This is the same boundary used by the status selector and
 * keeps category ordering consistent with the rendered section headings.
 */
function isCompetitionGameCompleted(game: any): boolean {
  return game.status === 'completed' || Boolean(game.pending_replay_id);
}

const TournamentCompetitionView: React.FC<Props> = ({
  tournamentId,
  canManage = false,
  currentUserId,
  participantTeamIds = [],
  onScheduleGame,
  highlightedSeriesId = null,
  highlightedGameId = null,
  matchFilter = 'all',
  showOnlyMine = false,
  showPhasesGroups = true,
  refreshKey = 0,
  tournamentStatus,
  tournamentMode,
}) => {
  const { t, i18n } = useTranslation();
  const [phases, setPhases] = useState<any[]>([]);
  const [details, setDetails] = useState<Record<string, any[]>>({});
  const [games, setGames] = useState<any[]>([]);
  const [administrativeDecisions, setAdministrativeDecisions] = useState<any[]>([]);
  const [error, setError] = useState('');
  const [groupAction, setGroupAction] = useState<string | null>(null);
  const [groupFeedback, setGroupFeedback] = useState<{ id: string; text: string; failed: boolean } | null>(null);
  const [advancingPhaseId, setAdvancingPhaseId] = useState<string | null>(null);
  const [phaseFeedback, setPhaseFeedback] = useState<{ id: string; text: string; failed: boolean } | null>(null);
  // Phases whose retry succeeded. The tournament status comes from the parent
  // page and is not reloaded with this view, so a finished tournament would
  // otherwise keep showing the retry until the page is refreshed.
  const [advancedPhaseIds, setAdvancedPhaseIds] = useState<string[]>([]);
  const [reloadKey, setReloadKey] = useState(0);
  const [selectedReplay, setSelectedReplay] = useState<any | null>(null);
  const [selectedGameConfirmation, setSelectedGameConfirmation] = useState<{ game: any; action: 'report' | 'respond' } | null>(null);
  const [replayChoice, setReplayChoice] = useState<'I won' | 'I lost' | 'cancel'>('I won');
  const [scheduleProposals, setScheduleProposals] = useState<Record<string, any>>({});
  const [streamUrls, setStreamUrls] = useState<Record<string, string>>({});
  const [savingStreamGameId, setSavingStreamGameId] = useState<string | null>(null);
  const [editingStreamId, setEditingStreamId] = useState<string | null>(null);
  const [editingStreamUrl, setEditingStreamUrl] = useState('');
  // Manual replay link (issue #5): one open form at a time, keyed by game id.
  const [linkReplayGameId, setLinkReplayGameId] = useState<string | null>(null);
  const [linkReplayUrl, setLinkReplayUrl] = useState('');
  const [linkingReplay, setLinkingReplay] = useState(false);
  const [linkReplayFeedback, setLinkReplayFeedback] = useState<{ gameId: string; text: string; failed: boolean } | null>(null);
  // Replay picker (issue #6): recent server games of the players of the open game.
  const [replayCandidates, setReplayCandidates] = useState<{ gameId: string; loading: boolean; days: number; items: any[]; error: string | null } | null>(null);
  const [showReplayUrlFallback, setShowReplayUrlFallback] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [gameSort, setGameSort] = useState<CompetitionGameSort>(DEFAULT_COMPETITION_GAME_SORT);
  const [inputFilters, setInputFilters] = useState({ player: '', map: '', faction: '' });
  const [appliedFilters, setAppliedFilters] = useState({ player: '', map: '', faction: '' });
  const { user, isAdmin, isTournamentModerator, isStreamer } = useAuthStore();

  const pageSize = 20;
  const bracketStatusLabels: Record<'completed' | 'ready' | 'in_progress' | 'waiting' | 'cancelled', string> = {
    completed: t('competition.status_completed'),
    ready: t('competition.status_open'),
    in_progress: t('competition.status_in_progress'),
    waiting: t('competition.status_waiting'),
    cancelled: t('competition.status_not_played'),
  };

  const bracketSlotLabel = (content: BracketSlotContent): string => {
    switch (content.kind) {
      case 'entry': return content.name;
      case 'winner_of': return t('competition.winner_of', { entry1: content.entry1, entry2: content.entry2 });
      case 'seed': return t('competition.seed', { seed: content.seed });
      default: return t(`competition.${content.kind}`);
    }
  };

  const streamLinksFor = (game: any): any[] => {
    if (Array.isArray(game.stream_links)) return game.stream_links;
    if (typeof game.stream_links === 'string') {
      try { return JSON.parse(game.stream_links) || []; } catch { return []; }
    }
    return [];
  };

  const addStreamLink = async (gameId: string) => {
    const streamUrl = streamUrls[gameId]?.trim();
    if (!streamUrl) return;
    try {
      setSavingStreamGameId(gameId);
      await api.post(`/tournaments/${tournamentId}/games/${gameId}/streams`, { stream_url: streamUrl });
      setStreamUrls(current => ({ ...current, [gameId]: '' }));
      setReloadKey(value => value + 1);
    } catch (streamError: any) {
      setError(streamError.response?.data?.error || t('stream.add_error'));
    } finally {
      setSavingStreamGameId(null);
    }
  };

  const updateStreamLink = async (gameId: string, streamId: string) => {
    const streamUrl = editingStreamUrl.trim();
    if (!streamUrl) return;
    try {
      setSavingStreamGameId(gameId);
      await api.put(`/tournaments/${tournamentId}/games/${gameId}/streams/${streamId}`, { stream_url: streamUrl });
      setEditingStreamId(null);
      setEditingStreamUrl('');
      setReloadKey(value => value + 1);
    } catch (streamError: any) {
      setError(streamError.response?.data?.error || t('stream.update_error'));
    } finally {
      setSavingStreamGameId(null);
    }
  };

  const deleteStreamLink = async (gameId: string, streamId: string) => {
    if (!window.confirm(t('stream.delete_confirm'))) return;
    try {
      setSavingStreamGameId(gameId);
      await api.delete(`/tournaments/${tournamentId}/games/${gameId}/streams/${streamId}`);
      setReloadKey(value => value + 1);
    } catch (streamError: any) {
      setError(streamError.response?.data?.error || t('stream.delete_error'));
    } finally {
      setSavingStreamGameId(null);
    }
  };

  // Mirrors the backend rule; an unknown mode counts as ranked.
  const canResolveReplay = tournamentMode === 'unranked' || tournamentMode === 'team';

  const decideReplay = async (game: any, action: 'resolve' | 'discard', winnerEntryId?: string) => {
    if (action === 'discard' && !window.confirm(t('competition.confirm_discard_replay'))) return;
    if (action === 'resolve' && !window.confirm(t('competition.confirm_resolve_replay'))) return;
    try {
      await api.post(`/tournaments/${tournamentId}/games/${game.game_id}/replay-decision`, {
        replay_id: game.pending_replay_id,
        action,
        ...(winnerEntryId ? { winner_entry_id: winnerEntryId } : {}),
      });
      setReloadKey(value => value + 1);
    } catch (decisionError: any) {
      setError(decisionError.response?.data?.error || t('competition.error_decide_replay'));
    }
  };

  /**
   * Submit a replays.wesnoth.org URL for a pending game. The server validates
   * everything; a queued replay appears once the parse job has processed it,
   * while an associated ranked match completes the game immediately.
   */
  const linkReplay = async (game: any, selection?: { instance_uuid: string; game_id: number; game_name: string | null }) => {
    const replayUrl = linkReplayUrl.trim();
    if (!selection && !replayUrl) return;
    setLinkingReplay(true);
    try {
      const response = await api.post(
        `/tournaments/${tournamentId}/games/${game.game_id}/link-replay`,
        selection ? { instance_uuid: selection.instance_uuid, game_id: selection.game_id } : { replay_url: replayUrl }
      );
      const associated = response.data?.status === 'associated';
      setLinkReplayFeedback({
        gameId: game.game_id,
        failed: false,
        text: associated
          ? t('competition.link_replay_associated')
          : t('competition.link_replay_queued', { game: response.data?.game_name || selection?.game_name || replayUrl }),
      });
      setLinkReplayGameId(null);
      setReplayCandidates(null);
      setLinkReplayUrl('');
      if (associated) setReloadKey(value => value + 1);
    } catch (linkError: any) {
      setLinkReplayFeedback({ gameId: game.game_id, failed: true, text: linkError.response?.data?.error || t('competition.error_link_replay') });
    } finally {
      setLinkingReplay(false);
    }
  };

  /**
   * Open the link form of a game and load its replay candidates. The URL
   * input starts folded and is the fallback for games the picker cannot find
   * (older than the picker window or played from another account).
   */
  const openLinkReplay = async (game: any) => {
    setLinkReplayGameId(game.game_id);
    setLinkReplayUrl('');
    setLinkReplayFeedback(null);
    setShowReplayUrlFallback(false);
    setReplayCandidates({ gameId: game.game_id, loading: true, days: 15, items: [], error: null });
    try {
      const response = await api.get(`/tournaments/${tournamentId}/games/${game.game_id}/replay-candidates`);
      setReplayCandidates({
        gameId: game.game_id,
        loading: false,
        days: Number(response.data?.days) || 15,
        items: Array.isArray(response.data?.candidates) ? response.data.candidates : [],
        error: null,
      });
    } catch (loadError: any) {
      setReplayCandidates({ gameId: game.game_id, loading: false, days: 15, items: [], error: loadError.response?.data?.error || t('competition.error_replay_candidates') });
      setShowReplayUrlFallback(true);
    }
  };

  useEffect(() => {
    const load = async () => {
      try {
        const competition = await api.get(`/tournaments/${tournamentId}/competition`);
        const phaseRows = competition.data.phases || [];
        const uniquePhases = Array.from(new Map(phaseRows.map((row: any) => [row.phase_id, {
          ...row,
          groups: phaseRows.filter((groupRow: any) => groupRow.phase_id === row.phase_id && groupRow.group_id).map((groupRow: any) => ({
            id: groupRow.group_id,
            name: groupRow.group_name,
            bracket_size: groupRow.bracket_size,
            planned_entry_count: groupRow.planned_entry_count,
            qualifier_count: groupRow.qualifier_count,
            direct_passes: groupRow.direct_passes || [],
            mapped_seeds: groupRow.mapped_seeds || [],
          })),
        }])).values()) as any[];
        setPhases(uniquePhases);
        const loaded = await Promise.all(uniquePhases.map(async phase => {
          const endpoint = phase.format === 'single_elimination' ? 'bracket' : 'standings';
          const response = await api.get(`/tournaments/${tournamentId}/phases/${phase.phase_id}/${endpoint}`);
          const rows = response.data.slots || response.data.standings || [];
          return [phase.phase_id, phase.format === 'single_elimination'
            ? withoutBypassedSeries(rows as any[])
            : rows] as const;
        }));
        setDetails(Object.fromEntries(loaded));
        const gameResponses = await Promise.all(uniquePhases.map(phase => api.get(`/tournaments/${tournamentId}/phases/${phase.phase_id}/games`)));
        // A game is cancelled when both of its entries withdrew: it will never
        // be played, so it must not be listed as pending. The games of a phase
        // that is prepared but not started cannot be played yet either; only
        // results stored there before the server rejected them are kept.
        const unstartedPhaseIds = new Set(uniquePhases.filter(phase => phase.phase_status === 'ready').map(phase => phase.phase_id));
        setGames(gameResponses.flatMap(response => response.data.games || [])
          .filter((game: any) => game.status !== 'cancelled'
            && (isCompetitionGameCompleted(game) || !unstartedPhaseIds.has(game.phase_id))));
        setAdministrativeDecisions(gameResponses.flatMap(response => response.data.administrative_decisions || []));
      } catch (loadError: any) {
        setError(loadError.response?.data?.error || t('competition.error_load'));
      }
    };
    load();
  }, [tournamentId, reloadKey, refreshKey]);

  const applyFilters = () => {
    setAppliedFilters(inputFilters);
    setCurrentPage(1);
  };

  const handleFilterInputChange = (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    const { name, value } = event.target;
    const nextFilters = { ...inputFilters, [name]: value };
    setInputFilters(nextFilters);
    if (event.target.tagName === 'SELECT') {
      setAppliedFilters(nextFilters);
      setCurrentPage(1);
    }
  };

  const handleFilterKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      applyFilters();
    }
  };

  const resetFilters = () => {
    const emptyFilters = { player: '', map: '', faction: '' };
    setInputFilters(emptyFilters);
    setAppliedFilters(emptyFilters);
    setCurrentPage(1);
  };

  // Game rows carry their phase id only; the phase list gives each one its
  // position in the tournament graph for the phase ordering.
  const phaseOrder = useMemo(
    () => new Map(phases.map(phase => [phase.phase_id, Number(phase.phase_order)])),
    [phases],
  );

  /** Select a sort column, or flip the direction when it is already selected. */
  const changeGameSort = (column: CompetitionGameSortColumn) => {
    setGameSort(current => current.column === column
      ? { column, direction: current.direction === 'desc' ? 'asc' : 'desc' }
      : { column, direction: initialSortDirection(column) });
    setCurrentPage(1);
  };

  const filteredGames = useMemo(() => {
    const playerFilter = appliedFilters.player.trim().toLowerCase();
    const mapFilter = appliedFilters.map.trim().toLowerCase();
    const factionFilter = appliedFilters.faction.trim().toLowerCase();

    return games.filter(game => {
      let pendingSummary: any = null;
      try {
        pendingSummary = typeof game.pending_replay_summary === 'string'
          ? JSON.parse(game.pending_replay_summary)
          : game.pending_replay_summary;
      } catch {
        pendingSummary = null;
      }
      const isCompleted = isCompetitionGameCompleted(game);
      const isMine = Boolean(currentUserId && (
        currentUserId === game.entry1_user_id || currentUserId === game.entry2_user_id
        || participantTeamIds.includes(game.entry1_team_id) || participantTeamIds.includes(game.entry2_team_id)
      ));
      const matchesExternalFilters = matchFilter === 'all'
        || (matchFilter === 'completed' ? isCompleted : !isCompleted);
      if (!matchesExternalFilters || (showOnlyMine && !isMine) || game.organizer_action) return false;

      const memberNames = [...(game.entry1_members || []), ...(game.entry2_members || [])]
        .map((member: any) => member?.nickname || member);
      const players = [game.entry1_name, game.entry2_name, ...memberNames]
        .filter(Boolean).join(' ').toLowerCase();
      const map = String(
        game.map || pendingSummary?.finalMap || pendingSummary?.forumMap || pendingSummary?.resolvedMap || ''
      ).toLowerCase();
      const factions = [
        game.winner_faction,
        game.loser_faction,
        ...Object.values(pendingSummary?.forumFactions || {}),
      ].filter(Boolean).join(' ').toLowerCase();
      return (!playerFilter || players.includes(playerFilter))
        && (!mapFilter || map.includes(mapFilter))
        && (!factionFilter || factions.includes(factionFilter));
    }).sort((first, second) => {
      // Category order must be established before slicing into pages. Otherwise
      // scheduled and completed games are distributed across pages according
      // to UUID order and only separated after pagination.
      const categoryDifference = Number(isCompetitionGameCompleted(first))
        - Number(isCompetitionGameCompleted(second));
      const firstHighlighted = Number(
        highlightedGameId === first.game_id || (!highlightedGameId && highlightedSeriesId === first.series_id),
      );
      const secondHighlighted = Number(
        highlightedGameId === second.game_id || (!highlightedGameId && highlightedSeriesId === second.series_id),
      );
      const firstPending = Number(Boolean(first.pending_replay_id));
      const secondPending = Number(Boolean(second.pending_replay_id));
      // The organizer-chosen column orders games inside each category, after
      // the rows that need attention (highlighted, replay to confirm).
      return categoryDifference
        || secondHighlighted - firstHighlighted
        || secondPending - firstPending
        || compareCompetitionGames(first, second, gameSort, phaseOrder, isCompetitionGameCompleted);
    });
  }, [appliedFilters, currentUserId, gameSort, games, highlightedGameId, highlightedSeriesId, matchFilter, participantTeamIds, phaseOrder, showOnlyMine]);

  const ariaSort = (column: CompetitionGameSortColumn): 'ascending' | 'descending' | 'none' =>
    gameSort.column !== column ? 'none' : gameSort.direction === 'asc' ? 'ascending' : 'descending';

  /** Clickable column title; the arrow marks the active column and its direction. */
  const sortButton = (column: CompetitionGameSortColumn, label: string, helpId: string) => (
    <button type="button" data-help-id={helpId} onClick={() => changeGameSort(column)}
      title={t('competition.sort_by', { column: label })}
      className={`inline-flex items-center gap-1 font-semibold hover:text-blue-700 ${gameSort.column === column ? 'text-blue-800' : ''}`}>
      {label}{gameSort.column === column && <span aria-hidden="true">{gameSort.direction === 'desc' ? '▼' : '▲'}</span>}
    </button>
  );

  const totalPages = Math.max(1, Math.ceil(filteredGames.length / pageSize));
  const paginatedGames = filteredGames.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  useEffect(() => {
    if (currentPage > totalPages) setCurrentPage(totalPages);
  }, [currentPage, totalPages]);

  useEffect(() => {
    setCurrentPage(1);
  }, [matchFilter, showOnlyMine, tournamentId]);

  useEffect(() => {
    if (!highlightedGameId && !highlightedSeriesId) return;
    const highlightedIndex = filteredGames.findIndex(game => highlightedGameId
      ? game.game_id === highlightedGameId
      : game.series_id === highlightedSeriesId);
    if (highlightedIndex >= 0) {
      setCurrentPage(Math.floor(highlightedIndex / pageSize) + 1);
    }
    const timer = setTimeout(() => {
      const target = highlightedGameId
        ? document.getElementById(`game-${highlightedGameId}`)
        : document.getElementById(`series-${highlightedSeriesId}`);
      target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 500);
    return () => clearTimeout(timer);
  }, [filteredGames, highlightedGameId, highlightedSeriesId]);

  const handlePageChange = (page: number) => {
    if (page >= 1 && page <= totalPages) {
      setCurrentPage(page);
    }
  };

  const renderPagination = () => totalPages > 1 && (
    <div className="flex flex-wrap items-center justify-center gap-4 py-2">
      <button data-help-id="action-tournament-competition-first-page" className="rounded bg-blue-500 px-4 py-2 text-white transition-colors hover:bg-blue-600 disabled:cursor-not-allowed disabled:bg-gray-400" onClick={() => handlePageChange(1)} disabled={currentPage === 1}>{t('pagination_first')}</button>
      <button data-help-id="action-tournament-competition-previous-page" className="rounded bg-blue-500 px-4 py-2 text-white transition-colors hover:bg-blue-600 disabled:cursor-not-allowed disabled:bg-gray-400" onClick={() => handlePageChange(currentPage - 1)} disabled={currentPage === 1}>{t('pagination_prev')}</button>
      <span className="font-semibold text-gray-700">{t('pagination_page_info', { page: currentPage, totalPages })}</span>
      <button data-help-id="action-tournament-competition-next-page" className="rounded bg-blue-500 px-4 py-2 text-white transition-colors hover:bg-blue-600 disabled:cursor-not-allowed disabled:bg-gray-400" onClick={() => handlePageChange(currentPage + 1)} disabled={currentPage === totalPages}>{t('pagination_next')}</button>
      <button data-help-id="action-tournament-competition-last-page" className="rounded bg-blue-500 px-4 py-2 text-white transition-colors hover:bg-blue-600 disabled:cursor-not-allowed disabled:bg-gray-400" onClick={() => handlePageChange(totalPages)} disabled={currentPage === totalPages}>{t('pagination_last')}</button>
    </div>
  );

  // Proposal reads are public for tournament games, so spectators can see the
  // same proposed/confirmed ranges while only participants receive the modal.
  useEffect(() => {
    const seriesIds = games.map(game => game.series_id).filter(Boolean);
    if (seriesIds.length === 0) {
      setScheduleProposals({});
      return;
    }
    let cancelled = false;
    Promise.all(seriesIds.map(async (seriesId) => {
      try {
        const response = await tournamentSchedulingService.getSeriesProposal(tournamentId, seriesId);
        return [seriesId, response.proposal || null] as const;
      } catch {
        return [seriesId, null] as const;
      }
    })).then(entries => {
      if (!cancelled) setScheduleProposals(Object.fromEntries(entries));
    });
    return () => { cancelled = true; };
  }, [games, tournamentId]);

  const runGroupAction = async (groupId: string, action: 'recalculate-tiebreakers' | 'notify-results') => {
    setGroupAction(groupId);
    setGroupFeedback(null);
    try {
      await api.post(`/tournaments/${tournamentId}/groups/${groupId}/${action}`);
      setGroupFeedback({ id: groupId, failed: false, text: action === 'recalculate-tiebreakers'
        ? t('tournaments.tiebreakers_recalculated')
        : t('tournaments.group_results_notified') });
      if (action === 'recalculate-tiebreakers') setReloadKey(value => value + 1);
    } catch (actionError: any) {
      setGroupFeedback({ id: groupId, failed: true, text: actionError.response?.data?.error || t('tournaments.group_action_failed') });
    } finally {
      setGroupAction(null);
    }
  };

  /**
   * Whether a completed phase was left without its follow-up. A game result
   * commits first and then, outside that transaction, compiles the next phase
   * or finishes the tournament (audit findings 3–4). If that step fails, the
   * next phase stays `draft` (it is compiled automatically otherwise) or, for
   * the last phase, the tournament is not `finished`. Only then is the
   * organizer's retry shown; the advance endpoint is idempotent either way.
   */
  const needsAdvancement = (phase: any): boolean => {
    if (phase.phase_status !== 'completed' || advancedPhaseIds.includes(phase.phase_id)) return false;
    const nextPhase = phases.find(candidate => Number(candidate.phase_order) === Number(phase.phase_order) + 1);
    if (nextPhase) return nextPhase.phase_status === 'draft';
    return Boolean(tournamentStatus) && tournamentStatus !== 'finished';
  };

  const retryPhaseAdvancement = async (phaseId: string) => {
    setAdvancingPhaseId(phaseId);
    setPhaseFeedback(null);
    try {
      const response = await api.post(`/tournaments/${tournamentId}/phases/${phaseId}/advance`);
      setPhaseFeedback({ id: phaseId, failed: false, text: response.data?.finalized
        ? t('tournaments.tournament_finished_by_advance')
        : t('tournaments.phase_advancement_completed') });
      setAdvancedPhaseIds(current => [...current, phaseId]);
      setReloadKey(value => value + 1);
    } catch (advanceError: any) {
      setPhaseFeedback({ id: phaseId, failed: true, text: advanceError.response?.data?.error || t('tournaments.phase_advancement_failed') });
    } finally {
      setAdvancingPhaseId(null);
    }
  };

  const renderPhaseAdvancement = (phase: any) => canManage && needsAdvancement(phase) && <button
    type="button" data-help-id="action-retry-phase-advancement" disabled={advancingPhaseId !== null}
    onClick={() => void retryPhaseAdvancement(phase.phase_id)}
    className="px-3 py-1 bg-orange-600 text-white rounded disabled:opacity-50"
  >{t('tournaments.btn_retry_phase_advancement')}</button>;

  const renderPhaseFeedback = (phase: any) => phaseFeedback && phaseFeedback.id === phase.phase_id
    && <p role="status" className={`mb-3 text-sm ${phaseFeedback.failed ? 'text-red-700' : 'text-green-700'}`}>{phaseFeedback.text}</p>;

  if (error) return <p className="text-red-600">{error}</p>;
  return <div data-help-id="region-tournament-competition" className="space-y-6">
    {showPhasesGroups && phases.map(phase => {
      const rows = details[phase.phase_id] || [];
      if (phase.format !== 'single_elimination') {
        const groups = Array.from(new Map(rows.map((row: any) => [row.group_id, {
          id: row.group_id,
          name: row.group_name,
          status: row.group_status,
          rows: rows.filter((candidate: any) => candidate.group_id === row.group_id),
        }])).values()) as Array<{ id: string; name: string; status: string; rows: any[] }>;
        return <section key={phase.phase_id} className="border rounded-lg p-4 bg-white">
          <div className="flex justify-between items-center mb-3"><h3 className="font-semibold text-lg">{phase.phase_name}</h3>
            {canManage && phase.phase_status === 'ready' && <button data-help-id="action-start-tournament-phase" type="button" onClick={async () => {
              try { await api.post(`/tournaments/${tournamentId}/phases/${phase.phase_id}/start`); setReloadKey(value => value + 1); } catch (startError: any) { setError(startError.response?.data?.error || t('competition.error_start_phase')); }
            }} className="px-3 py-1 bg-green-600 text-white rounded">{t('competition.start_phase')}</button>}
            {renderPhaseAdvancement(phase)}
          </div>
          {renderPhaseFeedback(phase)}
          {groups.length === 0 ? <p className="text-sm text-gray-600">{t('competition.no_group_standings')}</p> : <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
            {groups.map(group => <article key={group.id} data-help-id="region-tournament-standings-group" className="overflow-hidden rounded-lg border border-blue-200 bg-blue-50 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-blue-200 bg-blue-100 px-4 py-3">
                <h4 className="font-semibold text-blue-900">{group.name}</h4>
                {canManage && ['in_progress', 'completed'].includes(group.status) && <div className="flex flex-wrap gap-2">
                  {group.status === 'in_progress' && phase.phase_status === 'in_progress' && <button
                    type="button" data-help-id="action-recalculate-group-tiebreakers" disabled={groupAction !== null}
                    onClick={() => void runGroupAction(group.id, 'recalculate-tiebreakers')}
                    className="rounded bg-yellow-500 px-3 py-1 text-sm font-semibold text-black disabled:opacity-50"
                  >{t('tournaments.btn_recalculate_tiebreakers')}</button>}
                  <button type="button" data-help-id="action-notify-group-results" disabled={groupAction !== null}
                    onClick={() => void runGroupAction(group.id, 'notify-results')}
                    className="rounded bg-blue-600 px-3 py-1 text-sm font-semibold text-white disabled:opacity-50"
                  >{t('tournaments.btn_notify_results')}</button>
                </div>}
              </div>
              {groupFeedback?.id === group.id && <p role="status" className={`px-4 py-2 text-sm ${groupFeedback.failed ? 'text-red-700' : 'text-green-700'}`}>{groupFeedback.text}</p>}
              <div className="overflow-x-auto"><table className="w-full bg-white text-sm">
                <thead><tr className="bg-gray-100"><th className="p-2 text-left">{t('competition.col_position')}</th><th className="p-2 text-left">{t('competition.col_entry')}</th><th className="p-2">{t('competition.col_played')}</th><th className="p-2">{t('competition.col_wins')}</th><th className="p-2">{t('competition.col_losses')}</th><th className="p-2">{t('label_points')}</th><th className="p-2">OMP</th><th className="p-2">GWP</th><th className="p-2">OGP</th></tr></thead>
                <tbody>{group.rows.map((row: any) => <tr key={row.entry_id} className="border-t"><td className="p-2">{row.rank_position || '—'}</td><td className="p-2 font-medium"><TournamentEntryName name={row.entry_name} userId={row.entry_user_id} members={row.entry_members} />{row.entry_status === 'withdrawn' && <span className="ml-2 rounded-full border border-red-300 bg-red-100 px-2 py-0.5 text-xs font-semibold text-red-800">{t('overall_standings.status_withdrawn')}</span>}</td><td className="p-2 text-center">{row.matches_played}</td><td className="p-2 text-center">{row.wins}</td><td className="p-2 text-center">{row.losses}</td><td className="p-2 text-center font-semibold">{row.points}</td><td className="p-2 text-center">{row.omp}</td><td className="p-2 text-center">{row.gwp}</td><td className="p-2 text-center">{row.ogp}</td></tr>)}</tbody>
              </table></div>
            </article>)}
          </div>}
        </section>;
      }
      const series = Array.from(new Map(rows.map((row: any) => [row.series_id, { ...row, slots: [] as any[] }])).values()) as any[];
      for (const row of rows) series.find(item => item.series_id === row.series_id)?.slots.push(row);
      const isFinalPhase = !phases.some(candidate => Number(candidate.phase_order) > Number(phase.phase_order));
      const displaySeries = series.length > 0 ? series : buildPlannedBracketSeries(phase, isFinalPhase, t);
      const bracketGroups = Array.from(new Set(displaySeries.map(item => item.group_name))) as string[];
      return <section key={phase.phase_id} className="border rounded-lg p-4 bg-white">
        <div className="flex justify-between items-center mb-3"><h3 className="font-semibold text-lg">{phase.phase_name}</h3>
          {canManage && phase.phase_status === 'ready' && <button data-help-id="action-start-tournament-phase" type="button" onClick={async () => {
            try { await api.post(`/tournaments/${tournamentId}/phases/${phase.phase_id}/start`); setReloadKey(value => value + 1); } catch (startError: any) { setError(startError.response?.data?.error || t('competition.error_start_phase')); }
          }} className="px-3 py-1 bg-green-600 text-white rounded">{t('competition.start_phase')}</button>}
          {renderPhaseAdvancement(phase)}
        </div>
        {renderPhaseFeedback(phase)}
        {bracketGroups.length === 0 ? <p className="text-sm text-gray-600">{t('competition.no_bracket')}</p> : <div className="space-y-5">
          {bracketGroups.map(groupName => {
            const groupSeries = displaySeries.filter(item => item.group_name === groupName);
            const mainSeries = groupSeries.filter(item => item.series_role !== 'third_place');
            const thirdPlaceSeries = groupSeries.find(item => item.series_role === 'third_place');
            const thirdPlaceStatus = thirdPlaceSeries?.status === 'completed' ? 'completed'
              : thirdPlaceSeries?.status === 'in_progress' ? 'in_progress'
                : thirdPlaceSeries?.status === 'ready' && phase.phase_status !== 'ready' ? 'ready'
                  : thirdPlaceSeries?.status === 'cancelled' ? 'cancelled' : 'waiting';
            const thirdPlaceStyles = {
              completed: 'border-green-300 bg-white',
              in_progress: 'border-yellow-300 bg-yellow-50',
              ready: 'border-green-300 bg-green-50',
              waiting: 'border-gray-300 bg-gray-100',
              cancelled: 'border-gray-300 bg-gray-100',
            }[thirdPlaceStatus];
            const rounds = Array.from(new Set(mainSeries.map(item => item.round_number))).sort((a: any, b: any) => a - b);
            return <div key={groupName} data-help-id="region-tournament-bracket" className="rounded-lg border bg-gray-50 p-3">
              <h4 className="mb-3 font-semibold text-gray-800">{groupName}</h4>
              <div className="flex items-stretch gap-3 overflow-x-auto pb-3">
                {rounds.map((round: any, roundIndex: number) => {
                  const nextRoundSeries = mainSeries.filter(item => item.round_number === rounds[roundIndex + 1]);
                  return <React.Fragment key={round}>
                  <div className="flex min-w-64 flex-col">
                    <h5 className="text-center font-medium">{t('competition.round', { round })}</h5>
                    <div className="flex flex-1 flex-col" style={getBracketRoundSpacing(roundIndex)}>
                      {mainSeries.filter(item => item.round_number === round).map(item => {
                        const slots = [...item.slots].sort((a: any, b: any) => a.slot_number - b.slot_number);
                        const status = item.status === 'completed'
                          ? 'completed'
                          : item.status === 'in_progress'
                            ? 'in_progress'
                            : item.status === 'ready' && phase.phase_status !== 'ready'
                              ? 'ready'
                              : item.status === 'cancelled'
                                ? 'cancelled'
                                : 'waiting';
                        const statusStyles = {
                          completed: 'border-green-300 bg-white',
                          ready: 'border-green-300 bg-green-50',
                          in_progress: 'border-yellow-300 bg-yellow-50',
                          waiting: 'border-gray-300 bg-gray-100',
                          cancelled: 'border-gray-300 bg-gray-100',
                        }[status];
                        const statusLabel = bracketStatusLabels[status];
                        return <div key={item.series_id} className="flex flex-col gap-4"><div id={`series-${item.series_id}`} className={`relative h-28 overflow-hidden rounded border shadow-sm ${highlightedSeriesId === item.series_id ? 'border-yellow-500 bg-yellow-200 ring-4 ring-yellow-300' : statusStyles}`}>
                          <div className="flex items-center justify-between border-b border-inherit px-3 py-1 text-xs text-gray-600">
                            <span>Bo{item.best_of}</span>
                            <span className={`rounded-full px-2 py-0.5 font-semibold ${status === 'ready' ? 'bg-green-200 text-green-900' : status === 'in_progress' ? 'bg-yellow-200 text-yellow-900' : status === 'completed' ? 'bg-gray-200 text-gray-700' : 'bg-gray-200 text-gray-600'}`}>{statusLabel}</span>
                          </div>
                          {slots.map((slot: any) => {
                            const isWinner = isBracketSlotWinner(slot, item);
                            const content = describeBracketSlot(slot, item, series);
                            const label = bracketSlotLabel(content);
                            const isEmpty = content.kind === 'no_opponent' || content.kind === 'vacant';
                            const score = slot.slot_number === 1 ? item.entry1_wins : item.entry2_wins;
                            return <div key={slot.slot_number} className={`flex items-center justify-between gap-3 border-b border-inherit px-3 py-2 last:border-b-0 ${isWinner ? 'font-bold text-green-800' : isEmpty ? 'text-gray-500' : 'text-gray-800'}`}>
                              <span className="min-w-0 truncate" title={label}><TournamentEntryName
                                name={label}
                                userId={slot.resolved_entry_user_id}
                                members={slot.resolved_entry_members}
                              /></span>
                              {(slot.direct_pass || slot.source_type === 'direct') && <span className="shrink-0 rounded bg-indigo-100 px-2 py-0.5 text-xs font-semibold text-indigo-800">{t('competition.direct_pass')}</span>}
                              <span className={`min-w-6 text-right font-mono text-sm ${isWinner ? 'text-green-800' : 'text-gray-600'}`}>{isEmpty ? '' : Number(score || 0)}</span>
                            </div>;
                          })}
                        </div>
                          {roundIndex === rounds.length - 1 && thirdPlaceSeries && <div id={`series-${thirdPlaceSeries.series_id}`} data-help-id="region-tournament-third-place" className={`h-28 overflow-hidden rounded border shadow-sm ${highlightedSeriesId === thirdPlaceSeries.series_id ? 'border-yellow-500 bg-yellow-200 ring-4 ring-yellow-300' : thirdPlaceStyles}`}>
                            <div className="flex items-center justify-between border-b border-inherit px-3 py-1 text-xs text-gray-600">
                              <span>{t('competition.third_place')} · Bo{thirdPlaceSeries.best_of}</span>
                              <span className={`rounded-full px-2 py-0.5 font-semibold ${thirdPlaceStatus === 'ready' ? 'bg-green-200 text-green-900' : thirdPlaceStatus === 'in_progress' ? 'bg-yellow-200 text-yellow-900' : 'bg-gray-200 text-gray-700'}`}>
                                {bracketStatusLabels[thirdPlaceStatus]}
                              </span>
                            </div>
                            {[...thirdPlaceSeries.slots].sort((a: any, b: any) => a.slot_number - b.slot_number).map((slot: any) => {
                              const isWinner = isBracketSlotWinner(slot, thirdPlaceSeries);
                              const content = describeBracketSlot(slot, thirdPlaceSeries, series);
                              const label = bracketSlotLabel(content);
                              const isEmpty = content.kind === 'no_opponent' || content.kind === 'vacant';
                              return <div key={slot.slot_number} className={`flex items-center justify-between gap-3 border-b border-inherit px-3 py-2 last:border-b-0 ${isWinner ? 'font-bold text-green-800' : isEmpty ? 'text-gray-500' : 'text-gray-800'}`}>
                                <span className="min-w-0 truncate" title={label}><TournamentEntryName name={label} userId={slot.resolved_entry_user_id} members={slot.resolved_entry_members} /></span>
                                <span className="min-w-6 text-right font-mono text-sm">{isEmpty ? '' : Number(slot.slot_number === 1 ? thirdPlaceSeries.entry1_wins : thirdPlaceSeries.entry2_wins)}</span>
                              </div>;
                            })}
                          </div>}
                        </div>;
                      })}
                    </div>
                  </div>
                  {roundIndex < rounds.length - 1 && <div aria-hidden="true" className="flex min-w-8 flex-col">
                    <div className="h-6 shrink-0" />
                    <div className="flex flex-1 flex-col" style={getBracketRoundSpacing(roundIndex + 1)}>
                      {nextRoundSeries.map(item => <div key={item.series_id} className="flex h-28 items-center justify-center text-2xl font-bold text-blue-400">→</div>)}
                    </div>
                  </div>}
                </React.Fragment>;
                })}
              </div>
              <div className="mt-2 flex flex-wrap gap-3 text-xs text-gray-600">
                <span className="rounded bg-green-100 px-2 py-1 text-green-900">{t('competition.legend_open')}</span>
                <span className="rounded bg-yellow-100 px-2 py-1 text-yellow-900">{t('competition.legend_in_progress')}</span>
                <span className="rounded bg-gray-200 px-2 py-1 text-gray-700">{t('competition.legend_waiting')}</span>
              </div>
            </div>;
          })}
        </div>}
      </section>;
    })}
    {administrativeDecisions.length > 0 && <section data-help-id="region-tournament-administrative-decisions" className="rounded-lg border border-amber-300 bg-amber-50 p-4">
      <h3 className="mb-4 border-b-2 border-amber-500 pb-3 text-2xl font-bold text-amber-950">{t('competition.administrative_decisions')}</h3>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {administrativeDecisions.map(decision => {
          const winnerIsEntry1 = decision.winner_entry_id === decision.entry1_id;
          const winnerName = winnerIsEntry1 ? decision.entry1_name : decision.entry2_name;
          const loserName = winnerIsEntry1 ? decision.entry2_name : decision.entry1_name;
          const winnerScore = winnerIsEntry1 ? decision.entry1_wins : decision.entry2_wins;
          const loserScore = winnerIsEntry1 ? decision.entry2_wins : decision.entry1_wins;
          const actionLabel = decision.organizer_action === 'withdrawal'
            ? t('competition.action_withdrawal')
            : decision.organizer_action === 'legacy_admin_decision'
              ? t('competition.action_legacy')
              : t('competition.action_awarded');
          return <article key={decision.decision_id} className="rounded-lg border-l-4 border-amber-600 bg-white p-4 shadow-sm">
            <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
              <div>
                <div className="font-semibold text-gray-900">{decision.phase_name} · {decision.group_name}</div>
                <div className="text-xs text-gray-500">{t('competition.round', { round: decision.round_number })} · Bo{decision.best_of}</div>
              </div>
              <span className="rounded-full bg-amber-600 px-3 py-1 text-xs font-semibold text-white">{t('competition.admin_decision')}</span>
            </div>
            <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3">
              <div><div className="text-xs uppercase text-gray-500">{t('label_winner')}</div><div className="font-semibold text-green-700">{winnerName}</div></div>
              <div className="rounded bg-gray-100 px-3 py-1 font-mono font-bold text-gray-800">{winnerScore}–{loserScore}</div>
              <div className="text-right"><div className="text-xs uppercase text-gray-500">{t('label_loser')}</div><div className="font-semibold text-red-700">{loserName}</div></div>
            </div>
            <div className="mt-3 text-sm font-medium text-amber-800">{actionLabel}</div>
          </article>;
        })}
      </div>
    </section>}
    {games.length > 0 && <section data-help-id="region-tournament-phase-games" className="space-y-7 rounded-lg border bg-white p-4">
      {/* Shown above the tables, not in the game row: an associated ranked
          match completes the game, which then moves to the completed section. */}
      {linkReplayFeedback && <div
        role="status"
        className={`flex items-start justify-between gap-2 rounded border px-3 py-2 text-sm ${linkReplayFeedback.failed ? 'border-red-300 bg-red-50 text-red-800' : 'border-green-300 bg-green-50 text-green-800'}`}
      >
        <span>{linkReplayFeedback.text}</span>
        <button type="button" data-help-id="action-dismiss-link-replay-feedback" onClick={() => setLinkReplayFeedback(null)} className="text-xs font-semibold hover:underline">✕</button>
      </div>}
      <div data-help-id="region-tournament-competition-filters" className="rounded-lg bg-gray-100 p-4">
        <div className="flex flex-wrap items-end gap-4">
          <label className="min-w-[200px] flex-1 text-sm font-semibold text-gray-700">
            {t('filter_player')}
            <input data-help-id="field-tournament-competition-player" type="text" name="player" value={inputFilters.player} onChange={handleFilterInputChange} onKeyDown={handleFilterKeyDown} placeholder={t('filter_by_player')} className="mt-1 w-full rounded border border-gray-300 px-3 py-2 font-normal focus:border-green-500 focus:outline-none" />
          </label>
          <label className="min-w-[200px] flex-1 text-sm font-semibold text-gray-700">
            {t('filter_map')}
            <input data-help-id="field-tournament-competition-map" type="text" name="map" value={inputFilters.map} onChange={handleFilterInputChange} onKeyDown={handleFilterKeyDown} placeholder={t('filter_by_map')} className="mt-1 w-full rounded border border-gray-300 px-3 py-2 font-normal focus:border-green-500 focus:outline-none" />
          </label>
          <label className="min-w-[170px] text-sm font-semibold text-gray-700">
            {t('filter_faction')}
            <input data-help-id="field-tournament-competition-faction" type="text" name="faction" value={inputFilters.faction} onChange={handleFilterInputChange} onKeyDown={handleFilterKeyDown} placeholder={t('filter_faction')} className="mt-1 w-full rounded border border-gray-300 px-3 py-2 font-normal focus:border-green-500 focus:outline-none" />
          </label>
          <button data-help-id="action-reset-tournament-competition-filters" type="button" onClick={resetFilters} className="rounded bg-red-500 px-4 py-2 text-white transition-colors hover:bg-red-600">{t('reset_filters')}</button>
          <button data-help-id="action-refresh-tournament-competition" type="button" onClick={applyFilters} className="rounded bg-gray-200 px-4 py-2 font-semibold text-gray-700 transition-colors hover:bg-gray-300" title={t('common.refresh')}>↻</button>
        </div>
      </div>
      <div className="text-sm text-gray-600">
        {t('showing_count_matches', { count: paginatedGames.length, total: filteredGames.length, page: currentPage, totalPages })}
      </div>
      {renderPagination()}
      {[
        { status: 'pending', title: t('matches.scheduled') },
        { status: 'completed', title: t('matches.completed') },
      ].map(section => {
        const sectionGames = paginatedGames.filter(game => {
          const hasPendingReplay = Boolean(game.pending_replay_id);
          // A confidence-one replay represents a completed game even when
          // the underlying game row has not been finalized yet.
          const isCompleted = isCompetitionGameCompleted(game);
          const isMine = Boolean(currentUserId && (
            currentUserId === game.entry1_user_id || currentUserId === game.entry2_user_id
            || participantTeamIds.includes(game.entry1_team_id) || participantTeamIds.includes(game.entry2_team_id)
          ));
          const matchesFilter = matchFilter === 'all' || (matchFilter === 'completed' ? isCompleted : !isCompleted);
          const belongsToSection = section.status === 'completed'
            ? isCompleted
            : !isCompleted && !hasPendingReplay;
          return !game.organizer_action && matchesFilter && (!showOnlyMine || isMine) && belongsToSection;
        }).sort((first, second) => {
          if (section.status !== 'completed') return 0;
          return Number(Boolean(second.pending_replay_id)) - Number(Boolean(first.pending_replay_id));
        });
        if (sectionGames.length === 0) return null;
        const completed = section.status === 'completed';
        return <div key={section.status}>
          <h3 className="mb-4 border-b-2 border-blue-500 pb-3 text-2xl font-bold text-gray-800">{section.title}</h3>
          <div className="overflow-x-auto"><table data-help-id="region-tournament-scheduled-games-table" className="w-full min-w-[800px] table-fixed text-sm">
            <colgroup>
              {completed && <col className="w-[12%]" />}
              <col className={completed ? 'w-[25%]' : 'w-[28%]'} />
              <col className={completed ? 'w-[25%]' : 'w-[28%]'} />
              <col className={completed ? 'w-[22%]' : 'w-[26%]'} />
              <col className={completed ? 'w-[16%]' : 'w-[18%]'} />
            </colgroup>
            <thead className="bg-gray-200"><tr>
              {completed && <th aria-sort={ariaSort('date')} className="px-4 py-3 text-left font-semibold text-gray-700">{sortButton('date', t('label_date'), 'action-sort-competition-games-by-date')}</th>}
              <th aria-sort={ariaSort('first')} className="px-4 py-3 text-left font-semibold text-gray-700">{sortButton('first', completed ? t('label_winner') : t('label_player1'), 'action-sort-competition-games-by-first-entry')}</th>
              <th aria-sort={ariaSort('second')} className="px-4 py-3 text-left font-semibold text-gray-700">{sortButton('second', completed ? t('label_loser') : t('label_player2'), 'action-sort-competition-games-by-second-entry')}</th>
              {/* The map cell also names the phase and round, so this header sorts by either. */}
              <th aria-sort={gameSort.column === 'map' || gameSort.column === 'phase' ? ariaSort(gameSort.column) : 'none'} className="px-4 py-3 text-left font-semibold text-gray-700">
                {sortButton('map', t('label_map'), 'action-sort-competition-games-by-map')}<span className="px-1 text-gray-400">·</span>{sortButton('phase', t('competition.col_phase'), 'action-sort-competition-games-by-phase')}
              </th>
              <th className="px-4 py-3 text-left font-semibold text-gray-700">{t('label_status_actions')}</th>
            </tr></thead>
            <tbody>{sectionGames.map(game => {
              const pendingReplay = Boolean(game.pending_replay_id);
              let pendingSummary: any = null;
              try {
                pendingSummary = typeof game.pending_replay_summary === 'string'
                  ? JSON.parse(game.pending_replay_summary)
                  : game.pending_replay_summary;
              } catch { pendingSummary = null; }
              const winnerIsEntry1 = game.winner_entry_id === game.entry1_id;
              // Scheduled games are displayed as Player 1 / Player 2. Only
              // completed games reorder the columns to winner / loser.
              const displayedWinnerIsEntry1 = !completed || pendingReplay ? true : winnerIsEntry1;
              const winnerName = !completed || pendingReplay
                ? game.entry1_name
                : (winnerIsEntry1 ? game.entry1_name : game.entry2_name);
              const loserName = !completed || pendingReplay
                ? game.entry2_name
                : (winnerIsEntry1 ? game.entry2_name : game.entry1_name);
              const winnerSide = Number(game.winner_side);
              const loserSide = winnerSide === 1 ? 2 : winnerSide === 2 ? 1 : null;
              const pendingWinnerSide = Number(pendingSummary?.replayVictory?.winner_side);
              const pendingFactionForSide = (side: number) => pendingSummary?.forumFactions?.[`side${side}`]
                || (pendingWinnerSide === side ? pendingSummary?.replayVictory?.winner_faction : pendingSummary?.replayVictory?.loser_faction)
                || null;
              // Bracket entry order is unrelated to the side chosen in the game
              // lobby, so the side comes from the replay's player list. Site and
              // server nicknames can differ in case. Position is only a fallback
              // for a replay whose players do not match the entry names.
              const pendingEntrySide = (entryName: string | null | undefined, fallbackSide: number) => {
                const normalizedName = String(entryName || '').toLowerCase();
                const player = (pendingSummary?.forumPlayers || []).find((candidate: any) =>
                  String(candidate?.user_name || '').toLowerCase() === normalizedName
                );
                return Number(player?.side_number) || fallbackSide;
              };
              const entry1PendingSide = pendingEntrySide(game.entry1_name, 1);
              const entry2PendingSide = pendingEntrySide(game.entry2_name, 2);
              const detectedTeams = pendingSummary?.detectedTeams || {};
              // tournament_entries.id identifies the bracket entry; detectedTeams
              // is indexed by the entry's team_id.
              const entry1Team = detectedTeams[game.entry1_team_id || game.entry1_id];
              const entry2Team = detectedTeams[game.entry2_team_id || game.entry2_id];
              // Pending replays retain entry order until confirmed. Team metadata
              // belongs to that entry; confirmed factions belong to winner / loser.
              const renderCompetitorBadges = (first: boolean) => {
                const team = first ? entry1Team : entry2Team;
                const factions = pendingReplay
                  ? team?.factions || [pendingFactionForSide(first ? entry1PendingSide : entry2PendingSide)]
                  : (first ? game.winner_faction : game.loser_faction)?.split(', ') || [];
                const sides = pendingReplay
                  ? team?.sides || [first ? entry1PendingSide : entry2PendingSide]
                  : [first ? winnerSide : loserSide];
                return <>
                  {factions.filter(Boolean).map((faction: string, index: number) => <span key={`faction-${index}`} className={`rounded px-2 py-1 text-xs font-semibold ${first ? 'bg-blue-100 text-blue-700' : 'bg-red-100 text-red-700'}`}>{faction}</span>)}
                  {sides.filter((side: number) => side > 0).map((side: number) => <span key={`side-${side}`} className={`rounded px-1.5 py-0.5 text-xs font-semibold ${side === 1 ? 'bg-amber-100 text-amber-700' : 'bg-purple-100 text-purple-700'}`}>S{side}</span>)}
                </>;
              };
              const displayDate = game.display_date ? new Date(game.display_date) : null;
              const currentUserNickname = user?.nickname?.toLowerCase() || '';
              const currentUserTeam = Object.values(detectedTeams).find((team: any) =>
                (team.members || []).some((member: string) => member.toLowerCase() === currentUserNickname)
              ) as any || (
                currentUserId && (
                  currentUserId === game.entry1_user_id || currentUserId === game.entry2_user_id
                  || participantTeamIds.includes(game.entry1_team_id) || participantTeamIds.includes(game.entry2_team_id)
                )
                  ? { team_id: null, members: [currentUserNickname] }
                  : null
              );
              const canConfirmReplay = pendingReplay && game.pending_replay_parse_status !== 'due' && Boolean(currentUserTeam);
              const scheduleSeriesId = game.series_id;
              const proposal = scheduleSeriesId ? scheduleProposals[scheduleSeriesId] : null;
              const proposalSlots = proposal?.status === 'confirmed'
                ? proposal.slots?.filter((slot: any) => slot.status === 'confirmed')
                : proposal?.slots?.filter((slot: any) => slot.status === 'pending');
              const scheduleRanges = groupSlotsIntoRanges((proposalSlots || []).map((slot: any) => slot.slot_datetime));
              const isScheduleParticipant = Boolean(
                currentUserId && (
                  currentUserId === game.entry1_user_id ||
                  currentUserId === game.entry2_user_id ||
                  participantTeamIds.includes(game.entry1_team_id) ||
                  participantTeamIds.includes(game.entry2_team_id)
                )
              );
              const isCurrentUserWinner = Boolean(currentUserId && (
                currentUserId === game.entry1_user_id && winnerIsEntry1
                || currentUserId === game.entry2_user_id && !winnerIsEntry1
                || participantTeamIds.includes(game.entry1_team_id) && winnerIsEntry1
                || participantTeamIds.includes(game.entry2_team_id) && !winnerIsEntry1
              ));
              const isCurrentUserLoser = Boolean(currentUserId && (
                currentUserId === game.entry1_user_id && !winnerIsEntry1
                || currentUserId === game.entry2_user_id && winnerIsEntry1
                || participantTeamIds.includes(game.entry1_team_id) && !winnerIsEntry1
                || participantTeamIds.includes(game.entry2_team_id) && winnerIsEntry1
              ));
              const confirmationStatus = game.confirmation_status
                || (game.loser_comments || game.loser_rating ? 'confirmed' : game.winner_comments || game.winner_rating ? 'reported' : 'unconfirmed');
              // Match history displays the rating received by each player next
              // to their name, while comments remain the feedback they wrote.
              const winnerUserId = displayedWinnerIsEntry1 ? game.entry1_user_id : game.entry2_user_id;
              const loserUserId = displayedWinnerIsEntry1 ? game.entry2_user_id : game.entry1_user_id;
              const scheduleStatus = proposal?.status === 'confirmed'
                ? 'confirmed'
                : proposal
                  ? 'pending_confirmation'
                  : 'none';
              const openReplayAction = (choice: 'I won' | 'I lost' | 'cancel') => {
                setSelectedReplay({
                  ...game,
                  pending_replay_summary: pendingSummary,
                  player1_nickname: game.entry1_name,
                  player2_nickname: game.entry2_name,
                  current_user_team_name: currentUserTeam?.team_id === game.entry1_team_id ? game.entry1_name : game.entry2_name,
                  player1_faction: entry1Team?.factions?.join(', ') || pendingSummary?.forumFactions?.side1 || '—',
                  player2_faction: entry2Team?.factions?.join(', ') || pendingSummary?.forumFactions?.side2 || '—',
                });
                setReplayChoice(choice);
              };
              return <tr data-help-id="region-tournament-game-row" id={highlightedGameId ? `game-${game.game_id}` : `series-${game.series_id}`} key={game.game_id} className={`border-b border-gray-200 ${highlightedGameId === game.game_id || highlightedSeriesId === game.series_id ? 'bg-yellow-200 ring-2 ring-yellow-400' : pendingReplay ? 'bg-yellow-50 hover:bg-yellow-100' : 'hover:bg-gray-50'}`}>
                {completed && <td className="px-4 py-3 align-top text-gray-700">{displayDate && !Number.isNaN(displayDate.getTime()) ? displayDate.toLocaleDateString(i18n.language, { year: 'numeric', month: 'short', day: 'numeric' }) : '—'}</td>}
                <td className={`px-4 py-3 align-top font-semibold ${completed ? 'text-green-700' : 'text-gray-800'}`}>
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="min-w-0 flex-1 break-words"><TournamentEntryName name={winnerName} userId={winnerUserId} members={displayedWinnerIsEntry1 ? game.entry1_members : game.entry2_members} /></div>
                      <StarDisplay rating={game.loser_rating} size="sm" />
                      {(completed || pendingReplay) && renderCompetitorBadges(true)}
                    </div>
                  {completed && game.winner_comments && <div className="whitespace-pre-line break-words text-xs font-normal italic text-gray-500">{game.winner_comments}</div>}
                  </div>
                </td>
                <td className={`px-4 py-3 align-top font-semibold ${completed ? 'text-red-700' : 'text-gray-800'}`}>
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="min-w-0 flex-1 break-words"><TournamentEntryName name={loserName} userId={loserUserId} members={displayedWinnerIsEntry1 ? game.entry2_members : game.entry1_members} /></div>
                      <StarDisplay rating={game.winner_rating} size="sm" />
                      {(completed || pendingReplay) && renderCompetitorBadges(false)}
                    </div>
                  {completed && game.loser_comments && <div className="whitespace-pre-line break-words text-xs font-normal italic text-gray-500">{game.loser_comments}</div>}
                  </div>
                </td>
                <td className="px-4 py-3 align-top text-gray-700">
                  <div className="break-words">{pendingSummary?.finalMap || pendingSummary?.resolvedMap || pendingSummary?.selectedMapName || pendingSummary?.forumMap || game.map || '—'}</div>
                  <div className="mt-1 break-words text-xs text-gray-500">{game.phase_name} · {game.group_name} · {game.series_role === 'third_place' ? t('competition.third_place_match') : t('competition.round', { round: game.round_number })} · {t('competition.game_number', { number: game.game_number })} · Bo{game.best_of}</div>
                </td>
                <td data-help-id="region-game-stream-links" className="px-4 py-3 align-top text-gray-700">
                  {streamLinksFor(game).length > 0 && <div className="mb-2 flex flex-wrap items-center gap-1 border-b border-gray-100 pb-2">
                    <span className="text-xs font-semibold text-purple-700">{t('stream.label')}:</span>
                    {streamLinksFor(game).map((stream: any) => {
                      const canEditStream = isStreamer && currentUserId === stream.streamer_user_id;
                      const canDeleteStream = canEditStream || isAdmin || isTournamentModerator || canManage;
                      return <div key={stream.id} className="flex flex-wrap items-center gap-1">
                        {editingStreamId === stream.id ? <>
                          <input
                            data-help-id="field-edit-game-stream-url"
                            type="url"
                            value={editingStreamUrl}
                            onChange={(event) => setEditingStreamUrl(event.target.value)}
                            maxLength={2048}
                            className="min-w-0 flex-1 basis-40 rounded border border-gray-300 px-2 py-1 text-xs"
                          />
                          <button
                            data-help-id="action-save-game-stream"
                            type="button"
                            disabled={savingStreamGameId === game.game_id}
                            onClick={() => void updateStreamLink(game.game_id, stream.id)}
                            className="rounded bg-green-600 px-2 py-1 text-xs font-semibold text-white disabled:opacity-50"
                          >{t('stream.save')}</button>
                          <button type="button" onClick={() => setEditingStreamId(null)} className="text-xs text-gray-600">{t('stream.cancel')}</button>
                        </> : <>
                          <a
                            data-help-id="action-open-game-stream"
                            href={stream.stream_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="rounded bg-purple-100 px-2 py-1 text-xs font-semibold text-purple-800 hover:bg-purple-200"
                            title={`${t('stream.streamer')}: ${stream.streamer_nickname || t('stream.unknown_streamer')}`}
                          >
                            {t('stream.watch')}{stream.streamer_nickname ? ` · ${stream.streamer_nickname}` : ''}
                          </a>
                          {canEditStream && <>
                            <button
                              data-help-id="action-edit-game-stream"
                              type="button"
                              onClick={() => { setEditingStreamId(stream.id); setEditingStreamUrl(stream.stream_url); }}
                              className="text-xs text-blue-700 hover:underline"
                            >{t('stream.edit')}</button>
                          </>}
                          {canDeleteStream && <button
                              data-help-id="action-delete-game-stream"
                              type="button"
                              onClick={() => void deleteStreamLink(game.game_id, stream.id)}
                              className="text-xs text-red-700 hover:underline"
                            >{t('stream.delete')}</button>}
                        </>}
                      </div>;
                    })}
                  </div>}
                  {isStreamer && <form className="flex w-full flex-wrap items-center gap-1" onSubmit={(event) => { event.preventDefault(); void addStreamLink(game.game_id); }}>
                    <input
                      data-help-id="field-game-stream-url"
                      type="url"
                      value={streamUrls[game.game_id] || ''}
                      onChange={(event) => setStreamUrls(current => ({ ...current, [game.game_id]: event.target.value }))}
                      placeholder={t('stream.url_placeholder')}
                      className="min-w-0 flex-1 basis-40 rounded border border-gray-300 px-2 py-1 text-xs"
                      maxLength={2048}
                    />
                    <button
                      data-help-id="action-add-game-stream"
                      type="submit"
                      disabled={savingStreamGameId === game.game_id || !streamUrls[game.game_id]?.trim()}
                      className="rounded bg-purple-600 px-2 py-1 text-xs font-semibold text-white hover:bg-purple-700 disabled:opacity-50"
                    >{savingStreamGameId === game.game_id ? t('stream.saving') : t('stream.add')}</button>
                  </form>}
                  {completed ? <div className="flex flex-wrap items-center gap-2">
                    <span className={`rounded-full px-3 py-1 text-xs font-semibold text-white ${pendingReplay ? 'bg-yellow-500' : 'bg-green-500'}`}>{pendingReplay ? t('competition.pending_confirmation') : t('competition.status_completed')}</span>
                    {canConfirmReplay && <>
                      <button data-help-id="action-confirm-confidence-one-replay-won" type="button" onClick={() => openReplayAction('I won')} className="rounded bg-green-600 px-2 py-1 text-xs font-semibold text-white hover:bg-green-700">{t('competition.i_won')}</button>
                      <button data-help-id="action-confirm-confidence-one-replay-lost" type="button" onClick={() => openReplayAction('I lost')} className="rounded bg-red-600 px-2 py-1 text-xs font-semibold text-white hover:bg-red-700">{t('competition.i_lost')}</button>
                      <button data-help-id="action-discard-confidence-one-replay" type="button" onClick={() => openReplayAction('cancel')} className="rounded bg-gray-600 px-2 py-1 text-xs font-semibold text-white hover:bg-gray-700">{t('competition.discard')}</button>
                    </>}
                    {!pendingReplay && !game.organizer_action && ['unconfirmed', 'reported'].includes(confirmationStatus) && isCurrentUserWinner && <button
                      data-help-id="action-inform-phase-game-result"
                      type="button"
                      onClick={() => setSelectedGameConfirmation({ game, action: 'report' })}
                      className="rounded bg-orange-500 px-2 py-1 text-xs font-semibold text-white hover:bg-orange-600"
                    >
                      {t('match_inform')}
                    </button>}
                    {!pendingReplay && !game.organizer_action && isCurrentUserLoser && confirmationStatus !== 'confirmed' && confirmationStatus !== 'disputed' && <button
                        data-help-id="action-report-phase-game-result"
                        type="button"
                        onClick={() => setSelectedGameConfirmation({ game, action: 'respond' })}
                        className="rounded bg-orange-500 px-2 py-1 text-xs font-semibold text-white hover:bg-orange-600"
                      >
                        {t('report_match_link')}
                      </button>}
                    {!pendingReplay && confirmationStatus === 'disputed' && <span className="rounded-full bg-red-500 px-3 py-1 text-xs font-semibold text-white">{t('competition.disputed')}</span>}
                    {pendingReplay && game.pending_replay_url && <a href={game.pending_replay_url} target="_blank" rel="noopener noreferrer" className="rounded bg-yellow-600 px-2 py-1 text-xs font-semibold text-white hover:bg-yellow-700">{t('competition.replay')} ⬇</a>}
                    {pendingReplay && canManage && <>
                      {canResolveReplay && <>
                        <button data-help-id="action-resolve-tournament-replay" type="button" onClick={() => void decideReplay(game, 'resolve', game.entry1_id)} className="rounded bg-green-700 px-2 py-1 text-xs font-semibold text-white hover:bg-green-800">{t('competition.resolve_entry', { name: game.entry1_name })}</button>
                        <button data-help-id="action-resolve-tournament-replay" type="button" onClick={() => void decideReplay(game, 'resolve', game.entry2_id)} className="rounded bg-green-700 px-2 py-1 text-xs font-semibold text-white hover:bg-green-800">{t('competition.resolve_entry', { name: game.entry2_name })}</button>
                      </>}
                      <button data-help-id="action-discard-tournament-replay" type="button" onClick={() => void decideReplay(game, 'discard')} className="rounded bg-gray-600 px-2 py-1 text-xs font-semibold text-white hover:bg-gray-700">{t('competition.discard_replay')}</button>
                    </>}
                    {!pendingReplay && game.replay_url
                      ? <a
                          data-help-id="action-download-phase-game-replay"
                          href={game.replay_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={() => { void api.post(`/tournaments/${tournamentId}/games/${game.game_id}/replay/download-count`); }}
                          className="rounded bg-green-600 px-2 py-1 text-xs font-semibold text-white hover:bg-green-700"
                          title={`${t('downloads')}: ${game.replay_downloads || 0}`}
                        >{t('competition.replay')} ⬇</a>
                      : !pendingReplay && <span className="text-xs text-gray-500">{t('no_replay')}</span>}
                  </div> : <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-full bg-yellow-500 px-3 py-1 text-xs font-semibold text-white">{t('pending')}</span>
                    {scheduleStatus !== 'none' && <div className="flex flex-col gap-1">
                      <span className={`rounded-full px-3 py-1 text-xs font-semibold text-white ${scheduleStatus === 'confirmed' ? 'bg-green-500' : 'bg-purple-500'}`}>
                        {scheduleStatus === 'confirmed' ? `✅ ${t('competition.schedule_confirmed')}` : `⏳ ${t('competition.schedule_proposed')}`}
                      </span>
                      {scheduleRanges.map(range => <span key={range.start.toISOString()} className="text-xs text-gray-600">
                        {range.start.toLocaleString(i18n.language, { dateStyle: 'short', timeStyle: 'short' })} – {range.end.toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' })}
                      </span>)}
                    </div>}
                    {isScheduleParticipant && scheduleSeriesId && onScheduleGame && <button
                      type="button"
                      data-help-id="action-schedule-tournament-game"
                      onClick={() => onScheduleGame(game)}
                      className="rounded bg-purple-600 px-2 py-1 text-xs font-semibold text-white hover:bg-purple-700"
                    >
                      {scheduleStatus === 'none' ? `🗓️ ${t('competition.schedule')}` : t('events_open_schedule')}
                    </button>}
                    {(canManage || isScheduleParticipant) && linkReplayGameId !== game.game_id && <button
                      type="button"
                      data-help-id="action-open-link-tournament-replay"
                      onClick={() => { void openLinkReplay(game); }}
                      className="rounded bg-teal-600 px-2 py-1 text-xs font-semibold text-white hover:bg-teal-700"
                    >🔗 {t('competition.link_replay')}</button>}
                    {(canManage || isScheduleParticipant) && linkReplayGameId === game.game_id && <div data-help-id="region-tournament-replay-picker" aria-busy={Boolean(replayCandidates?.loading)} className="flex w-full flex-col gap-2 rounded border border-teal-200 bg-teal-50/40 p-2">
                      <span className="text-xs text-gray-600">{t('competition.link_replay_picker_hint', { days: replayCandidates?.days ?? 15 })}</span>
                      {replayCandidates && replayCandidates.gameId === game.game_id && replayCandidates.loading && <span className="text-xs text-gray-500">{t('competition.link_replay_candidates_loading')}</span>}
                      {replayCandidates && replayCandidates.gameId === game.game_id && replayCandidates.error && <span className="text-xs text-red-700">{replayCandidates.error}</span>}
                      {replayCandidates && replayCandidates.gameId === game.game_id && !replayCandidates.loading && !replayCandidates.error && replayCandidates.items.length === 0 && <span className="text-xs text-gray-500">{t('competition.link_replay_no_candidates', { days: replayCandidates.days })}</span>}
                      {replayCandidates && replayCandidates.gameId === game.game_id && replayCandidates.items.length > 0 && <ul className="flex flex-col gap-1">
                        {replayCandidates.items.map((candidate: any) => <li key={`${candidate.instance_uuid}:${candidate.game_id}`} className="flex flex-wrap items-center justify-between gap-2 rounded border border-gray-200 bg-white px-2 py-1 text-xs">
                          <div className="min-w-0 flex-1">
                            <div className="font-semibold text-gray-800">
                              {new Date(candidate.end_time).toLocaleString(i18n.language, { dateStyle: 'short', timeStyle: 'short' })}
                              {' · '}{candidate.scenario || candidate.game_name || '—'}
                            </div>
                            <div className="text-gray-600">
                              {candidate.players.map((player: any) => `${player.nickname}${player.faction ? ` (${player.faction})` : ''}`).join(' vs ')}
                              {candidate.game_name && candidate.scenario ? ` · "${candidate.game_name}"` : ''}
                              {' · '}<a href={candidate.replay_url} target="_blank" rel="noreferrer" className="text-teal-700 hover:underline">{t('competition.link_replay_view')}</a>
                            </div>
                            {candidate.status !== 'linkable' && <div className={candidate.linkable ? 'text-gray-500' : 'text-amber-700'}>{t(`competition.link_replay_status_${candidate.status}`)}</div>}
                          </div>
                          <button
                            type="button"
                            data-help-id="action-link-tournament-replay-candidate"
                            disabled={linkingReplay || !candidate.linkable}
                            onClick={() => { void linkReplay(game, candidate); }}
                            className="rounded bg-teal-600 px-2 py-1 text-xs font-semibold text-white hover:bg-teal-700 disabled:opacity-50"
                          >{linkingReplay ? t('competition.link_replay_linking') : t('competition.link_replay_submit')}</button>
                        </li>)}
                      </ul>}
                      {!showReplayUrlFallback && <button
                        type="button"
                        data-help-id="action-show-tournament-replay-url"
                        onClick={() => setShowReplayUrlFallback(true)}
                        className="self-start text-xs font-semibold text-teal-700 hover:underline"
                      >{t('competition.link_replay_show_url')}</button>}
                      {showReplayUrlFallback && <form
                        className="flex w-full flex-col gap-1"
                        onSubmit={(event) => { event.preventDefault(); void linkReplay(game); }}
                      >
                        <span className="text-xs text-gray-600">{t('competition.link_replay_hint')}</span>
                        <div className="flex w-full flex-wrap items-center gap-1">
                          <input
                            data-help-id="field-tournament-replay-url"
                            type="url"
                            value={linkReplayUrl}
                            onChange={(event) => setLinkReplayUrl(event.target.value)}
                            placeholder={t('competition.link_replay_url_placeholder')}
                            className="min-w-0 flex-1 basis-48 rounded border border-gray-300 px-2 py-1 text-xs"
                            maxLength={1000}
                            autoFocus
                          />
                          <button
                            data-help-id="action-link-tournament-replay"
                            type="submit"
                            disabled={linkingReplay || !linkReplayUrl.trim()}
                            className="rounded bg-teal-600 px-2 py-1 text-xs font-semibold text-white hover:bg-teal-700 disabled:opacity-50"
                          >{linkingReplay ? t('competition.link_replay_linking') : t('competition.link_replay_submit')}</button>
                        </div>
                      </form>}
                      <button
                        data-help-id="action-cancel-link-tournament-replay"
                        type="button"
                        onClick={() => { setLinkReplayGameId(null); setReplayCandidates(null); }}
                        className="self-start rounded bg-gray-500 px-2 py-1 text-xs font-semibold text-white hover:bg-gray-600"
                      >{t('competition.link_replay_cancel')}</button>
                    </div>}
                    {canManage && [{ id: game.entry1_id, name: game.entry1_name }, { id: game.entry2_id, name: game.entry2_name }].map(entry => <button key={entry.id} data-help-id="action-record-tournament-game-winner" type="button" onClick={async () => {
                      if (!window.confirm(t('competition.confirm_record_winner', { name: entry.name }))) return;
                      try { await api.post(`/tournaments/${tournamentId}/games/${game.game_id}/result`, { winner_entry_id: entry.id }); setReloadKey(value => value + 1); } catch (resultError: any) { setError(resultError.response?.data?.error || t('competition.error_record_result')); }
                    }} className="rounded bg-blue-600 px-2 py-1 text-xs font-semibold text-white">{t('competition.entry_won', { name: entry.name })}</button>)}
                    {canManage && <div className="mt-2 flex w-full flex-wrap items-center gap-2 border-t border-amber-200 pt-2">
                      <span className="text-xs font-semibold text-amber-800">{t('competition.administrative_label')}</span>
                      {[{ id: game.entry1_id, name: game.entry1_name }, { id: game.entry2_id, name: game.entry2_name }].map(entry => <button key={entry.id} data-help-id="action-record-tournament-administrative-decision" type="button" onClick={async () => {
                        if (!window.confirm(t('competition.confirm_award', { name: entry.name }))) return;
                        try {
                          await api.post(`/tournaments/${tournamentId}/series/${game.series_id}/admin-decision`, {
                            winner_entry_id: entry.id,
                            action: 'forfeit',
                          });
                          setReloadKey(value => value + 1);
                        } catch (resultError: any) {
                          setError(resultError.response?.data?.error || t('competition.error_admin_decision'));
                        }
                      }} className="rounded border border-amber-600 bg-amber-50 px-2 py-1 text-xs font-semibold text-amber-800 hover:bg-amber-100">{t('competition.award_to', { name: entry.name })}</button>)}
                    </div>}
                  </div>}
                </td>
              </tr>;
            })}</tbody>
          </table></div>
        </div>;
      })}
      {filteredGames.length === 0 && <p className="text-sm text-gray-600">{t('competition.no_filter_results')}</p>}
      {renderPagination()}
    </section>}
    {selectedReplay && <ReplayConfirmationModal
      isOpen={Boolean(selectedReplay)}
      replayId={selectedReplay.pending_replay_id}
      player1_nickname={selectedReplay.player1_nickname}
      player2_nickname={selectedReplay.player2_nickname}
      currentUserNickname={user?.nickname || ''}
      your_choice={replayChoice}
      map={selectedReplay.pending_replay_summary?.finalMap || selectedReplay.pending_replay_summary?.resolvedMap || selectedReplay.pending_replay_summary?.selectedMapName || selectedReplay.pending_replay_summary?.forumMap || '—'}
      player1_faction={selectedReplay.player1_faction || selectedReplay.pending_replay_summary?.forumFactions?.side1 || '—'}
      player2_faction={selectedReplay.player2_faction || selectedReplay.pending_replay_summary?.forumFactions?.side2 || '—'}
      onClose={() => setSelectedReplay(null)}
      onSuccess={() => { setSelectedReplay(null); setReloadKey(value => value + 1); }}
    />}
    {selectedGameConfirmation && <PhaseGameConfirmationModal
      isOpen={Boolean(selectedGameConfirmation)}
      tournamentId={tournamentId}
      game={selectedGameConfirmation.game}
      action={selectedGameConfirmation.action}
      onClose={() => setSelectedGameConfirmation(null)}
      onSuccess={() => setReloadKey(value => value + 1)}
    />}
  </div>;
};

export default TournamentCompetitionView;
