import { COPY, buildWhatsAppUrl } from "@/lib/landing/pricing";
import styles from "./Pricing.module.css";

/** Lime free-week trial card. Original chat-bubble pictogram (not a logo). */
export default function TrialCard() {
  return (
    <article className={`${styles.bottomCard} ${styles.trialCard}`}>
      <span className={styles.trialIcon} aria-hidden="true">
        <svg
          className={styles.trialSvg}
          viewBox="0 0 48 48"
          fill="none"
          stroke="currentColor"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
          focusable="false"
          aria-hidden="true"
        >
          <path d="M8 10a6 6 0 0 1 6-6h20a6 6 0 0 1 6 6v16a6 6 0 0 1-6 6H20l-9 8v-8a6 6 0 0 1-3-4.9V10Z" />
          <circle cx="17" cy="18" r="1.6" fill="currentColor" stroke="none" />
          <circle cx="24" cy="18" r="1.6" fill="currentColor" stroke="none" />
          <circle cx="31" cy="18" r="1.6" fill="currentColor" stroke="none" />
        </svg>
      </span>
      <div className={styles.bottomCardBody}>
        <h3 className={styles.bottomTitle}>{COPY.trial.title}</h3>
        <p className={styles.bottomText}>{COPY.trial.text}</p>
        <a
          className={`${styles.cta} ${styles.ctaTrial}`}
          href={buildWhatsAppUrl("trial")}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={COPY.trial.ctaAriaLabel}
        >
          {COPY.trial.ctaLabel}
        </a>
      </div>
    </article>
  );
}
