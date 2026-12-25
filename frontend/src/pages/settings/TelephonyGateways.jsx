import { notify } from '../../components/ui/Toast.jsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Plus, Pencil, Trash2, UploadCloud, CheckCircle, XCircle, Star, Network } from 'lucide-react';
import { api } from '../../api/client.js';
import { useAuthStore } from '../../store/authStore.js';
import PageHeader from '../../components/ui/PageHeader.jsx';
import Modal from '../../components/ui/Modal.jsx';
import { Table, Th, Td, Tr, EmptyRow } from '../../components/ui/Table.jsx';
import ConfirmDialog from '../../components/ui/ConfirmDialog.jsx';
import { gatewayPayload } from './gatewayForm.js';
import { canManageGateways, deleteConfirmMessage, wasDeployed, removalNotice, deployNote, isSlowAnswer, SLOW_ANSWER } from './gatewayCleanup.js';
import HeldGateways from './HeldGateways.jsx';

const EMPTY = {
  name: '', type: 'generic_sip', host: '', port: 5060,
  sip_domain: '',
  username: '', password: '', register: true, caller_id_in_from: false,
  is_default_outbound: false, is_active: true,
};

const TYPE_LABELS = { avaya: 'Avaya Aura', cisco: 'Cisco UC', generic_sip: 'Generic SIP', other: 'Other' };

export default function TelephonyGateways() {
  const activeTenantId = useAuthStore(s => s.activeTenantId);
  const canManage = canManageGateways(useAuthStore(s => s.user?.role));
  const [rows,  setRows]  = useState([]);
  const [held,  setHeld]  = useState([]);          // D-2: deleted, still on FreeSWITCH
  const [confirmDel, setConfirmDel] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [removing, setRemoving] = useState(null);
  const busy = useRef(false);                    // one delete / removal request at a time (no double submit)
  const [modal, setModal] = useState(null);
  const [form,  setForm]  = useState(EMPTY);
  const [saving, setSaving] = useState(false);
  const [deploying, setDeploying] = useState(null);
  const [error, setError] = useState('');

  async function load() {
    try {
      const r = await api.gateways.list();
      setRows(r.gateways || []);
    } catch (e) { notify(e.message); }
    loadHeld();
  }
  async function loadHeld() {
    if (!canManage) { setHeld([]); return; }
    try {
      const r = await api.gateways.held();
      setHeld(r.gateways || []);
    } catch (e) { notify(`Deleted gateways still on FreeSWITCH could not be loaded: ${e.message}`); }
  }
  const showNotice = (result, mode, gw) => {
    const n = removalNotice(result, mode, gw);
    notify(n.message, n.type, n.detail);
  };
  // No answer in time (proxy timeout) or the network dropped: the server may still finish the removal.
  const showFailure = (e) => (isSlowAnswer(e) ? notify(SLOW_ANSWER, 'warning') : notify(e.message));
  // Stable, so the open dialog does not re-run its focus effect on every render (review F-L5).
  const cancelDelete = useCallback(() => { if (!busy.current) setConfirmDel(null); }, []);
  const working = deleting || removing != null;
  useEffect(() => { setModal(null); load(); }, [activeTenantId]); // eslint-disable-line react-hooks/exhaustive-deps

  const f = (k, v) => setForm(p => ({ ...p, [k]: v }));

  async function handleSave() {
    setSaving(true); setError('');
    try {
      const payload = gatewayPayload(form, modal);
      if (!modal.id) await api.gateways.create(payload);
      else           await api.gateways.update(modal.id, payload);
      setModal(null); load();
    } catch (e) { setError(e.message); } finally { setSaving(false); }
  }

  function openCreate() { setForm(EMPTY); setModal({}); setError(''); }
  function openEdit(r) {
    setForm({
      name: r.name, type: r.type, host: r.host, port: r.port,
      sip_domain: r.sip_domain || '',
      username: r.username || '', password: '',
      register: r.register, caller_id_in_from: r.caller_id_in_from,
      is_default_outbound: r.is_default_outbound, is_active: r.is_active,
    });
    setModal(r); setError('');
  }

  // D-2: deleting a deployed gateway also removes it from FreeSWITCH in the same request (up to ~45 s),
  // so the dialog stays open with a busy button until the answer is in.
  async function confirmDelete() {
    const r = confirmDel;
    if (!r || busy.current) return;
    busy.current = true; setDeleting(true);
    try {
      const result = await api.gateways.remove(r.id);
      showNotice(result, 'delete');
    } catch (e) { showFailure(e); }
    finally { busy.current = false; setDeleting(false); setConfirmDel(null); load(); }
  }

  async function removeFromServer(g) {
    if (busy.current) return;
    busy.current = true; setRemoving(g.id);
    try {
      const result = await api.gateways.removeFromServer(g.id);
      showNotice(result, 'retry', g);
    } catch (e) { showFailure(e); }
    finally { busy.current = false; setRemoving(null); load(); }
  }

  // D-1: the plain message first; a FreeSWITCH that could not load the file is not "deployed".
  function deployFailure(result) {
    if (result.reload_error) return `Saved, but FreeSWITCH could not load it: ${result.reload_error}`;
    return `Deployed but verification failed: ${result.verify_message || 'FreeSWITCH did not confirm the gateway.'}`;
  }

  async function deploy(r) {
    setDeploying(r.id);
    try {
      const result = await api.gateways.deploy(r.id);
      if (result.status === 'success') notify(`Deployed and verified — ${r.name} is registering with SIPCommunication.`, 'success');
      else notify(deployFailure(result));
      load();
    } catch (e) {
      // A failed FreeSWITCH reload comes back as 422 with the deploy result; refusals (409) carry a plain error.
      const failed = e.data?.status === 'failed';
      notify(failed ? deployFailure(e.data) : e.message);
      if (failed) load();
    } finally { setDeploying(null); }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Telephony Gateways"
        description="Connect a real Avaya/Cisco/SIP trunk — with none configured, every call defaults to internal SIP extensions automatically."
        icon={Network}
      >
        <button onClick={openCreate} className="btn-primary"><Plus size={15} /> Add Gateway</button>
      </PageHeader>

      <Table>
        <thead><tr>
          <Th>Name</Th><Th>Type</Th><Th>Host</Th><Th>Default</Th><Th>Deploy Status</Th><Th></Th>
        </tr></thead>
        <tbody>
          {rows.length === 0 ? <EmptyRow cols={6} /> : rows.map(r => (
            <Tr key={r.id}>
              <Td className="font-medium">{r.name}</Td>
              <Td className="text-text-muted">{TYPE_LABELS[r.type] || r.type}</Td>
              <Td className="text-text-muted">{r.host}:{r.port}</Td>
              <Td>{r.is_default_outbound && <Star size={13} className="text-brand" />}</Td>
              <Td>
                {r.last_deployment_status === 'success'
                  ? <span className="flex items-center gap-1 text-green-500 text-xs"><CheckCircle size={12} /> Live</span>
                  : r.last_deployment_status === 'failed'
                  ? <span className="flex items-center gap-1 text-red-400 text-xs"><XCircle size={12} /> Failed</span>
                  : <span className="text-text-muted text-xs">Not deployed</span>}
                {deployNote(r) && <p className="mt-0.5 max-w-xs whitespace-normal break-words text-[11px] leading-snug text-text-muted">{deployNote(r)}</p>}
              </Td>
              <Td>
                <div className="flex gap-1 justify-end">
                  <button onClick={() => deploy(r)} disabled={deploying === r.id} className="btn-ghost p-1.5" title="Deploy to SIPCommunication">
                    <UploadCloud size={13} />
                  </button>
                  <button type="button" onClick={() => openEdit(r)} className="btn-ghost p-1.5" aria-label={`Edit ${r.name}`} title="Edit"><Pencil size={13} aria-hidden="true" /></button>
                  <button type="button" onClick={() => setConfirmDel(r)} disabled={working} className="btn-ghost p-1.5 text-red-500" aria-label={`Delete ${r.name}`} title={working ? 'Wait until the current FreeSWITCH change has finished.' : 'Delete'}><Trash2 size={13} aria-hidden="true" /></button>
                </div>
              </Td>
            </Tr>
          ))}
        </tbody>
      </Table>

      <HeldGateways held={held} removing={removing} busy={working} onRemove={removeFromServer} />

      <ConfirmDialog
        open={!!confirmDel}
        title="Delete gateway"
        message={confirmDel ? deleteConfirmMessage(confirmDel) : ''}
        confirmLabel="Delete"
        loading={deleting}
        loadingLabel={wasDeployed(confirmDel) ? 'Removing from FreeSWITCH…' : 'Deleting…'}
        onConfirm={confirmDelete}
        onCancel={cancelDelete}
      />

      {modal && (
        <Modal title={modal.id ? 'Edit Gateway' : 'Add Gateway'} onClose={() => setModal(null)}>
          <div className="space-y-3">
            <div><label className="label">Name</label>
              <input className="input" value={form.name} onChange={e => f('name', e.target.value)}
                     placeholder="avaya_main" disabled={!!modal.id} />
              <p className="text-[10px] text-text-muted mt-1">Must match the SIPCommunication gateway name — cannot be changed after creation.</p>
            </div>
            <div><label className="label">Type</label>
              <select className="input" value={form.type} onChange={e => f('type', e.target.value)}>
                {Object.entries(TYPE_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div><label className="label">Host</label>
                <input className="input" value={form.host} onChange={e => f('host', e.target.value)} placeholder="10.0.0.5" /></div>
              <div><label className="label">Port</label>
                <input className="input" type="number" value={form.port} onChange={e => f('port', e.target.value)} /></div>
            </div>
            <div>
              <label className="label">SIP Domain</label>
              <input className="input" value={form.sip_domain}
                     onChange={e => f('sip_domain', e.target.value)}
                     placeholder="e.g. avaya.example.com" />
              <p className="text-[10px] text-text-muted mt-1">
                Optional — used in the P-Asserted-Identity header for outbound calls. Leave blank to use the global <code className="bg-surface-hover px-0.5 rounded">FS_SIP_DOMAIN</code> fallback.
              </p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div><label className="label">Username</label>
                <input className="input" value={form.username} onChange={e => f('username', e.target.value)} /></div>
              <div><label className="label">Password</label>
                <input className="input" type="password" value={form.password} onChange={e => f('password', e.target.value)}
                       placeholder={modal.id ? '(unchanged)' : ''} /></div>
            </div>
            <label className="flex items-center gap-2 text-sm text-text-primary">
              <input type="checkbox" checked={form.register} onChange={e => f('register', e.target.checked)} />
              Register with this gateway (uncheck for IP-authenticated trunks)
            </label>
            <label className="flex items-center gap-2 text-sm text-text-primary">
              <input type="checkbox" checked={form.caller_id_in_from} onChange={e => f('caller_id_in_from', e.target.checked)} />
              Put caller ID in From header (some PBXs require this)
            </label>
            <label className="flex items-center gap-2 text-sm text-text-primary">
              <input type="checkbox" checked={form.is_default_outbound} onChange={e => f('is_default_outbound', e.target.checked)} />
              Default outbound gateway for this tenant
            </label>
            <label className="flex items-center gap-2 text-sm text-text-primary">
              <input type="checkbox" checked={form.is_active} onChange={e => f('is_active', e.target.checked)} />
              Active
            </label>

            {error && <p className="text-sm text-red-500">{error}</p>}
            <div className="flex gap-2 justify-end pt-2">
              <button onClick={() => setModal(null)} className="btn-secondary">Cancel</button>
              <button onClick={handleSave} disabled={saving} className="btn-primary">{saving ? 'Saving…' : 'Save'}</button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
