import type { ReactNode } from "react";

import type { HowItWorksStep } from "@/lib/landing/how-it-works";

import styles from "./StepCard.module.css";

const TONE_BAR: Record<HowItWorksStep["tone"], string> = {
  purple: styles.toneBarPurple,
  yellow: styles.toneBarYellow,
  orange: styles.toneBarOrange,
};

const TONE_NOTE: Record<HowItWorksStep["tone"], string> = {
  purple: styles.tonePurple,
  yellow: styles.toneYellow,
  orange: styles.toneOrange,
};

type StepCardProps = {
  step: HowItWorksStep;
  /** 1-based position, announced as "Step N of 3" to screen readers. */
  stepNumber: number;
  stepCount: number;
  /** Illustration slot — swap in generated/real art later without layout changes. */
  art: ReactNode;
};

export default function StepCard({
  step,
  stepNumber,
  stepCount,
  art,
}: StepCardProps) {
  return (
    <li className={styles.step}>
      <span className={styles.srOnly}>
        Step {stepNumber} of {stepCount}
      </span>

      <div className={styles.tabRow}>
        <span className={styles.tabLabel}>
          <span
            className={`${styles.tabBar} ${TONE_BAR[step.tone]}`}
            aria-hidden="true"
          />
          {step.tab}
        </span>
        <span className={styles.count}>{step.count}</span>
      </div>

      <div className={styles.stack}>
        {step.tone === "orange" ? (
          <span className={styles.dashedOutline} aria-hidden="true" />
        ) : null}

        <div className={`${styles.noteWrap} ${TONE_NOTE[step.tone]}`}>
          <div className={styles.note}>
            <div className={styles.artSlot}>{art}</div>
            <p className={styles.caption}>{step.caption}</p>
          </div>
        </div>

        {step.tone === "purple" ? (
          <span className={`${styles.tape} ${styles.tapePurple}`} aria-hidden="true" />
        ) : null}
        {step.tone === "yellow" ? (
          <>
            <span className={`${styles.fold} ${styles.foldYellow}`} aria-hidden="true" />
            <span className={`${styles.tape} ${styles.tapeYellow}`} aria-hidden="true" />
          </>
        ) : null}
        {step.tone === "orange" ? (
          <>
            <span className={`${styles.fold} ${styles.foldOrange}`} aria-hidden="true" />
            <span className={`${styles.tape} ${styles.tapeOrange}`} aria-hidden="true" />
          </>
        ) : null}
      </div>

      <p className={styles.description}>{step.description}</p>
    </li>
  );
}
