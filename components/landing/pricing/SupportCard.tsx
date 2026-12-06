import { COPY, buildWhatsAppUrl } from "@/lib/landing/pricing";
import styles from "./Pricing.module.css";

/** Outlined "questions first" support card (reference's right bottom card). */
export default function SupportCard() {
  return (
    <article className={`${styles.bottomCard} ${styles.supportCard}`}>
      <div className={styles.bottomCardBody}>
        <h3 className={styles.bottomTitle}>{COPY.support.title}</h3>
        <p className={styles.bottomText}>{COPY.support.text}</p>
        <a
          className={`${styles.cta} ${styles.ctaOutline}`}
          href={buildWhatsAppUrl("support")}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={COPY.support.ctaAriaLabel}
        >
          {COPY.support.ctaLabel}
        </a>
      </div>
    </article>
  );
}
