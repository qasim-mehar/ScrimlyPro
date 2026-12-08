import {
  SHOWCASE_CHIPS,
  SHOWCASE_HEADLINE_LINES,
  SHOWCASE_POSTERS,
  SHOWCASE_SUB,
  type ShowcasePosterPosition,
} from "@/lib/landing/results-showcase";
import ResultsShowcaseReveal from "./results-showcase/ResultsShowcaseReveal";
import styles from "./ResultsShowcase.module.css";

const POSITION_CLASS: Record<ShowcasePosterPosition, string> = {
  left: styles.posterLeft,
  center: styles.posterCenter,
  right: styles.posterRight,
};

/**
 * LP-3 — landing "Results showcase" section (SERVER component), replacing
 * the previous BenefitsSection in the same slot between HowItWorks and
 * Pricing. The only client JS is
 * ResultsShowcaseReveal's IntersectionObserver wrapper.
 *
 * Anchor continuity: Hero and the site footer link to #features and #who,
 * which used to live on BenefitsSection. The section keeps id="features"
 * and the poster fan carries id="who" so those links keep landing here.
 */
export default function ResultsShowcase() {
  return (
    <ResultsShowcaseReveal>
      <section
        id="features"
        className={styles.root}
        aria-labelledby="results-showcase-heading"
      >
        <div className={styles.inner}>
          <h2
            className={styles.headline}
            id="results-showcase-heading"
            data-reveal="0"
          >
            {SHOWCASE_HEADLINE_LINES.map((line, i) => (
              <span className={styles.headlineLine} key={line}>
                {i === 1 ? <span className={styles.accent}>{line}</span> : line}
              </span>
            ))}
          </h2>

          <p className={styles.sub} data-reveal="1">
            {SHOWCASE_SUB}
          </p>

          <div className={styles.stage} id="who">
            <ul className={styles.fan}>
              {SHOWCASE_POSTERS.map((poster) => (
                <li
                  className={`${styles.posterWrap} ${POSITION_CLASS[poster.position]}`}
                  key={poster.id}
                  data-reveal={poster.position}
                >
                  <figure className={styles.poster}>
                    {/* eslint-disable-next-line @next/next/no-img-element -- served file is already an optimized 800px WebP (2x display); next/image would re-encode it lossily at runtime */}
                    <img
                      className={styles.posterImg}
                      src={poster.src}
                      alt={poster.alt}
                      width={poster.width}
                      height={poster.height}
                      loading="lazy"
                      decoding="async"
                      draggable={false}
                    />
                  </figure>
                </li>
              ))}
            </ul>

            <p className={`${styles.chip} ${styles.chipOne}`} data-reveal="chip-one">
              {SHOWCASE_CHIPS[0]}
            </p>
            <p className={`${styles.chip} ${styles.chipTwo}`} data-reveal="chip-two">
              {SHOWCASE_CHIPS[1]}
            </p>
          </div>
        </div>
      </section>
    </ResultsShowcaseReveal>
  );
}
