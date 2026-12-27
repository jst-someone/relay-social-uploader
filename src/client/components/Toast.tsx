import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { CheckCircle2, AlertCircle, Info, X } from "lucide-react";

type ToastKind = "success" | "error" | "info";

interface ToastItem {
  id: number;
  kind: ToastKind;
  message: string;
}

const ToastContext = createContext<{
  notify: (message: string, kind?: ToastKind) => void;
}>({ notify: () => undefined });

let nextId = 1;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);

  const notify = useCallback((message: string, kind: ToastKind = "info") => {
    const id = nextId++;
    setItems((prev) => [...prev, { id, kind, message }]);
    setTimeout(() => {
      setItems((prev) => prev.filter((item) => item.id !== id));
    }, 4500);
  }, []);

  return (
    <ToastContext.Provider value={{ notify }}>
      {children}
      <div className="pointer-events-none fixed bottom-20 left-4 right-4 z-50 flex flex-col gap-2.5 md:bottom-5 md:left-auto md:right-5 md:w-full md:max-w-sm">
        {items.map((item) => {
          const Icon =
            item.kind === "success"
              ? CheckCircle2
              : item.kind === "error"
              ? AlertCircle
              : Info;
          const tone =
            item.kind === "success"
              ? "text-emerald-500"
              : item.kind === "error"
              ? "text-rose-500"
              : "text-ink-secondary";
          return (
            <div
              key={item.id}
              role={item.kind === "error" ? "alert" : "status"}
              aria-live={item.kind === "error" ? "assertive" : "polite"}
              className="pointer-events-auto flex items-start gap-2.5 rounded-xl border border-border-strong bg-surface px-3.5 py-3 shadow-soft"
            >
              <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${tone}`} />
              <p className="text-sm text-ink leading-snug">{item.message}</p>
              <button
                type="button"
                onClick={() => setItems((prev) => prev.filter((t) => t.id !== item.id))}
                className="ml-auto text-ink-muted hover:text-ink"
                aria-label="Dismiss notification"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}
