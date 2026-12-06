"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useReducedMotion } from "../useReducedMotion";
import styles from "./Pricing.module.css";

/**
 * The only client component in the pricing section: observes the section
 * once and flips `data-inview` so CSS can stagger the cards/tag/dot
 * animations in. Server-rendered children are passed through untouched
 * (they stay on the server — the graphics config never enters it).
 * Under prefers-reduced-motion the effect never subscribes and CSS forces
 * the final state.
 */
export default function PricingReveal({ children }: { children: ReactNode }) {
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
