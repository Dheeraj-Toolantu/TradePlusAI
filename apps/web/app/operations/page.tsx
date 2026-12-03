import { FeatureDisabled } from "../../components/feature-disabled";
import { featureEnabled } from "../../lib/features";
import { SentimentPage } from "../../components/feature-pages";

// Read FEATURE_SENTIMENT when the page is requested, not only at build time.
export const dynamic = "force-dynamic";

export default function OperationsPage() {
  return featureEnabled("SENTIMENT") ? <SentimentPage /> : <FeatureDisabled feature="SENTIMENT" />;
}
