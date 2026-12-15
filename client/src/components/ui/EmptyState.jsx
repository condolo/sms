/**
 * Placeholder shown when a list has no results.
 * `icon` is a lucide-react component (e.g. BedDouble), not an element.
 * Used by Hostel, Library and Transport (v5.301.0 — replaced three
 * identical local copies; this markup is theirs, unchanged).
 */
export function EmptyState({ icon: Icon, message }) {
  return (
    <div className="flex flex-col items-center justify-center py-16 text-slate-400">
      {Icon && <Icon size={40} className="mb-3 opacity-40" />}
      <p className="text-sm">{message}</p>
    </div>
  );
}

/**
 * Inline error state with retry button.
 */
export function ErrorState({ message, onRetry }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
      <span className="text-4xl select-none">⚠️</span>
      <p className="text-sm text-slate-600">{message ?? 'Something went wrong.'}</p>
      {onRetry && (
        <button onClick={onRetry} className="btn-secondary btn-sm">
          Try again
        </button>
      )}
    </div>
  );
}
