/**
 * Original inline-SVG motif for step 3 (Download): a tall 2:3 scorecard
 * (rows as bars, a medal circle) with a bold down-arrow into a tray.
 * Decorative only.
 */
export default function DownloadArt() {
  return (
    <svg
      viewBox="0 0 360 300"
      aria-hidden="true"
      focusable="false"
      role="presentation"
      width="100%"
      height="auto"
    >
      <g
        fill="none"
        stroke="#141414"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {/* tall scorecard */}
        <g transform="rotate(-4 174 150)">
          <rect x="108" y="36" width="132" height="208" rx="12" fill="#fff" />
          <rect x="124" y="52" width="100" height="12" rx="6" fill="#141414" stroke="none" />
          <rect x="124" y="82" width="76" height="9" rx="4.5" fill="#141414" stroke="none" />
          <rect x="124" y="104" width="98" height="9" rx="4.5" fill="#141414" stroke="none" />
          <rect x="124" y="126" width="64" height="9" rx="4.5" fill="#141414" stroke="none" />
          <rect x="124" y="148" width="88" height="9" rx="4.5" fill="#141414" stroke="none" />
          <rect x="124" y="170" width="70" height="9" rx="4.5" fill="#141414" stroke="none" />
          <rect x="124" y="192" width="92" height="9" rx="4.5" fill="#141414" stroke="none" />
        </g>

        {/* medal overlapping the scorecard's top-right */}
        <path d="M236 74 L228 100 L242 91 L256 100 L249 73" />
        <circle cx="243" cy="58" r="26" fill="#fff" />
        <circle cx="243" cy="58" r="11" fill="#141414" stroke="none" />

        {/* bold down-arrow into the tray */}
        <path
          d="M276 84 h26 v112 h22 l-37 46 -37-46 h26 Z"
          fill="#141414"
        />

        {/* tray */}
        <path d="M92 248 H292 L270 282 H114 Z" fill="#fff" />
        <path d="M132 266 H252" />
      </g>
    </svg>
  );
}
