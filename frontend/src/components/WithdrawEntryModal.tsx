import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../services/api';

interface WithdrawalPreview {
  blocked_reason: string | null;
  replaceable: boolean;
  group_moves_up: boolean;
  candidates: Array<{ entry_id: string; entry_name: string; rank_position: number | null }>;
}

interface WithdrawEntryModalProps {
  tournamentId: string;
  entry: { id: string; name: string };
  /** Teams can also replace a single member, which the dialog points out. */
  isTeam: boolean;
  onClose: () => void;
  /** Called after the withdrawal was stored; the modal does not close itself. */
  onWithdrawn: () => void;
}

/** Select value for "nobody takes the place"; entry ids are UUIDs, so it cannot collide. */
const NOBODY = 'nobody';

/**
 * Organizer dialog that withdraws an entry for good. When the entry qualified
 * for a phase it has not played in, the organizer also decides who takes its
 * place; the next-ranked entry of the same group is preselected.
 */
const WithdrawEntryModal: React.FC<WithdrawEntryModalProps> = ({ tournamentId, entry, isTeam, onClose, onWithdrawn }) => {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<WithdrawalPreview | null>(null);
  const [replacement, setReplacement] = useState(NOBODY);
  const [understood, setUnderstood] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  /** Conflicts carry a stable reason code; other errors show the server text. */
  const describeError = (requestError: any): string => {
    const reason = requestError.response?.data?.reason;
    return reason ? t(`withdrawal.blocked_${reason}`) : requestError.response?.data?.error || t('withdrawal.error');
  };

  useEffect(() => {
    let active = true;
    api.get(`/tournaments/${tournamentId}/entries/${entry.id}/withdrawal`)
      .then(response => {
        if (!active) return;
        setPreview(response.data);
        setReplacement(response.data.candidates[0]?.entry_id || NOBODY);
      })
      .catch(requestError => { if (active) setError(describeError(requestError)); });
    return () => { active = false; };
  }, [tournamentId, entry.id]);

  const handleWithdraw = async () => {
    setSaving(true);
    setError('');
    try {
      // The choice is only sent when there was one, so the server can detect
      // that the entry qualified after this dialog was opened.
      await api.post(`/tournaments/${tournamentId}/entries/${entry.id}/withdrawal`, preview?.candidates.length
        ? { replacement_entry_id: replacement === NOBODY ? null : replacement }
        : {});
      onWithdrawn();
    } catch (requestError: any) {
      setError(describeError(requestError));
      setSaving(false);
    }
  };

  const blocked = preview?.blocked_reason;
  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
      <div data-help-id="region-withdraw-tournament-entry" role="dialog" aria-modal="true" className="bg-white rounded-xl shadow-2xl w-full max-w-lg mx-4 p-6 max-h-screen overflow-y-auto">
        <h2 className="text-xl font-bold text-gray-800 mb-4">{t('withdrawal.title', { name: entry.name })}</h2>
        {!preview && !error && <p className="text-gray-600">{t('withdrawal.loading')}</p>}
        {blocked && <p className="mb-4 text-red-700">{t(`withdrawal.blocked_${blocked}`)}</p>}
        {preview && !blocked && <>
          <p className="mb-3 text-sm text-gray-700">{t('withdrawal.scope')}{isTeam && ` ${t('withdrawal.scope_team')}`}</p>
          <ul className="mb-4 list-disc space-y-1 pl-5 text-sm text-gray-700">
            <li>{t('withdrawal.effect_series')}</li>
            <li>{t('withdrawal.effect_results')}</li>
            <li>{t('withdrawal.effect_future')}</li>
            {preview.group_moves_up && <li>{t('withdrawal.effect_group')}</li>}
          </ul>
          {preview.replaceable && (preview.candidates.length > 0
            ? <label className="mb-4 block text-sm font-medium text-gray-700">
              {t('withdrawal.replacement')}
              <select
                data-help-id="field-withdrawal-replacement"
                value={replacement}
                onChange={(event) => setReplacement(event.target.value)}
                className="mt-1 w-full rounded border border-gray-300 px-3 py-2 font-normal"
              >
                {preview.candidates.map(candidate => <option key={candidate.entry_id} value={candidate.entry_id}>
                  {candidate.rank_position == null ? candidate.entry_name : t('withdrawal.candidate', { name: candidate.entry_name, position: candidate.rank_position })}
                </option>)}
                <option value={NOBODY}>{t('withdrawal.nobody')}</option>
              </select>
              <span className="mt-1 block text-xs font-normal text-gray-500">{t('withdrawal.replacement_hint')}</span>
            </label>
            : <p className="mb-4 text-sm text-gray-700">{t('withdrawal.no_candidates')}</p>)}
          <label className="mb-4 flex items-start gap-2 rounded border border-red-300 bg-red-50 p-3 text-sm font-semibold text-red-800">
            <input
              data-help-id="field-confirm-withdrawal"
              type="checkbox"
              checked={understood}
              onChange={(event) => setUnderstood(event.target.checked)}
              className="mt-1"
            />
            {t('withdrawal.confirm_final')}
          </label>
        </>}
        {error && <p role="alert" className="mb-4 text-sm text-red-700">{error}</p>}
        <div className="flex justify-end gap-3">
          <button
            type="button"
            data-help-id="action-cancel-withdraw-entry"
            className="px-4 py-2 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-100 transition-colors"
            onClick={onClose}
            disabled={saving}
          >{t('cancel')}</button>
          {preview && !blocked && <button
            type="button"
            data-help-id="action-confirm-withdraw-entry"
            className="px-4 py-2 rounded-lg bg-red-600 text-white hover:bg-red-700 transition-colors disabled:opacity-50"
            disabled={saving || !understood}
            onClick={() => void handleWithdraw()}
          >{saving ? t('withdrawal.saving') : t('withdrawal.submit')}</button>}
        </div>
      </div>
    </div>
  );
};

export default WithdrawEntryModal;
