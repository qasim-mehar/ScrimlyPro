import { selectableAestheticIds } from "@/lib/graphics/availability";
import { COPY, buildWhatsAppUrl, planById } from "@/lib/landing/pricing";
import PlanCard from "./pricing/PlanCard";
import PricingReveal from "./pricing/PricingReveal";
import SupportCard from "./pricing/SupportCard";
import TrialCard from "./pricing/TrialCard";
import styles from "./pricing/Pricing.module.css";

/**
 * LP-2 — landing "Pricing" section (SERVER component).
 *
 * Reads the real selectable style counts from lib/graphics/availability
 * (server-only import) and passes plain numbers/strings down, so the
 * rendered counts can never drift from the picker config. The only
 * client JS is PricingReveal's IntersectionObserver wrapper.
 */
export default function Pricing() {
  const freeStandings = selectableAestheticIds("standings", "free").length;
  const freeMvp = selectableAestheticIds("mvp", "free").length;
  const freeAnnouncement = selectableAestheticIds("announcement", "free").length;
  const allStandings = selectableAestheticIds("standings").length;
  const allMvp = selectableAestheticIds("mvp").length;
  const allAnnouncement = selectableAestheticIds("announcement").length;

  return (
    <PricingReveal>
      <section id="pricing" className={styles.root} aria-labelledby="pricing-heading">
        <div className={styles.inner}>
          <h2 id="pricing-heading" className={styles.heading}>
            {COPY.heading}
          </h2>
          <p className={styles.subheading}>{COPY.subheading}</p>

          <ul className={styles.planGrid} role="list">
            <li>
              <PlanCard
                plan={planById("free")}
                tone="free"
                subline={COPY.free.subline}
                chip={COPY.free.chip(freeStandings, freeMvp, freeAnnouncement)}
                bullets={COPY.free.bullets}
                cta={{
                  label: COPY.free.ctaLabel,
                  href: "/signup",
                  ariaLabel: COPY.free.ctaAriaLabel,
                  external: false,
                }}
              />
            </li>
            <li>
              <PlanCard
                plan={planById("weekly")}
                tone="weekly"
                subline={COPY.weekly.subline}
                chip={COPY.weekly.chip()}
                bullets={[
                  COPY.weekly.bulletWithScans,
                  COPY.weekly.bulletAllGraphics(allStandings, allMvp, allAnnouncement),
                  ...COPY.weekly.bulletsTail,
                ]}
                cta={{
                  label: COPY.weekly.ctaLabel,
                  href: buildWhatsAppUrl("weekly"),
                  ariaLabel: COPY.weekly.ctaAriaLabel,
                  external: true,
                }}
              />
            </li>
            <li>
              <PlanCard
                plan={planById("monthly")}
                tone="monthly"
                subline={COPY.monthly.subline}
                chip={COPY.monthly.chip()}
                bullets={[
                  COPY.monthly.bulletWithScans,
                  COPY.monthly.bulletAllGraphics(allStandings, allMvp, allAnnouncement),
                  ...COPY.monthly.bulletsTail,
                ]}
                cta={{
                  label: COPY.monthly.ctaLabel,
                  href: buildWhatsAppUrl("monthly"),
                  ariaLabel: COPY.monthly.ctaAriaLabel,
                  external: true,
                }}
              />
            </li>
          </ul>

          <div className={styles.bottomGrid}>
            <TrialCard />
            <SupportCard />
          </div>

          <p className={styles.footnote}>{COPY.footnote}</p>
        </div>
      </section>
    </PricingReveal>
  );
}
