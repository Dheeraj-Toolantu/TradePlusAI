import Link from "next/link";
import { FEATURES, type Feature } from "../lib/features";

/** Shown in place of a page switched off in .env.local (none of the page's own code is loaded). */
export function FeatureDisabled({ feature }: { feature: Feature }) {
  const { label, env } = FEATURES[feature];
  return (
    <main style={{ maxWidth: 640, margin: "48px auto", padding: "0 16px" }}>
      <h1>{label} is switched off</h1>
      <p>This page is disabled in <code>apps/web/.env.local</code> with <code>{env}=off</code> to keep the app light. Remove that line (or set it to <code>on</code>) and restart the app to use it again.</p>
      <p><Link href="/execution" prefetch={false}>Back to Auto algo trading</Link></p>
    </main>
  );
}
