import { LogoMark } from "@/components/dashboard/icons";
import {
  FOOTER_CURRENT_YEAR,
  FOOTER_GROUPS,
  FOOTER_LEGAL_LINKS,
  FOOTER_SOCIALS,
} from "@/lib/landing/footer";
import styles from "./site-footer.module.css";

/**
 * LP-4 — site footer (SERVER component; the old client spin-pill toy and
 * its IntersectionObserver are gone). Same default export and zero-prop
 * signature as before, so existing importers keep working. Layout: a
 * yellow brand panel (the real LogoMark, rendered large, over a
 * wide-letter-spaced wordmark, with the repo's only social — WhatsApp —
 * at the bottom) beside a near-black panel with a 2x2 grid of link
 * columns, then a thin copyright/legal strip. All links come from
 * lib/landing/footer (real routes/anchors only; Privacy is omitted —
 * no /privacy page exists).
 */
export default function SiteFooter() {
  return (
    <footer className={styles.root}>
      <div className={styles.container}>
        <div className={styles.panels}>
          <div className={styles.brandPanel}>
            <LogoMark className={styles.logoMark} width="118" height="118" />
            <p className={styles.wordmark}>SCRIMLYPRO</p>
            <div className={styles.follow}>
              <span className={styles.followLabel}>Follow us</span>
              {FOOTER_SOCIALS.map((social) => (
                <a
                  key={social.label}
                  className={styles.followLink}
                  href={social.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={social.ariaLabel}
                >
                  {social.label}
                </a>
              ))}
            </div>
          </div>

          <nav className={styles.linkPanel} aria-label="Footer">
            {FOOTER_GROUPS.map((group) => (
              <div className={styles.group} key={group.heading}>
                <h3 className={styles.groupHeading}>{group.heading}</h3>
                <ul className={styles.groupList}>
                  {group.links.map((link) => (
                    <li key={link.label}>
                      <a
                        className={styles.groupLink}
                        href={link.href}
                        target={link.external ? "_blank" : undefined}
                        rel={link.external ? "noopener noreferrer" : undefined}
                        aria-label={link.ariaLabel}
                      >
                        {link.label}
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>
        </div>

        <div className={styles.strip}>
          <p className={styles.copyright}>
            &copy; {FOOTER_CURRENT_YEAR} ScrimlyPro. All rights reserved.
          </p>
          <ul className={styles.legalList}>
            {FOOTER_LEGAL_LINKS.map((link) => (
              <li key={link.label}>
                <a className={styles.legalLink} href={link.href}>
                  {link.label}
                </a>
              </li>
            ))}
          </ul>
        </div>

        {/* Carried over from the previous footer: the trademark notice and
            the AI data-use disclosure must not disappear in a redesign. */}
        <div className={styles.legalNote}>
          <p>
            PUBG Mobile is a trademark of its respective owners. ScrimlyPro is
            an independent tool and is not affiliated with the game&rsquo;s
            publisher.
          </p>
          <p>
            Match screenshots are processed by Google&rsquo;s free-tier AI,
            which may use that content to improve its products.
          </p>
        </div>
      </div>
    </footer>
  );
}
