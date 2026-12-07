/**
 * Original inline-SVG motif for step 1 (Upload): a tilted stack of
 * phone-screenshot rectangles dropping toward an inbox tray along a
 * dashed arc, with a soft scan beam. Decorative only.
 */
export default function UploadArt() {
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
        {/* dashed drop arc into the tray */}
        <path
          d="M118 158 C152 192 176 202 188 220"
          strokeDasharray="1 11"
          strokeWidth="4"
          data-draw="false"
        />

        {/* back screenshot */}
        <g transform="rotate(-14 105 105)">
          <rect x="70" y="58" width="70" height="96" rx="9" fill="#fff" />
          <rect x="82" y="80" width="46" height="8" rx="4" fill="#141414" stroke="none" />
          <rect x="82" y="98" width="34" height="8" rx="4" fill="#141414" stroke="none" />
          <rect x="82" y="116" width="42" height="8" rx="4" fill="#141414" stroke="none" />
        </g>

        {/* middle screenshot */}
        <g transform="rotate(7 186 92)">
          <rect x="150" y="42" width="72" height="100" rx="9" fill="#fff" />
          <rect x="163" y="64" width="46" height="8" rx="4" fill="#141414" stroke="none" />
          <rect x="163" y="82" width="32" height="8" rx="4" fill="#141414" stroke="none" />
          <rect x="163" y="100" width="40" height="8" rx="4" fill="#141414" stroke="none" />
          <circle cx="186" cy="124" r="5" fill="#141414" stroke="none" />
        </g>

        {/* soft scan beam + scan line */}
        <polygon
          points="196,128 258,208 206,222 158,152"
          fill="#fff"
          stroke="none"
          opacity="0.2"
        />
        <path d="M202 152 H262" data-draw="false" />

        {/* front screenshot */}
        <g transform="rotate(-5 232 158)">
          <rect x="196" y="108" width="72" height="100" rx="9" fill="#fff" />
          <rect x="209" y="130" width="46" height="8" rx="4" fill="#141414" stroke="none" />
          <rect x="209" y="148" width="34" height="8" rx="4" fill="#141414" stroke="none" />
          <rect x="209" y="166" width="42" height="8" rx="4" fill="#141414" stroke="none" />
        </g>

        {/* inbox tray */}
        <path d="M92 220 H268 L250 270 H110 Z" fill="#fff" />
        <path d="M122 244 H238" />
      </g>
    </svg>
  );
}
