"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useReducedMotion } from "../useReducedMotion";
import styles from "../ResultsShowcase.module.css";

/**
 * The only client component in the results-showcase section: observes the
 * section once and flips `data-inview` so CSS can stagger the headline,
 * poster fan, and chips in. Server-rendered children are passed through
 * untouched (they stay on the server). Under prefers-reduced-motion the
 * effect never subscribes and CSS forces the final state.
 *
 * Mirrors components/landing/pricing/PricingReveal.tsx; the 0.1 threshold
 * follows HowItWorks (tall stacked mobile section can never reach a
 * higher intersection ratio in short landscape viewports).
 */
export default function ResultsShowcaseReveal({ children }: { children: ReactNode }) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [intersected, setIntersected] = useState(false);
  const reducedMotion = useReducedMotion();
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
      { threshold: 0.1 },
    );
    observer.observe(root);
    return () => observer.disconnect();
  }, [reducedMotion]);

  return (
    <div ref={rootRef} className={styles.reveal} data-inview={inView ? "true" : "false"}>
      {children}
    </div>
  );
}
