"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useReducedMotion } from "./useReducedMotion";
import styles from "./CtaSection.module.css";

/**
 * The only client component in the CTA section (LP-4): mirrors Pricing's
 * PricingReveal pattern. Observes the section once and flips `data-inview`
 * so CSS can stagger the headline/sub/button entrance and settle the
 * sticker in. Server-rendered children pass through untouched. Under
 * prefers-reduced-motion the effect never subscribes and CSS forces the
 * final state.
 */
export default function CtaReveal({ children }: { children: ReactNode }) {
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
      { threshold: 0.15 },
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
