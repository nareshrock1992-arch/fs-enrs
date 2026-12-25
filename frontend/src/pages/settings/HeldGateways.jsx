import { Loader2 } from 'lucide-react';
import { Table, Th, Td, Tr } from '../../components/ui/Table.jsx';
import { heldReason, heldAction } from './gatewayCleanup.js';

/**
 * D-2 — "Deleted — still on FreeSWITCH": deleted gateways whose removal from FreeSWITCH has not
 * finished (or whose clean-up file is still on the server), with the server's reason and a retry per
 * row. Nothing is shown when the list is empty.
 * busy: a delete or removal is running (all buttons wait: one FreeSWITCH change at a time);
 * removing: the id of the row being removed now.
 */
export default function HeldGateways({ held, removing = null, busy = false, onRemove }) {
  if (!held?.length) return null;
  return (
    <section aria-labelledby="held-gateways-title" className="space-y-2">
      <div>
        <h2 id="held-gateways-title" className="text-sm font-semibold text-text-primary">Deleted — still on FreeSWITCH</h2>
        <p className="text-xs text-text-muted mt-0.5">
          These gateways were deleted here, but their removal from FreeSWITCH is not finished. Each row says what is left to do.
        </p>
      </div>
      <Table>
        <thead><tr><Th>Name</Th><Th>Why it is still there</Th><Th></Th></tr></thead>
        <tbody>
          {held.map(g => (
            <Tr key={g.id}>
              <Td className="font-medium align-top">{g.name}</Td>
              <Td className="text-text-muted text-xs whitespace-normal break-words align-top">{heldReason(g)}</Td>
              <Td className="align-top">
                <div className="flex justify-end">
                  <button type="button" onClick={() => onRemove?.(g)} disabled={busy || removing != null}
                          title={busy && removing !== g.id ? 'Wait until the current FreeSWITCH change has finished.' : undefined}
                          aria-busy={removing === g.id || undefined}
                          aria-label={`${heldAction(g)}: ${g.name}`}
                          className="btn-secondary btn-sm whitespace-nowrap">
                    {removing === g.id
                      ? <><Loader2 size={13} className="animate-spin" aria-hidden="true" /> Removing…</>
                      : heldAction(g)}
                  </button>
                </div>
              </Td>
            </Tr>
          ))}
        </tbody>
      </Table>
    </section>
  );
}
