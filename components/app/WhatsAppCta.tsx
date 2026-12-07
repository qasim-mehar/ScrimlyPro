import { buttonStyles } from "@/components/app/ui";
import { WHATSAPP_URL } from "@/lib/contact";

/** Shared upgrade CTA. No hooks — renders in server and client components. */
export function WhatsAppCta({ className }: { className?: string }) {
  return (
    <a
      href={WHATSAPP_URL}
      target="_blank"
      rel="noopener noreferrer"
      className={className ? `${buttonStyles.secondary} ${className}` : buttonStyles.secondary}
    >
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M20.5 11.7a8.5 8.5 0 0 1-12.4 7.6L3.5 20.5l1.2-4.5A8.5 8.5 0 1 1 20.5 11.7Z" />
        <path d="M8.4 7.6c.2-.5.5-.6.8-.6h.6c.2 0 .5 0 .7.5l.9 2.1c.1.3 0 .5-.1.7l-.7.8c-.2.2-.2.4-.1.6.5 1 1.5 2 2.5 2.5.2.1.4 0 .6-.1l.8-.8c.2-.2.4-.2.7-.1l2.1.9c.4.2.5.4.5.6v.6c0 .3-.1.6-.6.8-.5.2-1.3.4-2.1.1-3-.9-5.4-3.3-6.3-6.3-.3-.8-.1-1.6.1-2.1Z" />
      </svg>
      Upgrade on WhatsApp
    </a>
  );
}
