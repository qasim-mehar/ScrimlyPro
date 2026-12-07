/**
 * Original inline-SVG motif for step 2 (Choose): three fanned graphic
 * cards, the front one carrying a black check badge, with a cursor arrow
 * and a few dots. Decorative only.
 */
export default function ChooseArt() {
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
        {/* back-left card */}
        <g transform="rotate(-16 110 170)">
          <rect x="62" y="96" width="96" height="150" rx="12" fill="#fff" />
          <rect x="78" y="120" width="64" height="9" rx="4.5" fill="#141414" stroke="none" />
          <rect x="78" y="142" width="44" height="9" rx="4.5" fill="#141414" stroke="none" />
          <rect x="78" y="164" width="56" height="9" rx="4.5" fill="#141414" stroke="none" />
        </g>

        {/* back-right card */}
        <g transform="rotate(15 255 165)">
          <rect x="207" y="90" width="96" height="150" rx="12" fill="#fff" />
          <rect x="223" y="114" width="64" height="9" rx="4.5" fill="#141414" stroke="none" />
          <rect x="223" y="136" width="48" height="9" rx="4.5" fill="#141414" stroke="none" />
          <rect x="223" y="158" width="58" height="9" rx="4.5" fill="#141414" stroke="none" />
        </g>

        {/* front card */}
        <g transform="rotate(-3 180 175)">
          <rect x="121" y="88" width="118" height="172" rx="12" fill="#fff" />
          <rect x="138" y="106" width="84" height="11" rx="5.5" fill="#141414" stroke="none" />
          <rect x="138" y="134" width="66" height="9" rx="4.5" fill="#141414" stroke="none" />
          <rect x="138" y="156" width="84" height="9" rx="4.5" fill="#141414" stroke="none" />
          <rect x="138" y="178" width="52" height="9" rx="4.5" fill="#141414" stroke="none" />
          <rect x="138" y="200" width="72" height="9" rx="4.5" fill="#141414" stroke="none" />
        </g>

        {/* check badge on the front card */}
        <circle cx="248" cy="96" r="24" fill="#141414" />
        <path d="M236 97 l8 9 17-19" stroke="#fff" strokeWidth="4.5" />

        {/* cursor arrow + dots */}
        <path
          d="M250 198 L250 262 L270 246 L281 270 L294 264 L283 240 L304 240 Z"
          fill="#fff"
        />
        <circle cx="284" cy="82" r="4.5" fill="#141414" stroke="none" />
        <circle cx="304" cy="118" r="4" fill="#141414" stroke="none" />
        <circle cx="72" cy="70" r="4" fill="#141414" stroke="none" />
      </g>
    </svg>
  );
}
