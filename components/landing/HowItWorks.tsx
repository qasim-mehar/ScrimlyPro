"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";

import {
  HOW_IT_WORKS_CTA_HREF,
  HOW_IT_WORKS_CTA_LABEL,
  HOW_IT_WORKS_HEADLINE_LINES,
  HOW_IT_WORKS_PARAGRAPH,
  HOW_IT_WORKS_STEPS,
  type HowItWorksStep,
} from "@/lib/landing/how-it-works";

import styles from "./HowItWorks.module.css";
import StepCard from "./how-it-works/StepCard";
import UploadArt from "./how-it-works/art/UploadArt";
import ChooseArt from "./how-it-works/art/ChooseArt";
import DownloadArt from "./how-it-works/art/DownloadArt";
import { useReducedMotion } from "./useReducedMotion";

const STEP_ART: Record<HowItWorksStep["id"], ReactNode> = {
  upload: <UploadArt />,
  choose: <ChooseArt />,
  download: <DownloadArt />,
};

export default function HowItWorks() {
  const rootRef = useRef<HTMLElement | null>(null);
  const [intersected, setIntersected] = useState(false);
  const reducedMotion = useReducedMotion();
  // Reduced motion reveals immediately (CSS also forces the final state).
  const inView = intersected || reducedMotion;

  useEffect(() => {
    const root = rootRef.current;
    if (!root || reducedMotion) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        setIntersected(true);
      },
      // 0.1 (not BenefitsSection's 0.2): the stacked mobile section is
      // ~1847px tall, so short landscape viewports can never reach a
      // 0.2 intersection ratio and would stay hidden.
      { threshold: 0.1 },
    );
    observer.observe(root);
    return () => observer.disconnect();
  }, [reducedMotion]);

  return (
    <section
      ref={rootRef}
      id="how-it-works"
      className={styles.root}
      aria-labelledby="how-it-works-heading"
      data-inview={inView ? "true" : "false"}
    >
      <div className={styles.inner}>
        <div className={styles.top}>
          <h2
            className={styles.headline}
            id="how-it-works-heading"
            data-reveal="0"
          >
            {HOW_IT_WORKS_HEADLINE_LINES.map((line) => (
              <span className={styles.headlineLine} key={line}>
                {line}
              </span>
            ))}
          </h2>

          <div className={styles.side} data-reveal="1">
            <p className={styles.paragraph}>{HOW_IT_WORKS_PARAGRAPH}</p>
            <Link className={styles.cta} href={HOW_IT_WORKS_CTA_HREF}>
              {HOW_IT_WORKS_CTA_LABEL}
            </Link>
          </div>
        </div>

        <ol className={styles.steps}>
          {HOW_IT_WORKS_STEPS.map((step, i) => (
            <StepCard
              key={step.id}
              step={step}
              stepNumber={i + 1}
              stepCount={HOW_IT_WORKS_STEPS.length}
              art={STEP_ART[step.id]}
            />
          ))}
        </ol>
      </div>
    </section>
  );
}
