import type { Plan } from "@/lib/landing/pricing";
import { priceAriaLabel, priceLabel } from "@/lib/landing/pricing";
import PlanGlyph from "./PlanGlyph";
import styles from "./Pricing.module.css";

export type PlanCta = {
  label: string;
  href: string;
  ariaLabel: string;
  /** WhatsApp CTAs open in a new tab; the Free CTA stays same-tab (/signup). */
  external: boolean;
};

export type PlanCardProps = {
  plan: Plan;
  tone: "free" | "weekly" | "monthly";
  subline: string;
  chip: string | null;
  bullets: readonly string[];
  cta: PlanCta;
};

const TONE_CLASS = {
  free: styles.cardFree,
  weekly: styles.cardWeekly,
  monthly: styles.cardMonthly,
} as const;

const TAG_CLASS = {
  weekly: styles.tagWeekly,
  monthly: styles.tagMonthly,
} as const;

/** One pricing plan: tag chip, name, price, subline, lime chip, pictogram,
 *  plus-circle bullets, and a pill CTA pinned to the bottom. Server
 *  component — all copy arrives as plain props from Pricing.tsx. */
export default function PlanCard({ plan, tone, subline, chip, bullets, cta }: PlanCardProps) {
  const label = priceLabel(plan);
  const slash = label.indexOf("/");
  const visiblePrice = slash >= 0 ? label.slice(0, slash) : label;
  const visiblePeriod = slash >= 0 ? label.slice(slash) : null;

  return (
    <article data-plan={plan.id} className={`${styles.card} ${TONE_CLASS[tone]}`}>
      {plan.tag ? (
        <span
          className={`${styles.planTag} ${tone === "monthly" ? TAG_CLASS.monthly : TAG_CLASS.weekly}`}
        >
          {plan.tag}
        </span>
      ) : null}

      <h3 className={styles.planName}>{plan.name}</h3>

      <p className={styles.price}>
        <span className={styles.srOnly}>{priceAriaLabel(plan)}</span>
        <span aria-hidden="true">
          {visiblePrice}
          {visiblePeriod ? <span className={styles.pricePeriod}>{visiblePeriod}</span> : null}
        </span>
      </p>

      <p className={styles.planSubline}>{subline}</p>

      {chip ? <p className={styles.planChip}>{chip}</p> : null}

      <PlanGlyph planId={plan.id} />

      <ul className={styles.bullets} role="list">
        {bullets.map((bullet) => (
          <li key={bullet} className={styles.bullet}>
            <span className={styles.plusMark} aria-hidden="true">
              +
            </span>
            <span>{bullet}</span>
          </li>
        ))}
      </ul>

      {cta.external ? (
        <a
          className={styles.cta}
          href={cta.href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={cta.ariaLabel}
        >
          {cta.label}
        </a>
      ) : (
        <a className={styles.cta} href={cta.href} aria-label={cta.ariaLabel}>
          {cta.label}
        </a>
      )}
    </article>
  );
}
