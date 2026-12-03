import { FeatureDisabled } from "../../components/feature-disabled";
import { featureEnabled } from "../../lib/features";
import { BacktestingPage } from "../../components/feature-pages";

// Read FEATURE_BACKTESTING when the page is requested, not only at build time.
export const dynamic = "force-dynamic";

export default function ValidationPage() {
  return featureEnabled("BACKTESTING") ? <BacktestingPage /> : <FeatureDisabled feature="BACKTESTING" />;
}
