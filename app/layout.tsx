import type { Metadata } from "next";
import { Anton, Inter, Inter_Tight, Lexend, Permanent_Marker } from "next/font/google";

import { AccountHeader } from "@/components/auth/AccountHeader";
import { getAuthedUser } from "@/lib/supabase/server";
import "@fontsource/exo-2/500.css";
import "@fontsource/exo-2/600.css";
import "@fontsource/exo-2/700.css";
import "@fontsource/exo-2/800.css";
// Rajdhani stays loaded as the fallback face in every font stack (P7).
import "@fontsource/rajdhani/500.css";
import "@fontsource/rajdhani/600.css";
import "@fontsource/rajdhani/700.css";
import "@fontsource/noto-sans-symbols-2/index.css";
import "./globals.css";

/* Landing-page typefaces (landing-page branch): exposed on <body> as CSS
   variables for components/landing/* and the reserve/footer sections.
   The authenticated surface keeps its own face via @theme --font-display. */
const interTight = Inter_Tight({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-inter-tight",
});

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
});

const lexend = Lexend({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700", "800", "900"],
  variable: "--font-lexend",
});

/* Grunge-red's crimson kills brush. Self-hosted by next/font and declared on
   <body> so it is loaded (and in `document.fonts`) before html-to-image exports
   the MVP canvas — the brush strokes must be identical on screen and in PNG. */
const brush = Permanent_Marker({
  subsets: ["latin"],
  weight: "400",
  variable: "--font-brush",
  display: "swap",
});

/* Tall condensed display face for match-number badges (challengers-red). */
const tall = Anton({
  subsets: ["latin"],
  weight: "400",
  variable: "--font-tall",
  display: "swap",
});

export const metadata: Metadata = {
  title: "ScrimlyPro",
  description:
    "Upload PUBG Mobile scrim screenshots; AI reads them and the standings update themselves.",
};

export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  // Display-only account identity for the global header, resolved here on
  // the server via getAuthedUser (the non-redirecting, getUser-validated
  // seam — the same one app/page.tsx uses; the root layout may NOT import
  // lib/admin's getEffectiveUser under the ESLint perimeter, which reserves
  // it to app/admin/** and the lib/auth guards). Null for anonymous/public
  // pages. It must never break rendering: any auth-lookup failure
  // (misconfigured env, no request scope) degrades to the anonymous header
  // instead of failing public pages. Display only — every page/action
  // still re-checks auth (effective identity included) on the server.
  //
  // Deliberate consequences, documented so they are not rediscovered:
  // - Reading auth here opts routes into per-request rendering. That is
  //   safe for the header: it renders nothing outside /sessions|/orgs,
  //   and those surfaces auth-gate server-side (uncaught) regardless of
  //   this display lookup — a transient getUser failure can only cost
  //   the header its email (anonymous Sign-in state until refresh),
  //   never data.
  // - This is REAL identity, not effective identity: during admin
  //   impersonation the header shows the admin's own email (the session
  //   sign-out acts on) while tenant pages operate as the target and the
  //   dashboard top bar shows the target (requireUser); the
  //   impersonation banner carries that context.
  // - Signed-in requests pay a second getUser validation here (the proxy
  //   already ran one); accepted for display correctness.
  const email = (await getAuthedUser().catch(() => null))?.email ?? null;

  return (
    <html lang="en">
      <body
        className={`${interTight.variable} ${inter.variable} ${lexend.variable} ${brush.variable} ${tall.variable}`}
      >
        <AccountHeader initialEmail={email} />
        {children}
      </body>
    </html>
  );
}
