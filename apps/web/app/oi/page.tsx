import type { Metadata } from "next";
import { OiDashboard } from "../../components/feature-pages";
import { FeatureDisabled } from "../../components/feature-disabled";
import { featureEnabled } from "../../lib/features";
import "./oi.css";

export const metadata: Metadata = { title: "OI analysis · TradePulse" };
// Read FEATURE_OI_ANALYSIS when the page is requested, not only at build time.
export const dynamic = "force-dynamic";

export default function OiPage() {
  if (!featureEnabled("OI_ANALYSIS")) return <FeatureDisabled feature="OI_ANALYSIS" />;
  return (
    <main className="exec-page oi-main">
      <OiDashboard />
    </main>
  );
}
