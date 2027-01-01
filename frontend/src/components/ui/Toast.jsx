import { X, AlertCircle, AlertTriangle, CheckCircle2 } from 'lucide-react';
import { create } from 'zustand';

// Non-blocking notices. A browser alert box stops the page until dismissed: wrong on a live
// monitor; a notice stays on screen while the operator keeps working.
const useToasts = create((set) => ({
  toasts: [],
  add: (toast) => set((s) => ({ toasts: [...s.toasts, toast].slice(-5) })),
  remove: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

let nextId = 1;
// type: 'error' | 'warning' | 'success'. Only success notices close by themselves. detail: optional
// secondary text (e.g. warnings), shown smaller under the message; line breaks are kept.
export function notify(message, type = 'error', detail = '') {
  const text = String(message);
  if (useToasts.getState().toasts.some((t) => t.message === text)) return;   // already on screen
  const id = nextId++;
  useToasts.getState().add({ id, message: text, type, detail: detail ? String(detail) : '' });
  if (type === 'success') setTimeout(() => useToasts.getState().remove(id), 5000);   // errors stay until read
}

export function Toaster() {
  const toasts = useToasts((s) => s.toasts);
  const remove = useToasts((s) => s.remove);
  if (toasts.length === 0) return null;
  return (
    <div className="fixed bottom-4 right-4 z-[300] flex w-96 max-w-[calc(100vw-2rem)] flex-col gap-2" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} role={t.type === 'error' ? 'alert' : undefined}
             className="card flex items-start gap-2 border border-surface-border text-sm">
          {t.type === 'error'
            ? <AlertCircle size={16} className="mt-0.5 shrink-0 text-red-500" />
            : t.type === 'warning'
            ? <AlertTriangle size={16} className="mt-0.5 shrink-0 text-warning" />
            : <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-green-500" />}
          <div className="min-w-0 flex-1">
            <p className="break-words text-text-primary">{t.message}</p>
            {t.detail && <p className="mt-1 whitespace-pre-line break-words text-xs text-text-muted">{t.detail}</p>}
          </div>
          <button type="button" className="btn-ghost p-1" aria-label="Dismiss" onClick={() => remove(t.id)}><X size={14} /></button>
        </div>
      ))}
    </div>
  );
}
