import { notify } from '../../components/ui/Toast.jsx';
import { useEffect, useState } from 'react';
import { Save, Wifi, WifiOff, ToggleLeft, ToggleRight, Settings2 } from 'lucide-react';
import { api } from '../../api/client.js';
import { useAuthStore } from '../../store/authStore.js';
import { can } from '../../auth/permissions.js';
import Badge from '../../components/ui/Badge.jsx';
import PageHeader from '../../components/ui/PageHeader.jsx';

export default function SettingsPage() {
  const activeTenantId = useAuthStore(s => s.activeTenantId);
  // One row applies to every tenant: tenant ADMINs can read these, only SUPER_ADMIN can change them.
  const canEdit = useAuthStore(s => s.user?.role === 'SUPER_ADMIN');
  // The phone server's ESL host/port is platform detail: the API answers 403 to tenant roles.
  const showEsl = useAuthStore(s => can(s.user, 'settings.esl'));
  const [settings, setSettings] = useState([]);
  const [flags,    setFlags]    = useState([]);
  const [esl,      setEsl]      = useState(null);
  const [vals,     setVals]     = useState({});
  const [saving,   setSaving]   = useState(null);

  async function load() {
    try {
      const [s, f, e] = await Promise.all([
        api.settings.list(),
        api.settings.flags(),
        showEsl ? api.settings.eslStatus() : null,
      ]);
      setSettings(s.settings || []);
      setFlags(f.flags || []);
      setEsl(e);
      const init = {};
      (s.settings || []).forEach(x => { init[x.key] = x.value; });
      setVals(init);
    } catch (e) { notify(e.message); }
  }
  useEffect(() => { load(); }, [activeTenantId]); // eslint-disable-line react-hooks/exhaustive-deps

  async function saveSetting(key) {
    setSaving(key);
    try { await api.settings.update(key, vals[key]); } catch (e) { notify(e.message); } finally { setSaving(null); }
  }

  async function toggleFlag(key, cur) {
    try { await api.settings.setFlag(key, !cur); load(); } catch (e) { notify(e.message); }
  }

  async function toggleTestMode(cur) {
    setSaving('test_mode_enabled');
    try {
      await api.settings.update('test_mode_enabled', String(!cur));
      await load();
    } catch (e) { notify(e.message); } finally { setSaving(null); }
  }

  return (
    <div className="space-y-6 max-w-2xl">
      <PageHeader title="Settings" icon={Settings2} />

      {/* ESL Status */}
      {showEsl && <div className="card flex items-center gap-4">
        <div className={`w-10 h-10 rounded-xl flex items-center justify-center
          ${esl?.connected ? 'bg-green-500/15 text-green-500' : 'bg-red-500/15 text-red-500'}`}>
          {esl?.connected ? <Wifi size={18} /> : <WifiOff size={18} />}
        </div>
        <div className="flex-1">
          <p className="text-sm font-semibold text-text-primary">SIPCommunication Engine</p>
          <p className="text-xs text-text-muted">{esl?.host}:{esl?.port}</p>
        </div>
        <Badge variant={esl?.connected ? 'success' : 'danger'}>
          {esl?.connected ? 'Connected' : 'Disconnected'}
        </Badge>
      </div>}

      {/* System Settings */}
      {settings.length > 0 && (
        <div className="card space-y-4">
          <h2 className="font-semibold text-text-primary text-sm">System Settings</h2>
          {settings.map(s => (
            s.key === 'test_mode_enabled' ? (
              <div key={s.key} className="flex items-center justify-between py-2
                                          border-b border-surface-border last:border-0">
                <div>
                  <p className="text-sm font-medium text-text-primary">Test Mode</p>
                  {s.description && <p className="text-xs text-text-muted max-w-md">{s.description}</p>}
                  {vals[s.key] === 'true' && (
                    <p className="text-xs font-semibold text-amber-500 mt-1">
                      ACTIVE — a persistent banner is shown to all users while this is on
                    </p>
                  )}
                </div>
                <button onClick={() => toggleTestMode(vals[s.key] === 'true')} disabled={!canEdit || saving === s.key}
                        className="btn-ghost p-1 shrink-0">
                  {vals[s.key] === 'true'
                    ? <ToggleRight size={22} className="text-amber-500" />
                    : <ToggleLeft size={22} className="text-text-muted" />}
                </button>
              </div>
            ) : (
              <div key={s.key} className="flex items-end gap-3">
                <div className="flex-1 min-w-0">
                  <label className="label">{s.key.replace(/_/g, ' ')}</label>
                  <input className="input" readOnly={!canEdit} value={vals[s.key] ?? ''} onChange={e => setVals(p => ({ ...p, [s.key]: e.target.value }))} />
                  {s.description && <p className="text-xs text-text-muted mt-1">{s.description}</p>}
                </div>
                <button onClick={() => saveSetting(s.key)} disabled={!canEdit || saving === s.key}
                        className="btn-primary flex items-center gap-1.5 shrink-0">
                  <Save size={13} />{saving === s.key ? '…' : 'Save'}
                </button>
              </div>
            )
          ))}
        </div>
      )}

      {/* Feature Flags */}
      {flags.length > 0 && (
        <div className="card space-y-3">
          <h2 className="font-semibold text-text-primary text-sm">Feature Flags</h2>
          {flags.map(fl => (
            <div key={fl.key} className="flex items-center justify-between py-2
                                          border-b border-surface-border last:border-0">
              <div>
                <p className="text-sm font-medium text-text-primary">{fl.key.replace(/_/g, ' ')}</p>
                {fl.description && <p className="text-xs text-text-muted">{fl.description}</p>}
              </div>
              <button onClick={() => toggleFlag(fl.key, fl.is_enabled)} disabled={!canEdit} className="btn-ghost p-1">
                {fl.is_enabled
                  ? <ToggleRight size={22} className="text-green-500" />
                  : <ToggleLeft size={22} className="text-text-muted" />}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
