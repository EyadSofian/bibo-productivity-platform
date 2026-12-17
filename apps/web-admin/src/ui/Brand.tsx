/**
 * The Engosoft mark: three slanted capsules and the orange dot, traced from the
 * brand logo (capsules at -18.4°, dot #FF6500). Vector, so it stays crisp at
 * every size and recolours with `currentColor`.
 */
export function EngosoftMark({ className = "w-7 h-7", dot = "#FF6500" }: { className?: string; dot?: string }) {
  return (
    <svg className={className} viewBox="0 0 110 150" aria-hidden focusable="false">
      <g fill="none" stroke="currentColor" strokeWidth="29.4" strokeLinecap="round">
        <path d="M14.7 41.7 52.6 29.1M14.7 87.7 94.6 61.1M14.7 134.2 94.6 107.6" />
      </g>
      <circle cx="93" cy="15" r="14.5" fill={dot} />
    </svg>
  );
}

/** Mark + "engosoft" wordmark + product line. */
export function BrandLockup({ product, inverse = false }: { product?: string; inverse?: boolean }) {
  return (
    <span
      className={`inline-flex items-center gap-2.5 select-none ${inverse ? "text-white" : "text-[var(--ink)]"}`}
      aria-label={product ? `Engosoft ${product}` : "Engosoft"}
    >
      <span
        className={`w-10 h-10 rounded-2xl flex items-center justify-center shrink-0 ${
          inverse
            ? "bg-white/16 border border-white/25 text-white shadow-sm"
            : "bg-gradient-to-br from-[#3B5BFF] to-[#1D4ED8] text-white shadow-[0_6px_16px_-4px_rgba(37,99,235,0.45)]"
        }`}
      >
        <EngosoftMark className="w-5 h-6" dot="#FF6500" />
      </span>
      <span className="flex flex-col leading-none" aria-hidden>
        <span className="text-[1.125rem] font-extrabold tracking-tight lowercase">engosoft</span>
        {product ? (
          <span
            className={`text-[11px] font-bold uppercase tracking-[0.12em] mt-1 ${
              inverse ? "text-blue-100/85" : "text-[var(--brand)]"
            }`}
          >
            {product}
          </span>
        ) : null}
      </span>
    </span>
  );
}
