import { sourceSerif4 } from "@/components/fonts";
import CtaReveal from "./CtaReveal";
import CtaSticker from "./CtaSticker";
import styles from "./CtaSection.module.css";

/**
 * LP-4 — the final landing CTA (SERVER component; CtaReveal is the only
 * client island). Replaces the old ReserveSection "Join the Pilot" block in
 * the same slot at the end of app/page.tsx, keeping id="pilot" because the
 * Hero nav and Benefits button link to #pilot. Headline face is Source
 * Serif 4 via components/fonts (the repo's shipped serif, already used at
 * weight 560 by Reserve/Benefits) — no new font. Button target /signup is
 * the Hero-pinned CTA target; label matches HowItWorks' "Get started".
 */
export default function CtaSection() {
  return (
    <CtaReveal>
      <section
        id="pilot"
        className={`${styles.root} ${sourceSerif4.variable}`}
        aria-labelledby="cta-heading"
      >
        <div className={styles.inner}>
          <h2 className={styles.headline} id="cta-heading">
            <span className={styles.headlineLine}>
              Ready to post
              <span className={styles.stickerGap}>
                {/* the space keeps the accessible text "post your" while the
                    gap's fixed width keeps the layout unchanged */}
                {" "}
                <CtaSticker />
              </span>
              your
            </span>{" "}
            <span className={styles.headlineLine}>next scrim results?</span>
          </h2>

          <p className={styles.sub}>
            Upload your match screenshots and get standings, MVP and
            announcement graphics ready to share.
          </p>

          <p className={styles.ctaRow}>
            <a className={styles.btn} href="/signup">
              Get started
              <svg
                className={styles.btnArrow}
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                focusable="false"
              >
                <path d="M4 12h15M14 6l6 6-6 6" />
              </svg>
            </a>
          </p>
        </div>
      </section>
    </CtaReveal>
  );
}
